//! Sender-side RTCP for one negotiated H.264 track. This future is owned
//! by the session. It never writes video or waits for repair queue space.
use crate::{quality::BitrateController, refresh::Refresh};
use std::{
    sync::{Arc, Mutex},
    time::Instant,
};
use tokio::sync::mpsc;
use webrtc::{
    rtcp::{
        payload_feedbacks::{
            full_intra_request::FullIntraRequest, picture_loss_indication::PictureLossIndication,
        },
        receiver_report::ReceiverReport,
        transport_feedbacks::{
            transport_layer_cc::TransportLayerCc, transport_layer_nack::TransportLayerNack,
        },
    },
    rtp_transceiver::rtp_sender::RTCRtpSender,
};

pub(super) async fn receive(
    rtp_sender: Arc<RTCRtpSender>,
    control: Arc<Mutex<BitrateController>>,
    requests: Arc<Mutex<Refresh>>,
    nack_tx: mpsc::Sender<u16>,
) {
    let Some(ssrc) = rtp_sender
        .get_parameters()
        .await
        .encodings
        .first()
        .map(|e| e.ssrc)
    else {
        return;
    };
    let mut last_fir = None;
    let mut rtcp_buf = vec![0u8; 1500];
    while let Ok((pkts, _)) = rtp_sender.read(&mut rtcp_buf).await {
        let now = Instant::now();
        for pkt in pkts {
            let payload = pkt.as_any();
            let needs_refresh = if let Some(pli) = payload.downcast_ref::<PictureLossIndication>() {
                pli.media_ssrc == ssrc || pli.media_ssrc == 0
            } else if let Some(request) = payload.downcast_ref::<FullIntraRequest>() {
                request
                    .fir
                    .iter()
                    .find(|entry| entry.ssrc == ssrc)
                    .is_some_and(|entry| {
                        let id = (request.sender_ssrc, entry.sequence_number);
                        last_fir.replace(id) != Some(id)
                    })
            } else {
                false
            };
            if needs_refresh {
                if let Ok(mut refresh) = requests.lock() {
                    refresh.request(false, now);
                }
            } else if let Some(report) = payload.downcast_ref::<TransportLayerCc>() {
                if let Ok(mut ctrl) = control.lock() {
                    ctrl.on_transport_feedback(report, now);
                }
            } else if let Some(rr) = payload.downcast_ref::<ReceiverReport>() {
                if let Some(report) = rr.reports.iter().find(|r| r.ssrc == ssrc) {
                    if let Ok(mut ctrl) = control.lock() {
                        ctrl.on_receiver_report(report.fraction_lost, now);
                    }
                }
            } else if let Some(nack) = payload.downcast_ref::<TransportLayerNack>() {
                if nack.media_ssrc != ssrc {
                    continue;
                }
                // The writer owns the current reference chain. It filters
                // late NACKs before charging them as fresh congestion.
                for seq in nack.nacks.iter().copied().flatten() {
                    if nack_tx.try_send(seq).is_err() {
                        break;
                    }
                }
            }
        }
    }
}
