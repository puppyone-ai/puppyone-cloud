//! Private, typed messages for a supervised physical display's existing
//! stdin/stdout pipes. They are deliberately outside the signaling enums.
use serde::{Deserialize, Serialize};

/// A wire budget. The unlimited sentinel restores normal single-display control.
#[derive(Clone, Copy, Debug, Eq, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Limit {
    pub video_kbps: u32,
}

impl Limit {
    pub const UNLIMITED: Self = Self {
        video_kbps: u32::MAX,
    };
    pub const MIN_PREVIEW: u32 = 120;

    pub(crate) fn ceiling(self) -> u32 {
        // Finish an in-flight access unit even when the next capture
        // is suspended. Never drop the tail of a fragmented reference.
        self.video_kbps.max(Self::MIN_PREVIEW)
    }
}

/// Report unconstrained demand, not the assigned bitrate. Otherwise the
/// group would repeatedly subtract its own allocation on every sample.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Report {
    pub video_demand_kbps: u32,
    pub path_kbps: Option<u32>,
    pub congested: bool,
}
