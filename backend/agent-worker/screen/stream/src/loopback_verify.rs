//! Local WebRTC loopback verification harness for Windows F2 acceptance.
//!
//! Spins up a real `run_peer_session` (capturing the real Windows desktop via
//! DXGI/GDI + OpenH264 H.264 over SRTP) paired against a real local receiver
//! `webrtc::PeerConnection`, depacketizes RFC 6184 H.264 RTP packets, decodes
//! an actual video frame with OpenH264, writes a valid PNG to disk, sends a
//! real DataChannel pointer move `{"t":"p",...}`, and verifies Win32
//! `GetCursorPos` changed. Never fakes frames or cursor positions.
#![allow(dead_code)]

#[cfg(target_os = "windows")]
use crate::capture::FrameSource;
#[cfg(target_os = "windows")]
use crate::input::get_cursor_pos;
#[cfg(target_os = "windows")]
use crate::peer::{run_peer_session, StreamOptions};
#[cfg(target_os = "windows")]
use crate::signaling::{IncomingSignal, OutgoingSignal};
#[cfg(target_os = "windows")]
use anyhow::{anyhow, Result};
#[cfg(target_os = "windows")]
use std::collections::HashSet;
#[cfg(target_os = "windows")]
use std::path::Path;
#[cfg(target_os = "windows")]
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};
#[cfg(target_os = "windows")]
use std::time::Duration;
#[cfg(target_os = "windows")]
use tokio::sync::{mpsc, Notify};
#[cfg(target_os = "windows")]
use webrtc::{
    api::{
        interceptor_registry::register_default_interceptors,
        media_engine::MediaEngine,
        setting_engine::SettingEngine,
        APIBuilder,
    },
    ice_transport::ice_candidate::RTCIceCandidateInit,
    interceptor::registry::Registry,
    peer_connection::{
        configuration::RTCConfiguration,
        sdp::session_description::RTCSessionDescription,
    },
    rtp_transceiver::{
        rtp_codec::RTPCodecType,
        rtp_transceiver_direction::RTCRtpTransceiverDirection,
        RTCRtpTransceiverInit,
    },
};

/// Minimal RFC 6184 H.264 RTP depacketizer (Single NAL, STAP-A, FU-A) yielding
/// complete Annex-B NAL units (each prefixed with `00 00 00 01`).
#[derive(Default)]
pub struct RtpH264Depacketizer {
    fu_buf: Vec<u8>,
    in_fu: bool,
}

impl RtpH264Depacketizer {
    pub fn push_payload(&mut self, payload: &[u8]) -> Vec<Vec<u8>> {
        let mut out = Vec::new();
        if payload.is_empty() {
            return out;
        }
        let nal_type = payload[0] & 0x1f;
        match nal_type {
            1..=23 => {
                self.in_fu = false;
                self.fu_buf.clear();
                let mut nal = Vec::with_capacity(4 + payload.len());
                nal.extend_from_slice(&[0, 0, 0, 1]);
                nal.extend_from_slice(payload);
                out.push(nal);
            }
            24 => {
                // STAP-A: sequence of 2-byte big-endian length + NAL payload.
                self.in_fu = false;
                self.fu_buf.clear();
                let mut off = 1usize;
                while off + 2 <= payload.len() {
                    let len = u16::from_be_bytes([payload[off], payload[off + 1]]) as usize;
                    off += 2;
                    if len == 0 || off + len > payload.len() {
                        break;
                    }
                    let mut nal = Vec::with_capacity(4 + len);
                    nal.extend_from_slice(&[0, 0, 0, 1]);
                    nal.extend_from_slice(&payload[off..off + len]);
                    out.push(nal);
                    off += len;
                }
            }
            28 => {
                // FU-A fragmented NAL unit.
                if payload.len() < 2 {
                    return out;
                }
                let fu_indicator = payload[0];
                let fu_header = payload[1];
                let start = (fu_header & 0x80) != 0;
                let end = (fu_header & 0x40) != 0;
                let orig_header = (fu_indicator & 0xe0) | (fu_header & 0x1f);
                if start {
                    self.fu_buf.clear();
                    self.fu_buf.extend_from_slice(&[0, 0, 0, 1, orig_header]);
                    self.fu_buf.extend_from_slice(&payload[2..]);
                    self.in_fu = true;
                } else if self.in_fu {
                    self.fu_buf.extend_from_slice(&payload[2..]);
                }
                if end && self.in_fu {
                    self.in_fu = false;
                    out.push(std::mem::take(&mut self.fu_buf));
                }
            }
            _ => {
                self.in_fu = false;
                self.fu_buf.clear();
            }
        }
        out
    }
}

fn crc32_ieee(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xffff_ffff;
    for &b in data {
        crc ^= u32::from(b);
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0xedb8_8320;
            } else {
                crc >>= 1;
            }
        }
    }
    !crc
}

fn adler32(data: &[u8]) -> u32 {
    let mut s1: u32 = 1;
    let mut s2: u32 = 0;
    for &b in data {
        s1 = (s1 + u32::from(b)) % 65521;
        s2 = (s2 + s1) % 65521;
    }
    (s2 << 16) | s1
}

fn push_png_chunk(out: &mut Vec<u8>, chunk_type: &[u8; 4], data: &[u8]) {
    out.extend_from_slice(&(data.len() as u32).to_be_bytes());
    let start = out.len();
    out.extend_from_slice(chunk_type);
    out.extend_from_slice(data);
    let crc = crc32_ieee(&out[start..]);
    out.extend_from_slice(&crc.to_be_bytes());
}

/// Encodes packed 24-bit RGB8 pixels into a valid spec-compliant PNG using
/// uncompressed zlib stored DEFLATE blocks (zero external crate dependencies).
pub fn encode_rgb_png(width: u32, height: u32, rgb: &[u8]) -> Vec<u8> {
    let row_bytes = (width as usize) * 3;
    let mut raw = Vec::with_capacity((height as usize) * (1 + row_bytes));
    for y in 0..(height as usize) {
        raw.push(0); // Filter type 0 (None)
        let start = y * row_bytes;
        raw.extend_from_slice(&rgb[start..start + row_bytes]);
    }

    // Wrap raw scanlines in valid zlib stream (stored DEFLATE blocks <= 65535 bytes).
    let mut zlib = Vec::with_capacity(raw.len() + (raw.len() / 65535 + 1) * 5 + 6);
    zlib.push(0x78); // CMF: deflate, 32K window
    zlib.push(0x01); // FLG: no preset dict, FCHECK satisfies (0x7801 % 31 == 0)
    if raw.is_empty() {
        zlib.extend_from_slice(&[0x01, 0x00, 0x00, 0xff, 0xff]);
    } else {
        let mut off = 0usize;
        while off < raw.len() {
            let chunk_len = (raw.len() - off).min(65535);
            let is_last = off + chunk_len == raw.len();
            zlib.push(if is_last { 0x01 } else { 0x00 });
            let len16 = chunk_len as u16;
            zlib.extend_from_slice(&len16.to_le_bytes());
            zlib.extend_from_slice(&(!len16).to_le_bytes());
            zlib.extend_from_slice(&raw[off..off + chunk_len]);
            off += chunk_len;
        }
    }
    zlib.extend_from_slice(&adler32(&raw).to_be_bytes());

    let mut png = Vec::with_capacity(zlib.len() + 64);
    png.extend_from_slice(&[137, 80, 78, 71, 13, 10, 26, 10]);

    let mut ihdr = [0u8; 13];
    ihdr[0..4].copy_from_slice(&width.to_be_bytes());
    ihdr[4..8].copy_from_slice(&height.to_be_bytes());
    ihdr[8] = 8; // bit depth
    ihdr[9] = 2; // RGB color type
    ihdr[10] = 0; // compression
    ihdr[11] = 0; // filter
    ihdr[12] = 0; // interlace
    push_png_chunk(&mut png, b"IHDR", &ihdr);
    push_png_chunk(&mut png, b"IDAT", &zlib);
    push_png_chunk(&mut png, b"IEND", &[]);
    png
}

#[cfg(target_os = "windows")]
#[derive(serde::Serialize)]
pub struct LoopbackReport {
    pub ok: bool,
    pub capture_backend: String,
    pub rtp_packets_received: u32,
    pub decoded_width: u32,
    pub decoded_height: u32,
    pub png_path: String,
    pub png_bytes: usize,
    pub total_pixels: usize,
    pub non_black_pixels: usize,
    pub unique_sampled_colors: usize,
    pub mean_luma: f64,
    pub cursor_before: Option<(i32, i32)>,
    pub cursor_target: (u16, u16),
    pub cursor_after: Option<(i32, i32)>,
    pub cursor_moved: bool,
    pub error: Option<String>,
}

#[cfg(target_os = "windows")]
struct DecodedFrameInfo {
    width: u32,
    height: u32,
    rgb: Vec<u8>,
    rtp_packets: u32,
}

#[cfg(target_os = "windows")]
pub async fn run_windows_loopback_verify(display: &str, out_png: &str) -> Result<LoopbackReport> {
    use openh264::decoder::Decoder;
    use openh264::formats::YUVSource;

    let capture_backend = {
        let src = FrameSource::open(display, false)?;
        src.backend_name().to_owned()
    };

    let cursor_before = get_cursor_pos();
    let cursor_target: (u16, u16) = match cursor_before {
        Some((bx, by)) if (bx - 321).abs() <= 10 && (by - 234).abs() <= 10 => (465, 310),
        _ => (321, 234),
    };

    let (in_tx, in_rx) = mpsc::channel::<IncomingSignal>(64);
    let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutgoingSignal>();

    let server_task = tokio::spawn(run_peer_session(
        StreamOptions {
            display: display.to_owned(),
            fps: 15,
            bitrate_kbps: 1800,
            test_pattern: false,
        },
        in_rx,
        out_tx,
    ));

    let mut m = MediaEngine::default();
    m.register_default_codecs()?;
    let mut registry = Registry::new();
    registry = register_default_interceptors(registry, &mut m)?;
    let mut setting = SettingEngine::default();
    setting.set_include_loopback_candidate(true);
    let api = APIBuilder::new()
        .with_media_engine(m)
        .with_interceptor_registry(registry)
        .with_setting_engine(setting)
        .build();

    let client_pc = Arc::new(api.new_peer_connection(RTCConfiguration::default()).await?);
    client_pc
        .add_transceiver_from_kind(
            RTPCodecType::Video,
            Some(RTCRtpTransceiverInit {
                direction: RTCRtpTransceiverDirection::Recvonly,
                send_encodings: Vec::new(),
            }),
        )
        .await?;

    let dc = client_pc.create_data_channel("input", None).await?;
    let dc_opened = Arc::new(AtomicBool::new(false));
    let dc_open_notify = Arc::new(Notify::new());
    {
        let opened = Arc::clone(&dc_opened);
        let notify = Arc::clone(&dc_open_notify);
        let dc_ref = Arc::clone(&dc);
        dc.on_open(Box::new(move || {
            let opened = Arc::clone(&opened);
            let notify = Arc::clone(&notify);
            let dc_ref = Arc::clone(&dc_ref);
            Box::pin(async move {
                opened.store(true, Ordering::Release);
                let _ = dc_ref.send_text(r#"{"t":"pli"}"#.to_owned()).await;
                notify.notify_waiters();
            })
        }));
    }

    let (frame_tx, mut frame_rx) = mpsc::channel::<Result<DecodedFrameInfo>>(1);
    client_pc.on_track(Box::new(move |track, _, _| {
        let frame_tx = frame_tx.clone();
        Box::pin(async move {
            let mut depkt = RtpH264Depacketizer::default();
            let mut decoder = match Decoder::new() {
                Ok(d) => d,
                Err(e) => {
                    let _ = frame_tx
                        .send(Err(anyhow!("OpenH264 decoder init failed: {e:?}")))
                        .await;
                    return;
                }
            };
            let mut buf = vec![0u8; 4096];
            let mut pkt_count: u32 = 0;
            while let Ok((pkt, _)) = track.read(&mut buf).await {
                pkt_count += 1;
                let nals = depkt.push_payload(&pkt.payload);
                for nal in nals {
                    if let Ok(Some(yuv)) = decoder.decode(&nal) {
                        let (w, h) = yuv.dimensions();
                        if w >= 16 && h >= 16 {
                            let mut rgb = vec![0u8; w * h * 3];
                            yuv.write_rgb8(&mut rgb);
                            let _ = frame_tx
                                .send(Ok(DecodedFrameInfo {
                                    width: w as u32,
                                    height: h as u32,
                                    rgb,
                                    rtp_packets: pkt_count,
                                }))
                                .await;
                            return;
                        }
                    }
                }
            }
        })
    }));

    let ice_in_tx = in_tx.clone();
    client_pc.on_ice_candidate(Box::new(move |cand| {
        let ice_in_tx = ice_in_tx.clone();
        Box::pin(async move {
            if let Some(c) = cand {
                if let Ok(init) = c.to_json() {
                    let _ = ice_in_tx
                        .send(IncomingSignal::Ice {
                            candidate: init.candidate,
                            sdp_mid: init.sdp_mid,
                            sdp_mline_index: init.sdp_mline_index,
                        })
                        .await;
                }
            }
        })
    }));

    let offer = client_pc.create_offer(None).await?;
    let offer_sdp = offer.sdp.clone();
    client_pc.set_local_description(offer).await?;

    in_tx
        .send(IncomingSignal::Config {
            ice_servers: Vec::new(),
            region: Some("local".into()),
        })
        .await?;
    in_tx.send(IncomingSignal::Offer { sdp: offer_sdp }).await?;

    let pc_for_sig = Arc::clone(&client_pc);
    let sig_task = tokio::spawn(async move {
        let mut pending_ice: Vec<RTCIceCandidateInit> = Vec::new();
        let mut remote_set = false;
        while let Some(msg) = out_rx.recv().await {
            match msg {
                OutgoingSignal::Answer { sdp } => {
                    if let Ok(ans) = RTCSessionDescription::answer(sdp) {
                        if pc_for_sig.set_remote_description(ans).await.is_ok() {
                            remote_set = true;
                            for cand in pending_ice.drain(..) {
                                let _ = pc_for_sig.add_ice_candidate(cand).await;
                            }
                        }
                    }
                }
                OutgoingSignal::Ice {
                    candidate,
                    sdp_mid,
                    sdp_mline_index,
                } => {
                    let init = RTCIceCandidateInit {
                        candidate,
                        sdp_mid,
                        sdp_mline_index,
                        username_fragment: None,
                    };
                    if remote_set {
                        let _ = pc_for_sig.add_ice_candidate(init).await;
                    } else {
                        pending_ice.push(init);
                    }
                }
                OutgoingSignal::Error { code, message } => {
                    eprintln!("loopback server error: {code} {message:?}");
                }
                OutgoingSignal::Ready { .. } => {}
            }
        }
    });

    let decoded_res = tokio::time::timeout(Duration::from_secs(15), frame_rx.recv()).await;

    // Wait briefly for input DataChannel open (usually already open when RTP flows).
    if !dc_opened.load(Ordering::Acquire) {
        let _ = tokio::time::timeout(Duration::from_secs(5), dc_open_notify.notified()).await;
    }
    let move_cmd = format!(
        r#"{{"t":"p","m":0,"x":{},"y":{}}}"#,
        cursor_target.0, cursor_target.1
    );
    let _ = dc.send_text(move_cmd).await;

    let mut cursor_after = get_cursor_pos();
    for _ in 0..25 {
        tokio::time::sleep(Duration::from_millis(80)).await;
        cursor_after = get_cursor_pos();
        if cursor_after != cursor_before && cursor_after.is_some() {
            break;
        }
    }

    let _ = in_tx.send(IncomingSignal::Bye).await;
    drop(in_tx);
    let _ = client_pc.close().await;
    sig_task.abort();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;

    let frame = match decoded_res {
        Ok(Some(Ok(f))) => f,
        Ok(Some(Err(err))) => {
            return Ok(LoopbackReport {
                ok: false,
                capture_backend,
                rtp_packets_received: 0,
                decoded_width: 0,
                decoded_height: 0,
                png_path: out_png.to_owned(),
                png_bytes: 0,
                total_pixels: 0,
                non_black_pixels: 0,
                unique_sampled_colors: 0,
                mean_luma: 0.0,
                cursor_before,
                cursor_target,
                cursor_after,
                cursor_moved: cursor_before.is_some()
                    && cursor_after.is_some()
                    && cursor_after != cursor_before,
                error: Some(err.to_string()),
            });
        }
        _ => {
            return Ok(LoopbackReport {
                ok: false,
                capture_backend,
                rtp_packets_received: 0,
                decoded_width: 0,
                decoded_height: 0,
                png_path: out_png.to_owned(),
                png_bytes: 0,
                total_pixels: 0,
                non_black_pixels: 0,
                unique_sampled_colors: 0,
                mean_luma: 0.0,
                cursor_before,
                cursor_target,
                cursor_after,
                cursor_moved: cursor_before.is_some()
                    && cursor_after.is_some()
                    && cursor_after != cursor_before,
                error: Some("timed out waiting for decoded H.264 video frame over WebRTC".into()),
            });
        }
    };

    let total_pixels = (frame.width as usize) * (frame.height as usize);
    let mut non_black_pixels = 0usize;
    let mut luma_sum: u64 = 0;
    let mut sampled_colors: HashSet<(u8, u8, u8)> = HashSet::new();
    let sample_step = (total_pixels / 4096).max(1);
    for idx in 0..total_pixels {
        let r = frame.rgb[idx * 3];
        let g = frame.rgb[idx * 3 + 1];
        let b = frame.rgb[idx * 3 + 2];
        if r > 4 || g > 4 || b > 4 {
            non_black_pixels += 1;
        }
        luma_sum += (77 * u64::from(r) + 150 * u64::from(g) + 29 * u64::from(b)) >> 8;
        if idx % sample_step == 0 {
            sampled_colors.insert((r, g, b));
        }
    }
    let mean_luma = if total_pixels > 0 {
        (luma_sum as f64) / (total_pixels as f64)
    } else {
        0.0
    };

    let png_bytes_vec = encode_rgb_png(frame.width, frame.height, &frame.rgb);
    if let Some(parent) = Path::new(out_png).parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent)?;
        }
    }
    std::fs::write(out_png, &png_bytes_vec)?;

    let cursor_moved = cursor_before.is_some()
        && cursor_after.is_some()
        && cursor_after != cursor_before;
    let ok = frame.width >= 16 && frame.height >= 16 && !png_bytes_vec.is_empty() && cursor_moved;

    Ok(LoopbackReport {
        ok,
        capture_backend,
        rtp_packets_received: frame.rtp_packets,
        decoded_width: frame.width,
        decoded_height: frame.height,
        png_path: out_png.to_owned(),
        png_bytes: png_bytes_vec.len(),
        total_pixels,
        non_black_pixels,
        unique_sampled_colors: sampled_colors.len(),
        mean_luma,
        cursor_before,
        cursor_target,
        cursor_after,
        cursor_moved,
        error: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn depacketizes_single_stap_a_and_fu_a_nals() {
        let mut dep = RtpH264Depacketizer::default();
        // Single NAL (SPS type 7)
        let nals = dep.push_payload(&[0x67, 0x42, 0xc0]);
        assert_eq!(nals, vec![vec![0, 0, 0, 1, 0x67, 0x42, 0xc0]]);

        // STAP-A containing 2 NALs
        let stap = [24u8, 0, 2, 0x67, 0x11, 0, 2, 0x68, 0x22];
        let nals = dep.push_payload(&stap);
        assert_eq!(
            nals,
            vec![
                vec![0, 0, 0, 1, 0x67, 0x11],
                vec![0, 0, 0, 1, 0x68, 0x22],
            ]
        );

        // FU-A (IDR type 5, NRI=3 => 0x65)
        let f1 = [0x7c, 0x85, 0xaa, 0xbb]; // start=1, end=0, type=5
        let f2 = [0x7c, 0x45, 0xcc]; // start=0, end=1, type=5
        assert!(dep.push_payload(&f1).is_empty());
        let nals = dep.push_payload(&f2);
        assert_eq!(nals, vec![vec![0, 0, 0, 1, 0x65, 0xaa, 0xbb, 0xcc]]);
    }

    #[test]
    fn encodes_spec_valid_png_signature_and_chunks() {
        let rgb = [255u8, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 255];
        let png = encode_rgb_png(2, 2, &rgb);
        assert_eq!(&png[0..8], &[137, 80, 78, 71, 13, 10, 26, 10]);
        assert_eq!(&png[12..16], b"IHDR");
        assert!(png.windows(4).any(|w| w == b"IDAT"));
        assert!(png.ends_with(&[0, 0, 0, 0, b'I', b'E', b'N', b'D', 0xae, 0x42, 0x60, 0x82]));
    }
}
