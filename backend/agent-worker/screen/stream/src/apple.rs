use crate::capture::{CapturedFrame, Pixels};
use anyhow::{ensure, Result};
use std::ffi::c_void;

extern "C" {
    fn po_access(control: i32, ask: i32) -> i32;
    fn po_displays(ids: *mut u32) -> i32;
    fn po_capture(display: u32, limit: u32, fps: u32, w: *mut u32, h: *mut u32) -> *mut c_void;
    fn po_capture_end(ptr: *mut c_void);
    fn po_changed(ptr: *mut c_void, ms: i32) -> bool;
    fn po_frame(ptr: *mut c_void, out: *mut *mut c_void, sequence: *mut u64) -> i32;
    fn po_frame_release(pixel: *mut c_void);
    fn po_encoder(w: i32, h: i32, fps: i32, kbps: i32) -> *mut c_void;
    fn po_bitrate(ptr: *mut c_void, kbps: i32) -> bool;
    fn po_encode(
        ptr: *mut c_void,
        screen: *mut c_void,
        pixels: *const u8,
        w: i32,
        h: i32,
        fps: i32,
        index: i64,
        force: i32,
        out: *mut u8,
        cap: usize,
    ) -> i32;
    fn po_encoder_end(ptr: *mut c_void);
    pub fn po_pointer(display: u32, old: u8, mask: u8, x: i32, y: i32);
    pub fn po_key(key: u32, down: bool);
}

pub fn access(control: bool, ask: bool) -> bool {
    unsafe { po_access(control as i32, ask as i32) != 0 }
}
pub fn displays() -> Vec<String> {
    let mut ids = [0; 32];
    let n = unsafe { po_displays(ids.as_mut_ptr()) };
    ids[..n as usize].iter().map(u32::to_string).collect()
}
pub(crate) struct ScreenFrame {
    pixel: *mut c_void,
    pub sequence: u64,
}

impl Drop for ScreenFrame {
    fn drop(&mut self) {
        // po_frame transfers one retain independently of the capture callback.
        unsafe { po_frame_release(self.pixel) }
    }
}

pub struct Capture {
    handle: *mut c_void,
    width: u32,
    height: u32,
}
impl Capture {
    pub fn open(id: &str, preview: bool) -> Result<Self> {
        let mut width = 0;
        let mut height = 0;
        let (limit, fps) = if preview {
            (crate::capture::PREVIEW_EDGE, crate::capture::PREVIEW_FPS)
        } else {
            (1920, 30)
        };
        let handle = unsafe { po_capture(id.parse()?, limit, fps, &mut width, &mut height) };
        ensure!(!handle.is_null(), "screen capture unavailable");
        Ok(Self {
            handle,
            width,
            height,
        })
    }
    pub fn wait_damage(&self, timeout: std::time::Duration) -> bool {
        unsafe {
            po_changed(
                self.handle,
                timeout.as_millis().min(i32::MAX as u128) as i32,
            )
        }
    }
    pub fn grab(&mut self) -> Result<CapturedFrame> {
        for _ in 0..200 {
            let mut pixel = std::ptr::null_mut();
            let mut sequence = 0;
            let rc = unsafe { po_frame(self.handle, &mut pixel, &mut sequence) };
            ensure!(rc >= 0, "screen unavailable");
            if rc == 1 {
                return Ok(CapturedFrame {
                    width: self.width,
                    height: self.height,
                    pixels: Pixels::Screen(ScreenFrame { pixel, sequence }),
                });
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        anyhow::bail!("no screen frame")
    }
}
impl Drop for Capture {
    fn drop(&mut self) {
        unsafe { po_capture_end(self.handle) }
    }
}
pub struct Encoder {
    handle: *mut c_void,
    w: u32,
    h: u32,
    fps: u32,
    index: i64,
}
impl Encoder {
    pub fn open(w: u32, h: u32, fps: u32, kbps: u32) -> Result<Self> {
        let handle = unsafe { po_encoder(w as _, h as _, fps as _, kbps as _) };
        ensure!(!handle.is_null(), "VideoToolbox unavailable");
        Ok(Self {
            handle,
            w,
            h,
            fps,
            index: 0,
        })
    }
    pub fn set_bitrate(&self, kbps: u32) -> bool {
        unsafe { po_bitrate(self.handle, kbps as _) }
    }
    pub fn encode(&mut self, bgra: &[u8], key: bool) -> Result<Vec<u8>> {
        ensure!(
            bgra.len() >= self.w as usize * self.h as usize * 4,
            "incomplete BGRA frame"
        );
        self.encode_pixel(std::ptr::null_mut(), bgra.as_ptr(), key)
    }

    pub fn encode_screen(&mut self, frame: &ScreenFrame, key: bool) -> Result<Vec<u8>> {
        self.encode_pixel(frame.pixel, std::ptr::null(), key)
    }

    fn encode_pixel(&mut self, pixel: *mut c_void, bytes: *const u8, key: bool) -> Result<Vec<u8>> {
        let mut encoded = Vec::<u8>::with_capacity(self.w as usize * self.h as usize * 4 + 65536);
        let size = unsafe {
            po_encode(
                self.handle,
                pixel,
                bytes,
                self.w as _,
                self.h as _,
                self.fps as _,
                self.index,
                key as _,
                encoded.as_mut_ptr(),
                encoded.capacity(),
            )
        };
        ensure!(
            size >= 0 && size as usize <= encoded.capacity(),
            "VideoToolbox encode failed"
        );
        self.index += 1;
        unsafe { encoded.set_len(size as usize) };
        Ok(encoded)
    }
}
impl Drop for Encoder {
    fn drop(&mut self) {
        unsafe { po_encoder_end(self.handle) }
    }
}

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/unit/puppyone_stream/apple.rs"]
mod unit_tests;
