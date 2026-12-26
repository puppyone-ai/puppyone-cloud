//! BT.601 Full-Range BGRA -> I420 converter and H.264 Annex-B encoder.
//!
//! On Linux sandboxes this links dynamically to `libx264-164` (~2.5 MB runtime
//! lib, zero FFmpeg/GStreamer) via `src/c/x264_shim.c`, supporting:
//! - Main profile (CABAC, 0 B-frames) for crisp UI text at low latency
//! - Live zero-reopen bitrate reconfiguration (`x264_encoder_reconfig`)
//! - Still-frame high-clarity refinement (`high_clarity`) once desktop settles
use anyhow::{anyhow, Result};

/// Scratch planar I420 buffers reused across frames to avoid per-frame allocations.
pub struct I420Planes {
    pub width: u32,
    pub height: u32,
    pub y: Vec<u8>,
    pub u: Vec<u8>,
    pub v: Vec<u8>,
}

impl I420Planes {
    pub fn new(width: u32, height: u32) -> Self {
        let luma = (width as usize) * (height as usize);
        let chroma = ((width / 2) as usize) * ((height / 2) as usize);
        Self {
            width,
            height,
            y: vec![0; luma],
            u: vec![128; chroma],
            v: vec![128; chroma],
        }
    }

    /// Converts packed BGRA8 (`[B, G, R, A]`) into ITU-R BT.601 Full-Range I420,
    /// matching GPUI's `surface_fragment` Metal shader matrix exactly.
    pub fn fill_from_bgra(&mut self, bgra: &[u8], width: u32, height: u32) {
        if self.width != width || self.height != height {
            *self = Self::new(width, height);
        }
        let w = width as usize;
        let h = height as usize;
        let uv_w = w / 2;

        // Luma plane (fixed-point BT.601 Full-Range: 0.299 R + 0.587 G + 0.114 B).
        for row in 0..h {
            let src_row = &bgra[row * w * 4..(row + 1) * w * 4];
            let y_row = &mut self.y[row * w..(row + 1) * w];
            for x in 0..w {
                let b = i32::from(src_row[x * 4]);
                let g = i32::from(src_row[x * 4 + 1]);
                let r = i32::from(src_row[x * 4 + 2]);
                let y = ((77 * r + 150 * g + 29 * b + 128) >> 8).clamp(0, 255) as u8;
                y_row[x] = y;
            }
        }

        // Subsampled 2x2 chroma planes (Cb/Cr centered at 128).
        for cy in 0..(h / 2) {
            let r0 = &bgra[(cy * 2) * w * 4..(cy * 2 + 1) * w * 4];
            let r1 = &bgra[(cy * 2 + 1) * w * 4..(cy * 2 + 2) * w * 4];
            let u_row = &mut self.u[cy * uv_w..(cy + 1) * uv_w];
            let v_row = &mut self.v[cy * uv_w..(cy + 1) * uv_w];
            for cx in 0..uv_w {
                let x0 = cx * 8;
                let x1 = x0 + 4;
                let b = (i32::from(r0[x0])
                    + i32::from(r0[x1])
                    + i32::from(r1[x0])
                    + i32::from(r1[x1])
                    + 2)
                    >> 2;
                let g = (i32::from(r0[x0 + 1])
                    + i32::from(r0[x1 + 1])
                    + i32::from(r1[x0 + 1])
                    + i32::from(r1[x1 + 1])
                    + 2)
                    >> 2;
                let r = (i32::from(r0[x0 + 2])
                    + i32::from(r0[x1 + 2])
                    + i32::from(r1[x0 + 2])
                    + i32::from(r1[x1 + 2])
                    + 2)
                    >> 2;
                let cb = (((-43 * r - 85 * g + 128 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
                let cr = (((128 * r - 107 * g - 21 * b + 128) >> 8) + 128).clamp(0, 255) as u8;
                u_row[cx] = cb;
                v_row[cx] = cr;
            }
        }
    }
}

pub struct H264Encoder {
    width: u32,
    height: u32,
    fps: u32,
    bitrate_kbps: u32,
    #[cfg(target_os = "macos")]
    native: crate::apple::Encoder,
    #[cfg(not(target_os = "macos"))]
    planes: I420Planes,
    #[cfg(target_os = "linux")]
    native: LinuxX264,
    #[cfg(target_os = "windows")]
    native: WindowsOpenH264,
}

impl H264Encoder {
    pub fn open(width: u32, height: u32, fps: u32, bitrate_kbps: u32) -> Result<Self> {
        let width = width & !1;
        let height = height & !1;
        if width < 16 || height < 16 {
            return Err(anyhow!("invalid encoder dimensions {width}x{height}"));
        }
        let bitrate_kbps = bitrate_kbps.clamp(400, 8000);
        Ok(Self {
            width,
            height,
            fps,
            bitrate_kbps,
            #[cfg(target_os = "macos")]
            native: crate::apple::Encoder::open(width, height, fps, bitrate_kbps)?,
            #[cfg(not(target_os = "macos"))]
            planes: I420Planes::new(width, height),
            #[cfg(target_os = "linux")]
            native: LinuxX264::open(width, height, fps, bitrate_kbps)?,
            #[cfg(target_os = "windows")]
            native: WindowsOpenH264::open(fps, bitrate_kbps)?,
        })
    }

    pub fn dims(&self) -> (u32, u32) {
        (self.width, self.height)
    }

    pub fn bitrate_kbps(&self) -> u32 {
        self.bitrate_kbps
    }

    /// Reconfigures encoder target bitrate in place (zero reopen, zero frame drop).
    pub fn set_bitrate(&mut self, bitrate_kbps: u32) -> bool {
        let target = bitrate_kbps.clamp(400, 8000);
        if target == self.bitrate_kbps {
            return false;
        }
        #[cfg(target_os = "linux")]
        {
            if self.native.set_bitrate(target) {
                self.bitrate_kbps = target;
                return true;
            }
            return false;
        }
        #[cfg(target_os = "windows")]
        {
            if self.native.set_bitrate(self.fps, target) {
                self.bitrate_kbps = target;
                return true;
            }
            return false;
        }
        #[cfg(not(any(target_os = "linux", target_os = "windows")))]
        {
            #[cfg(target_os = "macos")]
            self.native.set_bitrate(target);
            self.bitrate_kbps = target;
            true
        }
    }

    /// Re-opens the encoder cleanly when XRandR / SetDesktopSize changes dimensions.
    pub fn ensure_size(&mut self, width: u32, height: u32) -> Result<bool> {
        let width = width & !1;
        let height = height & !1;
        if (self.width, self.height) == (width, height) {
            return Ok(false);
        }
        *self = Self::open(width, height, self.fps, self.bitrate_kbps)?;
        Ok(true)
    }

    pub(crate) fn encode_frame(
        &mut self,
        frame: &crate::capture::CapturedFrame,
        force_idr: bool,
        high_clarity: bool,
    ) -> Result<Vec<u8>> {
        use crate::capture::Pixels;
        match &frame.pixels {
            Pixels::Bgra(buf) => {
                self.encode_bgra(buf, frame.width, frame.height, force_idr, high_clarity)
            }
            #[cfg(target_os = "macos")]
            Pixels::Screen(screen) => {
                let resized = self.ensure_size(frame.width, frame.height)?;
                self.native.encode_screen(screen, force_idr || resized)
            }
        }
    }

    /// Encodes one BGRA8 frame into Annex-B H.264 NALUs.
    pub fn encode_bgra(
        &mut self,
        bgra: &[u8],
        width: u32,
        height: u32,
        force_idr: bool,
        high_clarity: bool,
    ) -> Result<Vec<u8>> {
        anyhow::ensure!(
            width.is_multiple_of(2)
                && height.is_multiple_of(2)
                && (width as usize)
                    .checked_mul(height as usize)
                    .and_then(|n| n.checked_mul(4))
                    == Some(bgra.len()),
            "invalid BGRA frame"
        );
        let resized = self.ensure_size(width, height)?;
        #[cfg(target_os = "macos")]
        {
            let _ = high_clarity;
            self.native.encode(bgra, force_idr || resized)
        }
        #[cfg(not(target_os = "macos"))]
        self.planes.fill_from_bgra(bgra, self.width, self.height);
        #[cfg(target_os = "linux")]
        {
            self.native
                .encode(&self.planes, force_idr || resized, high_clarity)
        }
        #[cfg(target_os = "windows")]
        {
            let _ = high_clarity;
            self.native.encode(&self.planes, force_idr || resized)
        }
    }
}

#[cfg(target_os = "windows")]
struct WindowsOpenH264 {
    encoder: openh264::encoder::Encoder,
}

#[cfg(target_os = "windows")]
impl WindowsOpenH264 {
    fn build_config(fps: u32, bitrate_kbps: u32) -> openh264::encoder::EncoderConfig {
        use openh264::encoder::{
            BitRate, EncoderConfig, FrameRate, RateControlMode, UsageType, VuiConfig,
        };
        EncoderConfig::new()
            .usage_type(UsageType::ScreenContentRealTime)
            .bitrate(BitRate::from_bps(bitrate_kbps.saturating_mul(1000)))
            .max_frame_rate(FrameRate::from_hz(fps.clamp(5, 60) as f32))
            .rate_control_mode(RateControlMode::Bitrate)
            .skip_frames(false)
            .vui(VuiConfig::bt601().full_range(true))
            .debug(false)
    }

    fn open(fps: u32, bitrate_kbps: u32) -> Result<Self> {
        let api = openh264::OpenH264API::from_source();
        let cfg = Self::build_config(fps, bitrate_kbps);
        let encoder = openh264::encoder::Encoder::with_api_config(api, cfg)
            .map_err(|e| anyhow!("OpenH264 encoder init failed: {e:?}"))?;
        Ok(Self { encoder })
    }

    fn set_bitrate(&mut self, fps: u32, bitrate_kbps: u32) -> bool {
        if let Ok(rebuilt) = Self::open(fps, bitrate_kbps) {
            self.encoder = rebuilt.encoder;
            return true;
        }
        false
    }

    fn encode(&mut self, planes: &I420Planes, force_idr: bool) -> Result<Vec<u8>> {
        if force_idr {
            self.encoder.force_intra_frame();
        }
        let w = planes.width as usize;
        let h = planes.height as usize;
        let yuv = openh264::formats::YUVSlices::new(
            (&planes.y, &planes.u, &planes.v),
            (w, h),
            (w, w / 2, w / 2),
        );
        let bitstream = self
            .encoder
            .encode(&yuv)
            .map_err(|e| anyhow!("OpenH264 encode failed: {e:?}"))?;
        Ok(bitstream.to_vec())
    }
}

#[cfg(target_os = "linux")]
struct LinuxX264 {
    raw: *mut std::ffi::c_void,
}

#[cfg(target_os = "linux")]
unsafe impl Send for LinuxX264 {}

#[cfg(target_os = "linux")]
extern "C" {
    fn po_x264_open(
        width: std::ffi::c_int,
        height: std::ffi::c_int,
        fps: std::ffi::c_int,
        bitrate_kbps: std::ffi::c_int,
    ) -> *mut std::ffi::c_void;
    fn po_x264_set_bitrate(
        enc: *mut std::ffi::c_void,
        bitrate_kbps: std::ffi::c_int,
    ) -> std::ffi::c_int;
    fn po_x264_encode(
        enc: *mut std::ffi::c_void,
        y_plane: *const u8,
        u_plane: *const u8,
        v_plane: *const u8,
        force_idr: std::ffi::c_int,
        high_clarity: std::ffi::c_int,
        out_ptr: *mut *const u8,
        out_len: *mut usize,
    ) -> std::ffi::c_int;
    fn po_x264_close(enc: *mut std::ffi::c_void);
}

#[cfg(target_os = "linux")]
impl LinuxX264 {
    fn open(width: u32, height: u32, fps: u32, bitrate_kbps: u32) -> Result<Self> {
        let raw = unsafe {
            po_x264_open(
                width as std::ffi::c_int,
                height as std::ffi::c_int,
                fps as std::ffi::c_int,
                bitrate_kbps as std::ffi::c_int,
            )
        };
        if raw.is_null() {
            return Err(anyhow!("po_x264_open failed for {width}x{height}"));
        }
        Ok(Self { raw })
    }

    fn set_bitrate(&mut self, bitrate_kbps: u32) -> bool {
        unsafe { po_x264_set_bitrate(self.raw, bitrate_kbps as std::ffi::c_int) >= 0 }
    }

    fn encode(
        &mut self,
        planes: &I420Planes,
        force_idr: bool,
        high_clarity: bool,
    ) -> Result<Vec<u8>> {
        let mut ptr: *const u8 = std::ptr::null();
        let mut len: usize = 0;
        let status = unsafe {
            po_x264_encode(
                self.raw,
                planes.y.as_ptr(),
                planes.u.as_ptr(),
                planes.v.as_ptr(),
                if force_idr { 1 } else { 0 },
                if high_clarity { 1 } else { 0 },
                &mut ptr,
                &mut len,
            )
        };
        if status < 0 {
            return Err(anyhow!("po_x264_encode failed"));
        }
        if status == 0 || ptr.is_null() || len == 0 {
            return Ok(Vec::new());
        }
        let slice = unsafe { std::slice::from_raw_parts(ptr, len) };
        Ok(slice.to_vec())
    }
}

#[cfg(target_os = "linux")]
impl Drop for LinuxX264 {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe { po_x264_close(self.raw) };
            self.raw = std::ptr::null_mut();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn bgra_to_i420_full_range_matches_bt601_primaries() {
        let mut planes = I420Planes::new(2, 2);
        // Pure white BGRA -> Y=255, Cb=128, Cr=128.
        let white = [255u8, 255, 255, 255].repeat(4);
        planes.fill_from_bgra(&white, 2, 2);
        assert_eq!(planes.y, vec![255, 255, 255, 255]);
        assert_eq!(planes.u, vec![128]);
        assert_eq!(planes.v, vec![128]);

        // Pure red BGRA ([0, 0, 255, 255]) -> Y≈76, Cb≈85, Cr≈255.
        let red = [0u8, 0, 255, 255].repeat(4);
        planes.fill_from_bgra(&red, 2, 2);
        assert!((i32::from(planes.y[0]) - 76).abs() <= 1);
        assert!((i32::from(planes.u[0]) - 85).abs() <= 2);
        assert!((i32::from(planes.v[0]) - 255).abs() <= 1);
    }

    #[test]
    fn encoder_reconfig_updates_and_clamps_bitrate() {
        let mut enc = H264Encoder::open(64, 64, 30, 2500).unwrap();
        assert_eq!(enc.bitrate_kbps(), 2500);
        assert!(enc.set_bitrate(4200));
        assert_eq!(enc.bitrate_kbps(), 4200);
        assert!(!enc.set_bitrate(4200));
        assert!(enc.set_bitrate(100));
        assert_eq!(enc.bitrate_kbps(), 400);
        assert!(enc.set_bitrate(20_000));
        assert_eq!(enc.bitrate_kbps(), 8000);
    }
}
