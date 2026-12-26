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
