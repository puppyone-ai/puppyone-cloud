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
    window.skipped();
    window.coalesced();
    let mut report = || {
        serde_json::from_str::<serde_json::Value>(&window.report(
            Duration::from_secs(2),
            (1920, 1080),
            3400,
            24,
            11,
            Some(3700),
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
    assert_eq!(r["skipped"], 1);
    assert_eq!(r["budget_kbps"], 3700);
    assert_eq!(r["coalesced"], 1);
    assert_eq!(report()["coalesced"], 0);
    assert_eq!(r["probe"], true);
    assert_eq!(r["encode_us"], 12000);
    assert_eq!(r["write_us"], 18000);
    assert_eq!(r["fps_limit"], 24);
    assert_eq!(report()["fps"], 0);
    assert_eq!(report()["encode_us"], 0);
}

#[test]
fn secondary_bitrate_stays_bounded_after_clean_feedback_and_resizes() {
    let mut rate = BitrateController::for_stream(StreamPlan::new(crate::Access::Preview, 30, 4000));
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
    let primary = BitrateController::for_stream(StreamPlan::new(crate::Access::View, 30, 4000));
    assert_eq!(primary.current_kbps(), 4000);
}

#[test]
fn primary_detail_is_conditional_and_only_clean_feedback_increases_the_target() {
    use crate::Access::*;
    for (access, start, edge, ceiling, fps) in [
        (View, 4000, 2560, 4000, 20),
        (Control, 4000, 2560, 4000, 20),
        (Control, 900, 1920, 4000, 20),
        (VirtualDesktop, 4000, 1920, 6000, 60),
        (Preview, 4000, 512, 600, 6),
    ] {
        let plan = StreamPlan::new(access, u32::MAX, start);
        assert_eq!((plan.scalable_edge, plan.fps), (edge, fps));
        if edge == 2560 {
            let fallback = plan.fallback().unwrap();
            assert_eq!(fallback.scalable_edge, 1920);
            assert_eq!(fallback.access, access);
            assert!(fallback.fallback().is_none());
        } else {
            assert!(plan.fallback().is_none());
        }
        let mut rate = BitrateController::for_stream(plan);
        let initial = rate.update_dims(1024, 768);
        assert_eq!(rate.update_dims(2560, 1662), initial);
        let now = Instant::now();
        for second in 0..64 {
            rate.on_receiver_report(0, now + Duration::from_secs(second));
        }
        assert_eq!(rate.current_kbps(), ceiling);
        assert_eq!(rate.update_dims(1920, 1246), ceiling.min(6000));
        let low = rate.on_receiver_report(32, now + Duration::from_secs(65));
        assert_eq!(rate.update_dims(3840, 2160), low);
    }
    assert_eq!(StreamPlan::new(View, 0, 0).fps, 5);
}

#[test]
fn timing_echo_is_rate_limited_and_never_replays_an_input_command() {
    let mut replies = ProbeReplies::default();
    let now = Instant::now();
    let ping = br#"{"t":"ping","n":7}"#;
    assert!(crate::input::parse_input_message(ping).is_none());
    for payload in [
        br#"{"t":"p","m":1,"x":0,"y":0}"#.as_slice(),
        br#"{"t":"ping","n":7,"s":42}"#,
        br#"{"t":"ping","n":-1}"#,
        &[0; 65],
    ] {
        assert_eq!(replies.reply(payload, now), None);
    }
    let pong = replies.reply(ping, now).unwrap();
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&pong).unwrap(),
        serde_json::json!({"t":"pong","n":7})
    );
    assert!(replies
        .reply(ping, now + Duration::from_millis(999))
        .is_none());
    assert!(replies.reply(ping, now + Duration::from_secs(1)).is_some());
}

#[test]
fn rapid_clean_reports_neither_undo_a_cut_nor_inflate_the_target() {
    let t = Instant::now();
    let mut c = BitrateController::new(2500, 1920, 1080);
    for _ in 0..100 {
        c.on_receiver_report(0, t);
    }
    assert_eq!(c.current_kbps(), 2800);
    let low = c.on_nack_burst(12, t);
    for _ in 0..100 {
        c.on_receiver_report(0, t + Duration::from_secs(1));
    }
    assert_eq!(c.current_kbps(), low);
    assert!(c.on_receiver_report(0, t + Duration::from_secs(2)) > low);
}

#[test]
fn an_idle_desktop_does_not_prove_spare_path_capacity() {
    let t = Instant::now();
    let mut c = BitrateController::new(1700, 1920, 1080);
    c.path_kbps = Some(2000);
    for i in 0..80 {
        c.on_receiver_report(0, t + Duration::from_secs(i));
    }
    assert_eq!(c.current_kbps(), 1700);
    let active = t + Duration::from_secs(81);
    for _ in 0..80 {
        c.delivery.record(active, 1250);
    }
    c.on_receiver_report(0, active);
    c.on_receiver_report(0, active);
    assert!(c.current_kbps() > 1700);
    assert!(c.current_kbps() < 1800);
}

#[test]
fn limits_never_feed_back_as_demand_or_raise_a_preview_to_primary_quality() {
    let plan = StreamPlan::new(crate::Access::Preview, 30, 4000);
    let mut c = BitrateController::for_stream(plan);
    c.assign(Limit { video_kbps: 160 });
    assert_eq!(c.capture_limit(plan.fps), 2);
    assert_eq!(c.current_kbps(), 400);
    assert_eq!(c.pacing_kbps(false), 160);
    assert_eq!(c.report(Instant::now()).video_demand_kbps, 500);
    c.assign(Limit { video_kbps: 0 });
    assert!(c.paused());
    assert!(c.pacing_kbps(false) > 0);
    c.assign(Limit::UNLIMITED);
    assert!(!c.paused());
    assert_eq!(c.capture_limit(plan.fps), 6);
    assert_eq!(c.current_kbps(), 500);
    c.assign(Limit { video_kbps: 8000 });
    assert_eq!(c.update_dims(3840, 2160), 500);
}

#[test]
fn a_dense_first_picture_is_bounded_without_changing_its_geometry_or_later_budget() {
    let plan = StreamPlan::new(crate::Access::Control, 30, 4000);
    let mut c = BitrateController::for_stream(plan);
    assert_eq!(
        plan.opening_kbps(c.update_dims(2560, 1662), 2560, 1662),
        2200
    );
    assert_eq!(plan.opening_kbps(1000, 2560, 1662), 1000);
    assert_eq!(plan.opening_kbps(3200, 1024, 768), 3200);
    assert_eq!(c.current_kbps(), 4000);
    assert_eq!(plan.scalable_edge, 2560);
}

#[test]
fn only_an_active_primary_can_probe_and_a_probe_alone_cannot_raise_demand() {
    use crate::delivery::Sample;
    let t = Instant::now();
    let mut main = BitrateController::new(4000, 2560, 1662);
    main.assign(Limit { video_kbps: 600 });
    main.on_sample(Sample::Stretch(600), t);
    assert_eq!(main.current_kbps(), 600);
    assert_eq!(main.probe_packets(t, 10, false, false), 0);
    main.on_sample(Sample::Stretch(4000), t);
    assert_eq!(main.path_kbps, Some(600));
    main.delivery.record(t, 1200);
    let later = t + Duration::from_secs(3);
    assert_eq!(main.probe_packets(later, 30, false, false), 8);
    main.on_sample(Sample::Probe(12000), later);
    assert_eq!(main.path_kbps, Some(900));
    main.assign(Limit::UNLIMITED);
    assert_eq!(main.current_kbps(), 600);
    main.on_receiver_report(0, later);
    main.on_receiver_report(0, later);
    assert_eq!(main.current_kbps(), 765);
    let mut thumbnail =
        BitrateController::for_stream(StreamPlan::new(crate::Access::Preview, 30, 4000));
    thumbnail.path_kbps = Some(400);
    assert_eq!(thumbnail.probe_packets(later, 100, false, false), 0);
}

#[test]
fn severe_loss_invalidates_the_group_ceiling_even_when_no_twcc_window_survives() {
    let now = Instant::now();
    let mut main = BitrateController::new(4000, 2560, 1662);
    main.on_sample(crate::delivery::Sample::Probe(4100), now);
    main.assign(Limit { video_kbps: 2800 });
    main.on_nack_burst(15, now);
    main.on_receiver_report(224, now + Duration::from_millis(100));
    assert_eq!(main.current_kbps(), 600);
    let later = now + Duration::from_secs(5);
    assert_eq!(main.report(later).path_kbps, Some(706));
    main.on_receiver_report(0, later);
    main.on_receiver_report(0, later);
    assert_eq!(main.current_kbps(), 600);
    main.delivery.record(later, 1200);
    assert_eq!(main.probe_packets(later, 4, false, false), 4);
}

#[test]
fn a_recovery_picture_can_remeasure_without_replenishing_burst_credit() {
    let t = Instant::now();
    let mut main = BitrateController::new(4000, 2560, 1662);
    assert_eq!(main.probe_packets(t, 80, true, true), 16);
    for _ in 0..16 {
        main.delivery.record(t, 1200);
    }
    let now = t + Duration::from_secs(4);
    main.on_sample(crate::delivery::Sample::Probe(4000), now);
    main.on_receiver_report(248, now);
    assert_eq!(main.probe_packets(now, 80, false, false), 0);
    assert_eq!(main.probe_packets(now, 80, false, true), 8);
    assert_eq!(
        main.probe_packets(now + Duration::from_millis(800), 80, false, true),
        0
    );
    assert_eq!(main.recovery_kbps(), main.pacing_kbps(false));
    main.on_sample(crate::delivery::Sample::Probe(4000), now);
    assert_eq!(main.current_kbps(), 600);
    assert_eq!(main.recovery_kbps(), 1800);
    assert_eq!(main.retry_probe(now + Duration::from_secs(1), 80, true), 0);
    assert!(main.pacing_kbps(true) <= 1200);
    main.assign(Limit { video_kbps: 660 });
    assert!(main.recovery_kbps() <= 660);
    main.assign(Limit::UNLIMITED);
    main.on_sample(crate::delivery::Sample::Stretch(900), now);
    assert_eq!(main.recovery_kbps(), main.pacing_kbps(false));
    assert_eq!(main.retry_probe(now + Duration::from_secs(1), 80, true), 8);
}

#[test]
fn desktop_has_one_motion_budget_and_can_pace_faster_only_on_a_measured_path() {
    use crate::delivery::Sample;
    use crate::Access::*;
    let defaults = crate::peer::StreamOptions::desktop("test".into());
    assert_eq!((defaults.fps, defaults.bitrate_kbps), (20, 4000));
    assert!(!defaults.test_pattern);
    let now = Instant::now();
    for access in [View, Control] {
        let plan = StreamPlan::new(access, 60, 10000);
        let mut rate = BitrateController::for_stream(plan);
        assert_eq!(plan.fps, defaults.fps);
        assert_eq!(rate.current_kbps(), defaults.bitrate_kbps);
        assert_eq!(rate.pacing_kbps(false), 4800);
        rate.on_sample(Sample::Probe(10000), now);
        assert_eq!(rate.pacing_kbps(false), 8000);
        assert_eq!(rate.report(now).video_demand_kbps, 4000);
        rate.assign(Limit { video_kbps: 4200 });
        assert!(rate.pacing_kbps(false) <= 4200);
        rate.assign(Limit::UNLIMITED);
        rate.on_sample(Sample::Stretch(2000), now);
        assert!(rate.pacing_kbps(false) <= 1920);
        assert_eq!(rate.current_kbps(), 1700);
        rate.on_receiver_report(128, now);
        assert!(rate.pacing_kbps(false) <= rate.current_kbps() * 12 / 10);
    }
    for access in [Preview, VirtualDesktop] {
        let mut rate = BitrateController::for_stream(StreamPlan::new(access, 30, 4000));
        rate.on_sample(Sample::Probe(10000), now);
        assert_eq!(rate.pacing_kbps(false), rate.current_kbps() * 12 / 10);
    }
}
