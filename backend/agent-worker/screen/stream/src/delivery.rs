//! Byte pacing and measured arrival rate for the single outgoing video track.
//! The capture clock and the transport clock are deliberately independent.
use std::collections::VecDeque;
use std::time::{Duration, Instant};
use webrtc::rtcp::transport_feedbacks::transport_layer_cc::TransportLayerCc;

// Includes space for RTP, transport CC, SRTP, TURN, UDP and IP.
pub(super) const OVERHEAD: usize = 80;
// Only the opening packet train can borrow this much. At 1200-byte MTU
// this is at most 20 KiB, not a fresh allowance on every keyframe.
const TRAIN: u16 = 16;
const HISTORY: usize = 512;

// A timer tick can span several packet intervals. Preserve enough late
// credit to finish a tick and a small delta picture without accumulating
// an unbounded burst at high rates or across a screen idle period.
const PACING_WINDOW: Duration = Duration::from_millis(24);
const MAX_BURST: usize = 20 * 1024;

// A low-rate source may only produce four packets per moving picture.
fn minimum_train(first_sequence: u64) -> usize {
    if first_sequence == 0 {
        6
    } else {
        4
    }
}

#[derive(Default)]
pub(super) struct Pacer {
    next: Option<Instant>,
}

impl Pacer {
    /// Schedule from a monotonic clock. A scheduler wakeup that was late
    /// can never release an idle second's worth of credit in one burst.
    pub fn schedule(&mut self, now: Instant, bytes: usize, kbps: u32) -> Instant {
        let wire_time = |n: usize| Duration::from_secs_f64(n as f64 / (f64::from(kbps) * 125.0));
        let cost = wire_time(bytes);
        let credit = PACING_WINDOW.min(wire_time(MAX_BURST.saturating_sub(bytes)));
        let next = self.next.unwrap_or(now);
        let late = now.saturating_duration_since(next);
        let due = if late >= Duration::from_millis(250) {
            now
        } else if late > credit {
            now - credit
        } else {
            next
        };
        self.next = Some(due + cost);
        due
    }
}

#[derive(Debug)]
struct Packet {
    at: Instant,
    bytes: usize,
}

/// A paced burst that stretches in transit can prove congestion, but
/// only a deliberate train can provide evidence for a higher ceiling.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(super) enum Sample {
    Probe(u32),
    Stretch(u32),
}

#[derive(Debug, Default)]
pub(super) struct Delivery {
    history: VecDeque<Packet>,
    next: u64,
    train: Option<(Instant, std::ops::Range<u64>)>,
    observed: u64,
}

impl Delivery {
    /// One transport sequence space per isolated PeerConnection. Keep sizes
    /// and timestamps, never a copy of the payload.
    pub fn record(&mut self, now: Instant, bytes: usize) -> u16 {
        let seq = self.next as u16;
        self.next += 1;
        if self.history.len() == HISTORY {
            self.history.pop_front();
        }
        self.history.push_back(Packet { at: now, bytes });
        seq
    }

    /// An idle screen cannot probe for extra capacity. Use a short
    /// rolling window so a past keyframe cannot keep proving demand.
    pub fn recent_kbps(&self, now: Instant) -> u32 {
        let bytes: usize = self
            .history
            .iter()
            .rev()
            .take_while(|p| now.saturating_duration_since(p.at) <= Duration::from_millis(500))
            .map(|p| p.bytes)
            .sum();
        (bytes * 8 / 500) as u32
    }

    /// Sample an existing large access unit. Never add traffic to an
    /// idle desktop. Subsequent trains are half size, spaced apart and
    /// charged against the regular pacing clock.
    pub fn plan_train(&mut self, now: Instant, packets: usize, recovery: bool) -> usize {
        let interval = Duration::from_secs(if recovery { 1 } else { 3 });
        if packets < minimum_train(self.next)
            || self
                .train
                .as_ref()
                .is_some_and(|(at, _)| now.saturating_duration_since(*at) < interval)
        {
            return 0;
        }
        let length = packets.min(usize::from(if self.next == 0 { TRAIN } else { TRAIN / 2 }));
        self.train = Some((now, self.next..self.next + length as u64));
        length
    }

    /// A complete report gives a receive interval *between* packets. The
    /// first delta is relative to RTCP reference time, not to the last send.
    /// Ignore duplicate, partial, reordered and stale ranges. RR/NACK still
    /// handle loss and receivers which don't negotiate transport-cc.
    pub fn observe(&mut self, report: &TransportLayerCc, now: Instant) -> Option<Sample> {
        let count = usize::from(report.packet_status_count);
        let distance = usize::from((self.next as u16).wrapping_sub(report.base_sequence_number));
        let base = self.next.checked_sub(distance as u64)?;
        if count < 4
            || count > distance
            || count != report.recv_deltas.len()
            || base < self.observed
        {
            return None;
        }
        let start = self.history.len().checked_sub(distance)?;
        let end = base + count as u64;
        // A feedback report can straddle several frames. Time only the
        // contiguous part of our own train, even across a u16 wrap.
        let sample = self.train.as_ref().and_then(|(_, train)| {
            let lo = train.start.max(base);
            let hi = train.end.min(end);
            (hi >= lo + minimum_train(train.start) as u64)
                .then(|| (lo - base) as usize..(hi - base) as usize)
        });
        let probing = sample.is_some();
        let range = sample.unwrap_or(0..count);
        let first = &self.history[start + range.start];
        let last = &self.history[start + range.end - 1];
        if now.saturating_duration_since(last.at) > Duration::from_secs(2) {
            return None;
        }
        let interval = range.start + 1..range.end;
        let mut arrival_us = 0u64;
        let mut longest = 0;
        for delta in &report.recv_deltas[interval.clone()] {
            let gap = u64::try_from(delta.delta).ok()?;
            longest = longest.max(gap);
            arrival_us = arrival_us.checked_add(gap)?;
        }
        self.observed = end;
        let send_us = last.at.saturating_duration_since(first.at).as_micros() as u64;
        // Sparse feedback cannot establish more capacity. A very slow
        // path can fit only four full packets in one reporting window:
        // accept those only on pronounced, distributed queue growth.
        let stretched = if range.len() < 10 {
            arrival_us >= 30_000 && arrival_us > send_us * 2
        } else {
            arrival_us > send_us + (send_us / 5).max(7000)
        };
        if !probing && !stretched {
            return None;
        }
        // Ignore a lone scheduling stall or an idle interval between pictures.
        // A bottleneck spreads the receive time across successive packets.
        let dominance = if range.len() < 6 { 2 } else { 3 };
        if longest > (arrival_us / dominance).max(5000) {
            return None;
        }
        let bytes: usize = self
            .history
            .range(start + interval.start..start + interval.end)
            .map(|p| p.bytes)
            .sum();
        let us = arrival_us.max(send_us).max(1);
        let rate = (bytes as u64 * 8000 / us).clamp(400, 16000) as u32;
        Some(if probing {
            Sample::Probe(rate)
        } else {
            Sample::Stretch(rate)
        })
    }
}

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/unit/puppyone_stream/delivery.rs"]
mod unit_tests;

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/integration/puppyone_stream/delivery.rs"]
mod integration_tests;
