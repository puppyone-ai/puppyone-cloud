//! One stable mapping between captured pixels, encoded pixels and input.
//! Hardware-scaled capture already maps its own coordinates. Only a software
//! reduction performed after capture needs the additional inverse transform.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) struct Geometry {
    pub source: (u32, u32),
    pub video: (u32, u32),
}

impl Geometry {
    pub fn new(source: (u32, u32)) -> Self {
        #[cfg(target_os = "windows")]
        return Self::software(source);
        #[cfg(not(target_os = "windows"))]
        Self {
            source,
            video: source,
        }
    }

    #[cfg(any(target_os = "windows", test))]
    pub(crate) fn software(source: (u32, u32)) -> Self {
        let (w, h) = source;
        let pixels = u64::from(w) * u64::from(h);
        // Keep ordinary and QHD desktops at native resolution. Above this
        // point a software encoder can spend hundreds of milliseconds on
        // one scroll update. Fit a 1080p pixel budget in either orientation.
        // The long-edge limit also covers wide, shallow desktops.
        let video = if pixels > 2560 * 1800 || w.max(h) > 3840 {
            let scale = (1920.0 * 1080.0 / pixels as f64)
                .sqrt()
                .min(2560.0 / f64::from(w.max(h)));
            let side = |n| (f64::from(n) * scale).round() as u32 & !1;
            (side(w), side(h))
        } else {
            source
        };
        Self { source, video }
    }

    pub fn pointer(self, x: u16, y: u16) -> Option<(u16, u16)> {
        // Reject out-of-frame input before scaling. Map endpoints exactly:
        // a corner in the video must reach that corner of the granted screen.
        fn axis(p: u16, encoded: u32, source: u32) -> Option<u16> {
            if u32::from(p) >= encoded || encoded < 2 || source < 2 {
                return None;
            }
            let end = u64::from(encoded - 1);
            let n = u64::from(p) * u64::from(source - 1);
            u16::try_from((n + end / 2) / end).ok()
        }
        Some((
            axis(x, self.video.0, self.source.0)?,
            axis(y, self.video.1, self.source.1)?,
        ))
    }
}

#[cfg(any(target_os = "windows", all(test, feature = "codec-probes")))]
#[derive(Default)]
pub(crate) struct Scaler {
    resizer: fast_image_resize::Resizer,
    pixels: Vec<u8>,
}

#[cfg(any(target_os = "windows", all(test, feature = "codec-probes")))]
impl Scaler {
    // Resize only pictures selected for encoding, after the raw damage
    // comparison. Reuse the filter workspace and destination across frames.
    pub fn fit<'a>(&'a mut self, data: &'a [u8], geometry: Geometry) -> anyhow::Result<&'a [u8]> {
        use fast_image_resize::{
            images::{Image, ImageRef},
            FilterType, PixelType, ResizeAlg, ResizeOptions,
        };
        if geometry.video == geometry.source {
            return Ok(data);
        }
        let (w, h) = geometry.source;
        let (vw, vh) = geometry.video;
        let input = ImageRef::new(w, h, data, PixelType::U8x4)?;
        self.pixels.resize(vw as usize * vh as usize * 4, 0);
        let mut output = Image::from_slice_u8(vw, vh, &mut self.pixels, PixelType::U8x4)?;
        // DXGI alpha is not a coverage mask. Treat it as an unused channel.
        self.resizer.resize(
            &input,
            &mut output,
            &ResizeOptions::new()
                .resize_alg(ResizeAlg::Convolution(FilterType::Bilinear))
                .use_alpha(false),
        )?;
        Ok(&self.pixels)
    }
}

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/unit/puppyone_stream/geometry.rs"]
mod unit_tests;
