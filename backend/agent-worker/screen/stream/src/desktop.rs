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
mod tests {
    use crate::{input::InputMessage::*, Access::*};
    #[test]
    fn input_is_inert_until_take_control_and_releases_all_keys() {
        let mut c = super::Controller::open("synthetic", true, false);
        let key = Key { d: true, s: 42 };
        c.apply(key);
        assert!(c.pressed.is_empty());
        c.apply(TakeControl { enabled: true });
        c.apply(key);
        c.apply(Pointer {
            m: 1,
            x: 120,
            y: 90,
        });
        assert_eq!(c.pressed.len(), 1);
        assert!(c.pointer.is_some());
        c.apply(TakeControl { enabled: false });
        c.apply(key);
        assert!(c.pressed.is_empty() && c.pointer.is_none() && !c.active);
        assert!(!View.permits(TakeControl { enabled: true }));
    }
    #[test]
    fn personal_policy_is_enforced_at_receiver() {
        for mode in [Control, View] {
            assert!(!mode.permits(Resize { w: 4096, h: 2048 }));
            assert!(mode.permits(Pli));
            for event in [Pointer { m: 1, x: 12, y: 45 }, Key { d: true, s: 1 }] {
                assert_eq!(mode.permits(event), mode == Control);
            }
        }
        assert!(VirtualDesktop.permits(Resize { w: 1024, h: 768 }));
    }
}

pub fn permission(control: bool, ask: bool) -> bool {
    #[cfg(target_os = "macos")]
    return crate::apple::access(control, ask);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (control, ask);
        !displays().is_empty()
    }
}
/// Call after enumerating the active session. Screen recording and
/// accessibility are separate OS permissions on macOS. Wayland checks both
/// through the compositor at Start, after the user selects a source.
pub fn control_available() -> bool {
    #[cfg(target_os = "macos")]
    return crate::apple::access(true, false);
    #[cfg(not(target_os = "macos"))]
    true
}
pub fn displays() -> Vec<String> {
    #[cfg(target_os = "macos")]
    return crate::apple::displays();
    #[cfg(target_os = "windows")]
    {
        extern "C" {
            fn po_win32_displays(ids: *mut usize, capacity: i32) -> i32;
        }
        let mut ids = [0usize; 64];
        let n = unsafe { po_win32_displays(ids.as_mut_ptr(), ids.len() as i32) };
        return ids
            .iter()
            .take(n.max(0) as usize)
            .map(|id| format!("monitor-{id}"))
            .collect();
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
        return std::env::var("DISPLAY")
            .ok()
            .filter(|s| s.starts_with(':'))
            .into_iter()
            .collect();
    }
    #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
    Vec::new()
}
