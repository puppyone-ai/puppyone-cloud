//! NDJSON WebRTC signaling protocol shared between `puppyone-stream`,
//! `desktop-signal-relay.mjs`, backend `/screen/signal`, and the native client.
use serde::{Deserialize, Serialize};
use webrtc::ice_transport::ice_server::RTCIceServer;

#[derive(Clone, Debug, Deserialize, Serialize)]
pub struct IceServerConfig {
    pub urls: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub username: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential: Option<String>,
}

impl From<IceServerConfig> for RTCIceServer {
    fn from(cfg: IceServerConfig) -> Self {
        RTCIceServer {
            urls: cfg.urls,
            username: cfg.username.unwrap_or_default(),
            credential: cfg.credential.unwrap_or_default(),
        }
    }
}

/// Messages arriving from the backend signaling bridge / viewer on stdin.
#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum IncomingSignal {
    Config {
        #[serde(default)]
        ice_servers: Vec<IceServerConfig>,
        #[serde(default)]
        #[allow(dead_code)]
        region: Option<String>,
    },
    Offer {
        sdp: String,
    },
    Ice {
        candidate: String,
        #[serde(default)]
        sdp_mid: Option<String>,
        #[serde(default)]
        sdp_mline_index: Option<u16>,
    },
    Bye,
}

/// Messages emitted by `puppyone-stream` to stdout for the viewer.
#[derive(Clone, Debug, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OutgoingSignal {
    Answer {
        sdp: String,
    },
    Ice {
        candidate: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        sdp_mid: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        sdp_mline_index: Option<u16>,
    },
    Ready {
        width: u32,
        height: u32,
    },
    Error {
        code: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        message: Option<String>,
    },
}
