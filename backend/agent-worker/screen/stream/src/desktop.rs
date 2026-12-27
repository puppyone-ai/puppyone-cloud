//! Lifetime of the input devices is shorter than the desktop being controlled.
use crate::input::{InputInjector, InputMessage};
use std::collections::HashSet;
pub struct Controller {
    active: bool,
    driver: InputInjector,
    pressed: HashSet<u32>,
    pointer: Option<(u16, u16)>,
}
impl Controller {
    pub fn open(display: &str, noop: bool, active: bool) -> Self {
        Self {
            active,
            driver: InputInjector::open(display, noop),
            pressed: HashSet::new(),
            pointer: None,
        }
    }
    pub fn apply(&mut self, event: InputMessage) {
        if let InputMessage::TakeControl { enabled } = event {
            if !enabled {
                self.release();
            }
            self.active = enabled;
            return;
        }
        if !self.active {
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
            InputMessage::Pointer { m, x, y } => self.pointer = (m & 7 != 0).then_some((x, y)),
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
