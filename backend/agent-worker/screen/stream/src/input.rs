//! DataChannel `"input"` command decoding and X11 XTest / XRandR injection.
use serde::Deserialize;
use std::process::Command;

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(tag = "t")]
pub enum InputMessage {
    /// Pointer motion + RFB-compatible button/wheel bitmask (`bits 0..6`).
    #[serde(rename = "p")]
    Pointer { m: u8, x: u16, y: u16 },
    /// X11 keysym press/release.
    #[serde(rename = "k")]
    Key { d: bool, s: u32 },
    /// Manual desktop resolution preset change via XRandR.
    #[serde(rename = "r")]
    Resize { w: u16, h: u16 },
    /// Explicit keyframe (IDR) request from client.
    #[serde(rename = "pli")]
    Pli,
}

pub fn parse_input_message(bytes: &[u8]) -> Option<InputMessage> {
    serde_json::from_slice(bytes).ok()
}

pub struct InputInjector {
    display: String,
    #[cfg(target_os = "linux")]
    raw: *mut std::ffi::c_void,
}

#[cfg(target_os = "linux")]
unsafe impl Send for InputInjector {}

#[cfg(target_os = "linux")]
extern "C" {
    fn po_x11_input_open(display_name: *const std::ffi::c_char) -> *mut std::ffi::c_void;
    fn po_x11_pointer(
        inp: *mut std::ffi::c_void,
        mask: u8,
        x: std::ffi::c_int,
        y: std::ffi::c_int,
    );
    fn po_x11_key(inp: *mut std::ffi::c_void, keysym: u32, down: std::ffi::c_int);
    fn po_x11_input_close(inp: *mut std::ffi::c_void);
}

impl InputInjector {
    pub fn open(display: &str, noop: bool) -> Self {
        #[cfg(target_os = "linux")]
        let raw = if noop {
            std::ptr::null_mut()
        } else {
            std::ffi::CString::new(display)
                .ok()
                .map(|c| unsafe { po_x11_input_open(c.as_ptr()) })
                .unwrap_or(std::ptr::null_mut())
        };
        #[cfg(not(target_os = "linux"))]
        let _ = noop;
        Self {
            display: display.to_owned(),
            #[cfg(target_os = "linux")]
            raw,
        }
    }

    pub fn apply(&mut self, msg: InputMessage) {
        match msg {
            InputMessage::Pointer { m, x, y } => {
                #[cfg(target_os = "linux")]
                if !self.raw.is_null() {
                    unsafe { po_x11_pointer(self.raw, m, i32::from(x), i32::from(y)) };
                }
                #[cfg(not(target_os = "linux"))]
                let _ = (m, x, y);
            }
            InputMessage::Key { d, s } => {
                #[cfg(target_os = "linux")]
                if !self.raw.is_null() {
                    unsafe { po_x11_key(self.raw, s, if d { 1 } else { 0 }) };
                }
                #[cfg(not(target_os = "linux"))]
                let _ = (d, s);
            }
            InputMessage::Resize { w, h } => {
                let w = (w & !1).clamp(320, 4096);
                let h = (h & !1).clamp(240, 4096);
                let mode = format!("{w}x{h}");
                let _ = Command::new("xrandr")
                    .args(["-display", &self.display, "--fb", &mode])
                    .status();
            }
            InputMessage::Pli => {}
        }
    }
}

#[cfg(target_os = "linux")]
impl Drop for InputInjector {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { po_x11_input_close(self.raw) };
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
}
