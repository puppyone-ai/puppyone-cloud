//! DataChannel `"input"` command decoding and platform input injection
//! (X11 XTest / XRandR on Linux, Win32 SendInput / ChangeDisplaySettingsEx on Windows).
use serde::Deserialize;
#[cfg(target_os = "linux")]
use std::process::Command;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "t")]
pub enum InputMessage {
    #[serde(rename = "control")]
    TakeControl { enabled: bool },
    /// Pointer motion + RFB-compatible button/wheel bitmask (`bits 0..6`).
    #[serde(rename = "p")]
    Pointer { m: u8, x: u16, y: u16 },
    /// X11 keysym press/release.
    #[serde(rename = "k")]
    Key { d: bool, s: u32 },
    /// Desktop resolution change via XRandR (manual preset or fullscreen auto-fit).
    #[serde(rename = "r")]
    Resize { w: u16, h: u16 },
    /// Explicit keyframe (IDR) request from client.
    #[serde(rename = "pli")]
    Pli,
}

pub fn parse_input_message(bytes: &[u8]) -> Option<InputMessage> {
    serde_json::from_slice(bytes).ok()
}

/// Computes standard 60Hz CVT-like XRandR modeline arguments for any even `(w, h)`.
/// Allows resizing TigerVNC (`VNC-0`) to arbitrary resolutions (e.g. `1440x900`,
/// `900x1200`, or window-fitted HiDPI viewports) without needing `cvt` installed.
pub fn xrandr_modeline_args(w: u16, h: u16) -> Vec<String> {
    let w = (w & !1).clamp(320, 4096);
    let h = (h & !1).clamp(240, 4096);
    let h_sync_start = u32::from(w) + 48;
    let h_sync_end = h_sync_start + 32;
    let h_total = u32::from(w) + 160;
    let v_sync_start = u32::from(h) + 3;
    let v_sync_end = v_sync_start + 6;
    let v_total = u32::from(h) + 34;
    let dot_clock_mhz = (f64::from(h_total) * f64::from(v_total) * 60.0) / 1_000_000.0;
    vec![
        format!("po_{w}x{h}"),
        format!("{dot_clock_mhz:.2}"),
        w.to_string(),
        h_sync_start.to_string(),
        h_sync_end.to_string(),
        h_total.to_string(),
        h.to_string(),
        v_sync_start.to_string(),
        v_sync_end.to_string(),
        v_total.to_string(),
        "-hsync".into(),
        "+vsync".into(),
    ]
}

pub struct InputInjector {
    #[cfg(target_os = "macos")]
    mac: Option<(u32, u8)>,
    #[allow(dead_code)]
    display: String,
    #[cfg(any(target_os = "linux", target_os = "windows"))]
    raw: *mut std::ffi::c_void,
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
unsafe impl Send for InputInjector {}

#[cfg(target_os = "linux")]
extern "C" {
    fn po_x11_input_open(display_name: *const std::ffi::c_char) -> *mut std::ffi::c_void;
    fn po_x11_pointer(inp: *mut std::ffi::c_void, mask: u8, x: std::ffi::c_int, y: std::ffi::c_int);
    fn po_x11_key(inp: *mut std::ffi::c_void, keysym: u32, down: std::ffi::c_int);
    fn po_x11_input_close(inp: *mut std::ffi::c_void);
}

#[cfg(target_os = "windows")]
extern "C" {
    fn po_win32_input_open(display: *const std::ffi::c_char) -> *mut std::ffi::c_void;
    fn po_win32_pointer(
        inp: *mut std::ffi::c_void,
        mask: u8,
        x: std::ffi::c_int,
        y: std::ffi::c_int,
    );
    fn po_win32_key(inp: *mut std::ffi::c_void, keysym: u32, down: std::ffi::c_int);
    fn po_win32_resize(w: std::ffi::c_int, h: std::ffi::c_int);
    pub fn po_win32_get_cursor_pos(
        out_x: *mut std::ffi::c_int,
        out_y: *mut std::ffi::c_int,
    ) -> std::ffi::c_int;
    fn po_win32_input_close(inp: *mut std::ffi::c_void);
}

#[cfg(target_os = "windows")]
pub fn get_cursor_pos() -> Option<(i32, i32)> {
    let mut x: std::ffi::c_int = 0;
    let mut y: std::ffi::c_int = 0;
    if unsafe { po_win32_get_cursor_pos(&mut x, &mut y) } != 0 {
        Some((x, y))
    } else {
        None
    }
}

impl InputInjector {
    pub fn open(display: &str, noop: bool) -> Self {
        #[cfg(target_os = "linux")]
        let raw = if noop || display == "wayland" {
            std::ptr::null_mut()
        } else {
            std::ffi::CString::new(display)
                .ok()
                .map(|c| unsafe { po_x11_input_open(c.as_ptr()) })
                .unwrap_or(std::ptr::null_mut())
        };
        #[cfg(target_os = "windows")]
        let raw = if noop {
            std::ptr::null_mut()
        } else {
            std::ffi::CString::new(display)
                .ok()
                .map(|c| unsafe { po_win32_input_open(c.as_ptr()) })
                .unwrap_or_default()
        };
        #[cfg(not(any(target_os = "linux", target_os = "windows")))]
        let _ = noop;
        Self {
            #[cfg(target_os = "macos")]
            mac: if noop {
                None
            } else {
                display.parse().ok().map(|d| (d, 0))
            },
            display: display.to_owned(),
            #[cfg(any(target_os = "linux", target_os = "windows"))]
            raw,
        }
    }

    #[cfg(target_os = "linux")]
    fn resize_xrandr(&self, w: u16, h: u16) {
        let w = (w & !1).clamp(320, 4096);
        let h = (h & !1).clamp(240, 4096);
        let builtin = format!("{w}x{h}");

        // Fast path: switch `VNC-0` directly when TigerVNC already exposes this mode
        // (e.g. 1024x768, 1280x720, 1280x800, 1920x1080).
        if let Ok(status) = Command::new("xrandr")
            .args([
                "-display",
                &self.display,
                "--output",
                "VNC-0",
                "--mode",
                &builtin,
            ])
            .status()
        {
            if status.success() {
                return;
            }
        }

        // Custom mode path (e.g. 1440x900, 900x1200, or dynamic viewport fit):
        // register a 60Hz modeline, attach it to `VNC-0`, and activate it so the
        // XFCE panel & desktop resize cleanly with zero black bars.
        let modeline = xrandr_modeline_args(w, h);
        let mode_name = modeline[0].clone();
        let mut newmode_args = vec!["-display".into(), self.display.clone(), "--newmode".into()];
        newmode_args.extend(modeline);
        let _ = Command::new("xrandr").args(&newmode_args).status();
        let _ = Command::new("xrandr")
            .args(["-display", &self.display, "--addmode", "VNC-0", &mode_name])
            .status();
        if let Ok(status) = Command::new("xrandr")
            .args([
                "-display",
                &self.display,
                "--output",
                "VNC-0",
                "--mode",
                &mode_name,
            ])
            .status()
        {
            if status.success() {
                return;
            }
        }

        // Fallback for non-VNC X servers.
        let _ = Command::new("xrandr")
            .args(["-display", &self.display, "--fb", &builtin])
            .status();
    }

    pub fn apply(&mut self, msg: InputMessage) {
        #[cfg(target_os = "linux")]
        if self.display == "wayland" {
            return crate::portal::input(msg);
        }
        #[cfg(target_os = "macos")]
        if let Some((display, old)) = &mut self.mac {
            match msg {
                InputMessage::Pointer { m, x, y } => {
                    unsafe { crate::apple::po_pointer(*display, *old, m, x as i32, y as i32) };
                    *old = m;
                }
                InputMessage::Key { d, s } => unsafe { crate::apple::po_key(s, d) },
                _ => {}
            }
        }
        match msg {
            InputMessage::Pointer { m, x, y } => {
                #[cfg(target_os = "linux")]
                if !self.raw.is_null() {
                    unsafe { po_x11_pointer(self.raw, m, i32::from(x), i32::from(y)) };
                }
                #[cfg(target_os = "windows")]
                if !self.raw.is_null() {
                    unsafe { po_win32_pointer(self.raw, m, i32::from(x), i32::from(y)) };
                }
                #[cfg(not(any(target_os = "linux", target_os = "windows")))]
                let _ = (m, x, y);
            }
            InputMessage::Key { d, s } => {
                #[cfg(target_os = "linux")]
                if !self.raw.is_null() {
                    unsafe { po_x11_key(self.raw, s, if d { 1 } else { 0 }) };
                }
                #[cfg(target_os = "windows")]
                if !self.raw.is_null() {
                    unsafe { po_win32_key(self.raw, s, if d { 1 } else { 0 }) };
                }
                #[cfg(not(any(target_os = "linux", target_os = "windows")))]
                let _ = (d, s);
            }
            InputMessage::Resize { w, h } => {
                #[cfg(target_os = "linux")]
                self.resize_xrandr(w, h);
                #[cfg(target_os = "windows")]
                if !self.raw.is_null() {
                    unsafe { po_win32_resize(i32::from(w), i32::from(h)) };
                }
                #[cfg(not(any(target_os = "linux", target_os = "windows")))]
                let _ = (w, h);
            }
            InputMessage::Pli | InputMessage::TakeControl { .. } => {}
        }
    }
}

#[cfg(any(target_os = "linux", target_os = "windows"))]
impl Drop for InputInjector {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            #[cfg(target_os = "linux")]
            unsafe {
                po_x11_input_close(self.raw);
            }
            #[cfg(target_os = "windows")]
            unsafe {
                po_win32_input_close(self.raw);
            }
            self.raw = std::ptr::null_mut();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_compact_datachannel_commands() {
        assert_eq!(
            parse_input_message(br#"{"t":"p","m":1,"x":512,"y":384}"#),
            Some(InputMessage::Pointer {
                m: 1,
                x: 512,
                y: 384
            })
        );
        assert_eq!(
            parse_input_message(br#"{"t":"k","d":true,"s":65}"#),
            Some(InputMessage::Key { d: true, s: 65 })
        );
        assert_eq!(
            parse_input_message(br#"{"t":"r","w":1280,"h":800}"#),
            Some(InputMessage::Resize { w: 1280, h: 800 })
        );
        assert_eq!(
            parse_input_message(br#"{"t":"pli"}"#),
            Some(InputMessage::Pli)
        );
    }

    #[test]
    fn modeline_produces_valid_even_60hz_timing() {
        let args = xrandr_modeline_args(1441, 901);
        assert_eq!(args[0], "po_1440x900");
        assert_eq!(args[2], "1440");
        assert_eq!(args[6], "900");
        let clock: f64 = args[1].parse().unwrap();
        assert!(clock > 80.0 && clock < 120.0, "unexpected clock {clock}");
    }
}
