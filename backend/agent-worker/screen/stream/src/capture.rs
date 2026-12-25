//! Display framebuffer capture with event-driven X11 XDamage + XShm on Linux
//! and synthetic pattern fallback for cross-platform tests.
#[cfg(not(target_os = "macos"))]
use anyhow::anyhow;
use anyhow::Result;
use std::time::Duration;

pub struct CapturedFrame {
    pub width: u32,
    pub height: u32,
    pub(crate) pixels: Pixels,
}

pub(crate) enum Pixels {
    Bgra(Vec<u8>),
    #[cfg(target_os = "macos")]
    Screen(crate::apple::ScreenFrame),
}

impl CapturedFrame {
    pub(crate) fn bgra(width: u32, height: u32, buf: &mut Vec<u8>) -> Self {
        buf.truncate(width as usize * height as usize * 4);
        Self {
            width,
            height,
            pixels: Pixels::Bgra(std::mem::take(buf)),
        }
    }
}

/// Compare against the last frame actually sent. Sampling pixels misses small
/// cursor moves, text carets and single-character edits on an idle desktop.
#[derive(Default)]
pub(crate) struct SentFrame {
    bgra: Vec<u8>,
    #[cfg(target_os = "macos")]
    sequence: u64,
}

impl SentFrame {
    pub fn changed(&self, pixels: &Pixels) -> bool {
        match pixels {
            Pixels::Bgra(buf) => self.bgra != *buf,
            #[cfg(target_os = "macos")]
            Pixels::Screen(frame) => self.sequence != frame.sequence,
        }
    }

    /// Alternate two reusable CPU buffers. Never pin a ScreenCaptureKit
    /// surface while waiting for the network or the next screen update.
    pub fn recycle(&mut self, pixels: Pixels, sent: bool, scratch: &mut Vec<u8>) {
        match pixels {
            Pixels::Bgra(mut buf) => {
                if sent {
                    std::mem::swap(&mut self.bgra, &mut buf);
                }
                *scratch = buf;
            }
            #[cfg(target_os = "macos")]
            Pixels::Screen(frame) if sent => self.sequence = frame.sequence,
            #[cfg(target_os = "macos")]
            Pixels::Screen(_) => {}
        }
    }
}

pub enum FrameSource {
    #[cfg(target_os = "macos")]
    Mac(crate::apple::Capture),
    #[cfg(target_os = "linux")]
    X11(LinuxX11Capture),
    #[cfg(target_os = "linux")]
    Wayland(crate::portal::Portal),
    #[cfg(target_os = "windows")]
    Windows(WindowsCapture),
    TestPattern {
        width: u32,
        height: u32,
        tick: u32,
    },
}

impl FrameSource {
    pub fn open(display: &str, test_pattern: bool) -> Result<Self> {
        if test_pattern {
            return Ok(Self::TestPattern {
                width: 1024,
                height: 768,
                tick: 0,
            });
        }
        #[cfg(target_os = "linux")]
        {
            Ok(Self::X11(LinuxX11Capture::open(display)?))
        }
        #[cfg(target_os = "windows")]
        {
            Ok(Self::Windows(WindowsCapture::open(display)?))
        }
        #[cfg(target_os = "macos")]
        {
            Ok(Self::Mac(crate::apple::Capture::open(display)?))
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
        {
            let _ = display;
            Err(anyhow!(
                "native screen capture is only supported on Linux and Windows; pass --test-pattern on this platform"
            ))
        }
    }

    #[allow(dead_code)]
    pub fn backend_name(&self) -> &'static str {
        match self {
            #[cfg(target_os = "macos")]
            Self::Mac(_) => "ScreenCaptureKit",
            #[cfg(target_os = "linux")]
            Self::X11(_) => "x11",
            #[cfg(target_os = "linux")]
            Self::Wayland(_) => "pipewire",
            #[cfg(target_os = "windows")]
            Self::Windows(cap) => cap.backend_name(),
            Self::TestPattern { .. } => "test_pattern",
        }
    }

    /// True when event-driven XDamage notifications are active (sub-ms wake, ~0% idle CPU).
    pub fn has_damage_ext(&self) -> bool {
        match self {
            #[cfg(target_os = "macos")]
            Self::Mac(_) => true,
            #[cfg(target_os = "linux")]
            Self::X11(cap) => cap.has_damage_ext(),
            #[cfg(target_os = "linux")]
            Self::Wayland(_) => false,
            #[cfg(target_os = "windows")]
            Self::Windows(cap) => cap.has_damage_ext(),
            Self::TestPattern { .. } => false,
        }
    }

    /// Blocks up to `timeout` waiting for any pixel mutation or resize.
    /// Returns `true` if damage/resize occurred (or on non-damage fallback).
    pub fn wait_damage(&mut self, timeout: Duration) -> bool {
        match self {
            #[cfg(target_os = "macos")]
            Self::Mac(cap) => cap.wait_damage(timeout),
            #[cfg(target_os = "linux")]
            Self::X11(cap) => cap.wait_damage(timeout),
            #[cfg(target_os = "linux")]
            Self::Wayland(_) => true,
            #[cfg(target_os = "windows")]
            Self::Windows(cap) => cap.wait_damage(timeout),
            Self::TestPattern { .. } => {
                if !timeout.is_zero() {
                    std::thread::sleep(timeout);
                }
                true
            }
        }
    }

    pub fn grab(&mut self, buf: &mut Vec<u8>) -> Result<CapturedFrame> {
        match self {
            #[cfg(target_os = "macos")]
            Self::Mac(cap) => cap.grab(),
            #[cfg(target_os = "linux")]
            Self::X11(cap) => cap.grab(buf),
            #[cfg(target_os = "linux")]
            Self::Wayland(cap) => cap.grab(buf),
            #[cfg(target_os = "windows")]
            Self::Windows(cap) => cap.grab(buf),
            Self::TestPattern {
                width,
                height,
                tick,
            } => {
                let w = *width;
                let h = *height;
                let len = (w as usize) * (h as usize) * 4;
                buf.resize(len, 0);
                let phase = (*tick % 256) as u8;
                *tick = tick.wrapping_add(1);
                for y in 0..h {
                    let row = &mut buf
                        [(y as usize) * (w as usize) * 4..(y as usize + 1) * (w as usize) * 4];
                    for x in 0..w {
                        let o = (x as usize) * 4;
                        row[o] = ((x as u8).wrapping_add(phase)) ^ 0x18;
                        row[o + 1] = ((y as u8).wrapping_add(phase)) ^ 0x20;
                        row[o + 2] = 0x24;
                        row[o + 3] = 0xff;
                    }
                }
                Ok(CapturedFrame::bgra(w, h, buf))
            }
        }
    }
}

#[cfg(target_os = "linux")]
pub struct LinuxX11Capture {
    raw: *mut std::ffi::c_void,
}

#[cfg(target_os = "linux")]
unsafe impl Send for LinuxX11Capture {}

#[cfg(target_os = "linux")]
extern "C" {
    fn po_x11_open(display_name: *const std::ffi::c_char) -> *mut std::ffi::c_void;
    fn po_x11_wait_damage(
        cap: *mut std::ffi::c_void,
        timeout_ms: std::ffi::c_int,
    ) -> std::ffi::c_int;
    fn po_x11_has_damage_ext(cap: *mut std::ffi::c_void) -> std::ffi::c_int;
    fn po_x11_grab_bgra(
        cap: *mut std::ffi::c_void,
        dst_bgra: *mut u8,
        dst_cap: usize,
        out_width: *mut std::ffi::c_int,
        out_height: *mut std::ffi::c_int,
    ) -> std::ffi::c_int;
    fn po_x11_close(cap: *mut std::ffi::c_void);
}

#[cfg(target_os = "linux")]
impl LinuxX11Capture {
    pub fn open(display: &str) -> Result<Self> {
        let cstr = std::ffi::CString::new(display)?;
        let raw = unsafe { po_x11_open(cstr.as_ptr()) };
        if raw.is_null() {
            return Err(anyhow!("failed to open X11 display {display}"));
        }
        Ok(Self { raw })
    }

    pub fn has_damage_ext(&self) -> bool {
        unsafe { po_x11_has_damage_ext(self.raw) != 0 }
    }

    pub fn wait_damage(&mut self, timeout: Duration) -> bool {
        let ms = timeout.as_millis().min(i32::MAX as u128) as std::ffi::c_int;
        unsafe { po_x11_wait_damage(self.raw, ms) != 0 }
    }

    pub fn grab(&mut self, buf: &mut Vec<u8>) -> Result<CapturedFrame> {
        let mut w: std::ffi::c_int = 0;
        let mut h: std::ffi::c_int = 0;
        for _ in 0..2 {
            let status =
                unsafe { po_x11_grab_bgra(self.raw, buf.as_mut_ptr(), buf.len(), &mut w, &mut h) };
            if status == 1 {
                let width = w as u32;
                let height = h as u32;
                return Ok(CapturedFrame::bgra(width, height, buf));
            }
            if status == 0 && w > 0 && h > 0 {
                buf.resize((w as usize) * (h as usize) * 4, 0);
                continue;
            }
            return Err(anyhow!("X11 grab failed (status={status})"));
        }
        Err(anyhow!("X11 grab failed after resize retry"))
    }
}

#[cfg(target_os = "linux")]
impl Drop for LinuxX11Capture {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { po_x11_close(self.raw) };
            self.raw = std::ptr::null_mut();
        }
    }
}

#[cfg(target_os = "windows")]
pub struct WindowsCapture {
    raw: *mut std::ffi::c_void,
}

#[cfg(target_os = "windows")]
unsafe impl Send for WindowsCapture {}

#[cfg(target_os = "windows")]
extern "C" {
    fn po_win32_open(display_name: *const std::ffi::c_char) -> *mut std::ffi::c_void;
    fn po_win32_has_damage_ext(cap: *mut std::ffi::c_void) -> std::ffi::c_int;
    fn po_win32_wait_damage(
        cap: *mut std::ffi::c_void,
        timeout_ms: std::ffi::c_int,
    ) -> std::ffi::c_int;
    fn po_win32_capture_backend(cap: *mut std::ffi::c_void) -> *const std::ffi::c_char;
    fn po_win32_grab_bgra(
        cap: *mut std::ffi::c_void,
        dst_bgra: *mut u8,
        dst_cap: usize,
        out_width: *mut std::ffi::c_int,
        out_height: *mut std::ffi::c_int,
    ) -> std::ffi::c_int;
    fn po_win32_close(cap: *mut std::ffi::c_void);
}

#[cfg(target_os = "windows")]
impl WindowsCapture {
    pub fn open(display: &str) -> Result<Self> {
        let cstr = std::ffi::CString::new(display)?;
        let raw = unsafe { po_win32_open(cstr.as_ptr()) };
        if raw.is_null() {
            return Err(anyhow!(
                "failed to open Windows desktop capture for display {display}"
            ));
        }
        Ok(Self { raw })
    }

    pub fn backend_name(&self) -> &'static str {
        let ptr = unsafe { po_win32_capture_backend(self.raw) };
        if ptr.is_null() {
            return "unknown";
        }
        let s = unsafe { std::ffi::CStr::from_ptr(ptr) }
            .to_str()
            .unwrap_or("");
        match s {
            "dxgi" => "dxgi",
            "gdi" => "gdi",
            _ => "unknown",
        }
    }

    pub fn has_damage_ext(&self) -> bool {
        unsafe { po_win32_has_damage_ext(self.raw) != 0 }
    }

    pub fn wait_damage(&mut self, timeout: Duration) -> bool {
        let ms = timeout.as_millis().min(i32::MAX as u128) as std::ffi::c_int;
        unsafe { po_win32_wait_damage(self.raw, ms) != 0 }
    }

    pub fn grab(&mut self, buf: &mut Vec<u8>) -> Result<CapturedFrame> {
        let mut w: std::ffi::c_int = 0;
        let mut h: std::ffi::c_int = 0;
        for _ in 0..2 {
            let status = unsafe {
                po_win32_grab_bgra(self.raw, buf.as_mut_ptr(), buf.len(), &mut w, &mut h)
            };
            if status == 1 {
                let width = w as u32;
                let height = h as u32;
                return Ok(CapturedFrame::bgra(width, height, buf));
            }
            if status == 0 && w > 0 && h > 0 {
                buf.resize((w as usize) * (h as usize) * 4, 0);
                continue;
            }
            return Err(anyhow!("Windows desktop grab failed (status={status})"));
        }
        Err(anyhow!("Windows desktop grab failed after resize retry"))
    }
}

#[cfg(target_os = "windows")]
impl Drop for WindowsCapture {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { po_win32_close(self.raw) };
            self.raw = std::ptr::null_mut();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_pattern_produces_changing_frames() {
        let mut src = FrameSource::open(":1", true).unwrap();
        let mut scratch = Vec::new();
        let f1 = src.grab(&mut scratch).unwrap();
        let f2 = src.grab(&mut scratch).unwrap();
        assert_eq!((f1.width, f1.height), (1024, 768));
        let mut previous = SentFrame::default();
        previous.recycle(f1.pixels, true, &mut scratch);
        assert!(previous.changed(&f2.pixels));
    }

    #[test]
    fn tiny_updates_are_sent_even_between_the_old_sampling_points() {
        let mut previous = SentFrame::default();
        let mut scratch = Vec::new();
        let bgra = vec![0; 1920 * 1080 * 4];
        previous.recycle(Pixels::Bgra(bgra.clone()), true, &mut scratch);
        let mut current = Pixels::Bgra(bgra);
        assert!(!previous.changed(&current));
        let toggle = |pixels: &mut Pixels| {
            let data = match pixels {
                Pixels::Bgra(data) => data,
                #[cfg(target_os = "macos")]
                Pixels::Screen(_) => unreachable!(),
            };
            data[(540 * 1920 + 113) * 4] ^= 255;
        };
        toggle(&mut current);
        assert!(previous.changed(&current));
        previous.recycle(current, false, &mut scratch);
        let mut retry = Pixels::Bgra(std::mem::take(&mut scratch));
        assert!(previous.changed(&retry));
        toggle(&mut retry);
        assert!(!previous.changed(&retry));
    }
}
