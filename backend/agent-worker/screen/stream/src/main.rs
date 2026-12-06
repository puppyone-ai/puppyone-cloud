//! `puppyone-stream`: ultra-lightweight XShm + libx264 + WebRTC H.264 streamer
//! for PuppyOne Cloud Computer sandboxes.
//!
//! Speaks newline-delimited JSON signaling over stdin/stdout (bridged by
//! `desktop-signal-relay.mjs` to backend `/screen/signal`). Zero media bytes
//! traverse stdin/stdout or the Python backend.
mod capture;
mod encoder;
mod input;
mod peer;
mod signaling;

use anyhow::Result;
use peer::{run_peer_session, StreamOptions};
use signaling::{IncomingSignal, OutgoingSignal};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

fn parse_args() -> StreamOptions {
    let mut display = std::env::var("DISPLAY").unwrap_or_else(|_| ":1".to_owned());
    let mut fps: u32 = 30;
    let mut bitrate_kbps: u32 = 2500;
    let mut test_pattern = false;

    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        match arg.as_str() {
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
            _ => {}
        }
    }
    StreamOptions {
        display,
        fps,
        bitrate_kbps,
        test_pattern,
    }
}

#[tokio::main]
async fn main() -> Result<()> {
    let opts = parse_args();
    let (in_tx, in_rx) = mpsc::channel::<IncomingSignal>(64);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutgoingSignal>();

    // Stdout NDJSON writer task.
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        while let Some(msg) = out_rx.recv().await {
            if let Ok(mut line) = serde_json::to_string(&msg) {
                line.push('\n');
                if stdout.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                let _ = stdout.flush().await;
            }
        }
    });

    // Stdin NDJSON reader task.
    tokio::spawn(async move {
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if let Ok(msg) = serde_json::from_str::<IncomingSignal>(trimmed) {
                if in_tx.send(msg).await.is_err() {
                    break;
                }
            }
        }
    });

    if let Err(err) = run_peer_session(opts, in_rx, out_tx.clone()).await {
        let _ = out_tx.send(OutgoingSignal::Error {
            code: "stream_failed".into(),
            message: Some(err.to_string()),
        });
    }
    drop(out_tx);
    let _ = writer.await;
    Ok(())
}
