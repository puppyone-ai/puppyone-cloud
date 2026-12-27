use super::*;

#[test]
fn bgra_to_i420_full_range_matches_bt601_primaries() {
    let mut planes = I420Planes::new(2, 2);
    // Pure white BGRA -> Y=255, Cb=128, Cr=128.
    let white = [255u8, 255, 255, 255].repeat(4);
    planes.fill_from_bgra(&white, 2, 2).unwrap();
    assert_eq!(planes.y, vec![255, 255, 255, 255]);
    assert_eq!(planes.u, vec![128]);
    assert_eq!(planes.v, vec![128]);

    // Pure red BGRA ([0, 0, 255, 255]) -> Y≈76, Cb≈85, Cr≈255.
    let red = [0u8, 0, 255, 255].repeat(4);
    planes.fill_from_bgra(&red, 2, 2).unwrap();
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

#[test]
fn converter_reuses_planes_and_rejects_incomplete_or_odd_surfaces() {
    let mut planes = I420Planes::new(126, 66);
    let y = planes.y.as_ptr();
    let input = [67u8, 186, 39, 255].repeat(126 * 66);
    planes.fill_from_bgra(&input, 126, 66).unwrap();
    assert_eq!(planes.y.as_ptr(), y);
    for (plane, expected) in [(&planes.y, 128), (&planes.u, 93), (&planes.v, 64)] {
        assert!(
            plane.iter().all(|sample| sample.abs_diff(expected) <= 2),
            "{expected} vs {}",
            plane[0]
        );
    }
    assert!(planes.fill_from_bgra(&input[1..], 126, 66).is_err());
    assert!(planes.fill_from_bgra(&input, 125, 66).is_err());
    assert!(planes.fill_from_bgra(&input, u32::MAX - 1, 66).is_err());
    assert_eq!(planes.y.as_ptr(), y);
}

#[cfg(any(target_os = "windows", feature = "codec-probes"))]
#[test]
fn openh264_changes_a_live_target_without_discarding_reference_frames() {
    use openh264_sys2::{SBitrateInfo, ENCODER_OPTION_BITRATE, SPATIAL_LAYER_ALL};
    let mut enc = OpenH264Encoder::open(30, 4000).unwrap();
    assert!(enc.set_bitrate(2500));
    let mut planes = I420Planes::new(640, 360);
    planes.y.fill(160);
    let key = enc.encode(&planes, true).unwrap();
    let contains = |bytes: &[u8], kind| {
        bytes
            .windows(4)
            .any(|n| n[..3] == [0, 0, 1] && n[3] & 31 == kind)
    };
    assert!(contains(&key, 5));
    for kbps in [1200, 5000, 400, 8000] {
        assert!(enc.set_bitrate(kbps), "rate {kbps}");
        assert!(
            enc.last_attempt.is_some(),
            "unexpected reinitialization at {kbps}"
        );
        let mut target = SBitrateInfo {
            iLayer: SPATIAL_LAYER_ALL,
            iBitrate: 0,
        };
        // SAFETY: the initialized codec copies the target to this typed output.
        assert_eq!(
            unsafe {
                enc.encoder.raw_api().get_option(
                    ENCODER_OPTION_BITRATE,
                    std::ptr::from_mut(&mut target).cast(),
                )
            },
            0
        );
        assert_eq!(target.iBitrate, (kbps * 1000) as i32);
        planes.y[0] ^= 255;
        let next = enc.encode(&planes, false).unwrap();
        assert!(!contains(&next, 5), "unsolicited IDR at {kbps} kbps");
    }
    let after = enc.encode(&planes, true).unwrap();
    assert!(contains(&after, 5));
}

#[cfg(any(target_os = "windows", feature = "codec-probes"))]
#[test]
fn paced_software_picture_resumes_once_then_restores_codec_skipping() {
    use openh264_sys2::{SEncParamExt, ENCODER_OPTION_SVC_ENCODE_PARAM_EXT};
    use std::time::{Duration, Instant};

    let mut enc = OpenH264Encoder::open(30, 600).unwrap();
    let mut planes = I420Planes::new(1024, 768);
    for (i, sample) in planes.y.iter_mut().enumerate() {
        *sample = (i.wrapping_mul(37) ^ (i >> 3)) as u8;
    }
    let paced = Instant::now();
    let key = enc.encode_at(&planes, true, paced).unwrap();
    assert!(!key.is_empty());
    let after_wait = paced + Duration::from_millis(500);
    planes.y[..256].fill(192);
    // OpenH264 may have already queued one skip after the oversized IDR.
    // The next capture tick must be able to resume without resetting the GOP.
    let first = enc.encode_at(&planes, false, after_wait).unwrap();
    let resumed = if first.is_empty() {
        assert_eq!(enc.last_picture, Some(paced));
        enc.encode_at(&planes, false, after_wait + Duration::from_millis(50))
            .unwrap()
    } else {
        first
    };
    assert!(!resumed.is_empty());
    assert!(enc.last_picture.unwrap() > paced);
    assert!(!resumed
        .windows(4)
        .any(|n| n[..3] == [0, 0, 1] && n[3] & 31 == 5));

    let mut config = SEncParamExt::default();
    // SAFETY: the codec copies one complete SEncParamExt to this output.
    let status = unsafe {
        enc.encoder.raw_api().get_option(
            ENCODER_OPTION_SVC_ENCODE_PARAM_EXT,
            std::ptr::from_mut(&mut config).cast(),
        )
    };
    assert_eq!(status, 0);
    assert!(config.bEnableFrameSkip);
    assert_eq!(config.iRCMode, openh264_sys2::RC_TIMESTAMP_MODE);
    assert_eq!((config.iMinQp, config.iMaxQp), (26, 40));
}

#[cfg(any(target_os = "windows", feature = "codec-probes"))]
#[test]
fn openh264_accounts_for_the_time_spent_delivering_moving_pictures() {
    use std::time::{Duration, Instant};
    let (w, h) = (960, 540);
    let mut enc = OpenH264Encoder::open(30, 600).unwrap();
    let mut frame = I420Planes::new(w, h);
    let start = Instant::now();
    for (i, pixel) in frame.y.iter_mut().enumerate() {
        let (x, y) = (i % w as usize, i / w as usize);
        *pixel = if x % 9 < 3 && y % 17 < 11 && x < 320 + (y / 17 * 31 + x / 9 * 37) % 370 {
            45
        } else {
            225
        };
    }
    assert!(!enc.encode_at(&frame, true, start).unwrap().is_empty());
    let mut sent = 0;
    // The writer has room for one new picture every 80 ms. No capture
    // calls arrive while it is full. Each step scrolls a page by 55 rows.
    for tick in 1..=36 {
        frame.y.rotate_left(w as usize * 55);
        let time = start + Duration::from_millis(80 * tick);
        let packet = enc.encode_at(&frame, false, time).unwrap();
        sent += usize::from(!packet.is_empty());
    }
    assert!(
        sent >= 30,
        "only {sent} scroll updates in 36 available slots"
    );
}

#[cfg(any(target_os = "windows", feature = "codec-probes"))]
#[test]
fn filtered_scroll_does_not_trigger_repeated_scene_cut_keys() {
    use std::time::{Duration, Instant};
    let mut enc = OpenH264Encoder::open_for(30, 2000, true).unwrap();
    let mut frame = I420Planes::new(640, 360);
    let contains_idr = |bytes: &[u8]| {
        bytes
            .windows(4)
            .any(|n| n[..3] == [0, 0, 1] && n[3] & 31 == 5)
    };
    let start = Instant::now();
    let mut updates = 0;
    for tick in 0..24 {
        // Simulate text moving by a fractional number of output pixels.
        // A new filter phase changes edge values throughout the desktop.
        for (i, y) in frame.y.iter_mut().enumerate() {
            let line = i / 640 + (tick * 53 / 2) as usize;
            *y = if line % 19 < 13 && i % 9 < 3 {
                if tick % 2 == 0 {
                    35
                } else {
                    63
                }
            } else {
                224
            };
        }
        if tick == 12 {
            assert!(enc.set_bitrate(3000));
        }
        let key = tick == 0 || tick == 23;
        let time = start + Duration::from_millis(80 * tick);
        let packet = enc.encode_at(&frame, key, time).unwrap();
        assert_eq!(
            contains_idr(&packet),
            key,
            "unexpected key decision on tick {tick}"
        );
        updates += usize::from(!packet.is_empty());
    }
    assert!(updates >= 20);
}

#[cfg(any(target_os = "windows", feature = "codec-probes"))]
#[test]
fn desktop_keepalive_gap_cannot_reset_the_software_rate_clock() {
    use std::time::{Duration, Instant};
    let mut enc = OpenH264Encoder::open(20, 4000).unwrap();
    let mut frame = I420Planes::new(128, 96);
    let start = Instant::now();
    for (tick, codec_ms) in [
        (0, 1),
        (50, 51),
        (1110, 1051),
        (1160, 1101),
        (81160, 2101),
        (81210, 2151),
    ] {
        frame.y[0] ^= 255;
        let bytes = enc
            .encode_at(&frame, tick == 0, start + Duration::from_millis(tick))
            .unwrap();
        assert!(!bytes.is_empty());
        assert_eq!(enc.codec_ms, codec_ms);
    }
}
