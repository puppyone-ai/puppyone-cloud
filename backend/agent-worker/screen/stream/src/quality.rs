//! Sender feedback policy shared by physical and virtual displays.
use std::time::{Duration, Instant};

/// Resolution-aware AIMD adaptive bitrate controller driven by RTCP
/// `ReceiverReport` (`fraction_lost`) and `TransportLayerNack` bursts.
#[derive(Debug)]
pub struct BitrateController {
    min_kbps: u32,
    max_kbps: u32,
    // Independent of a resize. A thumbnail must never grow a primary's budget.
    ceiling_kbps: u32,
    current_kbps: u32,
    clean_reports: u32,
    last_backoff: Option<Instant>,
    last_loss_permille: u32,
    pending_loss: Option<u32>,
}

impl BitrateController {
    pub fn new(initial_kbps: u32, width: u32, height: u32) -> Self {
        let mut control = Self::before_first_frame(initial_kbps);
        control.update_dims(width, height);
        control
    }

    pub(crate) fn for_stream(initial_kbps: u32, access: crate::Access) -> Self {
        if access == crate::Access::Preview {
            return Self {
                min_kbps: 400,
                max_kbps: 600,
                ceiling_kbps: 600,
                current_kbps: initial_kbps.clamp(400, 500),
                ..Self::before_first_frame(initial_kbps)
            };
        }
        Self::before_first_frame(initial_kbps)
    }

    pub(crate) fn before_first_frame(initial_kbps: u32) -> Self {
        let ceiling = 6000;
        let start = initial_kbps.clamp(600, ceiling);
        Self {
            min_kbps: 600,
            max_kbps: ceiling,
            ceiling_kbps: ceiling,
            current_kbps: start,
            clean_reports: 0,
            last_backoff: None,
            last_loss_permille: 0,
            pending_loss: None,
        }
    }

    /// Scales the bitrate ceiling smoothly with desktop pixel area so
    /// 1024x768 caps around 3.2 Mbps while 1920x1080 can ramp up to 6.0 Mbps.
    pub fn ceiling_for_dims(width: u32, height: u32) -> u32 {
        let pixels = u64::from(width) * u64::from(height);
        if pixels >= 1_900_000 {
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
        // Do not undo congestion control or override a low initial budget
        // when the first frame merely reveals its actual dimensions.
        if new_max > self.max_kbps && self.last_loss_permille == 0 && self.last_backoff.is_none() {
            self.current_kbps = self.current_kbps.max(new_max * 2 / 3);
        }
        self.max_kbps = new_max;
        self.current_kbps = self.current_kbps.min(new_max);
        self.current_kbps
    }

    pub fn current_kbps(&self) -> u32 {
        self.current_kbps
    }

    pub fn last_loss_permille(&self) -> u32 {
        self.last_loss_permille
    }

    /// Consumes RFC 3550 `fraction_lost` (`0..=255` in units of 1/256).
    pub fn on_receiver_report(&mut self, fraction_lost: u8, now: Instant) -> u32 {
        let permille = (u32::from(fraction_lost) * 1000) / 256;
        self.last_loss_permille = permille;
        self.pending_loss = Some(self.pending_loss.unwrap_or(0).max(permille));
        if fraction_lost >= 8 {
            // >= ~3.1% packet loss -> multiplicative decrease (debounced 700ms).
            self.clean_reports = 0;
            if self
                .last_backoff
                .is_none_or(|t| now.saturating_duration_since(t) >= Duration::from_millis(700))
            {
                let factor = if fraction_lost >= 25 { 68 } else { 80 };
                self.current_kbps = ((self.current_kbps * factor) / 100).max(self.min_kbps);
                self.last_backoff = Some(now);
            }
        } else if fraction_lost != 0 {
            // A small loss does not justify a cut, but it interrupts recovery.
            self.clean_reports = 0;
        } else {
            self.clean_reports += 1;
            if self.clean_reports >= 2 {
                self.clean_reports = 0;
                self.current_kbps = (self.current_kbps + 300).min(self.max_kbps);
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
            self.current_kbps = ((self.current_kbps * 85) / 100).max(self.min_kbps);
            self.last_backoff = Some(now);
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

/// Measure frames actually handed off. Idle waits and data-channel writes
/// are independent of acquisition, encoding and the video transport.
#[derive(Default)]
pub(crate) struct FrameTimes {
    count: u32,
    capture: Duration,
    encode: Duration,
    write: Duration,
}

impl FrameTimes {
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
    ) -> String {
        let times = std::mem::take(self);
        let count = times.count.max(1);
        let fps = (f64::from(times.count) / elapsed.as_secs_f64().max(0.001)).round() as u32;
        serde_json::json!({
            "t": "s", "br": bitrate, "fps": fps, "loss": loss_permille,
            "w": dims.0, "h": dims.1, "fps_limit": fps_limit,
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
