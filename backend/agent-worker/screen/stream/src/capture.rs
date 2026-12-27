//! Display framebuffer capture with event-driven X11 XDamage + XShm on Linux
//! and synthetic pattern fallback for cross-platform tests.
#[cfg(not(target_os = "macos"))]
use anyhow::anyhow;
use anyhow::Result;
use std::time::Duration;

/// Bounding the secondary before H.264 keeps encoder work and decoder
/// memory independent of a high-DPI desktop's native dimensions.
pub(crate) const PREVIEW_EDGE: u32 = 512;
pub(crate) const PREVIEW_FPS: u32 = 6;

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

impl Pixels {
    fn bgra_mut(&mut self) -> Option<&mut Vec<u8>> {
        match self {
            Self::Bgra(bytes) => Some(bytes),
            // ScreenCaptureKit scales before delivery without mapping the IOSurface.
            #[cfg(target_os = "macos")]
            Self::Screen(_) => None,
        }
    }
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

impl CapturedFrame {
    fn downsample_preview(&mut self) -> Result<()> {
        let edge = self.width.max(self.height);
        if edge <= PREVIEW_EDGE {
            return Ok(());
        }
        let pixels = self
            .pixels
            .bgra_mut()
            .ok_or_else(|| anyhow::anyhow!("unexpected preview capture dimensions"))?;
        let (w, h) = (self.width as usize, self.height as usize);
        let edge = edge as usize;
        anyhow::ensure!(
            edge <= u16::MAX as usize
                && w > 0
                && h > 0
                && w.checked_mul(h).and_then(|n| n.checked_mul(4)) == Some(pixels.len()),
            "invalid preview capture buffer"
        );
        let side = |n| (n * PREVIEW_EDGE as usize / edge) & !1usize;
        let (width, height) = (side(w), side(h));
        anyhow::ensure!(
            width >= 16 && height >= 16,
            "unsupported preview aspect ratio"
        );

        // Average one sample per quadrant. Each sample is at or after the
        // destination in row-major order, so the capture allocation is reusable.
        let samples = |i, input, output| {
            let start = (i * input) / output;
            let end = ((i + 1) * input) / output;
            (start + (end - start) / 4, end - 1 - (end - start) / 4)
        };
        for y in 0..height {
            let (top, bottom) = samples(y, h, height);
            for x in 0..width {
                let (left, right) = samples(x, w, width);
                let out = (y * width + x) * 4;
                let a = (top * w + left) * 4;
                let b = (top * w + right) * 4;
                let c = (bottom * w + left) * 4;
                let d = (bottom * w + right) * 4;
                for channel in 0..3 {
                    let sample = |i: usize| u16::from(pixels[i + channel]);
                    pixels[out + channel] =
                        ((sample(a) + sample(b) + sample(c) + sample(d) + 2) / 4) as u8;
                }
                pixels[out + 3] = 255;
            }
        }
        pixels.truncate(width * height * 4);
        self.width = width as u32;
        self.height = height as u32;
        Ok(())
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
        Self::open_for(
            display,
            test_pattern,
            crate::quality::StreamPlan::new(crate::Access::VirtualDesktop, 30, 4000),
        )
    }

    pub(crate) fn open_for(
        display: &str,
        test_pattern: bool,
        plan: crate::quality::StreamPlan,
    ) -> Result<Self> {
        #[cfg(not(any(target_os = "linux", target_os = "macos")))]
        let _ = plan;
        if test_pattern {
            return Ok(Self::TestPattern {
                width: 1024,
                height: 768,
                tick: 0,
            });
        }
        #[cfg(target_os = "linux")]
        {
            if display == "wayland" && plan.access != crate::Access::VirtualDesktop {
                return Ok(Self::Wayland(crate::portal::Portal::open(
                    plan.access == crate::Access::Control,
                )?));
            }
            Ok(Self::X11(LinuxX11Capture::open(display)?))
        }
        #[cfg(target_os = "windows")]
        {
            Ok(Self::Windows(WindowsCapture::open(display)?))
        }
        #[cfg(target_os = "macos")]
        {
            Ok(Self::Mac(crate::apple::Capture::open(
                display,
                plan.scalable_edge,
                plan.fps,
            )?))
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
        {
            let _ = display;
            Err(anyhow!(
                "native screen capture is only supported on Linux, macOS and Windows; pass --test-pattern on this platform"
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

    pub(crate) fn grab_for(
        &mut self,
        buf: &mut Vec<u8>,
        access: crate::Access,
    ) -> Result<CapturedFrame> {
        let mut frame = self.grab(buf)?;
        if access == crate::Access::Preview {
            frame.downsample_preview()?;
        }
        Ok(frame)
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
    fn po_x11_open(
        display_name: *const std::ffi::c_char,
        target: crate::x11::Target,
    ) -> *mut std::ffi::c_void;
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
        let source = crate::x11::Source::resolve(display)
            .ok_or_else(|| anyhow!("invalid X11 monitor selection"))?;
        let raw = unsafe { po_x11_open(source.name.as_ptr(), source.target) };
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
#[path = "../../../../../tests/regression/screen/unit/puppyone_stream/capture.rs"]
mod unit_tests;
