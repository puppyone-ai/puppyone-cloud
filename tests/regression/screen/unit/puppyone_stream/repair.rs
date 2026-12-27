use super::*;
use bytes::Bytes;

fn packet(seq: u16) -> Packet {
    let mut packet = Packet::default();
    packet.header.sequence_number = seq;
    packet.payload = Bytes::from(vec![1; 1200]);
    packet
}

#[test]
fn duplicate_old_and_replaced_packets_cannot_be_amplified() {
    let t = Instant::now();
    let mut cache = RepairCache::default();
    cache.remember(packet(65535), t);
    cache.remember(packet(0), t);
    assert!(matches!(cache.take(65535, t, 4000), Repair::Send(_)));
    assert!(matches!(cache.take(65535, t, 4000), Repair::Ignore));
    assert!(matches!(
        cache.take(65535, t + RETRY, 4000),
        Repair::Send(_)
    ));
    assert!(matches!(
        cache.take(65535, t + RETRY * 2, 4000),
        Repair::Refresh
    ));
    assert!(matches!(
        cache.take(0, t + MAX_AGE + RETRY, 4000),
        Repair::Ignore
    ));
    cache.remember(packet(1), t);
    cache.remember(packet(1 + SLOTS as u16), t);
    assert!(matches!(cache.take(1, t, 4000), Repair::Ignore));
    assert!(matches!(
        cache.take(1 + SLOTS as u16, t, 4000),
        Repair::Send(_)
    ));
}

#[test]
fn even_distinct_requests_obey_the_shared_repair_budget() {
    let t = Instant::now();
    let mut cache = RepairCache::default();
    for seq in 0..120 {
        cache.remember(packet(seq), t);
    }
    let mut permitted = |at| {
        (0..120)
            .filter(|seq| matches!(cache.take(*seq, at, 700), Repair::Send(_)))
            .count()
    };
    assert_eq!(permitted(t), 4);
    assert_eq!(permitted(t + Duration::from_millis(50)), 0);
    assert_eq!(permitted(t + Duration::from_millis(100)), 1);
    assert_eq!(permitted(t + Duration::from_secs(1)), 0);
}

#[test]
fn an_exhausted_packet_triggers_only_one_refresh_and_old_chains_are_retired() {
    let t = Instant::now();
    let mut cache = RepairCache::default();
    cache.remember(packet(100), t);
    cache.remember(packet(101), t);
    assert!(matches!(cache.take(100, t, 4000), Repair::Send(_)));
    assert!(matches!(cache.take(100, t + RETRY, 4000), Repair::Send(_)));
    assert!(matches!(cache.take(100, t + RETRY, 4000), Repair::Ignore));
    let after = t + RETRY * 3;
    assert!(matches!(cache.take(100, after, 4000), Repair::Refresh));
    assert!(matches!(cache.take(100, after, 4000), Repair::Ignore));
    let credit = cache.credit;
    cache.clear();
    assert_eq!(credit, cache.credit);
    assert!(matches!(cache.take(101, after, 4000), Repair::Ignore));
    cache.remember(packet(102), after);
    assert!(matches!(
        cache.take(102, after + MAX_AGE + RETRY, 4000),
        Repair::Refresh
    ));
}

#[test]
fn a_late_nack_cannot_slow_the_replacement_picture() {
    let t = Instant::now();
    let mut cache = RepairCache::default();
    for seq in [65532, 65533, 65534] {
        cache.remember(packet(seq), t);
    }
    cache.clear();
    for seq in [65535, 0, 1] {
        cache.remember(packet(seq), t);
    }
    let old_and_current = [65532, 65533, 65534, 65535, 65535, 0, SLOTS as u16 + 1];
    assert_eq!(cache.current(old_and_current.into_iter()), [65535, 0]);
    assert_eq!(cache.current(std::iter::repeat(1)), [1]);
    assert!(cache.current([65532, 65533, 65534].into_iter()).is_empty());
}
