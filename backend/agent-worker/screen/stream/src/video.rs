//! H.264 RTP clock for a screen with variable capture intervals.
use crate::delivery::{Pacer, OVERHEAD};
use crate::quality::BitrateController;
use crate::refresh::Refresh;
use crate::repair::{Repair, RepairCache};
use anyhow::{anyhow, Result};
use bytes::Bytes;
use std::sync::mpsc::{sync_channel, Receiver, RecvTimeoutError, SyncSender};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use webrtc::{
    rtp::{
        extension::{transport_cc_extension::TransportCcExtension, HeaderExtension},
        packet::Packet,
        packetizer::{new_packetizer, Packetizer},
        sequence::new_random_sequencer,
    },
    track::track_local::track_local_static_rtp::TrackLocalStaticRTP,
};

pub(crate) const VIDEO_HZ: u32 = 90_000;
const MTU: usize = 1200;
// A paced picture can make steady progress for several seconds on a
// constrained path. Bound transport stalls separately from picture age.
const WRITE_TIMEOUT: Duration = Duration::from_secs(1);
const MAX_PICTURE_TIME: Duration = Duration::from_secs(12);
// Match the native H.264 depacketizer. Reject before allocating the RTP fragments.
const MAX_UNIT: usize = 16 * 1024 * 1024;

/// Sample durations in TrackLocalStaticSample advance the *following* frame.
/// A desktop can stay idle indefinitely, so only the current capture time is
/// known. Advance the standard packetizer before each access unit. It retains
/// its own random start, sequence, H.264 fragmentation and marker handling.
#[derive(Default)]
struct VideoClock {
    origin: Option<Instant>,
    ticks: u32,
}

impl VideoClock {
    fn advance(&mut self, now: Instant) -> u32 {
        let elapsed = now.saturating_duration_since(*self.origin.get_or_insert(now));
        let ticks = (elapsed.as_nanos() * u128::from(VIDEO_HZ) / 1_000_000_000) as u32;
        let delta = ticks.wrapping_sub(self.ticks);
        self.ticks = ticks;
        delta
    }
}

pub(crate) struct VideoSender {
    track: Arc<TrackLocalStaticRTP>,
    packetizer: Box<dyn Packetizer + Send + Sync>,
    clock: VideoClock,
    pacer: Pacer,
    repairs: RepairCache,
    refresh: Arc<Mutex<Refresh>>,
}

impl VideoSender {
    pub(crate) fn new(
        track: Arc<TrackLocalStaticRTP>,
        refresh: Arc<Mutex<Refresh>>,
    ) -> Result<Self> {
        // Payload type and SSRC are filled in per binding by the track.
        let packetizer = new_packetizer(
            MTU,
            0,
            0,
            track.codec().payloader_for_codec()?,
            Box::new(new_random_sequencer()),
            VIDEO_HZ,
        );
        Ok(Self {
            track,
            packetizer: Box::new(packetizer),
            clock: VideoClock::default(),
            pacer: Pacer::default(),
            repairs: RepairCache::default(),
            refresh,
        })
    }

    fn packetize(&mut self, frame: Vec<u8>, captured: Instant) -> Result<Vec<Packet>> {
        anyhow::ensure!(frame.len() <= MAX_UNIT, "oversize H.264 access unit");
        self.packetizer.skip_samples(self.clock.advance(captured));
        Ok(self.packetizer.packetize(&Bytes::from(frame), 0)?)
    }

    async fn write(
        &mut self,
        packet: &Packet,
        control: &Mutex<BitrateController>,
        kbps: u32,
        train: bool,
        opening: bool,
    ) -> Result<()> {
        let bytes = packet.payload.len() + OVERHEAD;
        let now = Instant::now();
        if !train || !opening {
            let due = self.pacer.schedule(now, bytes, kbps);
            if !train && due > now {
                tokio::time::sleep_until(due.into()).await;
            }
        }
        let transport_sequence = control
            .lock()
            .map_err(|_| anyhow!("feedback unavailable"))?
            .delivery
            .record(Instant::now(), bytes);
        // TrackLocal adds the extension only when negotiated. Every wire
        // transmission, including repair of the same RTP sequence, is timed.
        let cc = HeaderExtension::TransportCc(TransportCcExtension { transport_sequence });
        let extensions = [cc];
        tokio::time::timeout(
            WRITE_TIMEOUT,
            self.track.write_rtp_with_extensions(packet, &extensions),
        )
        .await
        .map_err(|_| anyhow!("video track stalled"))??;
        Ok(())
    }

    async fn repair(
        &mut self,
        first: u16,
        nacks: &mut mpsc::Receiver<u16>,
        control: &Mutex<BitrateController>,
    ) -> Result<()> {
        let batch = self
            .repairs
            .current(std::iter::once(first).chain(std::iter::from_fn(|| nacks.try_recv().ok())));
        if batch.is_empty() {
            return Ok(());
        }
        let now = Instant::now();
        let kbps = {
            let mut rate = control
                .lock()
                .map_err(|_| anyhow!("feedback unavailable"))?;
            if rate.paused() {
                return Ok(());
            }
            rate.on_nack_burst(batch.len(), now);
            rate.pacing_kbps(false)
        };
        for seq in batch {
            match self.repairs.take(seq, now, kbps) {
                Repair::Send(packet) => self.write(&packet, control, kbps, false, false).await?,
                Repair::Refresh => self.refresh.lock().unwrap().request(false, now),
                Repair::Ignore => {}
            }
        }
        Ok(())
    }

    async fn send(
        &mut self,
        frame: Vec<u8>,
        captured: Instant,
        key: bool,
        control: &Mutex<BitrateController>,
        nacks: &mut mpsc::Receiver<u16>,
    ) -> Result<bool> {
        if self.track.all_binding_paused().await {
            return Ok(false);
        }
        let first = self.clock.origin.is_none();
        let packets = self.packetize(frame, captured)?;
        if packets.is_empty() {
            return Ok(false);
        }
        let count = packets.len();
        let mut train_end = control
            .lock()
            .map_err(|_| anyhow!("feedback unavailable"))?
            .probe_packets(Instant::now(), count, first, key);
        for (index, packet) in packets.into_iter().enumerate() {
            // A recovery IDR can occupy the link for seconds. If its first
            // report was lost, allow a later group of existing packets to
            // measure the path, under the same spacing and wire limits.
            if key && !first && index > 0 && index % 32 == 0 && count - index >= 8 {
                let mut rate = control
                    .lock()
                    .map_err(|_| anyhow!("feedback unavailable"))?;
                let length = rate.retry_probe(Instant::now(), count - index, train_end > 0);
                if length > 0 {
                    train_end = index + length;
                }
            }
            // Interleave repairs even during a large keyframe. Preserve the
            // short measurement train and never wait for a NACK to arrive.
            if index >= train_end {
                if let Ok(seq) = nacks.try_recv() {
                    self.repair(seq, nacks, control).await?;
                }
            }
            let kbps = {
                let rate = control
                    .lock()
                    .map_err(|_| anyhow!("feedback unavailable"))?;
                if !first && key && train_end > 0 {
                    rate.recovery_kbps()
                } else {
                    rate.pacing_kbps(first)
                }
            };
            self.write(&packet, control, kbps, index < train_end, first)
                .await?;
            self.repairs.remember(packet, Instant::now());
        }
        Ok(true)
    }
}

struct Frame {
    bytes: Vec<u8>,
    captured: Instant,
    key: bool,
    complete: SyncSender<(bool, Duration)>,
}

/// A single access unit can be in flight. The producer only encodes when
/// the previous unit is complete, so there is no queue of stale references.
pub(super) struct Output {
    tx: mpsc::Sender<Frame>,
    pending: Option<Receiver<(bool, Duration)>>,
}

impl Output {
    pub fn start(
        track: Arc<TrackLocalStaticRTP>,
        control: Arc<Mutex<BitrateController>>,
        mut nacks: mpsc::Receiver<u16>,
        refresh: Arc<Mutex<Refresh>>,
    ) -> Result<(Self, impl std::future::Future<Output = Result<()>>)> {
        let mut sender = VideoSender::new(track, refresh)?;
        let (tx, mut rx) = mpsc::channel::<Frame>(1);
        let writer = async move {
            let mut expired = false;
            loop {
                let frame = tokio::select! {
                    biased;
                    frame = rx.recv() => match frame {
                        Some(frame) => frame,
                        None => break,
                    },
                    Some(seq) = nacks.recv() => {
                        sender.repair(seq, &mut nacks, &control).await?;
                        continue;
                    }
                };
                if frame.key {
                    sender.repairs.clear();
                }
                let start = Instant::now();
                let result = tokio::time::timeout(
                    MAX_PICTURE_TIME,
                    sender.send(frame.bytes, frame.captured, frame.key, &control, &mut nacks),
                )
                .await;
                let sent = match result {
                    Ok(result) => {
                        expired = false;
                        result?
                    }
                    Err(_) if !expired => {
                        // Abandon the entire reference chain. A negative
                        // completion forces the next encode to be an IDR.
                        // Old NACKs must not compete with its packets.
                        sender.repairs.clear();
                        expired = true;
                        false
                    }
                    Err(_) => return Err(anyhow!("video recovery picture expired")),
                };
                let _ = frame.complete.try_send((sent, start.elapsed()));
            }
            Ok(())
        };
        Ok((Self { tx, pending: None }, writer))
    }

    pub fn busy(&self) -> bool {
        self.pending.is_some()
    }

    /// Once damage is pending, wake immediately on completion instead of
    /// losing another capture interval. The transport task never blocks.
    pub fn poll(&mut self, wait: Duration) -> Result<Option<(bool, Duration)>> {
        let Some(pending) = self.pending.as_ref() else {
            return Ok(None);
        };
        match pending.recv_timeout(wait) {
            Ok(result) => {
                self.pending = None;
                Ok(Some(result))
            }
            Err(RecvTimeoutError::Timeout) => Ok(None),
            Err(RecvTimeoutError::Disconnected) => Err(anyhow!("video writer closed")),
        }
    }

    pub fn submit(&mut self, bytes: Vec<u8>, captured: Instant, key: bool) -> Result<()> {
        anyhow::ensure!(!self.busy(), "video writer still in flight");
        let (complete, pending) = sync_channel(1);
        self.tx
            .try_send(Frame {
                bytes,
                captured,
                key,
                complete,
            })
            .map_err(|_| anyhow!("video writer unavailable"))?;
        self.pending = Some(pending);
        Ok(())
    }
}

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/unit/puppyone_stream/video.rs"]
mod unit_tests;

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/integration/puppyone_stream/video.rs"]
mod integration_tests;
