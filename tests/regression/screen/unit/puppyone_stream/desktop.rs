use crate::geometry::Geometry;
use crate::{input::InputMessage::*, Access::*};
#[test]
fn input_is_inert_until_take_control_and_releases_all_keys() {
    let mut c = super::Controller::open("synthetic", true, false);
    c.bind_frame(Geometry::new((1920, 1080)));
    let key = Key { d: true, s: 42 };
    c.apply(key);
    assert!(c.pressed.is_empty());
    c.apply(TakeControl { enabled: true });
    c.apply(key);
    c.apply(Pointer {
        m: 1,
        x: 120,
        y: 90,
    });
    assert_eq!(c.pressed.len(), 1);
    assert!(c.pointer.is_some());
    c.apply(TakeControl { enabled: false });
    c.apply(key);
    assert!(c.pressed.is_empty() && c.pointer.is_none() && !c.active);
    assert!(!View.permits(TakeControl { enabled: true }));
}
#[test]
fn personal_policy_is_enforced_at_receiver() {
    for mode in [Control, View, Preview] {
        assert_eq!(mode.permits(TakeControl { enabled: true }), mode == Control);
        assert!(!mode.permits(Resize { w: 4096, h: 2048 }));
        assert!(mode.permits(Pli));
        for event in [Pointer { m: 1, x: 12, y: 45 }, Key { d: true, s: 1 }] {
            assert_eq!(mode.permits(event), mode == Control);
        }
    }
    assert!(VirtualDesktop.permits(Resize { w: 1024, h: 768 }));
}

#[test]
fn input_tracks_only_an_active_encoded_surface() {
    let mut c = super::Controller::open("synthetic", true, false);
    let key = Key { d: true, s: 42 };
    let down = Pointer {
        m: 1,
        x: 2559,
        y: 1661,
    };
    c.apply(TakeControl { enabled: true });
    c.apply(down);
    c.apply(key);
    assert!(c.pressed.is_empty() && c.pointer.is_none());
    c.bind_frame(Geometry::new((2560, 1662)));
    c.apply(Pointer {
        m: 1,
        x: 2560,
        y: 0,
    });
    assert!(c.pointer.is_none());
    c.apply(down);
    assert_eq!(c.pointer, Some((2559, 1661)));
    c.apply(Pointer {
        m: 0,
        x: 2560,
        y: 0,
    });
    assert!(c.pointer.is_none());
    c.apply(down);
    c.apply(key);
    c.bind_frame(Geometry::new((2560, 1662)));
    assert!(c.active && c.pointer.is_some() && c.pressed.contains(&42));
    c.bind_frame(Geometry::new((1662, 2560)));
    assert!(!c.active && c.pointer.is_none() && c.pressed.is_empty());
    c.apply(key);
    assert!(c.pressed.is_empty());
    c.apply(TakeControl { enabled: true });
    c.apply(down);
    assert!(c.pointer.is_none());
    c.apply(Pointer {
        m: 1,
        x: 1661,
        y: 2559,
    });
    assert!(c.pointer.is_some());

    let mut vm = super::Controller::open("synthetic", true, true);
    vm.bind_frame(Geometry::new((1024, 768)));
    vm.apply(key);
    vm.bind_frame(Geometry::new((1920, 1080)));
    assert!(vm.active && vm.pressed.is_empty());
}

#[test]
fn a_scaled_drag_releases_at_the_granted_monitor_and_rebinds_on_native_resize() {
    let mut c = super::Controller::open("synthetic", true, false);
    c.bind_frame(Geometry::software((3840, 2160)));
    c.apply(TakeControl { enabled: true });
    let press = Pointer {
        m: 1,
        x: 1919,
        y: 1079,
    };
    c.apply(press);
    assert_eq!(c.pointer, Some((3839, 2159)));
    c.apply(Pointer {
        m: 0,
        x: 1920,
        y: 1079,
    });
    assert!(c.pointer.is_none());
    c.apply(press);
    // Same 1080p video, different desktop. Never retain an active drag.
    c.bind_frame(Geometry::software((5120, 2880)));
    assert!(!c.active && c.pointer.is_none());
    c.apply(press);
    assert!(c.pointer.is_none());
}
