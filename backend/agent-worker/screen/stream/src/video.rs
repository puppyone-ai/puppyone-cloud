//! H.264 RTP clock for a screen with variable capture intervals.
use anyhow::{anyhow, Result};
use bytes::Bytes;
use std::sync::Arc;
use std::time::{Duration, Instant};
use webrtc::{
    rtp::{
        packet::Packet,
        packetizer::{new_packetizer, Packetizer},
        sequence::new_random_sequencer,
    },
    track::track_local::{track_local_static_rtp::TrackLocalStaticRTP, TrackLocalWriter},
};

pub(crate) const VIDEO_HZ: u32 = 90_000;
const MTU: usize = 1200;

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
}

impl VideoSender {
    pub(crate) fn new(track: Arc<TrackLocalStaticRTP>) -> Result<Self> {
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
        })
    }

    fn packetize(&mut self, frame: Vec<u8>, captured: Instant) -> Result<Vec<Packet>> {
        self.packetizer.skip_samples(self.clock.advance(captured));
        Ok(self.packetizer.packetize(&Bytes::from(frame), 0)?)
    }

    pub(crate) async fn send(&mut self, frame: Vec<u8>, captured: Instant) -> Result<bool> {
        // One track per peer, no unbounded frame queue. Paused bindings must
        // not consume packet sequence numbers or claim delivery to the source.
        tokio::time::timeout(Duration::from_secs(3), async {
            if self.track.all_binding_paused().await {
                return Ok(false);
            }
            let packets = self.packetize(frame, captured)?;
            if packets.is_empty() {
                return Ok(false);
            }
            for packet in packets {
                self.track.write_rtp(&packet).await?;
            }
            Ok(true)
        })
        .await
        .map_err(|_| anyhow!("video track stalled"))?
    }
}

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/unit/puppyone_stream/video.rs"]
mod unit_tests;

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/integration/puppyone_stream/video.rs"]
mod integration_tests;
