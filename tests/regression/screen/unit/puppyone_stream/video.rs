use super::*;

#[test]
fn rtp_clock_assigns_the_idle_gap_to_the_right_frame() {
    let mut clock = VideoClock::default();
    let t = Instant::now();
    assert_eq!(clock.advance(t), 0);
    assert_eq!(clock.advance(t + Duration::from_millis(33)), 2970);
    assert_eq!(clock.advance(t + Duration::from_millis(533)), 45000);
    assert_eq!(clock.advance(t + Duration::from_millis(567)), 3060);
}

#[test]
fn long_desktop_sessions_wrap_without_losing_fractional_ticks() {
    let mut clock = VideoClock::default();
    let t = Instant::now();
    let mut sum = 0u64;
    for i in 0..=1000 {
        let elapsed = Duration::from_secs_f64(i as f64 / 29.97);
        sum += u64::from(clock.advance(t + elapsed));
        assert_eq!(sum, (elapsed.as_nanos() * 90_000 / 1_000_000_000) as u64);
    }
    let later = t + Duration::from_secs(48_000);
    clock.advance(later);
    assert_eq!(clock.advance(later + Duration::from_secs(1)), 90_000);
}

#[test]
fn real_packetizer_uses_capture_timestamps_even_after_fragmentation_and_idle() {
    use webrtc::{
        api::media_engine::MIME_TYPE_H264, rtp_transceiver::rtp_codec::RTCRtpCodecCapability,
    };
    let track = Arc::new(TrackLocalStaticRTP::new(
        RTCRtpCodecCapability {
            mime_type: MIME_TYPE_H264.to_owned(),
            clock_rate: VIDEO_HZ,
            ..Default::default()
        },
        "test".into(),
        "timing".into(),
    ));
    let mut sender = VideoSender::new(track).unwrap();
    let origin = Instant::now();
    let mut start = None;
    for (ms, ticks) in [(0, 0), (67, 6030), (567, 51030), (600, 54000)] {
        let mut access_unit = vec![0, 0, 0, 1, 0x65];
        access_unit.resize(MTU * 3, 0x55);
        let packets = sender
            .packetize(access_unit, origin + Duration::from_millis(ms))
            .unwrap();
        assert!(packets.len() > 1);
        for (i, packet) in packets.iter().enumerate() {
            let first = *start.get_or_insert(packet.header.timestamp);
            assert_eq!(packet.header.timestamp.wrapping_sub(first), ticks);
            assert_eq!(packet.header.marker, i == packets.len() - 1);
        }
    }
}
