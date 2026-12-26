//! Sender feedback policy shared by physical and virtual displays.
use std::time::{Duration, Instant};

/// Resolution-aware AIMD adaptive bitrate controller driven by RTCP
/// `ReceiverReport` (`fraction_lost`) and `TransportLayerNack` bursts.
#[derive(Debug)]
pub struct BitrateController {
    min_kbps: u32,
    max_kbps: u32,
    current_kbps: u32,
    clean_reports: u32,
    last_backoff: Option<Instant>,
    last_loss_permille: u32,
}

impl BitrateController {
    pub fn new(initial_kbps: u32, width: u32, height: u32) -> Self {
        let ceiling = Self::ceiling_for_dims(width, height);
        let start = initial_kbps.clamp(600, ceiling);
        Self {
            min_kbps: 600,
            max_kbps: ceiling,
            current_kbps: start,
            clean_reports: 0,
            last_backoff: None,
            last_loss_permille: 0,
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
        let new_max = Self::ceiling_for_dims(width, height);
        self.max_kbps = new_max;
        // Step up immediately on higher resolution so larger displays don't look blurry.
        let target_min = (new_max * 2 / 3).max(self.min_kbps);
        if self.current_kbps < target_min && self.last_loss_permille == 0 {
            self.current_kbps = target_min;
        } else if self.current_kbps > new_max {
            self.current_kbps = new_max;
        }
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn intermittent_loss_is_not_a_clean_recovery() {
        let now = Instant::now();
        let mut c = BitrateController::new(2500, 1440, 900);
        for loss in [0, 2, 0, 1, 0] {
            assert_eq!(c.on_receiver_report(loss, now), 2500);
        }
        assert_eq!(c.on_receiver_report(0, now), 2800);
        c.on_receiver_report(128, now);
        assert_eq!(c.last_loss_permille(), 500);
    }
}
