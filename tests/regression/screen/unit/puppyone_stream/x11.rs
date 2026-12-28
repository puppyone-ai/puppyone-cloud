use super::*;

#[test]
fn monitor_identity_includes_the_x_screen_and_rejects_raw_or_ambiguous_names() {
    for screen in [0, 1, 63] {
        for monitor in [0, 1, 498, u32::MAX] {
            let target = Target { screen, monitor };
            assert_eq!(Target::parse(&target.id()), Some(target));
        }
    }
    for id in [
        ":0",
        "remote:1",
        "x11--1-1",
        "x11-1--2",
        "x11-01-3",
        "x11-1-2-3",
        "x11-1-+4",
        "x11-1-4294967296",
    ] {
        assert_eq!(Target::parse(id), None);
    }
}

#[test]
fn virtual_desktops_keep_their_existing_x_display_and_root() {
    let source = Source::resolve(":17.1").unwrap();
    assert_eq!(source.name.to_bytes(), b":17.1");
    assert_eq!(
        source.target,
        Target {
            screen: -1,
            monitor: 0
        }
    );
}
