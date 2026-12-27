//! Lifetime of the input devices is shorter than the desktop being controlled.
use crate::input::{InputInjector, InputMessage};
use std::collections::HashSet;
pub struct Controller {
    active: bool,
    virtual_desktop: bool,
    driver: InputInjector,
    pressed: HashSet<u32>,
    pointer: Option<(u16, u16)>,
}
impl Controller {
    pub fn open(display: &str, noop: bool, virtual_desktop: bool) -> Self {
        Self {
            active: virtual_desktop,
            virtual_desktop,
            driver: InputInjector::open(display, noop),
            pressed: HashSet::new(),
            pointer: None,
        }
    }
    /// A physical display change invalidates a takeover. Release dragged
    /// buttons in the old coordinate space before accepting new positions.
    pub(crate) fn bind_frame(&mut self, geometry: crate::geometry::Geometry) {
        if self.driver.frame.is_some_and(|old| old != geometry) {
            let keep_active = self.virtual_desktop && self.active;
            self.release();
            self.active = keep_active;
        }
        self.driver.frame = Some(geometry);
    }

    pub fn apply(&mut self, mut event: InputMessage) {
        if let InputMessage::TakeControl { enabled } = event {
            if !enabled {
                self.release();
            }
            self.active = enabled;
            return;
        }
        if !self.active || self.driver.frame.is_none() {
            return;
        }
        match event {
            InputMessage::Key { d: true, s } => {
                if self.pressed.len() >= 128 {
                    return;
                }
                self.pressed.insert(s);
            }
            InputMessage::Key { d: false, s } => {
                self.pressed.remove(&s);
            }
            InputMessage::Pointer { m, x, y } => {
                let Some((x, y)) = self
                    .driver
                    .frame
                    .and_then(|geometry| geometry.pointer(x, y))
                else {
                    // An out-of-bounds button up must not leave a drag held.
                    if m & 7 == 0 {
                        self.release_pointer();
                    }
                    return;
                };
                // Store native coordinates so an out-of-bounds button-up
                // or a disconnect releases at the same point as the press.
                self.pointer = (m & 7 != 0).then_some((x, y));
                event = InputMessage::Pointer { m, x, y };
            }
            _ => {}
        }
        self.driver.apply(event);
    }
}
impl Drop for Controller {
    fn drop(&mut self) {
        self.release();
    }
}
impl Controller {
    pub fn release(&mut self) {
        self.active = false;
        for s in self.pressed.drain() {
            self.driver.apply(InputMessage::Key { d: false, s });
        }
        self.release_pointer();
    }
    fn release_pointer(&mut self) {
        if let Some((x, y)) = self.pointer.take() {
            self.driver.apply(InputMessage::Pointer { m: 0, x, y });
        }
    }
}

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/unit/puppyone_stream/desktop.rs"]
mod unit_tests;

pub fn permission(control: bool, ask: bool) -> bool {
    #[cfg(target_os = "macos")]
    return crate::apple::access(control, ask);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = ask;
        !displays().is_empty() && (!control || control_available())
    }
}
/// Call after enumerating the active session. Screen recording and
/// accessibility are separate OS permissions on macOS. Wayland checks both
/// through the compositor at Start, after the user selects a source.
pub fn control_available() -> bool {
    #[cfg(target_os = "macos")]
    return crate::apple::access(true, false);
    #[cfg(target_os = "linux")]
    {
        crate::portal::wayland() || crate::x11::control_available()
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux")))]
    true
}
pub fn displays() -> Vec<String> {
    #[cfg(target_os = "macos")]
    {
        crate::apple::displays()
    }
    #[cfg(target_os = "windows")]
    {
        extern "C" {
            fn po_win32_displays(ids: *mut usize, capacity: i32) -> i32;
        }
        let mut ids = [0usize; 64];
        let n = unsafe { po_win32_displays(ids.as_mut_ptr(), ids.len() as i32) };
        ids.iter()
            .take(n.max(0) as usize)
            .map(|id| format!("monitor-{id}"))
            .collect()
    }
    #[cfg(target_os = "linux")]
    {
        if !crate::portal::unlocked() {
            return Vec::new();
        }
        if crate::portal::wayland() {
            return if crate::portal::available() {
                vec!["wayland".into()]
            } else {
                Vec::new()
            };
        }
        crate::x11::displays()
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    Vec::new()
}
