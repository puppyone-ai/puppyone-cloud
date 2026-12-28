//! Common WebRTC sender for the VM binary and the desktop Server's isolated child.
#[cfg(target_os = "macos")]
mod apple;
pub mod capture;
mod delivery;
pub mod desktop;
pub mod encoder;
mod feedback;
mod geometry;
pub mod input;
pub mod peer;
mod pipeline;
#[cfg(target_os = "linux")]
mod portal;
mod quality;
mod refresh;
mod repair;
pub mod signaling;
pub mod supervisor;
mod video;
#[cfg(target_os = "linux")]
mod x11;

use anyhow::Result;
use peer::StreamOptions;
use signaling::{IncomingSignal, OutgoingSignal};
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum Access {
    VirtualDesktop,
    View,
    /// Read-only secondary. The Server assigns it after verifying a live parent.
    Preview,
    Control,
}

impl Access {
    pub(crate) fn is_primary(self) -> bool {
        matches!(self, Self::View | Self::Control)
    }

    pub(crate) fn accepts_input(self) -> bool {
        matches!(self, Self::Control | Self::VirtualDesktop)
    }

    pub fn permits(self, msg: input::InputMessage) -> bool {
        use input::InputMessage::*;
        match msg {
            Pli => true,
            TakeControl { .. } => self == Self::Control,
            Resize { .. } => self == Self::VirtualDesktop,
            Key { .. } | Pointer { .. } => self.accepts_input(),
        }
    }
}
pub async fn serve(opts: StreamOptions, access: Access) -> Result<()> {
    serve_io(opts, access, false).await
}

/// Only the local Screen Server uses this entry point. Cloud workers and
/// standalone senders retain the original signaling protocol.
pub async fn serve_supervised(opts: StreamOptions, access: Access) -> Result<()> {
    anyhow::ensure!(
        access != Access::VirtualDesktop,
        "expected a physical display"
    );
    serve_io(opts, access, true).await
}

async fn serve_io(opts: StreamOptions, access: Access, supervised: bool) -> Result<()> {
    let session = peer::Session::new(opts, access);
    let reports = session.abr.clone();
    let limits = session.abr.clone();
    let (in_tx, in_rx) = mpsc::channel::<IncomingSignal>(64);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutgoingSignal>();

    // Stdout NDJSON writer task.
    let writer = tokio::spawn(async move {
        let mut stdout = tokio::io::stdout();
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(500));
        tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
        loop {
            let encoded = tokio::select! {
                msg = out_rx.recv() => match msg {
                    Some(msg) => serde_json::to_string(&msg),
                    None => break,
                },
                _ = tick.tick(), if supervised => {
                    let Ok(rate) = reports.lock() else { break };
                    serde_json::to_string(&rate.report(std::time::Instant::now()))
                }
            };
            if let Ok(mut line) = encoded {
                line.push('\n');
                if stdout.write_all(line.as_bytes()).await.is_err() {
                    break;
                }
                let _ = stdout.flush().await;
            }
        }
    });

    // Stdin NDJSON reader task.
    let reader = tokio::spawn(async move {
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let trimmed = line.trim();
            if trimmed.is_empty() {
                continue;
            }
            if supervised {
                if let Ok(limit) = serde_json::from_str::<supervisor::Limit>(trimmed) {
                    if let Ok(mut rate) = limits.lock() {
                        rate.assign(limit);
                    }
                    continue;
                }
            }
            if let Ok(msg) = serde_json::from_str::<IncomingSignal>(trimmed) {
                if in_tx.send(msg).await.is_err() {
                    break;
                }
            }
        }
    });

    if let Err(err) = session.run(in_rx, out_tx.clone(), false).await {
        let _ = out_tx.send(OutgoingSignal::Error {
            code: "stream_failed".into(),
            message: Some(err.to_string()),
        });
    }
    reader.abort();
    drop(out_tx);
    let _ = writer.await;
    Ok(())
}
