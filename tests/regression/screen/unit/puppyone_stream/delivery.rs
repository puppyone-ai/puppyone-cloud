use super::*;

#[test]
fn a_large_frame_is_spread_over_time_and_idle_credit_is_bounded() {
    let mut pacer = Pacer::default();
    let start = Instant::now();
    let mut now = start;
    // 1250 bytes at 2 Mbps occupy exactly 5 ms.
    for _ in 0..200 {
        now = pacer.schedule(now, 1250, 2000);
    }
    assert_eq!(now - start, Duration::from_millis(995));
    let idle = now + Duration::from_secs(30);
    let due = pacer.schedule(idle, 1250, 1000);
    assert!(idle.saturating_duration_since(due) <= Duration::from_millis(5));
    assert!(pacer.schedule(idle, 1250, 1000) > idle);
}
