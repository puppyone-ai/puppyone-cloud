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
