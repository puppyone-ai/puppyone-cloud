use super::*;

#[test]
fn startup_hints_coalesce_but_real_damage_is_not_lost() {
    let t = Instant::now();
    let mut refresh = Refresh::default();
    assert!(refresh.begin(t, false));
    for _ in 0..20 {
        refresh.request(true, t + Duration::from_millis(400));
    }
    let first = t + Duration::from_secs(2);
    refresh.finish(true, first);
    assert!(!refresh.begin(first + COOLDOWN, false));
    refresh.request(false, first + COOLDOWN);
    assert!(refresh.begin(first + COOLDOWN, false));
    refresh.request(false, first + COOLDOWN);
    refresh.finish(true, first + COOLDOWN);
    assert!(!refresh.begin(first + COOLDOWN, false));
    assert!(refresh.begin(first + COOLDOWN * 2, false));
    refresh.finish(true, first + COOLDOWN * 2);
    assert!(!refresh.begin(first + COOLDOWN * 3, false));
}

#[test]
fn authorization_independent_resize_and_failed_writes_force_decodable_output() {
    let t = Instant::now();
    let mut refresh = Refresh::default();
    assert!(refresh.begin(t, false));
    refresh.finish(true, t);
    assert!(refresh.begin(t, true));
    refresh.finish(false, t);
    assert!(refresh.begin(t, false));
    refresh.force();
    refresh.finish(true, t);
    assert!(refresh.begin(t, false));
    refresh.finish(true, t);
    refresh.request(true, t + COOLDOWN);
    assert!(refresh.begin(t + COOLDOWN, false));
}
