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

#[test]
fn a_preview_keeps_the_source_allocation_and_averages_its_pixels() {
    let mut bytes = vec![0; 1024 * 64 * 4];
    let original = bytes.as_ptr();
    for (index, pixel) in bytes.chunks_exact_mut(4).enumerate() {
        let x = (index % 1024) as u8;
        let y = (index / 1024) as u8;
        pixel.copy_from_slice(&[x, y, 200, 0]);
    }
    let mut frame = CapturedFrame::bgra(1024, 64, &mut bytes);
    frame.downsample_preview().unwrap();
    assert_eq!((frame.width, frame.height), (512, 32));
    let pixels = match &frame.pixels {
        Pixels::Bgra(bytes) => bytes,
        #[cfg(target_os = "macos")]
        _ => panic!("synthetic BGRA expected"),
    };
    assert_eq!(pixels.as_ptr(), original);
    assert_eq!(pixels.len(), 512 * 32 * 4);
    for (index, pixel) in pixels.chunks_exact(4).enumerate() {
        let x = (index % 512 * 2) as u8;
        let y = (index / 512 * 2) as u8;
        assert_eq!(pixel, [x + 1, y + 1, 200, 255]);
    }
}

#[test]
fn portrait_previews_stay_even_and_smaller_displays_keep_their_size() {
    for (width, height, expected) in [
        (1080, 1920, (288, 512)),
        (1920, 1080, (512, 288)),
        (160, 90, (160, 90)),
    ] {
        let mut pixels = vec![23; width as usize * height as usize * 4];
        let mut frame = CapturedFrame::bgra(width, height, &mut pixels);
        frame.downsample_preview().unwrap();
        assert_eq!((frame.width, frame.height), expected);
    }
    let mut partial = CapturedFrame::bgra(1024, 768, &mut vec![0; 12]);
    assert!(partial.downsample_preview().is_err());
}
