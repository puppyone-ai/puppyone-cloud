//! WebRTC PeerConnection managing the H.264 RTP video track, RTCP PLI keyframe
//! triggers, regional ICE/TURN configuration, and the `"input"` DataChannel.
use crate::{
    capture::FrameSource,
    encoder::H264Encoder,
    input::{parse_input_message, InputInjector, InputMessage},
    signaling::{IceServerConfig, IncomingSignal, OutgoingSignal},
};
use anyhow::{anyhow, Result};
use bytes::Bytes;
use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
    time::{Duration, Instant},
};
use tokio::sync::mpsc;
use webrtc::{
    api::{
        interceptor_registry::register_default_interceptors,
        media_engine::{MediaEngine, MIME_TYPE_H264},
        setting_engine::SettingEngine,
        APIBuilder,
    },
    data_channel::data_channel_message::DataChannelMessage,
    ice_transport::ice_candidate::RTCIceCandidateInit,
    interceptor::registry::Registry,
    media::Sample,
    peer_connection::{
        configuration::RTCConfiguration, peer_connection_state::RTCPeerConnectionState,
        sdp::session_description::RTCSessionDescription,
    },
    rtcp::payload_feedbacks::picture_loss_indication::PictureLossIndication,
    rtp_transceiver::rtp_codec::RTCRtpCodecCapability,
    track::track_local::{
        track_local_static_sample::TrackLocalStaticSample, TrackLocal,
    },
};

pub struct StreamOptions {
    pub display: String,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub test_pattern: bool,
}

pub async fn run_peer_session(
    opts: StreamOptions,
    mut signal_rx: mpsc::Receiver<IncomingSignal>,
    signal_tx: mpsc::UnboundedSender<OutgoingSignal>,
) -> Result<()> {
    // Wait for optional initial `config` (ephemeral regional ICE/TURN) + `offer`,
    // buffering any early trickle ICE candidates.
    let mut ice_servers: Vec<IceServerConfig> = Vec::new();
    let mut early_ice: Vec<RTCIceCandidateInit> = Vec::new();
    let offer_sdp = loop {
        match signal_rx.recv().await {
            Some(IncomingSignal::Config {
                ice_servers: servers,
                ..
            }) => {
                ice_servers = servers;
            }
            Some(IncomingSignal::Offer { sdp }) => break sdp,
            Some(IncomingSignal::Ice {
                candidate,
                sdp_mid,
                sdp_mline_index,
            }) => {
                early_ice.push(RTCIceCandidateInit {
                    candidate,
                    sdp_mid,
                    sdp_mline_index,
                    username_fragment: None,
                });
            }
            Some(IncomingSignal::Bye) | None => return Ok(()),
        }
    };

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

    let config = RTCConfiguration {
        ice_servers: ice_servers.into_iter().map(Into::into).collect(),
        ..Default::default()
    };
    let pc = Arc::new(api.new_peer_connection(config).await?);

    let force_idr = Arc::new(AtomicBool::new(true));
    let running = Arc::new(AtomicBool::new(true));

    // Forward local ICE candidates to the viewer.
    let ice_tx = signal_tx.clone();
    pc.on_ice_candidate(Box::new(move |cand| {
        let ice_tx = ice_tx.clone();
        Box::pin(async move {
            if let Some(c) = cand {
                if let Ok(init) = c.to_json() {
                    let _ = ice_tx.send(OutgoingSignal::Ice {
                        candidate: init.candidate,
                        sdp_mid: init.sdp_mid,
                        sdp_mline_index: init.sdp_mline_index,
                    });
                }
            }
        })
    }));

    let (done_tx, mut done_rx) = mpsc::channel::<()>(1);
    let state_run = Arc::clone(&running);
    pc.on_peer_connection_state_change(Box::new(move |state| {
        let state_run = Arc::clone(&state_run);
        let done_tx = done_tx.clone();
        Box::pin(async move {
            if matches!(
                state,
                RTCPeerConnectionState::Failed
                    | RTCPeerConnectionState::Disconnected
                    | RTCPeerConnectionState::Closed
            ) {
                state_run.store(false, Ordering::Release);
                let _ = done_tx.try_send(());
            }
        })
    }));

    // Handle DataChannel `"input"` for low-latency pointer, keyboard, resize, and PLI.
    let injector = Arc::new(Mutex::new(InputInjector::open(
        &opts.display,
        opts.test_pattern,
    )));
    let dc_idr = Arc::clone(&force_idr);
    pc.on_data_channel(Box::new(move |dc| {
        let injector = Arc::clone(&injector);
        let dc_idr = Arc::clone(&dc_idr);
        Box::pin(async move {
            if dc.label() != "input" {
                return;
            }
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                if let Some(cmd) = parse_input_message(&msg.data) {
                    if matches!(cmd, InputMessage::Pli | InputMessage::Resize { .. }) {
                        dc_idr.store(true, Ordering::Release);
                    }
                    if let Ok(mut guard) = injector.lock() {
                        guard.apply(cmd);
                    }
                }
                Box::pin(async {})
            }));
        })
    }));

    let video_track = Arc::new(TrackLocalStaticSample::new(
        RTCRtpCodecCapability {
            mime_type: MIME_TYPE_H264.to_owned(),
            ..Default::default()
        },
        "screen".to_owned(),
        "puppyone-cloud-computer".to_owned(),
    ));

    // Add outgoing H.264 track BEFORE `set_remote_description(offer)` so Pion/webrtc-rs
    // binds it directly onto the viewer's `m=video` recvonly transceiver.
    let rtp_sender = pc
        .add_track(Arc::clone(&video_track) as Arc<dyn TrackLocal + Send + Sync>)
        .await?;

    // Read RTCP packets so PLI immediately triggers an IDR keyframe.
    let pli_flag = Arc::clone(&force_idr);
    tokio::spawn(async move {
        let mut rtcp_buf = vec![0u8; 1500];
        while let Ok((pkts, _)) = rtp_sender.read(&mut rtcp_buf).await {
            for pkt in pkts {
                if pkt.as_any().downcast_ref::<PictureLossIndication>().is_some() {
                    pli_flag.store(true, Ordering::Release);
                }
            }
        }
    });

    pc.set_remote_description(RTCSessionDescription::offer(offer_sdp)?)
        .await?;

    let answer = pc.create_answer(None).await?;
    let answer_sdp = answer.sdp.clone();
    pc.set_local_description(answer).await?;
    let _ = signal_tx.send(OutgoingSignal::Answer { sdp: answer_sdp });

    for cand in early_ice {
        let _ = pc.add_ice_candidate(cand).await;
    }

    // Start dedicated capture + libx264 encode thread feeding RTP samples.
    let capture_run = Arc::clone(&running);
    let capture_idr = Arc::clone(&force_idr);
    let capture_track = Arc::clone(&video_track);
    let ready_tx = signal_tx.clone();
    let rt_handle = tokio::runtime::Handle::current();
    let capture_join = tokio::task::spawn_blocking(move || {
        capture_and_encode_loop(
            opts,
            capture_run,
            capture_idr,
            capture_track,
            ready_tx,
            rt_handle,
        )
    });

    // Continue processing trickle ICE and Bye until session ends.
    loop {
        tokio::select! {
            _ = done_rx.recv() => break,
            msg = signal_rx.recv() => {
                match msg {
                    Some(IncomingSignal::Ice { candidate, sdp_mid, sdp_mline_index }) => {
                        let _ = pc.add_ice_candidate(RTCIceCandidateInit {
                            candidate,
                            sdp_mid,
                            sdp_mline_index,
                            username_fragment: None,
                        }).await;
                    }
                    Some(IncomingSignal::Bye) | None => break,
                    _ => {}
                }
            }
        }
    }

    running.store(false, Ordering::Release);
    let _ = pc.close().await;
    let _ = capture_join.await;
    Ok(())
}

fn capture_and_encode_loop(
    opts: StreamOptions,
    running: Arc<AtomicBool>,
    force_idr: Arc<AtomicBool>,
    video_track: Arc<TrackLocalStaticSample>,
    signal_tx: mpsc::UnboundedSender<OutgoingSignal>,
    rt: tokio::runtime::Handle,
) -> Result<()> {
    let mut source = FrameSource::open(&opts.display, opts.test_pattern)?;
    let mut scratch = Vec::new();
    let first = source.grab(&mut scratch)?;
    let mut encoder = H264Encoder::open(first.width, first.height, opts.fps, opts.bitrate_kbps)?;
    let _ = signal_tx.send(OutgoingSignal::Ready {
        width: first.width,
        height: first.height,
    });

    let active_interval = Duration::from_millis((1000 / opts.fps.clamp(5, 60)) as u64);
    let idle_keepalive = Duration::from_millis(500); // ~2fps refresh while desktop is static
    let mut last_hash: u64 = 0;
    let mut last_sent = Instant::now() - idle_keepalive;
    let mut pending_first = Some(first);

    while running.load(Ordering::Acquire) && !signal_tx.is_closed() {
        let tick_start = Instant::now();
        let frame = match pending_first.take() {
            Some(f) => f,
            None => match source.grab(&mut scratch) {
                Ok(f) => f,
                Err(err) => {
                    let _ = signal_tx.send(OutgoingSignal::Error {
                        code: "capture_failed".into(),
                        message: Some(err.to_string()),
                    });
                    return Err(err);
                }
            },
        };

        let idr = force_idr.swap(false, Ordering::AcqRel);
        let changed = frame.hash != last_hash || encoder.dims() != (frame.width, frame.height);
        let keepalive_due = tick_start.saturating_duration_since(last_sent) >= idle_keepalive;

        if idr || changed || keepalive_due {
            let annex_b = encoder.encode_bgra(&frame.bgra, frame.width, frame.height, idr)?;
            if !annex_b.is_empty() {
                let sample_duration = tick_start
                    .saturating_duration_since(last_sent)
                    .clamp(active_interval, idle_keepalive);
                let sample = Sample {
                    data: Bytes::from(annex_b),
                    duration: sample_duration,
                    ..Default::default()
                };
                if rt.block_on(video_track.write_sample(&sample)).is_err() {
                    return Err(anyhow!("video track closed"));
                }
                last_hash = frame.hash;
                last_sent = tick_start;
            }
        }

        let elapsed = tick_start.elapsed();
        if elapsed < active_interval {
            std::thread::sleep(active_interval - elapsed);
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection;
    use webrtc::rtp_transceiver::RTCRtpTransceiverInit;

    #[tokio::test]
    async fn webrtc_loopback_streams_h264_rtp_and_accepts_input_datachannel() {
        let (in_tx, in_rx) = mpsc::channel::<IncomingSignal>(64);
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutgoingSignal>();

        let server_task = tokio::spawn(run_peer_session(
            StreamOptions {
                display: ":1".into(),
                fps: 15,
                bitrate_kbps: 1000,
                test_pattern: true,
            },
            in_rx,
            out_tx,
        ));

        let mut m = MediaEngine::default();
        m.register_default_codecs().unwrap();
        let mut registry = Registry::new();
        registry = register_default_interceptors(registry, &mut m).unwrap();
        let mut setting = SettingEngine::default();
        setting.set_include_loopback_candidate(true);
        let api = APIBuilder::new()
            .with_media_engine(m)
            .with_interceptor_registry(registry)
            .with_setting_engine(setting)
            .build();

        let client_pc = Arc::new(
            api.new_peer_connection(RTCConfiguration::default())
                .await
                .unwrap(),
        );
        client_pc
            .add_transceiver_from_kind(
                webrtc::rtp_transceiver::rtp_codec::RTPCodecType::Video,
                Some(RTCRtpTransceiverInit {
                    direction: RTCRtpTransceiverDirection::Recvonly,
                    send_encodings: Vec::new(),
                }),
            )
            .await
            .unwrap();

        let dc = client_pc.create_data_channel("input", None).await.unwrap();
        let (rtp_tx, mut rtp_rx) = mpsc::channel::<usize>(4);
        client_pc.on_track(Box::new(move |track, _, _| {
            let rtp_tx = rtp_tx.clone();
            Box::pin(async move {
                let mut buf = vec![0u8; 2048];
                if let Ok((pkt, _)) = track.read(&mut buf).await {
                    let _ = rtp_tx.send(pkt.payload.len()).await;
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

        let offer = client_pc.create_offer(None).await.unwrap();
        let offer_sdp = offer.sdp.clone();
        client_pc.set_local_description(offer).await.unwrap();

        in_tx
            .send(IncomingSignal::Config {
                ice_servers: Vec::new(),
                region: Some("local".into()),
            })
            .await
            .unwrap();
        in_tx.send(IncomingSignal::Offer { sdp: offer_sdp }).await.unwrap();

        // Pump Answer + ICE candidates from streamer to client_pc.
        let pc_for_sig = Arc::clone(&client_pc);
        let sig_task = tokio::spawn(async move {
            let mut pending_ice: Vec<RTCIceCandidateInit> = Vec::new();
            let mut remote_set = false;
            while let Some(msg) = out_rx.recv().await {
                match msg {
                    OutgoingSignal::Answer { sdp } => {
                        pc_for_sig
                            .set_remote_description(RTCSessionDescription::answer(sdp).unwrap())
                            .await
                            .unwrap();
                        remote_set = true;
                        for cand in pending_ice.drain(..) {
                            let _ = pc_for_sig.add_ice_candidate(cand).await;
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
                        eprintln!("server error: {code} {message:?}");
                    }
                    _ => {}
                }
            }
        });

        let rtp_result = tokio::time::timeout(Duration::from_secs(10), rtp_rx.recv()).await;
        if rtp_result.is_ok() {
            let _ = dc.send_text(r#"{"t":"p","m":0,"x":100,"y":200}"#).await;
        }
        let _ = in_tx.send(IncomingSignal::Bye).await;
        drop(in_tx);
        let _ = client_pc.close().await;
        sig_task.abort();
        let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
        let rtp_len = rtp_result
            .expect("timed out waiting for RTP H.264 packet")
            .expect("RTP channel closed");
        assert!(rtp_len > 0);
    }
}
