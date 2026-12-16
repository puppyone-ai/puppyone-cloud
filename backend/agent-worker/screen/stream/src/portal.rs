//! A personal Wayland session never falls through to XWayland or /dev/uinput.
//! Each screen helper owns one portal process and one compositor grant.
use crate::{
    capture::{frame_fingerprint, CapturedFrame},
    input::InputMessage,
};
use anyhow::{ensure, Result};
use std::{
    io::{Read, Write},
    process::{Child, ChildStdin, Command, Stdio},
    sync::Mutex,
};

static CONTROL: Mutex<Option<ChildStdin>> = Mutex::new(None);

fn command(mode: &str) -> Command {
    let mut cmd = Command::new("/usr/bin/python3");
    cmd.args(["-Iu", "-c", include_str!("portal.py"), mode])
        .stderr(Stdio::null());
    cmd
}
pub fn wayland() -> bool {
    std::env::var_os("WAYLAND_DISPLAY").is_some()
        || std::env::var("XDG_SESSION_TYPE").is_ok_and(|v| v.eq_ignore_ascii_case("wayland"))
}
pub fn available() -> bool {
    command("probe")
        .stdout(Stdio::null())
        .status()
        .is_ok_and(|s| s.success())
}
pub fn unlocked() -> bool {
    Command::new("/usr/bin/loginctl")
        .args(["show-session", "self", "-p", "LockedHint", "-p", "Active"])
        .output()
        .is_ok_and(|o| {
            o.status.success() && {
                let state = String::from_utf8_lossy(&o.stdout);
                state.lines().any(|s| s == "Active=yes")
                    && state.lines().any(|s| s == "LockedHint=no")
            }
        })
}
pub fn input(event: InputMessage) {
    if let Ok(mut slot) = CONTROL.lock() {
        let Some(fd) = slot.as_mut() else { return };
        let result = match event {
            InputMessage::Key { d, s } => writeln!(fd, "1 {s} {} 0", u8::from(d)),
            InputMessage::Pointer { m, x, y } => writeln!(fd, "2 {m} {x} {y}"),
            _ => return,
        };
        if result.is_err() {
            *slot = None
        }
    }
}
pub struct Portal(Child);
impl Portal {
    pub fn open(control: bool) -> Result<Self> {
        let mut child = command(if control { "control" } else { "view" })
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()?;
        *CONTROL.lock().unwrap() = child.stdin.take();
        Ok(Self(child))
    }
    pub fn grab(&mut self, buf: &mut Vec<u8>) -> Result<CapturedFrame> {
        let stdout = self.0.stdout.as_mut().unwrap();
        let mut header = [0u8; 8];
        stdout.read_exact(&mut header)?;
        let w = u32::from_le_bytes(header[0..4].try_into()?);
        let h = u32::from_le_bytes(header[4..8].try_into()?);
        ensure!((2..=8192).contains(&w) && (2..=8192).contains(&h) && w * h <= 36_000_000);
        buf.resize((w * h * 4) as usize, 0);
        stdout.read_exact(buf)?;
        let (width, height) = (w & !1, h & !1);
        if w != width {
            for y in 1..height {
                buf.copy_within(
                    (y * w * 4) as usize..((y * w + width) * 4) as usize,
                    (y * width * 4) as usize,
                );
            }
        }
        let bgra = buf[..(width * height * 4) as usize].to_vec();
        Ok(CapturedFrame {
            width,
            height,
            hash: frame_fingerprint(&bgra),
            bgra,
        })
    }
}
impl Drop for Portal {
    fn drop(&mut self) {
        CONTROL.lock().unwrap().take();
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}
