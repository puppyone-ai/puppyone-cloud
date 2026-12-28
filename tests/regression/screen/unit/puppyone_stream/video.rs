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

#[tokio::test]
async fn reserve_the_only_access_unit_until_the_last_packet_completes() {
    let (tx, mut rx) = mpsc::channel(1);
    let mut output = Output { tx, pending: None };
    let now = Instant::now();
    output.submit(vec![1, 2, 3], now, true).unwrap();
    let in_flight = rx.recv().await.unwrap();
    assert!(in_flight.key);
    assert_eq!(in_flight.bytes, [1, 2, 3]);
    assert!(output.busy());
    assert_eq!(output.poll(Duration::ZERO).unwrap(), None);
    // The transport already took the frame, yet the encoder cannot
    // queue a new reference until it knows whether this one was sent.
    assert!(output.submit(vec![4], now, false).is_err());
    let elapsed = Duration::from_millis(85);
    in_flight.complete.send((true, elapsed)).unwrap();
    assert_eq!(output.poll(Duration::ZERO).unwrap(), Some((true, elapsed)));
    assert!(!output.busy());
    output.submit(vec![5], now, false).unwrap();
    let skipped = rx.recv().await.unwrap();
    skipped.complete.send((false, elapsed)).unwrap();
    assert_eq!(output.poll(Duration::ZERO).unwrap(), Some((false, elapsed)));
    output.submit(vec![6], now, false).unwrap();
    drop(rx);
    assert!(output.poll(Duration::ZERO).is_err());
}
