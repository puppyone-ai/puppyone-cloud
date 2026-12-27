use super::*;
use webrtc::rtcp::transport_feedbacks::transport_layer_cc::RecvDelta;

fn report(base: u16, n: u16, us: i64) -> TransportLayerCc {
    let mut feedback = TransportLayerCc {
        base_sequence_number: base,
        packet_status_count: n,
        recv_deltas: vec![
            RecvDelta {
                delta: us,
                ..Default::default()
            };
            usize::from(n)
        ],
        ..Default::default()
    };
    feedback.recv_deltas[0].delta = 44_000;
    feedback
}

#[test]
fn real_sizes_and_arrival_deltas_measure_the_opening_train_only_once() {
    let mut link = Delivery::default();
    let now = Instant::now();
    assert_eq!(link.plan_train(now, 200, false), usize::from(TRAIN));
    for n in 0..TRAIN {
        assert_eq!(link.record(now, if n == 0 { 60 } else { 1250 }), n);
    }
    assert_eq!(link.plan_train(now, 1, false), 0);
    let mut feedback = report(0, TRAIN, 5000);
    assert_eq!(link.observe(&feedback, now), Some(Sample::Probe(2000)));
    assert_eq!(link.observe(&feedback, now), None);
    feedback.base_sequence_number = 7;
    assert_eq!(link.observe(&feedback, now), None);
}

#[test]
fn ignore_stale_partial_or_reordered_telemetry_and_source_limited_idle_gaps() {
    let mut link = Delivery::default();
    let t = Instant::now();
    for n in 0..64 {
        link.record(t + Duration::from_millis(10 * n), 1250);
    }
    let now = t + Duration::from_secs(1);
    let mut incomplete = report(0, 12, 10000);
    incomplete.recv_deltas.pop();
    assert_eq!(link.observe(&incomplete, now), None);
    assert_eq!(link.observe(&report(0, 12, -10), now), None);
    assert_eq!(
        link.observe(&report(0, 12, 10000), now + Duration::from_secs(4)),
        None
    );
    assert_eq!(link.observe(&report(16, 12, 10000), now), None);
    assert_eq!(
        link.observe(&report(28, 12, 20000), now),
        Some(Sample::Stretch(500))
    );
}

#[test]
fn a_sequence_wrap_never_rearms_the_startup_train() {
    let mut link = Delivery::default();
    let now = Instant::now();
    for _ in 0..65556 {
        link.record(now, 1250);
    }
    assert_eq!(link.plan_train(now, 1, false), 0);
    assert_eq!(
        link.observe(&report(65530, 12, 5000), now),
        Some(Sample::Stretch(2000))
    );
    assert_eq!(link.observe(&report(6, 6, 5000), now), None);
}

#[test]
fn maintenance_uses_existing_payload_and_matches_a_wrapped_subrange() {
    let mut link = Delivery::default();
    let now = Instant::now();
    link.next = 65530;
    link.record(now, 1250);
    assert_eq!(link.plan_train(now, 3, false), 0);
    assert_eq!(link.plan_train(now, 200, false), 8);
    for _ in 0..12 {
        link.record(now, 1250);
    }
    assert_eq!(
        link.observe(&report(65530, 13, 2500), now),
        Some(Sample::Probe(4000))
    );
    assert_eq!(link.plan_train(now + Duration::from_secs(2), 200, false), 0);
    assert_eq!(link.plan_train(now + Duration::from_secs(3), 7, false), 7);
}

#[test]
fn one_late_packet_does_not_simulate_a_sustained_bottleneck() {
    let mut link = Delivery::default();
    let now = Instant::now();
    for i in 0..12 {
        link.record(now + Duration::from_millis(i), 1250);
    }
    let mut burst = report(0, 12, 1000);
    burst.recv_deltas[7].delta = 44000;
    assert_eq!(link.observe(&burst, now + Duration::from_secs(1)), None);
}

#[test]
fn a_short_window_can_prove_a_severe_cliff_but_not_moderate_jitter() {
    let mut link = Delivery::default();
    let t = Instant::now();
    for i in 0..8 {
        link.record(t + Duration::from_millis(i * 3), 1250);
    }
    let now = t + Duration::from_millis(150);
    assert_eq!(link.observe(&report(0, 4, 6000), now), None);
    assert_eq!(
        link.observe(&report(4, 4, 14000), now),
        Some(Sample::Stretch(714))
    );
}
