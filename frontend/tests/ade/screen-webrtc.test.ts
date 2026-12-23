import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  FIRST_FRAME_TIMEOUT_MS,
  WebRtcScreenClient,
  encodeInputCommand,
  offersWebRtc,
  type WebRtcScreenTicket,
} from '@/features/ade/screen/webrtcClient';

type Listener = ((event: any) => void) | null;

class FakeSocket {
  static OPEN = 1;
  readyState = 0;
  sent: any[] = [];
  onopen: Listener = null;
  onmessage: Listener = null;
  onclose: Listener = null;
  constructor(readonly url: string, readonly protocols: string[]) {}
  send(data: string) {
    this.sent.push(JSON.parse(data));
  }
  close() {
    this.readyState = 3;
  }
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  deliver(msg: unknown) {
    this.onmessage?.({ data: JSON.stringify(msg) });
  }
}

class FakeChannel {
  readyState = 'connecting';
  sent: string[] = [];
  onopen: Listener = null;
  onmessage: Listener = null;
  send(text: string) {
    this.sent.push(text);
  }
  open() {
    this.readyState = 'open';
    this.onopen?.({});
  }
}

class FakePeer {
  transceivers: unknown[] = [];
  channel = new FakeChannel();
  remote: unknown = null;
  added: unknown[] = [];
  connectionState = 'new';
  closed = false;
  onicecandidate: Listener = null;
  onconnectionstatechange: Listener = null;
  ontrack: Listener = null;
  constructor(readonly config: RTCConfiguration) {}
  addTransceiver(kind: string, init: unknown) {
    this.transceivers.push({ kind, init });
  }
  createDataChannel(label: string) {
    expect(label).toBe('input');
    return this.channel;
  }
  async createOffer() {
    return { type: 'offer', sdp: 'v=0 offer' };
  }
  async setLocalDescription() {}
  async setRemoteDescription(desc: unknown) {
    this.remote = desc;
  }
  async addIceCandidate(candidate: unknown) {
    this.added.push(candidate);
  }
  async getStats() {
    return new Map();
  }
  close() {
    this.closed = true;
  }
}

function fakeVideo() {
  const callbacks: Array<() => void> = [];
  const video = {
    videoWidth: 0,
    videoHeight: 0,
    srcObject: null as unknown,
    play: vi.fn(async () => {}),
    requestVideoFrameCallback: (cb: () => void) => {
      callbacks.push(cb);
      return callbacks.length;
    },
    cancelVideoFrameCallback: vi.fn(),
    frame(width: number, height: number) {
      video.videoWidth = width;
      video.videoHeight = height;
      callbacks.shift()?.();
    },
  };
  return video;
}

const TICKET: WebRtcScreenTicket = {
  ticket: 'T1',
  protocol: 'puppyone.screen.v1',
  ticket_protocol_prefix: 'puppyone.screen.ticket.',
  transport: 'vnc',
  expires_at: 0,
  transports: ['webrtc', 'vnc'],
  signal_protocol: 'puppyone.screen.signal.v1',
  ice_servers: [{ urls: ['stun:stun.example', 'turn:turn.example:3478?transport=udp'], username: 'u', credential: 'c' }],
};

function connect() {
  let socket!: FakeSocket;
  let peer!: FakePeer;
  const video = fakeVideo();
  const callbacks = { onConnected: vi.fn(), onVideoFrame: vi.fn(), onDisconnected: vi.fn() };
  const client = new WebRtcScreenClient('p1', TICKET, callbacks, {
    socket: (url, protocols) => (socket = new FakeSocket(url, protocols)) as unknown as WebSocket,
    peer: config => (peer = new FakePeer(config)) as unknown as RTCPeerConnection,
    video: () => video as unknown as HTMLVideoElement,
  });
  return { client, socket, peer, video, callbacks };
}

const flush = () => new Promise(resolve => setTimeout(resolve, 0));

describe('Cloud Screen over WebRTC (desktop screen/transport/webrtc)', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('uses WebRTC only when the session offers it and the browser has it', () => {
    vi.stubGlobal('RTCPeerConnection', FakePeer);
    expect(offersWebRtc(TICKET)).toBe(true);
    expect(offersWebRtc({ ...TICKET, transports: ['vnc'] })).toBe(false);
    expect(offersWebRtc({ ...TICKET, signal_protocol: undefined })).toBe(false);
  });

  it('encodes input like the desktop DataChannel', () => {
    expect(encodeInputCommand({ kind: 'pointer', mask: 1, x: 512, y: 384 })).toBe('{"t":"p","m":1,"x":512,"y":384}');
    expect(encodeInputCommand({ kind: 'key', down: true, keysym: 65 })).toBe('{"t":"k","d":true,"s":65}');
    expect(encodeInputCommand({ kind: 'resize', width: 1024, height: 768 })).toBe('{"t":"r","w":1024,"h":768}');
  });

  it('offers, applies the answer and trickled ICE, shows frames and sends input', async () => {
    const { client, socket, peer, video, callbacks } = connect();
    expect(socket.url).toContain('/api/v1/projects/p1/workbench/screen/signal');
    expect(socket.protocols).toEqual(['puppyone.screen.signal.v1', 'puppyone.screen.ticket.T1']);
    expect(peer.config.iceTransportPolicy).toBe(`relay`);
    expect(peer.config.iceServers).toEqual([{ urls: ['turn:turn.example:3478?transport=udp'], username: 'u', credential: 'c' }]);
    expect(peer.transceivers).toEqual([{ kind: 'video', init: { direction: 'recvonly' } }]);

    socket.open();
    await flush();
    expect(socket.sent[0]).toEqual({ type: 'offer', sdp: 'v=0 offer' });

    socket.deliver({ type: 'ice', candidate: 'candidate:1', sdp_mid: '0', sdp_mline_index: 0 });
    await flush();
    expect(peer.added).toEqual([]);
    socket.deliver({ type: 'answer', sdp: 'v=0 answer' });
    await flush();
    expect(peer.remote).toEqual({ type: 'answer', sdp: 'v=0 answer' });
    expect(peer.added).toEqual([{ candidate: 'candidate:1', sdpMid: '0', sdpMLineIndex: 0 }]);

    peer.onicecandidate?.({ candidate: { candidate: 'candidate:local', sdpMid: '0', sdpMLineIndex: 0 } });
    expect(socket.sent.at(-1)).toEqual({ type: 'ice', candidate: 'candidate:local', sdp_mid: '0', sdp_mline_index: 0 });

    client.sendCommand({ kind: 'resize', width: 1440, height: 900 });
    peer.channel.open();
    expect(peer.channel.sent).toEqual(['{"t":"r","w":1440,"h":900}', '{"t":"pli"}']);

    peer.ontrack?.({ streams: [{ id: 's' }], track: {} });
    video.frame(1440, 900);
    expect(callbacks.onConnected).toHaveBeenCalledWith(1440, 900);
    expect(callbacks.onVideoFrame).toHaveBeenCalledTimes(1);

    client.sendCommand({ kind: 'key', down: true, keysym: 65 });
    expect(peer.channel.sent.at(-1)).toBe('{"t":"k","d":true,"s":65}');
    client.close();
    expect(socket.sent.at(-1)).toEqual({ type: 'bye' });
    expect(peer.closed).toBe(true);
    expect(callbacks.onDisconnected).not.toHaveBeenCalled();
  });

  it('gives up before the first frame on a streamer error, so the pane falls back to RFB', async () => {
    const { socket, callbacks } = connect();
    socket.open();
    socket.deliver({ type: 'error', code: 'streamer_unavailable', message: 'no streamer' });
    await flush();
    expect(callbacks.onDisconnected).toHaveBeenCalledWith('no streamer', true);
  });

  it('gives up after 12 s without a picture', () => {
    vi.useFakeTimers();
    const { callbacks } = connect();
    vi.advanceTimersByTime(FIRST_FRAME_TIMEOUT_MS);
    expect(callbacks.onDisconnected).toHaveBeenCalledWith('WebRTC timeout', true);
  });

  it('reports a drop after pictures as a normal disconnect', async () => {
    const { socket, peer, video, callbacks } = connect();
    socket.open();
    socket.deliver({ type: 'answer', sdp: 'a' });
    await flush();
    peer.ontrack?.({ streams: [{}], track: {} });
    video.frame(1024, 768);
    peer.connectionState = 'failed';
    peer.onconnectionstatechange?.({});
    expect(callbacks.onDisconnected).toHaveBeenCalledWith('WebRTC failed', false);
  });
});
