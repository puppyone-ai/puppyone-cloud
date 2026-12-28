use super::*;

#[test]
fn parses_compact_datachannel_commands() {
    assert_eq!(
        parse_input_message(br#"{"t":"p","m":1,"x":512,"y":384}"#),
        Some(InputMessage::Pointer {
            m: 1,
            x: 512,
            y: 384
        })
    );
    assert_eq!(
        parse_input_message(br#"{"t":"k","d":true,"s":65}"#),
        Some(InputMessage::Key { d: true, s: 65 })
    );
    assert_eq!(
        parse_input_message(br#"{"t":"r","w":1280,"h":800}"#),
        Some(InputMessage::Resize { w: 1280, h: 800 })
    );
    assert_eq!(
        parse_input_message(br#"{"t":"pli"}"#),
        Some(InputMessage::Pli)
    );
}

#[test]
fn modeline_produces_valid_even_60hz_timing() {
    let args = xrandr_modeline_args(1441, 901);
    assert_eq!(args[0], "po_1440x900");
    assert_eq!(args[2], "1440");
    assert_eq!(args[6], "900");
    let clock: f64 = args[1].parse().unwrap();
    assert!(clock > 80.0 && clock < 120.0, "unexpected clock {clock}");
}
