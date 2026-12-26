use crate::{Access::*, input::InputMessage::*};
#[test]
fn input_is_inert_until_take_control_and_releases_all_keys() {
    let mut c = super::Controller::open("synthetic", true, false);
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
