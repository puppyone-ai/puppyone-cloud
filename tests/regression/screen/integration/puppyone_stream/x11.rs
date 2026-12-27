//! Test a split root and an independent second X screen. Never use the
//! developer's display. Even cargo test --all-features creates its own Xvfb.
use super::{displays, Target};
use crate::{
    capture::{FrameSource, Pixels},
    input::{InputInjector, InputMessage},
    Access,
};
use std::process::Command;

fn run(program: &str, args: &[&str]) -> String {
    let output = Command::new(program).args(args).output().unwrap();
    assert!(
        output.status.success(),
        "{program}: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8(output.stdout).unwrap()
}

// Hold a blue X11 window exactly over the second monitor.
struct RightWindow(*mut std::ffi::c_void);

impl RightWindow {
    fn show() -> Self {
        use std::ffi::{c_char, c_ulong, c_void};
        extern "C" {
            fn XOpenDisplay(name: *const c_char) -> *mut c_void;
            fn XDefaultRootWindow(dpy: *mut c_void) -> c_ulong;
            fn XCreateSimpleWindow(
                dpy: *mut c_void,
                parent: c_ulong,
                x: i32,
                y: i32,
                w: u32,
                h: u32,
                border: u32,
                edge: c_ulong,
                fill: c_ulong,
            ) -> c_ulong;
            fn XMapWindow(dpy: *mut c_void, window: c_ulong) -> i32;
            fn XSync(dpy: *mut c_void, discard: i32) -> i32;
        }
        unsafe {
            let dpy = XOpenDisplay(std::ptr::null());
            assert!(!dpy.is_null());
            let id =
                XCreateSimpleWindow(dpy, XDefaultRootWindow(dpy), 640, 64, 704, 576, 0, 0, 0xff);
            XMapWindow(dpy, id);
            XSync(dpy, 0);
            Self(dpy)
        }
    }
}

impl Drop for RightWindow {
    fn drop(&mut self) {
        extern "C" {
            fn XCloseDisplay(dpy: *mut std::ffi::c_void) -> i32;
        }
        unsafe {
            XCloseDisplay(self.0);
        }
    }
}

fn pointer_at(x: u16, y: u16) {
    let output = run("xdotool", &["getmouselocation", "--shell"]);
    assert!(output.starts_with(&format!("X={x}\nY={y}\n")), "{output}");
}

#[test]
fn selected_monitor_bounds_capture_and_input_on_a_split_root() {
    const FIXTURE: &str = "PUPPYONE_TEST_PRIVATE_XVFB";
    let Ok(fixture) = std::env::var(FIXTURE) else {
        for (mode, extensions) in [
            ("split-root", ""),
            ("no-shm", "-extension MIT-SHM"),
            ("fallback", "-extension RANDR -extension XTEST"),
        ] {
            let args = format!(
                "-screen 0 1344x640x24 -screen 1 800x600x24 -noreset -nolisten tcp {extensions}"
            );
            let result = Command::new("xvfb-run")
                .args(["-a", "-s", &args])
                .arg(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "x11::integration_tests::selected_monitor_bounds_capture_and_input_on_a_split_root",
                    "--nocapture",
                ])
                .env(FIXTURE, mode)
                .env_remove("DISPLAY")
                .env_remove("XAUTHORITY")
                .env_remove("WAYLAND_DISPLAY")
                .env("XDG_SESSION_TYPE", "x11")
                .output()
                .expect("install xvfb and xauth");
            let out = String::from_utf8_lossy(&result.stdout);
            let err = String::from_utf8_lossy(&result.stderr);
            assert!(
                result.status.success() && out.contains("private display verified"),
                "{mode}: {out}\n{err}"
            );
        }
        return;
    };
    assert!(std::env::var("XAUTHORITY").unwrap().contains("xvfb-run."));
    if fixture == "fallback" {
        assert!(!crate::desktop::control_available());
        assert_eq!(displays(), ["x11-0-0", "x11-1-0"]);
        let mut sender = FrameSource::open_for(
            "x11-1-0",
            false,
            crate::quality::StreamPlan::new(Access::View, 30, 4000),
        )
        .unwrap();
        let frame = sender.grab(&mut Vec::new()).unwrap();
        assert_eq!((frame.width, frame.height), (800, 600));
        println!("private display verified");
        return;
    }
    assert!(matches!(fixture.as_str(), "split-root" | "no-shm"));
    assert!(crate::desktop::control_available());
    run(
        "xrandr",
        &["--setmonitor", "LEFT", "640/160x640/160+0+0", "none"],
    );
    run(
        "xrandr",
        &["--setmonitor", "RIGHT", "704/176x576/144+640+64", "screen"],
    );
    let _window = RightWindow::show();
    let keys = displays();
    assert_eq!(keys.len(), 3, "{keys:?}");
    let target = |index: usize| Target::parse(&keys[index]).unwrap();
    assert_eq!(
        [target(0).screen, target(1).screen, target(2).screen],
        [0, 0, 1]
    );
    assert_ne!(keys[0], keys[1]);

    let open = |id: &str| {
        FrameSource::open_for(
            id,
            false,
            crate::quality::StreamPlan::new(Access::Control, 30, 4000),
        )
        .unwrap()
    };
    let mut root = FrameSource::open(&std::env::var("DISPLAY").unwrap(), false).unwrap();
    let mut scratch = Vec::new();
    assert_eq!(root.grab(&mut scratch).unwrap().width, 1344);
    let second = open(&keys[2]).grab(&mut scratch).unwrap();
    assert_eq!((second.width, second.height), (800, 600));
    let mut right = None;
    for key in &keys[..2] {
        let frame = open(key).grab(&mut scratch).unwrap();
        let Pixels::Bgra(bytes) = frame.pixels;
        match (frame.width, frame.height) {
            (640, 640) => assert_eq!(&bytes[..3], &[0, 0, 0]),
            (704, 576) => {
                assert_eq!(&bytes[..3], &[0xff, 0, 0]);
                assert_eq!(&bytes[bytes.len() - 4..bytes.len() - 1], &[0xff, 0, 0]);
                assert!(right.replace(key).is_none());
            }
            size => panic!("unexpected monitor {size:?}"),
        }
    }
    let key = right.unwrap();
    let mut sender = open(key);
    let preview = sender.grab_for(&mut scratch, Access::Preview).unwrap();
    assert_eq!(preview.width, 512);
    let mut input = InputInjector::open(key, false);
    input.apply(InputMessage::Pointer { m: 0, x: 7, y: 13 });
    pointer_at(647, 77);
    input.apply(InputMessage::Pointer {
        m: 0,
        x: u16::MAX,
        y: u16::MAX,
    });
    pointer_at(1343, 639);
    run("xrandr", &["--delmonitor", "RIGHT"]);
    assert!(!displays().contains(key));
    assert!(sender.grab(&mut scratch).is_err());
    assert!(FrameSource::open_for(
        key,
        false,
        crate::quality::StreamPlan::new(Access::Control, 30, 4000)
    )
    .is_err());
    input.apply(InputMessage::Pointer { m: 1, x: 0, y: 0 });
    pointer_at(1343, 639);
    println!("private display verified");
}
