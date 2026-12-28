//! BT.601 Full-Range BGRA -> I420 converter and H.264 Annex-B encoder.
//!
//! On Linux sandboxes this links dynamically to `libx264-164` (~2.5 MB runtime
//! lib, zero FFmpeg/GStreamer) via `src/c/x264_shim.c`, supporting:
//! - Main profile (CABAC, 0 B-frames) for crisp UI text at low latency
//! - Live zero-reopen bitrate reconfiguration (`x264_encoder_reconfig`)
//! - Still-frame high-clarity refinement (`high_clarity`) once desktop settles
use anyhow::{anyhow, Result};

/// The capture loop expresses a picture's purpose once. Codecs decide
/// how to spend the available bits without changing the capture geometry.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Picture {
    Key,
    Motion,
    Refine,
    Keepalive,
}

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

    /// Full-range BT.601 matches our NV12 renderer. Keep the RGB primaries
    /// and transfer curve in the encoder's video signal description.
    pub fn fill_from_bgra(&mut self, bgra: &[u8], width: u32, height: u32) -> Result<()> {
        use yuv::{
            bgra_to_yuv420, BufferStoreMut::Borrowed, YuvConversionMode, YuvPlanarImageMut,
            YuvRange, YuvStandardMatrix,
        };
        validate_bgra(bgra, width, height)?;
        if self.width != width || self.height != height {
            *self = Self::new(width, height);
        }
        let mut planes = YuvPlanarImageMut {
            y_plane: Borrowed(&mut self.y),
            y_stride: width,
            u_plane: Borrowed(&mut self.u),
            u_stride: width / 2,
            v_plane: Borrowed(&mut self.v),
            v_stride: width / 2,
            width,
            height,
        };
        bgra_to_yuv420(
            &mut planes,
            bgra,
            width * 4,
            YuvRange::Full,
            YuvStandardMatrix::Bt601,
            YuvConversionMode::Balanced,
        )?;
        Ok(())
    }
}

fn validate_bgra(bgra: &[u8], width: u32, height: u32) -> Result<()> {
    anyhow::ensure!(
        width > 0
            && height > 0
            && width.is_multiple_of(2)
            && height.is_multiple_of(2)
            && width
                .checked_mul(4)
                .and_then(|stride| (stride as usize).checked_mul(height as usize))
                == Some(bgra.len()),
        "invalid BGRA frame"
    );
    Ok(())
}

pub struct H264Encoder {
    pub(crate) geometry: crate::geometry::Geometry,
    #[cfg(target_os = "windows")]
    scaler: crate::geometry::Scaler,
    fps: u32,
    bitrate_kbps: u32,
    #[cfg(target_os = "macos")]
    native: crate::apple::Encoder,
    #[cfg(not(target_os = "macos"))]
    planes: I420Planes,
    #[cfg(target_os = "linux")]
    native: LinuxX264,
    #[cfg(target_os = "windows")]
    native: OpenH264Encoder,
}

impl H264Encoder {
    pub fn open(width: u32, height: u32, fps: u32, bitrate_kbps: u32) -> Result<Self> {
        let width = width & !1;
        let height = height & !1;
        if width < 16 || height < 16 {
            return Err(anyhow!("invalid encoder dimensions {width}x{height}"));
        }
        let bitrate_kbps = bitrate_kbps.clamp(400, 8000);
        let geometry = crate::geometry::Geometry::new((width, height));
        if geometry.video.0 < 16 || geometry.video.1 < 16 {
            return Err(anyhow!("unsupported screen aspect ratio"));
        }
        Ok(Self {
            geometry,
            #[cfg(target_os = "windows")]
            scaler: crate::geometry::Scaler::default(),
            fps,
            bitrate_kbps,
            #[cfg(target_os = "macos")]
            native: crate::apple::Encoder::open(width, height, fps, bitrate_kbps)?,
            #[cfg(not(target_os = "macos"))]
            planes: I420Planes::new(geometry.video.0, geometry.video.1),
            #[cfg(target_os = "linux")]
            native: LinuxX264::open(width, height, fps, bitrate_kbps)?,
            #[cfg(target_os = "windows")]
            native: OpenH264Encoder::open_for(
                fps,
                bitrate_kbps,
                geometry.source != geometry.video,
            )?,
        })
    }

    /// Encoded pixels reported to the viewer. Native resize detection uses
    /// the source dimensions, even if both displays fit the same video size.
    pub fn dims(&self) -> (u32, u32) {
        self.geometry.video
    }

    pub fn bitrate_kbps(&self) -> u32 {
        self.bitrate_kbps
    }

    /// All three backends change an active encoder in place. Do not force
    /// another large key frame every time feedback adjusts the bitrate.
    pub fn set_bitrate(&mut self, bitrate_kbps: u32) -> bool {
        let target = bitrate_kbps.clamp(400, 8000);
        if target == self.bitrate_kbps {
            return false;
        }
        #[cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]
        let changed = self.native.set_bitrate(target);
        #[cfg(not(any(target_os = "linux", target_os = "windows", target_os = "macos")))]
        let changed = false;
        if changed {
            self.bitrate_kbps = target;
        }
        changed
    }

    /// Re-opens the encoder cleanly when XRandR / SetDesktopSize changes dimensions.
    pub fn ensure_size(&mut self, width: u32, height: u32) -> Result<bool> {
        let width = width & !1;
        let height = height & !1;
        if self.geometry.source == (width, height) {
            return Ok(false);
        }
        *self = Self::open(width, height, self.fps, self.bitrate_kbps)?;
        Ok(true)
    }

    pub(crate) fn encode_frame(
        &mut self,
        frame: &crate::capture::CapturedFrame,
        picture: Picture,
    ) -> Result<Vec<u8>> {
        use crate::capture::Pixels;
        let force_idr = picture == Picture::Key;
        // x264 has a dedicated one-shot QP override. VideoToolbox can
        // also spread detail over subsequent sparse pictures. OpenH264
        // uses elapsed timestamps in its live rate controller.
        let high_clarity = picture == Picture::Refine
            || cfg!(target_os = "macos") && picture == Picture::Keepalive;
        match &frame.pixels {
            Pixels::Bgra(buf) => {
                self.encode_bgra(buf, frame.width, frame.height, force_idr, high_clarity)
            }
            #[cfg(target_os = "macos")]
            Pixels::Screen(screen) => {
                let resized = self.ensure_size(frame.width, frame.height)?;
                self.native
                    .encode_screen(screen, force_idr || resized, high_clarity)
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
        validate_bgra(bgra, width, height)?;
        let resized = self.ensure_size(width, height)?;
        #[cfg(target_os = "macos")]
        {
            self.native.encode(bgra, force_idr || resized, high_clarity)
        }
        #[cfg(target_os = "windows")]
        let bgra = self.scaler.fit(bgra, self.geometry)?;
        #[cfg(not(target_os = "macos"))]
        self.planes
            .fill_from_bgra(bgra, self.geometry.video.0, self.geometry.video.1)?;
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

/// Software sender used on Windows. Also available in cross-codec tests.
#[cfg(any(target_os = "windows", feature = "codec-probes"))]
pub struct OpenH264Encoder {
    encoder: openh264::encoder::Encoder,
    last_attempt: Option<std::time::Instant>,
    codec_ms: u64,
    last_picture: Option<std::time::Instant>,
    target_kbps: u32,
    fps: u32,
    resampled: bool,
}

#[cfg(any(target_os = "windows", feature = "codec-probes"))]
impl OpenH264Encoder {
    fn build_config(
        fps: u32,
        bitrate_kbps: u32,
        resampled: bool,
    ) -> openh264::encoder::EncoderConfig {
        use openh264::encoder::{
            BitRate, Complexity, EncoderConfig, FrameRate, MatrixCoefficients, RateControlMode,
            UsageType, VuiConfig,
        };
        // Screen mode detects exact translated pixels exceptionally well
        // on a native desktop. Filtering changes those pixels on every
        // scroll and can trigger repeated full IDRs in that mode. Use the
        // real-time motion estimator on filtered input. Explicit startup,
        // resize, PLI and recovery keys remain under the pipeline's control.
        let config = if resampled {
            EncoderConfig::new()
                .usage_type(UsageType::CameraVideoRealTime)
                .scene_change_detect(false)
                .qp(openh264::encoder::QpRange::new(26, 46))
        } else {
            // Permit a modest increase over the screen preset's QP 35
            // ceiling for large motion on slow links. Keep a tighter
            // bound on sharp text than on the already filtered surface.
            EncoderConfig::new()
                .usage_type(UsageType::ScreenContentRealTime)
                .qp(openh264::encoder::QpRange::new(26, 40))
        };
        config
            .bitrate(BitRate::from_bps(bitrate_kbps.saturating_mul(1000)))
            .max_frame_rate(FrameRate::from_hz(fps.clamp(5, 60) as f32))
            // Capture is demand-driven. At a nominal 20 Hz an encode may
            // actually follow 100 ms of pacing, damage coalescing or idle.
            // Charge that elapsed time once, even if no encode was attempted.
            .rate_control_mode(RateControlMode::Timestamp)
            .complexity(Complexity::Low)
            // Screen mode cannot honor a bitrate ceiling with skipping disabled.
            // OpenH264 does not support AQ or background detection in this mode.
            .skip_frames(true)
            .adaptive_quantization(false)
            .background_detection(false)
            .vui(VuiConfig::srgb().matrix_coefficients(MatrixCoefficients::Smpte170M))
            .debug(false)
    }

    pub fn open(fps: u32, bitrate_kbps: u32) -> Result<Self> {
        Self::open_for(fps, bitrate_kbps, false)
    }

    fn open_for(fps: u32, bitrate_kbps: u32, resampled: bool) -> Result<Self> {
        let api = openh264::OpenH264API::from_source();
        let bitrate_kbps = bitrate_kbps.clamp(400, 8000);
        let cfg = Self::build_config(fps, bitrate_kbps, resampled);
        let encoder = openh264::encoder::Encoder::with_api_config(api, cfg)
            .map_err(|e| anyhow!("OpenH264 encoder init failed: {e:?}"))?;
        Ok(Self {
            encoder,
            last_attempt: None,
            codec_ms: 0,
            last_picture: None,
            target_kbps: bitrate_kbps,
            fps,
            resampled,
        })
    }

    pub fn set_bitrate(&mut self, kbps: u32) -> bool {
        let target = kbps.clamp(400, 8000);
        if self.last_attempt.is_some() && self.update_live(target) {
            self.target_kbps = target;
            return true;
        }
        // No codec context exists until the first successful encode. A codec
        // that declines a live update must also start with a consistent pair.
        if let Ok(fresh) = Self::open_for(self.fps, target, self.resampled) {
            *self = fresh;
            return true;
        }
        false
    }

    fn update_live(&mut self, kbps: u32) -> bool {
        use openh264_sys2::{
            SBitrateInfo, ENCODER_OPTION_BITRATE, ENCODER_OPTION_MAX_BITRATE, SPATIAL_LAYER_0,
            SPATIAL_LAYER_ALL,
        };
        // The Rust codec initializes the single spatial layer's maximum to
        // the starting bitrate. OpenH264 validates target <= maximum after
        // *each* option, so grow the ceiling first and lower it last.
        let ceiling = (ENCODER_OPTION_MAX_BITRATE, SPATIAL_LAYER_0);
        let target = (ENCODER_OPTION_BITRATE, SPATIAL_LAYER_ALL);
        let updates = if kbps > self.target_kbps {
            [ceiling, target]
        } else {
            [target, ceiling]
        };
        updates.into_iter().all(|(option, layer)| {
            let mut value = SBitrateInfo {
                iLayer: layer,
                iBitrate: (kbps * 1000) as i32,
            };
            // SAFETY: the initialized encoder is exclusively borrowed. Both
            // options read SBitrateInfo synchronously without retaining it.
            unsafe {
                self.encoder
                    .raw_api()
                    .set_option(option, std::ptr::from_mut(&mut value).cast())
                    == 0
            }
        })
    }

    fn allow_skip(&mut self, mut allow: bool) -> bool {
        // SAFETY: the initialized encoder is exclusively borrowed. OpenH264
        // copies this bool during the synchronous call.
        unsafe {
            self.encoder.raw_api().set_option(
                openh264_sys2::ENCODER_OPTION_RC_FRAME_SKIP,
                std::ptr::from_mut(&mut allow).cast(),
            ) == 0
        }
    }

    pub fn encode(&mut self, planes: &I420Planes, force_idr: bool) -> Result<Vec<u8>> {
        self.encode_at(planes, force_idr, std::time::Instant::now())
    }

    fn encode_at(
        &mut self,
        planes: &I420Planes,
        force_idr: bool,
        now: std::time::Instant,
    ) -> Result<Vec<u8>> {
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
        // The OpenH264 timestamp controller treats zero as unset. It also
        // replaces gaps over one second with a single nominal frame interval.
        // Keep the codec's clock monotonic and inside its supported range.
        // The RTP clock is separate and always uses actual capture time.
        let step = self.last_attempt.map_or(1, |at| {
            now.saturating_duration_since(at).as_millis().clamp(1, 1000) as u64
        });
        let elapsed = openh264::Timestamp::from_millis(self.codec_ms + step);
        // The RTP writer may already have spent seconds pacing a large
        // IDR. Do not also spend seconds skipping the following pictures.
        // Permit the next picture after a quarter second. An already queued
        // skip may consume one tick, so only advance the clock on output.
        // Every byte still passes through the pacer, including in a preview.
        let resume = self.last_picture.is_some_and(|t| {
            now.saturating_duration_since(t) >= std::time::Duration::from_millis(250)
        }) && self.allow_skip(false);
        let result = self
            .encoder
            .encode_at(&yuv, elapsed)
            .map(|frame| frame.to_vec());
        if resume {
            anyhow::ensure!(self.allow_skip(true), "OpenH264 frame skipping unavailable");
        }
        let bitstream = result.map_err(|e| anyhow!("OpenH264 encode failed: {e:?}"))?;
        self.last_attempt = Some(now);
        self.codec_ms += step;
        if !bitstream.is_empty() {
            self.last_picture = Some(now);
        }
        Ok(bitstream)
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
#[path = "../../../../../tests/regression/screen/unit/puppyone_stream/encoder.rs"]
mod unit_tests;
