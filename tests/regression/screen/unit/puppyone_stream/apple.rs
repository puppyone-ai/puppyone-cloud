use super::*;

extern "C" {
    fn po_mac_video_size(width: u32, height: u32, limit: u32, w: &mut u32, h: &mut u32) -> bool;
}

#[test]
fn retina_uses_backing_pixels_without_upscaling_or_warping() {
    let mut size = (0, 0);
    for (width, height, expected) in [
        (3024, 1964, (1920, 1246)),
        (1964, 3024, (1246, 1920)),
        (3840, 2160, (1920, 1080)),
        (1080, 1920, (1080, 1920)),
        (1365, 769, (1364, 768)),
    ] {
        assert!(unsafe { po_mac_video_size(width, height, 1920, &mut size.0, &mut size.1) });
        assert_eq!(size, expected);
    }
    for (width, height) in [(0, 0), (1, 200), (5000, 10)] {
        assert!(!unsafe { po_mac_video_size(width, height, 1920, &mut size.0, &mut size.1) });
    }
}

#[test]
fn real_video_toolbox_accepts_the_retina_output_size_and_rate_change() {
    let (width, height) = (1920, 1246);
    let mut encoder = Encoder::open(width, height, 30, 4000).unwrap();
    let mut pixels = vec![0u8; width as usize * height as usize * 4];
    for (i, pixel) in pixels.chunks_exact_mut(4).enumerate() {
        let edge = if (i / 6 + i / (width as usize * 12)).is_multiple_of(2) {
            20
        } else {
            220
        };
        pixel.copy_from_slice(&[edge, edge, edge, 255]);
    }
    for index in 0..6 {
        if index == 3 {
            assert!(encoder.set_bitrate(1800));
        }
        let encoded = encoder.encode(&pixels, index == 0 || index == 4).unwrap();
        assert!(encoded.starts_with(&[0, 0, 0, 1]));
        if index == 0 || index == 4 {
            let types: Vec<u8> = encoded
                .windows(5)
                .filter(|window| window.starts_with(&[0, 0, 0, 1]))
                .map(|window| window[4] & 31)
                .collect();
            assert!(types.contains(&7) && types.contains(&8) && types.contains(&5));
        }
    }
}

#[test]
fn screen_capture_kit_can_produce_a_thumbnail_without_a_cpu_resize() {
    let mut size = (0, 0);
    let limit = crate::capture::PREVIEW_EDGE;
    assert!(unsafe { po_mac_video_size(3024, 1964, limit, &mut size.0, &mut size.1) });
    assert_eq!(size, (512, 332));
    assert!(unsafe { po_mac_video_size(1964, 3024, limit, &mut size.0, &mut size.1) });
    assert_eq!(size, (332, 512));
}
