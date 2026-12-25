//! WebRTC PeerConnection managing the H.264 RTP video track, RTCP AIMD adaptive
//! bitrate control (ReceiverReport + NACK + PLI), event-driven XDamage capture
//! with still-frame text refinement, and `"input"` DataChannel + live stats.
use crate::capture::FrameSource;
use crate::encoder::H264Encoder;
use crate::input::{parse_input_message, InputMessage};
use crate::signaling::{IncomingSignal, OutgoingSignal};
use anyhow::{anyhow, Result};
use bytes::Bytes;
use std::sync::{
    atomic::{AtomicBool, AtomicU32, Ordering},
    Arc, Mutex,
};
use std::time::{Duration, Instant};
use tokio::sync::mpsc;
use webrtc::{
    api::{
        interceptor_registry::register_default_interceptors,
        media_engine::{MediaEngine, MIME_TYPE_H264},
        setting_engine::SettingEngine,
        APIBuilder,
    },
    data_channel::{data_channel_message::DataChannelMessage, RTCDataChannel},
    ice::udp_network::{EphemeralUDP, UDPNetwork},
    ice_transport::ice_candidate::RTCIceCandidateInit,
    interceptor::registry::Registry,
    media::Sample,
    peer_connection::{
        configuration::RTCConfiguration, peer_connection_state::RTCPeerConnectionState,
        sdp::session_description::RTCSessionDescription,
    },
    rtcp::{
        payload_feedbacks::picture_loss_indication::PictureLossIndication,
        receiver_report::ReceiverReport,
        transport_feedbacks::transport_layer_nack::TransportLayerNack,
    },
    rtp_transceiver::rtp_codec::RTCRtpCodecCapability,
    track::track_local::{track_local_static_sample::TrackLocalStaticSample, TrackLocal},
};

/// Below Windows' own dynamic range (49152+), so no other program answers there.
/// `SCREEN_UDP_PORTS` in `sandbox/platforms/windows_bootstrap.py` is the same range.
pub const SCREEN_UDP_PORTS: (u16, u16) = (40000, 40100);

#[derive(Clone, Debug)]
pub struct StreamOptions {
    pub display: String,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub test_pattern: bool,
}

/// Resolution-aware AIMD adaptive bitrate controller driven by RTCP
/// `ReceiverReport` (`fraction_lost`) and `TransportLayerNack` bursts.
#[derive(Debug)]
pub struct BitrateController {
    min_kbps: u32,
    max_kbps: u32,
    current_kbps: u32,
    clean_reports: u32,
    last_backoff: Option<Instant>,
    last_loss_permille: u32,
}

impl BitrateController {
    pub fn new(initial_kbps: u32, width: u32, height: u32) -> Self {
        let ceiling = Self::ceiling_for_dims(width, height);
        let start = initial_kbps.clamp(600, ceiling);
        Self {
            min_kbps: 600,
            max_kbps: ceiling,
            current_kbps: start,
            clean_reports: 0,
            last_backoff: None,
            last_loss_permille: 0,
        }
    }

    /// Scales the bitrate ceiling smoothly with desktop pixel area so
    /// 1024x768 caps around 3.2 Mbps while 1920x1080 can ramp up to 6.0 Mbps.
    pub fn ceiling_for_dims(width: u32, height: u32) -> u32 {
        let pixels = u64::from(width) * u64::from(height);
        if pixels >= 1_900_000 {
            6000
        } else if pixels >= 1_200_000 {
            4800
        } else if pixels >= 950_000 {
            3800
        } else {
            3200
        }
    }

    pub fn update_dims(&mut self, width: u32, height: u32) -> u32 {
        let new_max = Self::ceiling_for_dims(width, height);
        self.max_kbps = new_max;
        // Step up immediately on higher resolution so larger displays don't look blurry.
        let target_min = (new_max * 2 / 3).max(self.min_kbps);
        if self.current_kbps < target_min && self.last_loss_permille == 0 {
            self.current_kbps = target_min;
        } else if self.current_kbps > new_max {
            self.current_kbps = new_max;
        }
        self.current_kbps
    }

    pub fn current_kbps(&self) -> u32 {
        self.current_kbps
    }

    pub fn last_loss_permille(&self) -> u32 {
        self.last_loss_permille
    }

    /// Consumes RFC 3550 `fraction_lost` (`0..=255` representing `0%..100%`).
    pub fn on_receiver_report(&mut self, fraction_lost: u8, now: Instant) -> u32 {
        let permille = (u32::from(fraction_lost) * 1000) / 255;
        self.last_loss_permille = permille;
        if fraction_lost >= 8 {
            // >= ~3.1% packet loss -> multiplicative decrease (debounced 700ms).
            self.clean_reports = 0;
            if self
                .last_backoff
                .is_none_or(|t| now.saturating_duration_since(t) >= Duration::from_millis(700))
            {
                let factor = if fraction_lost >= 25 { 68 } else { 80 };
                self.current_kbps = ((self.current_kbps * factor) / 100).max(self.min_kbps);
                self.last_backoff = Some(now);
            }
        } else if fraction_lost == 0 {
            self.clean_reports += 1;
            if self.clean_reports >= 2 {
                self.clean_reports = 0;
                self.current_kbps = (self.current_kbps + 300).min(self.max_kbps);
            }
        }
        self.current_kbps
    }

    /// Reacts immediately to burst NACKs before the next RTCP ReceiverReport arrives.
    pub fn on_nack_burst(&mut self, lost_packets: usize, now: Instant) -> u32 {
        if lost_packets < 3 {
            return self.current_kbps;
        }
        self.clean_reports = 0;
        if self
            .last_backoff
            .is_none_or(|t| now.saturating_duration_since(t) >= Duration::from_millis(800))
        {
            self.current_kbps = ((self.current_kbps * 85) / 100).max(self.min_kbps);
            self.last_backoff = Some(now);
        }
        self.current_kbps
    }
}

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
    session(opts, signal_rx, signal_tx, access, false).await
}

/// Only the in-process Windows diagnostics harness creates both loopback
/// peers. Neither signaling nor a missing TURN configuration can select it.
#[cfg(any(test, target_os = "windows"))]
pub async fn verify_loopback(
    opts: StreamOptions,
    signal_rx: mpsc::Receiver<IncomingSignal>,
    signal_tx: mpsc::UnboundedSender<OutgoingSignal>,
) -> Result<()> {
    session(opts, signal_rx, signal_tx, crate::Access::VirtualDesktop, true).await
}

async fn session(
    opts: StreamOptions,
    mut signal_rx: mpsc::Receiver<IncomingSignal>,
    signal_tx: mpsc::UnboundedSender<OutgoingSignal>,
    access: crate::Access,
    loopback: bool,
) -> Result<()> {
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
                        if s.urls.is_empty() { None } else { Some(s) }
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
    let mut registry = Registry::new();
    registry = register_default_interceptors(registry, &mut media_engine)?;
    let mut setting = SettingEngine::default();
    setting.set_include_loopback_candidate(true);
    // A router may give the viewer another public port than the one it announced, so
    // the cloud firewall has to let these in; a fixed range keeps that rule narrow.
    if cfg!(windows) {
        setting.set_udp_network(UDPNetwork::Ephemeral(EphemeralUDP::new(
            SCREEN_UDP_PORTS.0,
            SCREEN_UDP_PORTS.1,
        )?));
    }
    if loopback {
        setting.set_ip_filter(Box::new(|ip| ip.is_loopback()));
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
            ice_transport_policy:
                webrtc::peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy::Relay,
            ice_servers: ice_servers.into_iter().map(Into::into).collect(),
            ..Default::default()
        }
    };
    let pc = Arc::new(api.new_peer_connection(config).await?);

    let force_idr = Arc::new(AtomicBool::new(true));
    let peer_connected = Arc::new(AtomicBool::new(false));
    let running = Arc::new(AtomicBool::new(true));
    let target_bitrate = Arc::new(AtomicU32::new(opts.bitrate_kbps));
    let abr = Arc::new(Mutex::new(BitrateController::new(
        opts.bitrate_kbps,
        1024,
        768,
    )));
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
    let state_idr = Arc::clone(&force_idr);
    pc.on_peer_connection_state_change(Box::new(move |state| {
        let state_run = Arc::clone(&state_run);
        let state_conn = Arc::clone(&state_conn);
        let state_idr = Arc::clone(&state_idr);
        let done_tx = done_tx.clone();
        Box::pin(async move {
            match state {
                RTCPeerConnectionState::Connected => {
                    // Instant IDR the millisecond ICE+DTLS completes -> minimal TTFF.
                    state_idr.store(true, Ordering::Release);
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
        opts.test_pattern || access == crate::Access::View,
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
            let dc_open_idr = Arc::clone(&dc_idr);
            let dc_open_conn = Arc::clone(&dc_conn);
            dc.on_open(Box::new(move || {
                let dc_open_ref = dc_open_ref.clone();
                let dc_open_slot = Arc::clone(&dc_open_slot);
                let dc_open_idr = Arc::clone(&dc_open_idr);
                let dc_open_conn = Arc::clone(&dc_open_conn);
                Box::pin(async move {
                    if let Ok(mut slot) = dc_open_slot.lock() {
                        *slot = dc_open_ref.upgrade();
                    }
                    dc_open_idr.store(true, Ordering::Release);
                    dc_open_conn.store(true, Ordering::Release);
                })
            }));
            dc.on_message(Box::new(move |msg: DataChannelMessage| {
                if msg.data.len() > 1024 {
                    return Box::pin(async {});
                }
                if let Some(cmd) = parse_input_message(&msg.data).filter(|c| access.permits(*c)) {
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

    // Read RTCP packets: PLI triggers immediate IDR; ReceiverReport & NACK drive AIMD ABR.
    let pli_flag = Arc::clone(&force_idr);
    let rtcp_abr = Arc::clone(&abr);
    let rtcp_bitrate = Arc::clone(&target_bitrate);
    tokio::spawn(async move {
        let mut rtcp_buf = vec![0u8; 1500];
        while let Ok((pkts, _)) = rtp_sender.read(&mut rtcp_buf).await {
            let now = Instant::now();
            for pkt in pkts {
                if pkt
                    .as_any()
                    .downcast_ref::<PictureLossIndication>()
                    .is_some()
                {
                    pli_flag.store(true, Ordering::Release);
                } else if let Some(rr) = pkt.as_any().downcast_ref::<ReceiverReport>() {
                    if let Some(report) = rr.reports.first() {
                        if let Ok(mut ctrl) = rtcp_abr.lock() {
                            let next = ctrl.on_receiver_report(report.fraction_lost, now);
                            rtcp_bitrate.store(next, Ordering::Release);
                        }
                    }
                } else if let Some(nack) = pkt.as_any().downcast_ref::<TransportLayerNack>() {
                    let count: usize = nack.nacks.iter().map(|p| p.packet_list().len()).sum();
                    if let Ok(mut ctrl) = rtcp_abr.lock() {
                        let next = ctrl.on_nack_burst(count, now);
                        rtcp_bitrate.store(next, Ordering::Release);
                    }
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

    // Start dedicated event-driven capture + libx264 encode thread feeding RTP samples.
    let capture_run = Arc::clone(&running);
    let capture_conn = Arc::clone(&peer_connected);
    let capture_idr = Arc::clone(&force_idr);
    let capture_bitrate = Arc::clone(&target_bitrate);
    let capture_abr = Arc::clone(&abr);
    let capture_dc = Arc::clone(&telemetry_dc);
    let capture_track = Arc::clone(&video_track);
    let ready_tx = signal_tx.clone();
    let rt_handle = tokio::runtime::Handle::current();
    #[cfg(target_os = "linux")]
    let synthetic = opts.test_pattern;
    let mut capture_join = tokio::task::spawn_blocking(move || {
        capture_and_encode_loop(
            opts,
            access,
            capture_run,
            capture_conn,
            capture_idr,
            capture_bitrate,
            capture_abr,
            capture_dc,
            capture_track,
            ready_tx,
            rt_handle,
        )
    });

    #[cfg(target_os = "linux")]
    let mut lock_check = tokio::time::interval(Duration::from_millis(750));
    #[cfg(target_os = "linux")]
    let check_desktop = access != crate::Access::VirtualDesktop && !synthetic;
    // Continue processing trickle ICE and Bye until session ends.
    loop {
        tokio::select! {
            _ = done_rx.recv() => break,
            locked = async {
                #[cfg(target_os = "linux")]
                if check_desktop {
                    lock_check.tick().await;
                    return !tokio::task::spawn_blocking(crate::portal::unlocked).await.unwrap_or(false);
                }
                std::future::pending::<bool>().await
            } => if locked {break},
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
    let _ = capture_join.await;
    Ok(())
}

/// Drop the capture rate before queues build up on a congested path.
/// The encoder's keyframe cadence and maximum remain negotiated separately.
fn next_fps(current: u32, ceiling: u32, loss_permille: u32) -> u32 {
    let ceiling = ceiling.clamp(5, 60);
    if loss_permille >= 50 {
        (current * 3 / 4).max(10).min(ceiling)
    } else if loss_permille <= 10 {
        (current + 2).min(ceiling)
    } else {
        current.min(ceiling)
    }
}

#[allow(clippy::too_many_arguments)]
fn capture_and_encode_loop(
    opts: StreamOptions,
    access: crate::Access,
    running: Arc<AtomicBool>,
    peer_connected: Arc<AtomicBool>,
    force_idr: Arc<AtomicBool>,
    target_bitrate: Arc<AtomicU32>,
    abr: Arc<Mutex<BitrateController>>,
    telemetry_dc: Arc<Mutex<Option<Arc<RTCDataChannel>>>>,
    video_track: Arc<TrackLocalStaticSample>,
    signal_tx: mpsc::UnboundedSender<OutgoingSignal>,
    rt: tokio::runtime::Handle,
) -> Result<()> {
    let mut source = {
        #[cfg(target_os = "linux")]
        if !opts.test_pattern
            && opts.display == "wayland"
            && access != crate::Access::VirtualDesktop
        {
            FrameSource::Wayland(crate::portal::Portal::open(
                access == crate::Access::Control,
            )?)
        } else {
            FrameSource::open(&opts.display, opts.test_pattern)?
        }
        #[cfg(not(target_os = "linux"))]
        {
            let _ = access;
            FrameSource::open(&opts.display, opts.test_pattern)?
        }
    };
    let mut scratch = Vec::new();
    let first = source.grab(&mut scratch)?;
    let init_br = abr
        .lock()
        .map(|mut c| c.update_dims(first.width, first.height))
        .unwrap_or(opts.bitrate_kbps);
    target_bitrate.store(init_br, Ordering::Release);

    let mut encoder = H264Encoder::open(first.width, first.height, opts.fps, init_br)?;
    let _ = signal_tx.send(OutgoingSignal::Ready {
        width: first.width,
        height: first.height,
    });

    // Gate initial encoding until ICE+DTLS connects so the very first IDR keyframe
    // is never discarded before transport readiness (saves ~1-2s on cold/TURN TTFF).
    while running.load(Ordering::Acquire)
        && !signal_tx.is_closed()
        && !peer_connected.load(Ordering::Acquire)
    {
        std::thread::sleep(Duration::from_millis(15));
    }
    if !running.load(Ordering::Acquire) || signal_tx.is_closed() {
        return Ok(());
    }

    let use_damage = source.has_damage_ext();
    let mut fps = opts.fps.clamp(5, 60);
    let mut active_interval = Duration::from_secs_f64(1. / fps as f64);
    let idle_keepalive = Duration::from_millis(500); // ~2fps refresh while desktop is static
    let refine_delay = Duration::from_millis(250); // Crisp low-QP text pass after motion settles
    let mut last_hash: u64 = 0;
    let mut last_sent = Instant::now() - idle_keepalive;
    let mut last_motion = Instant::now();
    let mut needs_refinement = false;
    let mut pending_first = Some(first);
    let mut stats_window_start = Instant::now();
    let mut stats_frames: u32 = 0;

    while running.load(Ordering::Acquire) && !signal_tx.is_closed() {
        let tick_start = Instant::now();

        // Sync adaptive bitrate target from RTCP AIMD controller (live x264_encoder_reconfig).
        let desired_br = target_bitrate.load(Ordering::Acquire);
        if desired_br != encoder.bitrate_kbps() {
            encoder.set_bitrate(desired_br);
        }

        let idr_pending = force_idr.load(Ordering::Acquire);
        let refine_due = needs_refinement
            && !idr_pending
            && tick_start.saturating_duration_since(last_motion) >= refine_delay;
        let keepalive_due = tick_start.saturating_duration_since(last_sent) >= idle_keepalive;

        // Under XDamage, only grab from X11 when we have an actual damage event,
        // a pending IDR/refinement, or the 500ms idle keepalive expires (~0% idle CPU).
        let should_grab = if pending_first.is_some() || idr_pending || refine_due || keepalive_due {
            true
        } else if use_damage {
            let until_keepalive =
                idle_keepalive.saturating_sub(tick_start.saturating_duration_since(last_sent));
            let wait_cap = if needs_refinement {
                refine_delay
                    .saturating_sub(tick_start.saturating_duration_since(last_motion))
                    .min(until_keepalive)
            } else {
                until_keepalive
            };
            source.wait_damage(wait_cap.min(Duration::from_millis(100)))
        } else {
            true
        };

        if should_grab {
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

            let resized = encoder.dims() != (frame.width, frame.height);
            if resized {
                if let Ok(mut ctrl) = abr.lock() {
                    let next = ctrl.update_dims(frame.width, frame.height);
                    target_bitrate.store(next, Ordering::Release);
                    encoder.set_bitrate(next);
                }
            }

            let idr = force_idr.swap(false, Ordering::AcqRel) || resized;
            let changed = frame.hash != last_hash || resized;
            let now = Instant::now();
            let do_refine = !changed
                && !idr
                && needs_refinement
                && now.saturating_duration_since(last_motion) >= refine_delay;
            let do_keepalive = now.saturating_duration_since(last_sent) >= idle_keepalive;

            if idr || changed || do_refine || do_keepalive {
                let annex_b =
                    encoder.encode_bgra(&frame.bgra, frame.width, frame.height, idr, do_refine)?;
                if !annex_b.is_empty() {
                    let sample_duration = now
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
                    last_sent = now;
                    stats_frames += 1;
                    if changed {
                        last_motion = now;
                        needs_refinement = true;
                    } else if do_refine {
                        needs_refinement = false;
                    }
                }
            }
        }

        // Emit 1Hz compact encoder telemetry over DataChannel `"input"` for client HUD.
        if stats_window_start.elapsed() >= Duration::from_secs(1) {
            let secs = stats_window_start.elapsed().as_secs_f32().max(0.1);
            let enc_fps = ((stats_frames as f32) / secs).round() as u32;
            let loss_permille = abr.lock().map(|c| c.last_loss_permille()).unwrap_or(0);
            if access != crate::Access::VirtualDesktop {
                fps = next_fps(fps, opts.fps, loss_permille);
                active_interval = Duration::from_secs_f64(1. / fps as f64);
            }
            let (w, h) = encoder.dims();
            let br = encoder.bitrate_kbps();
            if let Some(dc) = telemetry_dc.lock().ok().and_then(|g| g.clone()) {
                let msg = format!(
                    r#"{{"t":"s","br":{br},"fps":{enc_fps},"loss":{loss_permille},"w":{w},"h":{h}}}"#
                );
                let _ = rt.block_on(dc.send_text(msg));
            }
            stats_window_start = Instant::now();
            stats_frames = 0;
        }

        // Rate-limit active capture to target FPS without adding idle polling overhead.
        let elapsed = tick_start.elapsed();
        if elapsed < active_interval && should_grab {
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

    #[test]
    fn frame_rate_backs_off_and_recovers_without_exceeding_the_cap() {
        assert_eq!(super::next_fps(30, 30, 60), 22);
        assert_eq!(super::next_fps(10, 30, 200), 10);
        assert_eq!(super::next_fps(20, 30, 20), 20);
        assert_eq!(super::next_fps(20, 30, 0), 22);
        assert_eq!(super::next_fps(30, 30, 0), 30);
    }

    #[test]
    fn aimd_controller_backs_off_on_loss_and_ramps_up_when_clean() {
        let mut ctrl = BitrateController::new(2500, 1440, 900);
        let t0 = Instant::now();
        assert_eq!(ctrl.current_kbps(), 2500);

        // Two clean reports ramp up +300 kbps.
        ctrl.on_receiver_report(0, t0);
        assert_eq!(
            ctrl.on_receiver_report(0, t0 + Duration::from_secs(1)),
            2800
        );

        // ~5% packet loss (13/255) backs off by 20%.
        let dropped = ctrl.on_receiver_report(13, t0 + Duration::from_secs(2));
        assert!(dropped < 2500 && dropped >= 600, "got {dropped}");

        // NACK burst after debounce reduces further, never below floor.
        let after_nack = ctrl.on_nack_burst(5, t0 + Duration::from_secs(3));
        assert!(after_nack < dropped && after_nack >= 600);

        // Upgrading resolution raises ceiling cleanly.
        let up = ctrl.update_dims(1920, 1080);
        assert!(up <= 6000);
    }

    #[tokio::test]
    async fn webrtc_refuses_to_gather_without_a_relay() {
        let (tx, rx) = mpsc::channel(4);
        let (out, _) = mpsc::unbounded_channel();
        tx.send(IncomingSignal::Offer { sdp: "v=0".into() })
            .await
            .unwrap();
        let result = run_peer_session(
            StreamOptions {
                display: ":1".into(),
                fps: 15,
                bitrate_kbps: 1000,
                test_pattern: true,
            },
            rx,
            out,
        )
        .await;
        assert!(result.unwrap_err().to_string().contains("TURN relay"));
    }

    #[tokio::test]
    async fn webrtc_local_diagnostics_use_only_loopback() {
        receive_frame(RTCConfiguration::default()).await
    }

    // Both peers must use relay candidates even on the same machine.
    #[tokio::test]
    async fn webrtc_udp_turn_relay_receives_h264() {
        use webrtc::{
            ice_transport::ice_server::RTCIceServer,
            peer_connection::policy::ice_transport_policy::RTCIceTransportPolicy,
            turn::{
                auth::{generate_auth_key, AuthHandler},
                relay::relay_static::RelayAddressGeneratorStatic,
                server::{
                    config::{ConnConfig, ServerConfig},
                    Server,
                },
            },
            util::vnet::net::Net,
        };
        struct User;
        impl AuthHandler for User {
            fn auth_handle(
                &self,
                user: &str,
                realm: &str,
                _addr: std::net::SocketAddr,
            ) -> Result<Vec<u8>, webrtc::turn::Error> {
                assert_eq!(user, "viewer");
                Ok(generate_auth_key(user, realm, "temporary"))
            }
        }
        let socket = tokio::net::UdpSocket::bind("127.0.0.1:0").await.unwrap();
        let local = socket.local_addr().unwrap();
        let server = Server::new(ServerConfig {
            conn_configs: vec![ConnConfig {
                conn: Arc::new(socket),
                relay_addr_generator: Box::new(RelayAddressGeneratorStatic {
                    relay_address: local.ip(),
                    address: local.ip().to_string(),
                    net: Arc::new(Net::new(None)),
                }),
            }],
            realm: "localhost".into(),
            auth_handler: Arc::new(User),
            channel_bind_timeout: Duration::ZERO,
            alloc_close_notify: None,
        })
        .await
        .unwrap();
        receive_frame(RTCConfiguration {
            ice_transport_policy: RTCIceTransportPolicy::Relay,
            ice_servers: vec![RTCIceServer {
                urls: vec![format!("turn:{local}?transport=udp")],
                username: "viewer".into(),
                credential: "temporary".into(),
            }],
            ..Default::default()
        })
        .await;
        server.close().await.unwrap();
    }
    async fn receive_frame(config: RTCConfiguration) {
        let ice_servers = config
            .ice_servers
            .iter()
            .map(|server| crate::signaling::IceServerConfig {
                urls: server.urls.clone(),
                username: Some(server.username.clone()),
                credential: Some(server.credential.clone()),
            })
            .collect();
        let (in_tx, in_rx) = mpsc::channel::<IncomingSignal>(64);
        let (out_tx, mut out_rx) = mpsc::unbounded_channel::<OutgoingSignal>();

        let loopback = config.ice_servers.is_empty();
        let server_task = tokio::spawn(session(
            StreamOptions {
                display: ":1".into(),
                fps: 15,
                bitrate_kbps: 1000,
                test_pattern: true,
            },
            in_rx,
            out_tx,
            crate::Access::VirtualDesktop,
            loopback,
        ));

        let mut m = MediaEngine::default();
        m.register_default_codecs().unwrap();
        let mut registry = Registry::new();
        registry = register_default_interceptors(registry, &mut m).unwrap();
        let mut setting = SettingEngine::default();
        setting.set_include_loopback_candidate(true);
        if loopback { setting.set_ip_filter(Box::new(|ip| ip.is_loopback())); }
        let api = APIBuilder::new()
            .with_media_engine(m)
            .with_interceptor_registry(registry)
            .with_setting_engine(setting)
            .build();

        let client_pc = Arc::new(api.new_peer_connection(config).await.unwrap());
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
                ice_servers,
                region: Some("local".into()),
            })
            .await
            .unwrap();
        in_tx
            .send(IncomingSignal::Offer { sdp: offer_sdp })
            .await
            .unwrap();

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
