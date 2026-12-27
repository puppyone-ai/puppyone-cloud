//! Common WebRTC sender for the VM binary and the desktop Server's isolated child.
#[cfg(target_os = "macos")]
mod apple;
pub mod capture;
pub mod desktop;
pub mod encoder;
pub mod input;
pub mod peer;
#[cfg(target_os = "linux")]
mod portal;
mod quality;
pub mod signaling;
mod video;
#[cfg(target_os = "linux")]
mod x11;

use anyhow::Result;
use peer::{run_with_policy, StreamOptions};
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

    if let Err(err) = run_with_policy(opts, in_rx, out_tx.clone(), access).await {
        let _ = out_tx.send(OutgoingSignal::Error {
            code: "stream_failed".into(),
            message: Some(err.to_string()),
        });
    }
    drop(out_tx);
    let _ = writer.await;
    Ok(())
}
