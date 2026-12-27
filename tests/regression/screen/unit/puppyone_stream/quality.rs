use super::*;

#[test]
fn intermittent_loss_is_not_a_clean_recovery() {
    let now = Instant::now();
    let mut c = BitrateController::new(2500, 1440, 900);
    for loss in [0, 2, 0, 1, 0] {
        assert_eq!(c.on_receiver_report(loss, now), 2500);
    }
    assert_eq!(c.on_receiver_report(0, now), 2800);
    c.on_receiver_report(128, now);
    assert_eq!(c.last_loss_permille(), 500);
}

#[test]
fn first_frame_and_resizes_respect_the_slow_link_budget() {
    let mut c = BitrateController::before_first_frame(900);
    assert_eq!(c.update_dims(1024, 768), 900);
    let now = Instant::now();
    let low = c.on_nack_burst(6, now);
    assert_eq!(c.update_dims(1920, 1246), low);
    assert_eq!(c.update_dims(1024, 768), low);
}

#[test]
fn missing_feedback_does_not_repeat_a_cut_or_prove_recovery() {
    let mut c = BitrateController::new(4000, 1920, 1080);
    let t = Instant::now();
    assert_eq!(c.take_loss(), None);
    c.on_receiver_report(20, t);
    c.on_receiver_report(0, t);
    assert_eq!(c.take_loss(), Some(78));
    assert_eq!(c.take_loss(), None);
    c.on_receiver_report(0, t);
    assert_eq!(c.take_loss(), Some(0));
}

#[test]
fn frame_counters_keep_the_old_wire_fields_and_split_costs_per_sent_frame() {
    let mut window = FrameTimes::default();
    for t in [4, 8] {
        let cost = Duration::from_millis(t);
        window.sent(cost, cost * 2, cost * 3);
    }
    let mut report = || {
        serde_json::from_str::<serde_json::Value>(&window.report(
            Duration::from_secs(2),
            (1920, 1080),
            3400,
            24,
            11,
        ))
        .unwrap()
    };
    let r = report();
    assert_eq!(r["t"], "s");
    assert_eq!(
        (r["br"].as_u64(), r["fps"].as_u64(), r["loss"].as_u64()),
        (Some(3400), Some(1), Some(11))
    );
    assert_eq!(r["capture_us"], 6000);
    assert_eq!(r["encode_us"], 12000);
    assert_eq!(r["write_us"], 18000);
    assert_eq!(r["fps_limit"], 24);
    assert_eq!(report()["fps"], 0);
    assert_eq!(report()["encode_us"], 0);
}

#[test]
fn secondary_bitrate_stays_bounded_after_clean_feedback_and_resizes() {
    let mut rate = BitrateController::for_stream(4000, crate::Access::Preview);
    assert_eq!(rate.current_kbps(), 500);
    let now = Instant::now();
    for n in 0..50 {
        let current = rate.on_receiver_report(0, now + Duration::from_secs(n));
        assert!((400..=600).contains(&current));
        assert!(rate.update_dims(3840, 2160) <= 600);
    }
    assert_eq!(
        rate.on_receiver_report(255, now + Duration::from_secs(60)),
        408
    );
    assert_eq!(
        rate.on_receiver_report(255, now + Duration::from_secs(61)),
        400
    );
    let primary = BitrateController::for_stream(4000, crate::Access::View);
    assert_eq!(primary.current_kbps(), 4000);
}
