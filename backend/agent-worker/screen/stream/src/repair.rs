//! NACK repair policy for the single outbound H.264 track. The default
//! responder writes cached packets outside the media pacing clock.
use crate::delivery::OVERHEAD;
use std::time::{Duration, Instant};
use webrtc::rtp::packet::Packet;

// At 1200 bytes per packet this bounds retained payload below 640 KiB.
// The queue carries only sequence numbers. A PLI recovers older damage.
const SLOTS: usize = 512;
pub(super) const PENDING: usize = 32;
const MAX_AGE: Duration = Duration::from_millis(700);
const RETRY: Duration = Duration::from_millis(80);
const BURST: f64 = 4.0 * 1280.0;

struct Entry {
    packet: Packet,
    sent: Instant,
    last: Option<Instant>,
    retries: u8,
}

pub(super) enum Repair {
    Send(Packet),
    Ignore,
    Refresh,
}

pub(super) struct RepairCache {
    packets: Vec<Option<Entry>>,
    requested: bool,
    credit: f64,
    replenished: Option<Instant>,
}

impl Default for RepairCache {
    fn default() -> Self {
        Self {
            packets: (0..SLOTS).map(|_| None).collect(),
            requested: false,
            credit: BURST,
            replenished: None,
        }
    }
}

impl RepairCache {
    // No packet from an obsolete reference chain can help the new IDR.
    // Keep the same credit clock, even during repeated keyframe requests.
    pub fn clear(&mut self) {
        self.packets.fill_with(|| None);
        self.requested = false;
    }

    pub fn remember(&mut self, packet: Packet, sent: Instant) {
        let slot = usize::from(packet.header.sequence_number) % SLOTS;
        self.packets[slot] = Some(Entry {
            packet,
            sent,
            last: None,
            retries: 0,
        });
    }

    /// Only a distinct packet in the current reference chain is evidence
    /// of fresh loss. The receiver may still be retrying the previous IDR.
    pub fn current(&self, requested: impl Iterator<Item = u16>) -> Vec<u16> {
        let mut current = Vec::new();
        for seq in requested.take(PENDING) {
            if self.packets[usize::from(seq) % SLOTS]
                .as_ref()
                .is_some_and(|entry| entry.packet.header.sequence_number == seq)
                && !current.contains(&seq)
            {
                current.push(seq);
            }
        }
        current
    }

    /// Repair gets at most 15% of the paced path over time. Also charge
    /// it to the normal RTP clock so it cannot inflate total throughput.
    pub fn take(&mut self, seq: u16, now: Instant, kbps: u32) -> Repair {
        let slot = &mut self.packets[usize::from(seq) % SLOTS];
        let Some(entry) = slot.as_mut() else {
            return Repair::Ignore;
        };
        if entry.packet.header.sequence_number != seq
            || entry
                .last
                .is_some_and(|at| now.saturating_duration_since(at) < RETRY)
        {
            return Repair::Ignore;
        }
        if entry.retries >= 2 || now.saturating_duration_since(entry.sent) > MAX_AGE {
            // The receiver still reports the same missing packet after the
            // repair window. Request recovery once, without waiting for PLI.
            *slot = None;
            // Several exhausted packets can belong to the same broken
            // reference chain, including while its replacement is encoding.
            if std::mem::replace(&mut self.requested, true) {
                return Repair::Ignore;
            }
            return Repair::Refresh;
        }
        if let Some(last) = self.replenished.replace(now) {
            let seconds = now.saturating_duration_since(last).as_secs_f64();
            self.credit = BURST.min(self.credit + f64::from(kbps) * 125.0 * 0.15 * seconds);
        }
        let bytes = (entry.packet.payload.len() + OVERHEAD) as f64;
        if self.credit < bytes {
            return Repair::Ignore;
        }
        self.credit -= bytes;
        entry.last = Some(now);
        entry.retries += 1;
        Repair::Send(entry.packet.clone())
    }
}

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/unit/puppyone_stream/repair.rs"]
mod unit_tests;
