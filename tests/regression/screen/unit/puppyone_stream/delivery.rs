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

#[test]
fn coarse_timer_wakeups_do_not_throttle_a_continuously_busy_track() {
    // 1250 bytes at 5 Mbps occupy 2 ms. Round every scheduled sleep up
    // to a 15.625 ms tick, including the first sleep of each new burst.
    let mut pacer = Pacer::default();
    let start = Instant::now();
    let mut now = start;
    let tick_us = 15_625;
    for _ in 0..500 {
        let due = pacer.schedule(now, 1250, 5000);
        if due > now {
            let us = (due - start).as_micros() as u64;
            now = start + Duration::from_micros(us.div_ceil(tick_us) * tick_us);
        }
    }
    assert!((998..=1014).contains(&(now - start).as_millis()));
}

#[test]
fn a_fast_track_cannot_spend_a_whole_late_tick_as_a_burst() {
    let mut pacer = Pacer::default();
    let start = Instant::now();
    pacer.schedule(start, 1250, 16000);
    let wake = start + Duration::from_millis(90);
    let mut bytes = 0;
    for _ in 0..100 {
        if pacer.schedule(wake, 1250, 16000) > wake {
            break;
        }
        bytes += 1250;
    }
    assert!((1250..=20 * 1024).contains(&bytes));
}
