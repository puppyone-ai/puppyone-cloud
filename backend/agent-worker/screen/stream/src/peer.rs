//! WebRTC negotiation, input and video session lifetime.
use crate::input::{parse_input_message, InputMessage};
use crate::pipeline::Pipeline;
use crate::refresh::Refresh;
use crate::signaling::{IncomingSignal, OutgoingSignal};
use crate::video::{Output, VIDEO_HZ};
use anyhow::Result;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use webrtc::{
    api::{
        interceptor_registry::{configure_rtcp_reports, configure_twcc_receiver_only},
        media_engine::{MediaEngine, MIME_TYPE_H264},
        setting_engine::SettingEngine,
        APIBuilder,
    },
    data_channel::{data_channel_message::DataChannelMessage, RTCDataChannel},
    ice_transport::ice_candidate::RTCIceCandidateInit,
    interceptor::registry::Registry,
    peer_connection::{
        configuration::RTCConfiguration, peer_connection_state::RTCPeerConnectionState,
        policy::ice_transport_policy::RTCIceTransportPolicy,
        sdp::session_description::RTCSessionDescription,
    },
    rtp_transceiver::rtp_codec::RTCRtpCodecCapability,
    track::track_local::{track_local_static_rtp::TrackLocalStaticRTP, TrackLocal},
};

#[derive(Clone, Debug)]
pub struct StreamOptions {
    pub display: String,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub test_pattern: bool,
}

impl StreamOptions {
    /// Physical displays share one interactive budget. Admission can still
    /// narrow it to the independent read-only preview profile.
    pub fn desktop(display: String) -> Self {
        Self {
            display,
            fps: crate::quality::DESKTOP_FPS,
            bitrate_kbps: crate::quality::DESKTOP_KBPS,
            test_pattern: false,
        }
    }
}

pub use crate::quality::BitrateController;
use crate::quality::StreamPlan;

pub async fn run_peer_session(
    opts: StreamOptions,
    signal_rx: mpsc::Receiver<IncomingSignal>,
    signal_tx: mpsc::UnboundedSender<OutgoingSignal>,
) -> Result<()> {
    run_with_policy(opts, signal_rx, signal_tx, crate::Access::VirtualDesktop).await
}

pub async fn run_with_policy(
    opts: StreamOptions,
    signal_rx: mpsc::Receiver<IncomingSignal>,
    signal_tx: mpsc::UnboundedSender<OutgoingSignal>,
    access: crate::Access,
) -> Result<()> {
    Session::new(opts, access)
        .run(signal_rx, signal_tx, false)
        .await
}

/// Only the in-process Windows diagnostics harness creates both loopback
/// peers. Neither signaling nor a missing TURN configuration can select it.
#[cfg(any(test, target_os = "windows"))]
pub async fn verify_loopback(
    opts: StreamOptions,
    signal_rx: mpsc::Receiver<IncomingSignal>,
    signal_tx: mpsc::UnboundedSender<OutgoingSignal>,
) -> Result<()> {
    Session::new(opts, crate::Access::VirtualDesktop)
        .run(signal_rx, signal_tx, true)
        .await
}

/// The same plan and controller drive capture, the RTP writer, feedback
/// and the optional local supervisor. Admission is fixed for the session.
pub(super) struct Session {
    opts: StreamOptions,
    plan: StreamPlan,
    pub abr: Arc<Mutex<BitrateController>>,
}

impl Session {
    pub fn new(opts: StreamOptions, access: crate::Access) -> Self {
        let plan = StreamPlan::new(access, opts.fps, opts.bitrate_kbps);
        Self {
            opts,
            plan,
            abr: Arc::new(Mutex::new(BitrateController::for_stream(plan))),
        }
    }

    pub async fn run(
        self,
        mut signal_rx: mpsc::Receiver<IncomingSignal>,
        signal_tx: mpsc::UnboundedSender<OutgoingSignal>,
        loopback: bool,
    ) -> Result<()> {
        let Self { opts, plan, abr } = self;
        let access = plan.access;
        // The signaling bridge supplies TURN configuration before the offer.
        let mut ice_servers = Vec::new();
        let mut early_ice: Vec<RTCIceCandidateInit> = Vec::new();
        let deadline = tokio::time::Instant::now() + Duration::from_secs(15);
        let offer_sdp = loop {
            let signal = if access == crate::Access::VirtualDesktop {
                signal_rx.recv().await
            } else {
                tokio::time::timeout_at(deadline, signal_rx.recv()).await?
            };
            match signal {
                Some(IncomingSignal::Config {
                    ice_servers: servers,
                    ..
                }) => {
                    // Keep only UDP TURN URLs supported by webrtc-ice 0.17 to avoid
                    // unnecessary gather warnings/delays on TCP/TLS entries.
                    ice_servers = servers
                        .into_iter()
                        .filter_map(|mut s| {
                            s.urls
                                .retain(|u| u.starts_with("turn:") && !u.contains("transport=tcp"));
                            if s.urls.is_empty() {
                                None
                            } else {
                                Some(s)
                            }
                        })
                        .collect();
                }
                Some(IncomingSignal::Offer { sdp }) => break sdp,
                Some(IncomingSignal::Ice {
                    candidate,
                    sdp_mid,
                    sdp_mline_index,
                }) => {
                    anyhow::ensure!(early_ice.len() < 128, "too many pending candidates");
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

        let mut media_engine = MediaEngine::default();
        media_engine.register_default_codecs()?;
        // The default H.264 codecs advertise NACK and PLI. This is a
        // send-only video session: use our bounded, paced repair path
        // instead of a second responder that bypasses the writer.
        let registry = configure_rtcp_reports(Registry::new());
        let registry = configure_twcc_receiver_only(registry, &mut media_engine)?;
        let mut setting = SettingEngine::default();
        setting.set_include_loopback_candidate(true);
        if loopback {
            setting.set_ip_filter(Box::new(|ip| ip.is_loopback()));
        } else {
            // Every production session is relay-only. A validated relay pair
            // can be nominated immediately, without waiting for a direct path.
            setting.set_relay_acceptance_min_wait(Some(Duration::ZERO));
        }

        let api = APIBuilder::new()
            .with_media_engine(media_engine)
            .with_interceptor_registry(registry)
            .with_setting_engine(setting)
            .build();

        let config = if loopback {
            RTCConfiguration::default()
        } else {
            anyhow::ensure!(!ice_servers.is_empty(), "No supported TURN relay");
            RTCConfiguration {
                ice_transport_policy: RTCIceTransportPolicy::Relay,
                ice_servers: ice_servers.into_iter().map(Into::into).collect(),
                ..Default::default()
            }
        };
        let pc = Arc::new(api.new_peer_connection(config).await?);

        let force_idr = Arc::new(Mutex::new(Refresh::default()));
        let peer_connected = Arc::new(AtomicBool::new(false));
        let running = Arc::new(AtomicBool::new(true));
        let telemetry_dc: Arc<Mutex<Option<Arc<RTCDataChannel>>>> = Arc::new(Mutex::new(None));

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
        let channel_done = done_tx.clone();
        let state_run = Arc::clone(&running);
        let state_conn = Arc::clone(&peer_connected);
        pc.on_peer_connection_state_change(Box::new(move |state| {
            let state_run = Arc::clone(&state_run);
            let state_conn = Arc::clone(&state_conn);
            let done_tx = done_tx.clone();
            Box::pin(async move {
                match state {
                    RTCPeerConnectionState::Connected => {
                        // The first frame is already a forced IDR. A second readiness
                        // notification (SCTP or ICE) must not request another one.
                        state_conn.store(true, Ordering::Release);
                    }
                    RTCPeerConnectionState::Failed
                    | RTCPeerConnectionState::Disconnected
                    | RTCPeerConnectionState::Closed => {
                        state_run.store(false, Ordering::Release);
                        let _ = done_tx.try_send(());
                    }
                    _ => {}
                }
            })
        }));

        // Handle DataChannel `"input"` for low-latency pointer, keyboard, resize, PLI, and live stats.
        let injector = Arc::new(Mutex::new(crate::desktop::Controller::open(
            &opts.display,
            opts.test_pattern || !access.accepts_input(),
            access == crate::Access::VirtualDesktop,
        )));
        let release = injector.clone();
        let dc_idr = Arc::clone(&force_idr);
        let dc_conn = Arc::clone(&peer_connected);
        let dc_slot = Arc::clone(&telemetry_dc);
        let input_bound = AtomicBool::new(false);
        pc.on_data_channel(Box::new(move |dc| {
            let accepted = dc.label() == "input" && !input_bound.swap(true, Ordering::AcqRel);
            let channel_done = channel_done.clone();
            let injector = Arc::clone(&injector);
            let dc_idr = Arc::clone(&dc_idr);
            let dc_conn = Arc::clone(&dc_conn);
            let dc_slot = Arc::clone(&dc_slot);
            Box::pin(async move {
                if !accepted {
                    let _ = dc.close().await;
                    return;
                }
                dc.on_close(Box::new(move || {
                    let _ = channel_done.try_send(());
                    Box::pin(async {})
                }));
                let dc_open_ref = Arc::downgrade(&dc);
                let dc_open_slot = Arc::clone(&dc_slot);
                let dc_open_conn = Arc::clone(&dc_conn);
                dc.on_open(Box::new(move || {
                    let dc_open_ref = dc_open_ref.clone();
                    let dc_open_slot = Arc::clone(&dc_open_slot);
                    let dc_open_conn = Arc::clone(&dc_open_conn);
                    Box::pin(async move {
                        if let Ok(mut slot) = dc_open_slot.lock() {
                            *slot = dc_open_ref.upgrade();
                        }
                        dc_open_conn.store(true, Ordering::Release);
                    })
                }));
                let probes = Mutex::new(crate::quality::ProbeReplies::default());
                let responder = Arc::downgrade(&dc);
                dc.on_message(Box::new(move |msg: DataChannelMessage| {
                    if msg.data.len() > 1024 {
                        return Box::pin(async {});
                    }
                    if let Some(cmd) = parse_input_message(&msg.data).filter(|c| access.permits(*c))
                    {
                        if let Ok(mut refresh) = dc_idr.lock() {
                            match cmd {
                                InputMessage::Pli => refresh.request(true, Instant::now()),
                                InputMessage::Resize { .. } => refresh.force(),
                                _ => {}
                            }
                        }
                        if let Ok(mut guard) = injector.lock() {
                            guard.apply(cmd);
                        }
                    } else if let Some(reply) = probes
                        .lock()
                        .ok()
                        .and_then(|mut p| p.reply(&msg.data, Instant::now()))
                    {
                        if let Some(dc) = responder.upgrade() {
                            tokio::spawn(send_telemetry(dc, reply));
                        }
                    }
                    Box::pin(async {})
                }));
            })
        }));

        let video_track = Arc::new(TrackLocalStaticRTP::new(
            RTCRtpCodecCapability {
                mime_type: MIME_TYPE_H264.to_owned(),
                clock_rate: VIDEO_HZ,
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

        pc.set_remote_description(RTCSessionDescription::offer(offer_sdp)?)
            .await?;

        let answer = pc.create_answer(None).await?;
        let answer_sdp = answer.sdp.clone();
        pc.set_local_description(answer).await?;
        let _ = signal_tx.send(OutgoingSignal::Answer { sdp: answer_sdp });

        for cand in early_ice {
            let _ = pc.add_ice_candidate(cand).await;
        }

        // Read feedback from the negotiated sender. No detached reader
        // survives a failed handshake, a display switch or session closure.
        let (nack_tx, nack_rx) = mpsc::channel(crate::repair::PENDING);
        let feedback =
            crate::feedback::receive(rtp_sender, abr.clone(), force_idr.clone(), nack_tx);
        tokio::pin!(feedback);
        let mut listening = true;

        // Keep capture and platform encoding off the signaling and ICE runtime.
        let (video, writer) = Output::start(video_track, abr.clone(), nack_rx, force_idr.clone())?;
        tokio::pin!(writer);
        let mut write_result = Ok(());
        #[cfg(target_os = "linux")]
        let synthetic = opts.test_pattern;
        let pipeline = Pipeline {
            opts,
            plan,
            input: release.clone(),
            running: running.clone(),
            peer_connected,
            force_idr,
            abr,
            telemetry_dc,
            video,
            signal_tx: signal_tx.clone(),
        };
        let mut capture_join = tokio::task::spawn_blocking(move || pipeline.run());

        #[cfg(target_os = "linux")]
        let mut lock_check = tokio::time::interval(Duration::from_millis(750));
        #[cfg(target_os = "linux")]
        let check_desktop = access != crate::Access::VirtualDesktop && !synthetic;
        // Continue processing trickle ICE and Bye until session ends.
        loop {
            tokio::select! {
                _ = done_rx.recv() => break,
                _ = &mut feedback, if listening => listening = false,
                locked = async {
                    #[cfg(target_os = "linux")]
                    if check_desktop {
                        lock_check.tick().await;
                        return !tokio::task::spawn_blocking(crate::portal::unlocked).await.unwrap_or(false);
                    }
                    std::future::pending::<bool>().await
                } => if locked {break},
                result = &mut writer => {
                    write_result = result;
                    break;
                },
                result = &mut capture_join => {
                    if let Ok(mut controller)=release.lock(){controller.release();}
                    running.store(false, Ordering::Release);
                    let _ = pc.close().await;
                    return result?;
                },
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

        if let Ok(mut controller) = release.lock() {
            controller.release();
        }
        running.store(false, Ordering::Release);
        let _ = pc.close().await;
        let capture_result = capture_join.await?;
        write_result.and(capture_result)
    }
}

pub(super) async fn send_telemetry(dc: Arc<RTCDataChannel>, msg: String) {
    let _ = tokio::time::timeout(Duration::from_millis(200), async {
        if dc.buffered_amount().await < 4096 {
            let _ = dc.send_text(msg).await;
        }
    })
    .await;
}

#[cfg(test)]
#[path = "../../../../../tests/regression/screen/integration/puppyone_stream/peer.rs"]
mod integration_tests;
