use super::*;

#[test]
fn depacketizes_single_stap_a_and_fu_a_nals() {
    let mut dep = RtpH264Depacketizer::default();
    // Single NAL (SPS type 7)
    let nals = dep.push_payload(&[0x67, 0x42, 0xc0]);
    assert_eq!(nals, vec![vec![0, 0, 0, 1, 0x67, 0x42, 0xc0]]);

    // STAP-A containing 2 NALs
    let stap = [24u8, 0, 2, 0x67, 0x11, 0, 2, 0x68, 0x22];
    let nals = dep.push_payload(&stap);
    assert_eq!(
        nals,
        vec![vec![0, 0, 0, 1, 0x67, 0x11], vec![0, 0, 0, 1, 0x68, 0x22],]
    );

    // FU-A (IDR type 5, NRI=3 => 0x65)
    let f1 = [0x7c, 0x85, 0xaa, 0xbb]; // start=1, end=0, type=5
    let f2 = [0x7c, 0x45, 0xcc]; // start=0, end=1, type=5
    assert!(dep.push_payload(&f1).is_empty());
    let nals = dep.push_payload(&f2);
    assert_eq!(nals, vec![vec![0, 0, 0, 1, 0x65, 0xaa, 0xbb, 0xcc]]);
}

#[test]
fn encodes_spec_valid_png_signature_and_chunks() {
    let rgb = [255u8, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255];
    let png = encode_rgb_png(2, 2, &rgb);
    assert_eq!(&png[0..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
    assert_eq!(&png[12..16], b"IHDR");
    assert!(png.windows(4).any(|w| w == b"IDAT"));
    assert!(png.ends_with(&[0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xae, 0x42, 0x60, 0x82]));
}
