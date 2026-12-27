//! One recovery decision for startup, display changes and both PLI paths.
use std::time::{Duration, Instant};

const COOLDOWN: Duration = Duration::from_millis(400);

#[derive(Default)]
pub(super) struct Refresh {
    forced: bool,
    requested: bool,
    in_flight: bool,
    completed: Option<Instant>,
}

impl Refresh {
    pub fn force(&mut self) {
        self.forced = true;
    }

    /// The input channel sends a first-picture hint after 400 ms. It is
    /// redundant when the first keyframe is still being delivered. A real
    /// RTCP loss indication must survive that same interval.
    pub fn request(&mut self, startup_hint: bool, now: Instant) {
        if !startup_hint || (!self.in_flight && self.cooled(now)) {
            self.requested = true;
        }
    }

    fn cooled(&self, now: Instant) -> bool {
        self.completed
            .is_none_or(|last| now.saturating_duration_since(last) >= COOLDOWN)
    }

    pub fn due(&self, now: Instant) -> bool {
        !self.in_flight
            && (self.completed.is_none() || self.forced || self.requested && self.cooled(now))
    }

    pub fn begin(&mut self, now: Instant, resized: bool) -> bool {
        if !resized && !self.due(now) {
            return false;
        }
        self.forced = false;
        self.requested = false;
        self.in_flight = true;
        true
    }

    pub fn finish(&mut self, sent: bool, now: Instant) {
        if !sent {
            self.force();
        } else if self.in_flight {
            self.completed = Some(now);
        }
        self.in_flight = false;
    }
}

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/unit/puppyone_stream/refresh.rs"]
mod unit_tests;
