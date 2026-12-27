use super::*;
use webrtc::api::interceptor_registry::register_default_interceptors;
use webrtc::rtcp::payload_feedbacks::{
    full_intra_request::{FirEntry, FullIntraRequest},
    picture_loss_indication::PictureLossIndication,
};
use webrtc::rtp_transceiver::rtp_transceiver_direction::RTCRtpTransceiverDirection;
use webrtc::rtp_transceiver::RTCRtpTransceiverInit;

#[test]
fn frame_rate_backs_off_and_recovers_without_exceeding_the_cap() {
    assert_eq!(crate::quality::next_fps(30, 30, 60), 22);
    assert_eq!(crate::quality::next_fps(10, 30, 200), 10);
    assert_eq!(crate::quality::next_fps(20, 30, 20), 20);
    assert_eq!(crate::quality::next_fps(20, 30, 0), 22);
    assert_eq!(crate::quality::next_fps(30, 30, 0), 30);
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

    // ~5% packet loss (13/256) backs off by 20%.
    let dropped = ctrl.on_receiver_report(13, t0 + Duration::from_secs(2));
    assert!((600..2500).contains(&dropped), "got {dropped}");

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
    let server_task = tokio::spawn(
        Session::new(
            StreamOptions {
                display: ":1".into(),
                fps: 15,
                bitrate_kbps: 1000,
                test_pattern: true,
            },
            crate::Access::VirtualDesktop,
        )
        .run(in_rx, out_tx, loopback),
    );

    let mut m = MediaEngine::default();
    m.register_default_codecs().unwrap();
    let mut registry = Registry::new();
    registry = register_default_interceptors(registry, &mut m).unwrap();
    let mut setting = SettingEngine::default();
    setting.set_include_loopback_candidate(true);
    if loopback {
        setting.set_ip_filter(Box::new(|ip| ip.is_loopback()));
    }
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
    struct Picture {
        timestamp: u32,
        ssrc: u32,
        size: usize,
        idr: bool,
    }
    let (rtp_tx, mut rtp_rx) = mpsc::channel::<Picture>(4);
    client_pc.on_track(Box::new(move |track, _, _| {
        let rtp_tx = rtp_tx.clone();
        Box::pin(async move {
            let mut buf = vec![0u8; 2048];
            let mut size = 0;
            let mut idr = false;
            while let Ok((pkt, _)) = track.read(&mut buf).await {
                size += pkt.payload.len();
                // The real H.264 payloader emits a single NAL or FU-A for slices.
                idr |= match pkt.payload.as_ref() {
                    [header, fragment, ..] if header & 0x1f == 28 => fragment & 0x1f == 5,
                    [header, ..] => header & 0x1f == 5,
                    _ => false,
                };
                if pkt.header.marker {
                    let frame = Picture {
                        timestamp: pkt.header.timestamp,
                        ssrc: pkt.header.ssrc,
                        size,
                        idr,
                    };
                    if rtp_tx.send(frame).await.is_err() {
                        return;
                    }
                    size = 0;
                    idr = false;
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

    let rtp_result = tokio::time::timeout(Duration::from_secs(10), async {
        let first = rtp_rx.recv().await?;
        let second = rtp_rx.recv().await?;
        // Request a fresh IDR on the actual RTCP path, including via TURN.
        // The PLI may arrive during the initial coalescing interval.
        client_pc
            .write_rtcp(&[Box::new(PictureLossIndication {
                sender_ssrc: 42,
                media_ssrc: second.ssrc,
            })])
            .await
            .unwrap();
        let repair = loop {
            let next = rtp_rx.recv().await?;
            if next.idr {
                break next;
            }
        };
        // The other decoder-refresh path must work on this same track.
        client_pc
            .write_rtcp(&[Box::new(FullIntraRequest {
                sender_ssrc: 42,
                media_ssrc: 0,
                fir: vec![FirEntry {
                    ssrc: repair.ssrc,
                    sequence_number: 1,
                }],
            })])
            .await
            .unwrap();
        loop {
            let next = rtp_rx.recv().await?;
            if next.idr {
                break Some((first, second, repair, next));
            }
        }
    })
    .await;
    if rtp_result.is_ok() {
        let _ = dc.send_text(r#"{"t":"p","m":0,"x":100,"y":200}"#).await;
    }
    let _ = in_tx.send(IncomingSignal::Bye).await;
    drop(in_tx);
    let _ = client_pc.close().await;
    sig_task.abort();
    let _ = tokio::time::timeout(Duration::from_secs(5), server_task).await;
    let (first, second, recovery, refresh) = rtp_result
        .expect("timed out waiting for H.264, PLI and FIR recovery")
        .expect("RTP channel closed");
    assert!(first.size > 0 && second.size > 0);
    assert!(first.idr && !second.idr && recovery.idr);
    assert_eq!(first.ssrc, recovery.ssrc);
    assert_ne!(recovery.timestamp, second.timestamp);
    assert_eq!(first.ssrc, refresh.ssrc);
    assert_ne!(refresh.timestamp, recovery.timestamp);
    let ticks = second.timestamp.wrapping_sub(first.timestamp);
    // Check complete, increasing frames within the receive deadline. The
    // packetizer test injects capture times to assert exact intervals without
    // conflating encoder warmup on a loaded CI host with an RTP clock error.
    eprintln!(
        "{} initial H.264 interval: {ticks} ticks",
        if loopback { "loopback" } else { "TURN" }
    );
    assert!(
        (1..VIDEO_HZ * 10).contains(&ticks),
        "initial RTP interval: {ticks} ticks"
    );
}
