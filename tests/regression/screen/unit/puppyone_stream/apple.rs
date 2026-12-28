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
        let encoded = encoder
            .encode(&pixels, index == 0 || index == 4, false)
            .unwrap();
        assert!(encoded.starts_with(&[0, 0, 0, 1]));
        assert!(
            encoded.capacity() <= encoded.len() + 16384,
            "size the Annex B allocation to the payload"
        );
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

#[test]
fn pointer_projects_the_negotiated_retina_size_into_global_quartz_points() {
    extern "C" {
        fn po_mac_pointer_location(
            w: u32,
            h: u32,
            x: i32,
            y: i32,
            left: f64,
            top: f64,
            width: f64,
            height: f64,
            px: &mut f64,
            py: &mut f64,
        ) -> bool;
    }
    for (pixels, expected, points) in [
        ((3024, 1964), (2560, 1662), (1512., 982.)),
        ((1964, 3024), (1662, 2560), (982., 1512.)),
        ((3840, 2160), (2560, 1440), (1920., 1080.)),
        ((1366, 768), (1366, 768), (1366., 768.)),
    ] {
        let (mut w, mut h) = (0, 0);
        let plan = crate::quality::StreamPlan::new(crate::Access::Control, 30, 4000);
        assert!(unsafe {
            po_mac_video_size(pixels.0, pixels.1, plan.scalable_edge, &mut w, &mut h)
        });
        assert_eq!((w, h), expected);
        let project = |x, y| {
            let mut p = (0., 0.);
            unsafe {
                po_mac_pointer_location(
                    w, h, x, y, -points.0, -140., points.0, points.1, &mut p.0, &mut p.1,
                )
            }
            .then_some(p)
        };
        assert_eq!(project(0, 0), Some((-points.0, -140.)));
        assert_eq!(
            project(w as i32 / 2, h as i32 / 2),
            Some((-points.0 / 2., points.1 / 2. - 140.))
        );
        assert_eq!(
            project(w as i32 - 1, h as i32 - 1),
            Some((-1., points.1 - 141.))
        );
        assert_eq!(project(-1, 0), None);
        assert_eq!(project(0, h as i32), None);
        assert_eq!(project(w as i32, 0), None);
    }
}

#[test]
fn only_idle_video_toolbox_pictures_use_a_bounded_elapsed_interval() {
    use std::time::Duration;
    let t = std::time::Instant::now();
    let mut clock = super::Presentation::default();
    assert_eq!(clock.advance(t, 30, false), 0);
    assert_eq!(clock.advance(t, 30, false), 1);
    assert_eq!(clock.advance(t + Duration::from_millis(500), 30, true), 16);
    assert_eq!(clock.advance(t + Duration::from_secs(1), 30, false), 17);
    assert_eq!(clock.advance(t + Duration::from_secs(9), 30, true), 32);
    assert_eq!(clock.advance(t + Duration::from_secs(9), 30, true), 33);
}
