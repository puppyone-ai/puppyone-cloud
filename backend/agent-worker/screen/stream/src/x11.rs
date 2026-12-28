//! One X server can have several roots and each root several RandR monitors.
//! Only the local monitor key is sent to a personal Client. The virtual
//! desktop CLI still supplies an X display and owns its entire root.
use std::ffi::{c_char, CString};

#[derive(Default, Clone, Copy, Eq, PartialEq, Debug)]
#[repr(C)]
pub(crate) struct Target {
    screen: i32,
    monitor: u32,
}

pub(crate) struct Source {
    pub name: CString,
    pub target: Target,
}

impl Target {
    fn id(self) -> String {
        format!("x11-{}-{}", self.screen, self.monitor)
    }

    fn parse(id: &str) -> Option<Self> {
        let (screen, monitor) = id.strip_prefix("x11-")?.split_once('-')?;
        let target = Self {
            screen: screen.parse().ok()?,
            monitor: monitor.parse().ok()?,
        };
        (target.screen >= 0 && target.id() == id).then_some(target)
    }
}

fn local_name() -> Option<CString> {
    let display = std::env::var("DISPLAY").ok()?;
    if !display.starts_with(':') {
        return None;
    }
    CString::new(display).ok()
}

impl Source {
    pub fn resolve(display: &str) -> Option<Self> {
        if display.starts_with("x11-") {
            return Some(Self {
                name: local_name()?,
                target: Target::parse(display)?,
            });
        }
        // Standalone virtual desktops do not enumerate or select monitors.
        Some(Self {
            name: CString::new(display).ok()?,
            target: Target {
                screen: -1,
                monitor: 0,
            },
        })
    }
}

extern "C" {
    fn po_x11_control_available(name: *const c_char) -> i32;
    fn po_x11_displays(name: *const c_char, entries: *mut Target, capacity: i32) -> i32;
}

pub(crate) fn control_available() -> bool {
    local_name().is_some_and(|name| unsafe { po_x11_control_available(name.as_ptr()) != 0 })
}

pub(crate) fn displays() -> Vec<String> {
    let Some(name) = local_name() else {
        return Vec::new();
    };
    let mut entries = [Target::default(); 64];
    let count =
        unsafe { po_x11_displays(name.as_ptr(), entries.as_mut_ptr(), entries.len() as i32) };
    entries
        .iter()
        .take(count.max(0) as usize)
        .map(|entry| entry.id())
        .collect()
}

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/unit/puppyone_stream/x11.rs"]
mod unit_tests;

#[cfg(all(test, feature = "x11-probes"))]
#[path = "../../../../../tests/regression/screen/integration/puppyone_stream/x11.rs"]
mod integration_tests;
