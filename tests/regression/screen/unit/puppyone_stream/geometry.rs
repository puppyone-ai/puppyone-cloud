use super::*;

#[test]
fn ordinary_software_desktops_and_small_previews_keep_native_pixels() {
    for dims in [
        (512, 288),
        (1920, 1080),
        (2560, 1440),
        (2560, 1662),
        (1662, 2560),
    ] {
        let geometry = Geometry::software(dims);
        assert_eq!(geometry.video, dims);
        assert_eq!(geometry.pointer(140, 80), Some((140, 80)));
    }
}

#[test]
fn oversized_desktops_have_even_pixels_and_exact_edges_in_both_orientations() {
    for (source, video) in [
        ((3840, 2160), (1920, 1080)),
        ((2160, 3840), (1080, 1920)),
        ((5120, 2880), (1920, 1080)),
        ((5120, 1440), (2560, 720)),
    ] {
        let geometry = Geometry::software(source);
        assert_eq!(geometry.video, video);
        assert_eq!(geometry.pointer(0, 0), Some((0, 0)));
        let (w, h) = (video.0 as u16, video.1 as u16);
        assert_eq!(
            geometry.pointer(w - 1, h - 1),
            Some((source.0 as u16 - 1, source.1 as u16 - 1))
        );
        assert_eq!(geometry.pointer(w, 0), None);
        assert_eq!(geometry.pointer(0, h), None);
        let mut last = 0;
        for x in 1..w {
            let (px, _) = geometry.pointer(x, h / 2).unwrap();
            assert!(px > last);
            last = px;
        }
    }
}

#[cfg(any(target_os = "windows", feature = "codec-probes"))]
#[test]
fn scaling_reuses_storage_and_ignores_undefined_dxgi_alpha() {
    let mut scaler = Scaler::default();
    let geometry = Geometry {
        source: (64, 32),
        video: (32, 16),
    };
    let mut bytes = [64, 128, 240, 0].repeat(64 * 32);
    let first = scaler.fit(&bytes, geometry).unwrap();
    assert_eq!(first.len(), 32 * 16 * 4);
    assert!(first.chunks_exact(4).all(|p| p[..3] == [64, 128, 240]));
    let ptr = first.as_ptr();
    bytes.fill(99);
    let next = scaler.fit(&bytes, geometry).unwrap();
    assert_eq!(ptr, next.as_ptr());
    assert_eq!(next[0], 99);
    assert!(scaler.fit(&bytes[..20], geometry).is_err());
    let original = Geometry::software((64, 32));
    assert_eq!(
        scaler.fit(&bytes, original).unwrap().as_ptr(),
        bytes.as_ptr()
    );
}
