//! `puppyone-stream`: ultra-lightweight XShm + libx264 + WebRTC H.264 streamer
//! for PuppyOne Cloud Computer sandboxes.
//!
//! Speaks newline-delimited JSON signaling over stdin/stdout (bridged by
//! `desktop-signal-relay.mjs` to backend `/screen/signal`). Zero media bytes
//! traverse stdin/stdout or the Python backend.
#[cfg(target_os = "windows")]
mod loopback_verify;
use anyhow::Result;
#[cfg(target_os = "windows")]
use puppyone_stream::{capture, input, peer, signaling};
use puppyone_stream::{peer::StreamOptions, serve, Access};

enum CliMode {
    Version,
    Stream(StreamOptions),
    #[cfg(target_os = "windows")]
    LoopbackVerify {
        display: String,
        out_png: String,
    },
}

fn parse_args() -> CliMode {
    let default_display = if cfg!(target_os = "windows") {
        "0".to_owned()
    } else {
        std::env::var("DISPLAY").unwrap_or_else(|_| ":1".to_owned())
    };
    let mut display = default_display;
    let mut fps: u32 = 30;
    let mut bitrate_kbps: u32 = 2500;
    let mut test_pattern = false;
    #[cfg(target_os = "windows")]
    let mut loopback_out: Option<String> = None;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
            "--version" | "-V" => {
                return CliMode::Version;
            }
            "--display" => {
                if let Some(val) = args.next() {
                    display = val;
                }
            }
            "--fps" => {
                if let Some(val) = args.next().and_then(|v| v.parse().ok()) {
                    fps = val;
                }
            }
            "--bitrate-kbps" => {
                if let Some(val) = args.next().and_then(|v| v.parse().ok()) {
                    bitrate_kbps = val;
                }
            }
            "--test-pattern" => {
                test_pattern = true;
            }
            #[cfg(target_os = "windows")]
            "--loopback-verify" => {
                if let Some(val) = args.next() {
                    loopback_out = Some(val);
                }
            }
            _ => {}
        }
    }
    #[cfg(target_os = "windows")]
    if let Some(out_png) = loopback_out {
        return CliMode::LoopbackVerify { display, out_png };
    }
    CliMode::Stream(StreamOptions {
        display,
        fps,
        bitrate_kbps,
        test_pattern,
    })
}

#[tokio::main]
async fn main() -> Result<()> {
    let opts = match parse_args() {
        CliMode::Version => {
            println!("puppyone-stream {}", env!("CARGO_PKG_VERSION"));
            return Ok(());
        }
        #[cfg(target_os = "windows")]
        CliMode::LoopbackVerify { display, out_png } => {
            let report = loopback_verify::run_windows_loopback_verify(&display, &out_png).await?;
            println!("{}", serde_json::to_string(&report)?);
            if !report.ok {
                std::process::exit(2);
            }
            return Ok(());
        }
        CliMode::Stream(opts) => opts,
    };
    serve(opts, Access::VirtualDesktop).await
}
