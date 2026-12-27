use super::*;

#[test]
fn motion_refine_idle_and_loss_use_the_same_schedule_on_every_platform() {
    let t = Instant::now();
    let mut pace = Cadence {
        last_sent: t,
        refine_after: None,
    };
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
