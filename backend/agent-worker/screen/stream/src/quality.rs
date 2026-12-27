//! Sender feedback policy shared by physical and virtual displays.
use crate::supervisor::{Limit, Report};
use std::time::{Duration, Instant};

// One new desktop sample every 50 ms at most. This limits sustained
// encoder demand, independently of the speed of a short packet train.
pub(crate) const DESKTOP_FPS: u32 = 20;
pub(crate) const DESKTOP_KBPS: u32 = 4000;

/// Set one capture and feedback budget before opening platform resources.
/// ScreenCaptureKit can resize at capture. The Windows software adapter
/// fits only oversized pictures selected for encoding. Feedback always
/// refers to the resulting video dimensions.
#[derive(Clone, Copy, Debug)]
pub(crate) struct StreamPlan {
    pub access: crate::Access,
    pub fps: u32,
    initial_kbps: u32,
    ceiling_kbps: u32,
    #[cfg(any(target_os = "macos", test))]
    pub scalable_edge: u32,
}

impl StreamPlan {
    pub fn new(access: crate::Access, fps: u32, kbps: u32) -> Self {
        use crate::Access::*;
        let (fps, initial_kbps, ceiling_kbps) = match access {
            Preview => (
                fps.clamp(5, crate::capture::PREVIEW_FPS),
                kbps.clamp(400, 500),
                600,
            ),
            View | Control => (
                fps.clamp(5, DESKTOP_FPS),
                kbps.clamp(600, DESKTOP_KBPS),
                DESKTOP_KBPS,
            ),
            VirtualDesktop => (fps.clamp(5, 60), kbps.clamp(600, 6000), 6000),
        };
        Self {
            access,
            fps,
            initial_kbps,
            ceiling_kbps,
            #[cfg(any(target_os = "macos", test))]
            scalable_edge: match access {
                Preview => crate::capture::PREVIEW_EDGE,
                View | Control if initial_kbps >= DESKTOP_KBPS => 2560,
                _ => 1920,
            },
        }
    }

    /// Bootstrap a high-density screen at its final pixel geometry. Spend
    /// less of the first second on a single intra picture. Restore the live
    /// target on the next frame without reopening the codec or remapping input.
    pub fn opening_kbps(self, rate: u32, width: u32, height: u32) -> u32 {
        if self.access.is_primary() && u64::from(width) * u64::from(height) >= 1_900_000 {
            rate.min(2200)
        } else {
            rate
        }
    }

    /// An older capture or codec backend can reject the larger surface.
    /// Retry once before announcing the track, with identical permissions.
    #[cfg(any(target_os = "macos", test))]
    pub fn fallback(self) -> Option<Self> {
        (self.scalable_edge > 1920).then_some(Self {
            scalable_edge: 1920,
            ..self
        })
    }
}

/// Resolution-aware AIMD adaptive bitrate controller driven by RTCP
/// `ReceiverReport` (`fraction_lost`) and `TransportLayerNack` bursts.
#[derive(Debug)]
pub struct BitrateController {
    access: crate::Access,
    min_kbps: u32,
    max_kbps: u32,
    // Independent of a resize. A thumbnail must never grow a primary's budget.
    ceiling_kbps: u32,
    current_kbps: u32,
    clean_reports: u32,
    last_backoff: Option<Instant>,
    last_raise: Option<Instant>,
    pub(super) delivery: crate::delivery::Delivery,
    path_kbps: Option<u32>,
    // Usable only for the very picture that included the measured train.
    probe_kbps: Option<u32>,
    allocation: Limit,
    last_loss_permille: u32,
    pending_loss: Option<u32>,
}

impl BitrateController {
    pub fn new(initial_kbps: u32, width: u32, height: u32) -> Self {
        let mut control = Self::before_first_frame(initial_kbps);
        control.update_dims(width, height);
        control
    }

    pub(crate) fn before_first_frame(initial_kbps: u32) -> Self {
        Self::for_stream(StreamPlan::new(
            crate::Access::VirtualDesktop,
            30,
            initial_kbps,
        ))
    }

    pub(crate) fn for_stream(plan: StreamPlan) -> Self {
        Self {
            access: plan.access,
            min_kbps: if plan.access == crate::Access::Preview {
                400
            } else {
                600
            },
            max_kbps: plan.ceiling_kbps,
            ceiling_kbps: plan.ceiling_kbps,
            current_kbps: plan.initial_kbps,
            clean_reports: 0,
            last_backoff: None,
            last_raise: None,
            delivery: crate::delivery::Delivery::default(),
            path_kbps: None,
            probe_kbps: None,
            allocation: Limit::UNLIMITED,
            last_loss_permille: 0,
            pending_loss: None,
        }
    }

    /// Resolution caps never override the role or observed link quality.
    pub fn ceiling_for_dims(width: u32, height: u32) -> u32 {
        let pixels = u64::from(width) * u64::from(height);
        if pixels >= 3_000_000 {
            8000
        } else if pixels >= 1_900_000 {
            6000
        } else if pixels >= 1_200_000 {
            4800
        } else if pixels >= 950_000 {
            3800
        } else {
            3200
        }
    }

    pub fn update_dims(&mut self, width: u32, height: u32) -> u32 {
        let new_max = Self::ceiling_for_dims(width, height).min(self.ceiling_kbps);
        // Resizing cannot establish available bandwidth. Only fresh clean
        // feedback can raise a target, even after switching to a larger display.
        self.max_kbps = new_max;
        self.current_kbps = self.current_kbps.min(new_max);
        self.current_kbps()
    }

    pub fn current_kbps(&self) -> u32 {
        // At very low rates the preview encoder's minimum is enforced
        // separately. Reduce capture rate and pace the bytes in that case.
        let cap = self.allocation.ceiling().saturating_mul(9) / 10;
        self.current_kbps.min(cap.max(self.min_kbps))
    }

    pub(super) fn assign(&mut self, limit: Limit) {
        self.allocation = limit;
    }

    pub(super) fn budget_kbps(&self) -> Option<u32> {
        (self.allocation != Limit::UNLIMITED).then_some(self.allocation.video_kbps)
    }

    pub(super) fn paused(&self) -> bool {
        self.allocation.video_kbps == 0
    }

    pub(super) fn report(&self, now: Instant) -> Report {
        Report {
            video_demand_kbps: self.current_kbps,
            path_kbps: self.path_kbps,
            congested: self
                .last_backoff
                .is_some_and(|t| now.saturating_duration_since(t) < Duration::from_secs(2)),
        }
    }

    pub(super) fn capture_limit(&self, fps: u32) -> u32 {
        let cap = self.allocation.ceiling();
        if cap < self.min_kbps {
            (fps * cap / self.min_kbps).max(1)
        } else {
            fps
        }
    }

    pub(super) fn on_transport_feedback(
        &mut self,
        report: &webrtc::rtcp::transport_feedbacks::transport_layer_cc::TransportLayerCc,
        now: Instant,
    ) {
        if let Some(sample) = self.delivery.observe(report, now) {
            self.on_sample(sample, now);
        }
    }

    fn on_sample(&mut self, sample: crate::delivery::Sample, now: Instant) {
        use crate::delivery::Sample;
        let observed = match sample {
            Sample::Probe(rate) => {
                self.probe_kbps = Some(rate);
                rate
            }
            Sample::Stretch(rate) => {
                self.probe_kbps = None;
                if self.path_kbps.is_some_and(|old| rate >= old) {
                    return;
                }
                rate
            }
        };
        // Limit upward corrections from a compressed run of receive
        // timestamps. Only clean receiver reports raise encoder demand.
        let observed = self
            .path_kbps
            .map_or(observed, |old| observed.min(old * 3 / 2));
        self.path_kbps = Some(observed);
        // Leave room for headers, repairs and the input channel. A packet
        // train can lower the encoder target but cannot raise it by itself.
        let safe = (observed * 85 / 100).max(self.min_kbps);
        if safe < self.current_kbps {
            if safe * 10 < self.current_kbps * 9 {
                self.clean_reports = 0;
                self.last_backoff = Some(now);
            }
            self.current_kbps = safe;
        }
    }

    pub(super) fn probe_packets(
        &mut self,
        now: Instant,
        packets: usize,
        first: bool,
        key: bool,
    ) -> usize {
        // Only a primary may sample a shared path. Charge maintenance
        // and recovery trains to its allocation, including at a low cap.
        if self.ceiling_kbps <= 600 || self.paused() {
            return 0;
        }
        if first {
            if self.current_kbps() < 1000 {
                return 0;
            }
        } else {
            let has_room = self
                .path_kbps
                .is_some_and(|rate| rate < self.max_kbps * 12 / 10);
            let backing_off = self
                .last_backoff
                .is_some_and(|t| now.saturating_duration_since(t) < Duration::from_secs(2));
            // A loss burst can end before the recovery IDR is ready.
            // A fresh observation can pace that picture more accurately.
            // Only an IDR can use the shorter recovery interval.
            if !has_room || (backing_off && !key) {
                return 0;
            }
        }
        let train = self.delivery.plan_train(now, packets, key && !first);
        if train > 0 {
            self.probe_kbps = None;
        }
        train
    }

    pub(super) fn retry_probe(&mut self, now: Instant, remaining: usize, sampled: bool) -> usize {
        if sampled && self.probe_kbps.is_some() {
            return 0;
        }
        self.probe_packets(now, remaining, false, true)
    }

    /// A short outage may have driven demand to its floor. Only speed
    /// up a recovery IDR if *its own* train already reached the viewer.
    /// Keep headroom, respect the group, and never raise encoder demand.
    pub(super) fn recovery_kbps(&self) -> u32 {
        let normal = self.pacing_kbps(false);
        let Some(probe) = self.probe_kbps else {
            return normal;
        };
        normal
            .max((probe * 8 / 10).min(self.current_kbps() * 3))
            .min(self.allocation.ceiling())
    }

    pub(super) fn pacing_kbps(&self, opening: bool) -> u32 {
        let rate = self.current_kbps();
        let regular = rate * 12 / 10;
        match (opening, self.path_kbps) {
            (true, Some(measured)) => (measured * 9 / 10).min(rate * 2),
            (true, None) => regular.min(1850),
            // Finish a desktop update promptly on a measured fast path.
            // Encoding demand stays capped. Never borrow from another
            // display or exceed twice the current target after a backoff.
            (false, Some(measured)) if self.access.is_primary() => regular
                .max(measured * 85 / 100)
                .min(measured * 96 / 100)
                .min(rate * 2),
            (false, Some(measured)) => regular.min(measured * 96 / 100),
            (false, None) => regular,
        }
        .min(self.allocation.ceiling())
    }

    pub fn last_loss_permille(&self) -> u32 {
        self.last_loss_permille
    }

    fn back_off(&mut self, target: u32, now: Instant) {
        self.current_kbps = target.max(self.min_kbps);
        self.probe_kbps = None;
        self.last_backoff = Some(now);
        // Sustained loss can leave no complete TWCC samples at all. Forget
        // the obsolete high ceiling before the next group allocation, and
        // re-open it only via new clean reports and measured packet trains.
        if let Some(path) = self.path_kbps.as_mut() {
            *path = (*path).min((self.current_kbps * 100).div_ceil(85));
        }
    }

    /// Consumes RFC 3550 `fraction_lost` (`0..=255` in units of 1/256).
    pub fn on_receiver_report(&mut self, fraction_lost: u8, now: Instant) -> u32 {
        let permille = (u32::from(fraction_lost) * 1000) / 256;
        self.last_loss_permille = permille;
        self.pending_loss = Some(self.pending_loss.unwrap_or(0).max(permille));
        if fraction_lost >= 8 {
            // >= ~3.1% packet loss -> multiplicative decrease (debounced 700ms).
            self.clean_reports = 0;
            if fraction_lost >= 128 && self.path_kbps.is_some() {
                // A recent NACK cut is too small if most packets are now
                // missing. Bound by the surviving share of the active rate.
                let delivered = self.current_kbps() * (256 - u32::from(fraction_lost)) / 256;
                self.back_off(delivered, now);
            } else if self
                .last_backoff
                .is_none_or(|t| now.saturating_duration_since(t) >= Duration::from_millis(700))
            {
                let factor = if fraction_lost >= 25 { 68 } else { 80 };
                self.back_off(self.current_kbps * factor / 100, now);
            }
        } else if fraction_lost != 0 {
            // A small loss does not justify a cut, but it interrupts recovery.
            self.clean_reports = 0;
        } else {
            self.clean_reports = (self.clean_reports + 1).min(2);
            // Receivers report at different cadences. Two clean reports are
            // necessary, but a burst of them must not undo a loss backoff.
            if self.clean_reports >= 2
                && self
                    .last_raise
                    .is_none_or(|t| now.saturating_duration_since(t) >= Duration::from_secs(1))
                && self
                    .last_backoff
                    .is_none_or(|t| now.saturating_duration_since(t) >= Duration::from_millis(1500))
            {
                self.clean_reports = 0;
                self.last_raise = Some(now);
                let mut limit = self.max_kbps;
                if let Some(path) = self.path_kbps.as_mut() {
                    // Probe a little headroom at a time, not a second full IDR.
                    if self.delivery.recent_kbps(now) >= *path / 2 {
                        *path = (*path + (*path / 40).clamp(20, 200)).min(16000);
                    }
                    limit = limit.min((*path * 85 / 100).max(self.min_kbps));
                }
                self.current_kbps = (self.current_kbps + 300).min(limit);
            }
        }
        self.current_kbps
    }

    /// Consume each window of fresh RTCP feedback once. A stale loss
    /// report must not keep halving the frame rate on an idle desktop.
    pub(crate) fn take_loss(&mut self) -> Option<u32> {
        self.pending_loss.take()
    }

    /// Reacts immediately to burst NACKs before the next RTCP ReceiverReport arrives.
    pub fn on_nack_burst(&mut self, lost_packets: usize, now: Instant) -> u32 {
        if lost_packets < 3 {
            return self.current_kbps;
        }
        self.clean_reports = 0;
        if self
            .last_backoff
            .is_none_or(|t| now.saturating_duration_since(t) >= Duration::from_millis(800))
        {
            let factor = if lost_packets >= 12 { 68 } else { 85 };
            self.back_off(self.current_kbps * factor / 100, now);
        }
        self.current_kbps
    }
}

/// Drop the capture rate before queues build up on a congested path.
/// The encoder's keyframe cadence and maximum remain negotiated separately.
pub(crate) fn next_fps(current: u32, ceiling: u32, loss_permille: u32) -> u32 {
    let ceiling = ceiling.clamp(5, 60);
    if loss_permille >= 50 {
        (current * 3 / 4).max(10).min(ceiling)
    } else if loss_permille <= 10 {
        (current + 2).min(ceiling)
    } else {
        current.min(ceiling)
    }
}

/// A timing message cannot invoke the input driver. Only return a bounded
/// sequence number on the same channel, at most once per second.
#[derive(Default)]
pub(crate) struct ProbeReplies(Option<Instant>);

impl ProbeReplies {
    pub fn reply(&mut self, payload: &[u8], now: Instant) -> Option<String> {
        #[derive(serde::Deserialize)]
        #[serde(tag = "t", deny_unknown_fields)]
        enum Request {
            #[serde(rename = "ping")]
            Ping { n: u32 },
        }
        if payload.len() > 64
            || self
                .0
                .is_some_and(|at| now.saturating_duration_since(at) < Duration::from_secs(1))
        {
            return None;
        }
        let Request::Ping { n } = serde_json::from_slice(payload).ok()?;
        self.0 = Some(now);
        Some(serde_json::json!({"t":"pong","n":n}).to_string())
    }
}

/// Measure frames actually handed off. Idle waits and data-channel writes
/// are independent of acquisition, encoding and the video transport.
#[derive(Default)]
pub(crate) struct FrameTimes {
    coalesced: u32,
    skipped: u32,
    count: u32,
    capture: Duration,
    encode: Duration,
    write: Duration,
}

impl FrameTimes {
    pub(crate) fn coalesced(&mut self) {
        self.coalesced += 1;
    }

    pub(crate) fn skipped(&mut self) {
        self.skipped += 1;
    }

    pub(crate) fn sent(&mut self, capture: Duration, encode: Duration, write: Duration) {
        self.count += 1;
        self.capture += capture;
        self.encode += encode;
        self.write += write;
    }

    pub(crate) fn report(
        &mut self,
        elapsed: Duration,
        dims: (u32, u32),
        bitrate: u32,
        fps_limit: u32,
        loss_permille: u32,
        budget_kbps: Option<u32>,
    ) -> String {
        let times = std::mem::take(self);
        let count = times.count.max(1);
        let fps = (f64::from(times.count) / elapsed.as_secs_f64().max(0.001)).round() as u32;
        serde_json::json!({
            "t": "s", "br": bitrate, "fps": fps, "loss": loss_permille,
            "w": dims.0, "h": dims.1, "fps_limit": fps_limit,
            "skipped": times.skipped, "probe": true,
            "coalesced": times.coalesced, "budget_kbps": budget_kbps,
            "capture_us": (times.capture / count).as_micros(),
            "encode_us": (times.encode / count).as_micros(),
            "write_us": (times.write / count).as_micros(),
        })
        .to_string()
    }
}

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/unit/puppyone_stream/quality.rs"]
mod unit_tests;
