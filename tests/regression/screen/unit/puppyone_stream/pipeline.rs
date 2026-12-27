use super::*;

#[test]
fn motion_refine_idle_and_loss_use_the_same_schedule_on_every_platform() {
    let t = Instant::now();
    let mut pace = Cadence::new(crate::Access::VirtualDesktop, t);
    assert_eq!(pace.choose(t, true, true), Some(Picture::Key));
    pace.submitted(Picture::Key, t);
    assert_eq!(pace.wait(t), SETTLE);
    assert_eq!(pace.choose(t, false, false), None);
    let moving = t + SETTLE;
    assert_eq!(pace.choose(moving, false, true), Some(Picture::Motion));
    pace.submitted(Picture::Motion, moving);
    pace.last_sent = moving;
    let settled = moving + SETTLE;
    assert_eq!(pace.choose(settled, true, false), Some(Picture::Key));
    // A skipped pass did not consume the intent.
    for _ in 0..2 {
        assert_eq!(pace.choose(settled, false, false), Some(Picture::Refine));
    }
    pace.submitted(Picture::Refine, settled);
    pace.last_sent = settled;
    assert_eq!(pace.wait(settled), IDLE);
    assert_eq!(pace.choose(settled + SETTLE, false, false), None);
    assert_eq!(
        pace.choose(settled + IDLE, false, false),
        Some(Picture::Keepalive)
    );
}

#[test]
fn idle_desktop_sends_a_single_refinement_but_wakes_immediately_on_change() {
    use crate::Access::*;
    let t = Instant::now();
    for access in [View, Control] {
        let mut pace = Cadence::new(access, t);
        pace.submitted(Picture::Motion, t);
        let end = t + Duration::from_millis(250);
        assert_eq!(pace.choose(end, false, false), Some(Picture::Refine));
        pace.submitted(Picture::Refine, end);
        pace.last_sent = end;
        assert_eq!(pace.wait(end), Duration::from_secs(1));
        for at in [50, 250, 500, 999] {
            let now = end + Duration::from_millis(at);
            assert_eq!(pace.choose(now, false, false), None);
            assert_eq!(pace.choose(now, false, true), Some(Picture::Motion));
            assert_eq!(pace.choose(now, true, false), Some(Picture::Key));
        }
        assert_eq!(
            pace.choose(end + Duration::from_secs(1), false, false),
            Some(Picture::Keepalive)
        );
    }
    assert_eq!(Cadence::new(Preview, t).wait(t), Duration::from_millis(500));
}
