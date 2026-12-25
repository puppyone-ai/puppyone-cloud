'use client';

/**
 * Cloud Screen over WebRTC — the web twin of the desktop's
 * `screen/transport/webrtc` (H.264 video in, DataChannel `"input"` out).
 *
 * Signaling is NDJSON over `/workbench/screen/signal` with the session's
 * single-use ticket (`puppyone.screen.signal.v1`); no picture passes through
 * the API server. We offer (recvonly video + `"input"` channel), the
 * sandbox streamer answers; ICE trickles both ways. If no frame arrives
 * within 12 s, or the streamer reports an error, the caller falls back to
 * RFB with a fresh ticket, as the desktop does.
 */
import { API_BASE_URL } from '@/config/api';
import type { RfbCommand } from './keys';
import type { RfbDiagnosticsStats, ScreenSessionTicket } from './rfbClient';

export const SIGNAL_PROTOCOL = 'puppyone.screen.signal.v1';
export const FIRST_FRAME_TIMEOUT_MS = 12_000;

export type IceServerSpec = NonNullable<ScreenSessionTicket['ice_servers']>[number];

/** `POST /screen/session` (with `transports`, `signal_protocol`, `ice_servers` for WebRTC). */
export type WebRtcScreenTicket = ScreenSessionTicket;

/** The common surface of the RFB and WebRTC screen clients. */
export interface ScreenTransportClient {
  sendCommand(cmd: RfbCommand): void;
  close(): void;
}

export interface WebRtcClientCallbacks {
  onConnected: (width: number, height: number) => void;
  /** A decoded frame is ready on `video` (draw it). */
  onVideoFrame: (video: HTMLVideoElement) => void;
  onStats?: (stats: RfbDiagnosticsStats) => void;
  /** `beforeFirstFrame` = never showed a picture: fall back to RFB. */
  onDisconnected: (reason: string, beforeFirstFrame: boolean) => void;
}

export interface WebRtcDeps {
  socket?: (url: string, protocols: string[]) => WebSocket;
  peer?: (config: RTCConfiguration) => RTCPeerConnection;
  video?: () => HTMLVideoElement;
}

export function offersWebRtc(ticket: WebRtcScreenTicket): boolean {
  return (
    typeof RTCPeerConnection !== 'undefined' &&
    Array.isArray(ticket.transports) &&
    ticket.transports.includes('webrtc') &&
    ticket.signal_protocol === SIGNAL_PROTOCOL
  );
}

export function buildScreenSignalUrl(projectId: string): string {
  const base = API_BASE_URL.replace(/\/+$/, '');
  const wsBase = base.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  return `${wsBase}/api/v1/projects/${encodeURIComponent(projectId)}/workbench/screen/signal`;
}

/** Desktop `encode_input_command`: compact DataChannel JSON. */
export function encodeInputCommand(cmd: RfbCommand): string {
  switch (cmd.kind) {
    case 'pointer':
      return JSON.stringify({ t: 'p', m: cmd.mask, x: cmd.x, y: cmd.y });
    case 'key':
      return JSON.stringify({ t: 'k', d: cmd.down, s: cmd.keysym });
    case 'resize':
      return JSON.stringify({ t: 'r', w: cmd.width, h: cmd.height });
  }
}

function iceServers(list: IceServerSpec[] | undefined): RTCIceServer[] {
  return (list ?? []).flatMap(server => {
    const urls = (Array.isArray(server.urls) ? server.urls : [server.urls])
      .filter(url => /^turns?:/i.test(url));
    return urls.length ? [{ urls, username: server.username, credential: server.credential }] : [];
  });
}

function defaultVideo(): HTMLVideoElement {
  const video = document.createElement('video');
  video.muted = true;
  video.autoplay = true;
  video.playsInline = true;
  return video;
}

type SignalMessage = Record<string, unknown> & { type?: string };

export class WebRtcScreenClient implements ScreenTransportClient {
  private readonly ws: WebSocket;
  private readonly pc: RTCPeerConnection;
  private readonly dc: RTCDataChannel;
  private readonly video: HTMLVideoElement;
  private pendingIce: RTCIceCandidateInit[] = [];
  private remoteSet = false;
  private pendingResize: RfbCommand | null = null;
  private firstFrame = false;
  private closed = false;
  private watchdog: ReturnType<typeof setTimeout>;
  private frameLoop = 0;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private encoderFps: number | null = null;
  private framesThisSecond: number[] = [];

  constructor(
    projectId: string,
    ticket: WebRtcScreenTicket,
    private readonly callbacks: WebRtcClientCallbacks,
    deps: WebRtcDeps = {},
  ) {
    this.video = (deps.video ?? defaultVideo)();
    const servers = iceServers(ticket.ice_servers);
    if (!servers.length) throw new Error('No TURN relay available');
    this.pc = (deps.peer ?? (config => new RTCPeerConnection(config)))({
      iceServers: servers,
      iceTransportPolicy: 'relay',
    });
    this.pc.addTransceiver('video', { direction: 'recvonly' });
    this.dc = this.pc.createDataChannel('input');
    this.ws = (deps.socket ?? ((url, protocols) => new WebSocket(url, protocols)))(buildScreenSignalUrl(projectId), [
      ticket.signal_protocol ?? SIGNAL_PROTOCOL,
      `${ticket.ticket_protocol_prefix}${ticket.ticket}`,
    ]);
    this.watchdog = setTimeout(() => {
      if (!this.firstFrame) this.end('WebRTC timeout');
    }, FIRST_FRAME_TIMEOUT_MS);
    this.wirePeer();
    this.wireSocket();
  }

  private wirePeer() {
    this.pc.onicecandidate = event => {
      const c = event.candidate;
      if (!c?.candidate) return;
      this.signal({
        type: 'ice',
        candidate: c.candidate,
        ...(c.sdpMid != null ? { sdp_mid: c.sdpMid } : {}),
        ...(c.sdpMLineIndex != null ? { sdp_mline_index: c.sdpMLineIndex } : {}),
      });
    };
    this.pc.onconnectionstatechange = () => {
      const state = this.pc.connectionState;
      if (state === 'connected') this.sendText('{"t":"pli"}');
      else if (state === 'failed' || state === 'disconnected') this.end(`WebRTC ${state}`);
    };
    this.pc.ontrack = event => {
      const stream = event.streams[0] ?? new MediaStream([event.track]);
      this.video.srcObject = stream;
      void this.video.play().catch(() => {});
      this.startFrameLoop();
    };
    this.dc.onopen = () => {
      // Flush a resolution asked for before the channel opened, then ask for a key frame.
      if (this.pendingResize) this.sendText(encodeInputCommand(this.pendingResize));
      this.pendingResize = null;
      this.sendText('{"t":"pli"}');
    };
    this.dc.onmessage = event => {
      try {
        const stats = JSON.parse(String(event.data)) as { t?: string; fps?: number };
        if (stats.t === 's' && typeof stats.fps === 'number') this.encoderFps = stats.fps;
      } catch {
        // Not a stats message.
      }
    };
  }

  private wireSocket() {
    this.ws.onopen = () => {
      void this.offer();
    };
    this.ws.onmessage = event => {
      for (const line of String(event.data).split('\n')) {
        if (!line.trim()) continue;
        try {
          void this.onSignal(JSON.parse(line) as SignalMessage);
        } catch {
          // Ignore malformed signaling lines.
        }
      }
    };
    this.ws.onclose = () => {
      // Signaling may close once media flows; only fatal before the answer.
      if (!this.remoteSet) this.end('Signal closed');
    };
  }

  private async offer() {
    try {
      const offer = await this.pc.createOffer();
      await this.pc.setLocalDescription(offer);
      this.signal({ type: 'offer', sdp: offer.sdp ?? '' });
    } catch {
      this.end('WebRTC offer failed');
    }
  }

  private async onSignal(msg: SignalMessage) {
    switch (msg.type) {
      case 'answer':
        try {
          await this.pc.setRemoteDescription({ type: 'answer', sdp: String(msg.sdp ?? '') });
          this.remoteSet = true;
          for (const candidate of this.pendingIce.splice(0)) await this.pc.addIceCandidate(candidate).catch(() => {});
        } catch {
          this.end('WebRTC answer rejected');
        }
        break;
      case 'ice': {
        const candidate: RTCIceCandidateInit = {
          candidate: String(msg.candidate ?? ''),
          sdpMid: typeof msg.sdp_mid === 'string' ? msg.sdp_mid : null,
          sdpMLineIndex: typeof msg.sdp_mline_index === 'number' ? msg.sdp_mline_index : null,
        };
        if (this.remoteSet) await this.pc.addIceCandidate(candidate).catch(() => {});
        else this.pendingIce.push(candidate);
        break;
      }
      case 'error':
        this.end(typeof msg.message === 'string' && msg.message ? msg.message : String(msg.code ?? 'streamer error'));
        break;
      default:
        break;
    }
  }

  private startFrameLoop() {
    const video = this.video as HTMLVideoElement & {
      requestVideoFrameCallback?: (cb: () => void) => number;
    };
    const onFrame = () => {
      if (this.closed) return;
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        if (!this.firstFrame) {
          this.firstFrame = true;
          clearTimeout(this.watchdog);
          this.callbacks.onConnected(video.videoWidth, video.videoHeight);
          this.startStats();
        }
        this.framesThisSecond.push(performance.now());
        this.callbacks.onVideoFrame(video);
      }
      schedule();
    };
    const schedule = () => {
      if (this.closed) return;
      if (video.requestVideoFrameCallback) this.frameLoop = video.requestVideoFrameCallback(onFrame);
      else this.frameLoop = requestAnimationFrame(onFrame);
    };
    schedule();
  }

  private startStats() {
    if (!this.callbacks.onStats || this.statsTimer) return;
    this.statsTimer = setInterval(() => void this.emitStats(), 1_000);
  }

  private async emitStats() {
    const now = performance.now();
    this.framesThisSecond = this.framesThisSecond.filter(t => now - t <= 1_000);
    let rttMs: number | null = null;
    try {
      const report = await this.pc.getStats();
      report.forEach(entry => {
        const pair = entry as { type?: string; state?: string; nominated?: boolean; currentRoundTripTime?: number };
        if (pair.type === 'candidate-pair' && pair.state === 'succeeded' && pair.nominated && pair.currentRoundTripTime != null) {
          rttMs = Math.round(pair.currentRoundTripTime * 1000);
        }
      });
    } catch {
      // Stats are best-effort.
    }
    this.callbacks.onStats?.({
      fps: this.encoderFps ?? this.framesThisSecond.length,
      rttMs,
      encoding: 'WebRTC H.264',
      continuousUpdates: true,
      fenceSupported: false,
    });
  }

  private signal(msg: Record<string, unknown>) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(msg));
  }

  private sendText(text: string): boolean {
    if (this.dc.readyState !== 'open') return false;
    try {
      this.dc.send(text);
      return true;
    } catch {
      return false;
    }
  }

  sendCommand(cmd: RfbCommand): void {
    if (this.closed) return;
    const sent = this.sendText(encodeInputCommand(cmd));
    if (cmd.kind === 'resize') this.pendingResize = sent ? null : cmd;
  }

  private end(reason: string) {
    if (this.closed) return;
    const beforeFirstFrame = !this.firstFrame;
    this.close();
    this.callbacks.onDisconnected(reason, beforeFirstFrame);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.watchdog);
    if (this.statsTimer) clearInterval(this.statsTimer);
    const video = this.video as HTMLVideoElement & { cancelVideoFrameCallback?: (id: number) => void };
    if (video.cancelVideoFrameCallback) video.cancelVideoFrameCallback(this.frameLoop);
    else cancelAnimationFrame(this.frameLoop);
    this.signal({ type: 'bye' });
    try {
      this.ws.close(1000);
    } catch {
      // Already closed.
    }
    this.pc.close();
    this.video.srcObject = null;
  }
}
