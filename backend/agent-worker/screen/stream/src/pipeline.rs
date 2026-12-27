//! One blocking capture pipeline per granted display. Native surfaces
//! stay on this thread. Only complete encoded pictures cross to the writer.
use crate::capture::{CapturedFrame, FrameSource, SentFrame};
use crate::encoder::{H264Encoder, Picture};
use crate::geometry::Geometry;
use crate::peer::{send_telemetry, StreamOptions};
use crate::quality::{next_fps, BitrateController, StreamPlan};
use crate::refresh::Refresh;
use crate::signaling::OutgoingSignal;
use crate::video::Output;
use anyhow::Result;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use webrtc::data_channel::RTCDataChannel;

const IDLE: Duration = Duration::from_millis(500);
const DESKTOP_IDLE: Duration = Duration::from_secs(1);
const SETTLE: Duration = Duration::from_millis(250);
const STOP_CHECK: Duration = Duration::from_millis(40);

/// Idle timers depend on delivered pictures. A skipped encode must
/// neither consume the refinement nor reset a recovery request.
struct Cadence {
    idle: Duration,
    last_sent: Instant,
    refine_after: Option<Instant>,
}

impl Cadence {
    fn new(access: crate::Access, now: Instant) -> Self {
        Self {
            idle: if access.is_primary() {
                DESKTOP_IDLE
            } else {
                IDLE
            },
            last_sent: now,
            refine_after: None,
        }
    }

    fn wait(&self, now: Instant) -> Duration {
        let next = self.last_sent + self.idle;
        self.refine_after
            .map_or(next, |t| next.min(t))
            .saturating_duration_since(now)
    }

    fn choose(&self, now: Instant, key: bool, changed: bool) -> Option<Picture> {
        if key {
            Some(Picture::Key)
        } else if changed {
            Some(Picture::Motion)
        } else if self.refine_after.is_some_and(|at| now >= at) {
            Some(Picture::Refine)
        } else if now.saturating_duration_since(self.last_sent) >= self.idle {
            Some(Picture::Keepalive)
        } else {
            None
        }
    }

    fn submitted(&mut self, picture: Picture, now: Instant) {
        match picture {
            Picture::Key | Picture::Motion => self.refine_after = Some(now + SETTLE),
            Picture::Refine => self.refine_after = None,
            Picture::Keepalive => {}
        }
    }
}

pub(super) struct Pipeline {
    pub opts: StreamOptions,
    pub plan: StreamPlan,
    pub input: Arc<Mutex<crate::desktop::Controller>>,
    pub running: Arc<AtomicBool>,
    pub peer_connected: Arc<AtomicBool>,
    pub force_idr: Arc<Mutex<Refresh>>,
    pub abr: Arc<Mutex<BitrateController>>,
    pub telemetry_dc: Arc<Mutex<Option<Arc<RTCDataChannel>>>>,
    pub video: Output,
    pub signal_tx: mpsc::UnboundedSender<OutgoingSignal>,
}

impl Pipeline {
    fn open(&self, scratch: &mut Vec<u8>) -> Result<(FrameSource, CapturedFrame, H264Encoder)> {
        let Self {
            opts, plan, abr, ..
        } = self;
        let mut open = |plan: StreamPlan| -> Result<_> {
            let mut source = FrameSource::open_for(&opts.display, opts.test_pattern, plan)?;
            let first = source.grab_for(scratch, plan.access)?;
            let (width, height) = Geometry::new((first.width, first.height)).video;
            let init_br = abr
                .lock()
                .map_err(|_| anyhow::anyhow!("feedback unavailable"))?
                .update_dims(width, height);
            let encoder = H264Encoder::open(
                first.width,
                first.height,
                plan.fps,
                plan.opening_kbps(init_br, width, height),
            )?;
            Ok((source, first, encoder))
        };
        let initial = open(*plan);
        #[cfg(target_os = "macos")]
        let initial = initial.or_else(|err| match plan.fallback() {
            Some(fallback)
                if !opts.test_pattern
                    && self.running.load(Ordering::Acquire)
                    && !self.signal_tx.is_closed()
                    && crate::apple::access(false, false) =>
            {
                open(fallback)
            }
            _ => Err(err),
        });
        initial
    }

    pub fn run(self) -> Result<()> {
        let rt = tokio::runtime::Handle::current();
        let mut scratch = Vec::new();
        let (mut source, first, mut encoder) = self.open(&mut scratch)?;
        let Self {
            plan,
            input,
            running,
            peer_connected,
            force_idr,
            abr,
            telemetry_dc,
            mut video,
            signal_tx,
            ..
        } = self;
        let bind_frame = |dims| -> Result<()> {
            input
                .lock()
                .map_err(|_| anyhow::anyhow!("input unavailable"))?
                .bind_frame(dims);
            Ok(())
        };
        bind_frame(encoder.geometry)?;
        let (width, height) = encoder.dims();
        let _ = signal_tx.send(OutgoingSignal::Ready { width, height });

        // A pull from a pipe (Wayland) may block until the desktop changes.
        // Keep its first frame, but never pin a macOS surface during negotiation.
        let mut pending_first = Some(first);
        #[cfg(target_os = "macos")]
        if matches!(source, FrameSource::Mac(_)) {
            drop(pending_first.take());
        }

        // Gate initial encoding until ICE+DTLS connects so the very first IDR keyframe
        // is never discarded before transport readiness (saves ~1-2s on cold/TURN TTFF).
        while running.load(Ordering::Acquire)
            && !signal_tx.is_closed()
            && !peer_connected.load(Ordering::Acquire)
        {
            std::thread::sleep(Duration::from_millis(15));
        }
        if !running.load(Ordering::Acquire) || signal_tx.is_closed() {
            return Ok(());
        }

        let mut opening = true;
        let mut costs = (Duration::ZERO, Duration::ZERO);
        let mut refresh_latest = false;
        let use_damage = source.has_damage_ext();
        let mut fps = plan.fps;
        let mut fps_limit = abr.lock().unwrap().capture_limit(fps);
        let mut cadence = Cadence::new(plan.access, Instant::now());
        let mut suspended = false;
        let mut previous = SentFrame::default();
        let mut stats_window_start = Instant::now();
        let mut timings = crate::quality::FrameTimes::default();

        while running.load(Ordering::Acquire) && !signal_tx.is_closed() {
            // A raw change was coalesced or PipeWire still owns its sample.
            // Wait only for the occupied writer slot, never for another full tick.
            let wait = if refresh_latest {
                STOP_CHECK
            } else {
                Duration::ZERO
            };
            let completion = video.poll(wait)?;
            let tick_start = Instant::now();
            if let Some((sent, write)) = completion {
                force_idr.lock().unwrap().finish(sent, tick_start);
                if sent {
                    timings.sent(costs.0, costs.1, write);
                    cadence.last_sent = tick_start;
                }
            }

            // Emit 1Hz compact encoder telemetry over DataChannel `"input"` for client HUD.
            if stats_window_start.elapsed() >= Duration::from_secs(1) {
                let (loss, budget) = {
                    let mut control = abr.lock().unwrap();
                    let loss = control.take_loss();
                    if let Some(sample) = loss {
                        fps = next_fps(fps, plan.fps, sample);
                    }
                    fps_limit = control.capture_limit(fps);
                    (loss, control.budget_kbps())
                };
                let msg = timings.report(
                    stats_window_start.elapsed(),
                    encoder.dims(),
                    if budget == Some(0) {
                        0
                    } else {
                        encoder.bitrate_kbps()
                    },
                    if budget == Some(0) { 0 } else { fps_limit },
                    loss.unwrap_or(0),
                    budget,
                );
                stats_window_start = Instant::now();
                if let Some(dc) = telemetry_dc.lock().ok().and_then(|g| g.clone()) {
                    // Statistics are optional. Never block capture on a congested
                    // data channel or enqueue stale reports behind user input.
                    rt.spawn(send_telemetry(dc, msg));
                }
            }

            if plan.access == crate::Access::Preview && abr.lock().unwrap().paused() {
                suspended = true;
                std::thread::sleep(Duration::from_millis(100));
                continue;
            }
            if suspended {
                // Resume with the current display, never a stale buffered preview.
                pending_first = None;
                force_idr.lock().unwrap().force();
                suspended = false;
            }
            if refresh_latest && video.busy() {
                continue;
            }
            // Polling sources provide their latest image on demand. Don't
            // copy a full DXGI/GDI surface just to discard it, or consume a
            // PipeWire sample before the writer can accept another picture.
            if video.busy() && !use_damage {
                refresh_latest = true;
                continue;
            }

            let idle = cadence.wait(tick_start);
            let should_grab = pending_first.is_some()
                || refresh_latest
                || !use_damage
                || force_idr.lock().unwrap().due(tick_start)
                || idle.is_zero()
                || source.wait_damage(idle.min(Duration::from_millis(100)));

            if should_grab {
                let capture_start = Instant::now();
                let frame = match pending_first.take() {
                    Some(f) => f,
                    None => match source.grab_for(&mut scratch, plan.access) {
                        Ok(f) => f,
                        Err(err) => {
                            let _ = signal_tx.send(OutgoingSignal::Error {
                                code: "capture_failed".into(),
                                message: Some(err.to_string()),
                            });
                            return Err(err);
                        }
                    },
                };

                let capture_time = capture_start.elapsed();
                let resized = encoder.geometry.source != (frame.width, frame.height);
                if video.busy() {
                    // Coalesce damage, not encoded frames. Native capture owns
                    // the latest surface. Release this one and pull it again
                    // even if there is no further damage before the write ends.
                    if resized {
                        bind_frame(Geometry::new((frame.width, frame.height)))?;
                    }
                    refresh_latest = true;
                    timings.coalesced();
                    previous.recycle(frame.pixels, false, &mut scratch);
                    continue;
                } else {
                    refresh_latest = false;
                    let (width, height) = if resized {
                        Geometry::new((frame.width, frame.height)).video
                    } else {
                        encoder.dims()
                    };
                    let rate = abr.lock().ok().map(|mut control| {
                        if resized {
                            control.update_dims(width, height)
                        } else {
                            control.current_kbps()
                        }
                    });
                    // Release the lock before invoking a platform encoder.
                    if let Some(target) = rate {
                        encoder.set_bitrate(if opening {
                            plan.opening_kbps(target, width, height)
                        } else {
                            target
                        });
                    }

                    let idr = force_idr.lock().unwrap().begin(Instant::now(), resized);
                    let changed = resized || previous.changed(&frame.pixels);
                    let now = Instant::now();
                    if let Some(picture) = cadence.choose(now, idr, changed) {
                        let encode_start = Instant::now();
                        let annex_b = encoder.encode_frame(&frame, picture)?;
                        let encode_time = encode_start.elapsed();
                        if resized {
                            bind_frame(encoder.geometry)?;
                        }
                        // Return the surface before handing off the access unit.
                        previous.recycle(frame.pixels, !annex_b.is_empty(), &mut scratch);
                        if annex_b.is_empty() {
                            timings.skipped();
                            // A rate controller may intentionally skip a frame. A
                            // missed keyframe must still be retried on the next tick.
                            if idr {
                                force_idr.lock().unwrap().finish(false, now);
                            }
                        } else {
                            video.submit(annex_b, now, idr)?;
                            opening = false;
                            costs = (capture_time, encode_time);
                            cadence.submitted(picture, now);
                        }
                    } else {
                        previous.recycle(frame.pixels, false, &mut scratch);
                    }
                }
            }

            // Rate-limit active capture to target FPS without adding idle polling overhead.
            let elapsed = tick_start.elapsed();
            let active_interval = Duration::from_secs_f64(1. / f64::from(fps_limit));
            if elapsed < active_interval && should_grab {
                // A secondary can run at 1 fps. Closing or switching displays
                // must not wait a whole frame interval to release the seat.
                let mut remaining = active_interval - elapsed;
                while !remaining.is_zero() && running.load(Ordering::Acquire) {
                    std::thread::sleep(remaining.min(STOP_CHECK));
                    remaining = active_interval.saturating_sub(tick_start.elapsed());
                }
            }
        }
        Ok(())
    }
}

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/unit/puppyone_stream/pipeline.rs"]
mod unit_tests;
