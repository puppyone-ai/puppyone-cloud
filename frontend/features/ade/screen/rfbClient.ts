'use client';

import { API_BASE_URL } from '@/config/api';
import { apiRawRequest } from '@/lib/apiClient';
import { workspaceEndpoint } from '@/lib/workspaceFiles';
import type { RfbCommand } from './keys';
import {
  ENC_COMPRESS_LEVEL_2,
  ENC_CONTINUOUS_UPDATES,
  ENC_COPY_RECT,
  ENC_CURSOR,
  ENC_DESKTOP_SIZE,
  ENC_EXTENDED_DESKTOP_SIZE,
  ENC_FENCE,
  ENC_QUALITY_LEVEL_6,
  ENC_RAW,
  ENC_TIGHT,
  ENC_ZLIB,
  ENC_ZRLE,
  MAX_RFB_PACKET,
  PersistentZlibReader,
  RfbFramebuffer,
  decodeZrleRect,
  encodeEnableContinuousUpdates,
  encodeFence,
  encodeFramebufferUpdateRequest,
  encodeSetDesktopSize,
} from './rfbDecoder';
import { canDecodeTightJpeg, decodeTightRect } from './rfbTight';

export interface ScreenSessionTicket {
  ticket: string;
  protocol: string;
  ticket_protocol_prefix: string;
  transport: string;
  expires_at: number;
  /** e.g. `["webrtc", "vnc"]` when the machine can stream WebRTC. */
  transports?: string[];
  /** `puppyone.screen.signal.v1` with `webrtc`. */
  signal_protocol?: string;
  ice_servers?: Array<{ urls: string | string[]; username?: string; credential?: string }>;
  region?: string | null;
}

export interface RfbDiagnosticsStats {
  fps: number;
  rttMs: number | null;
  encoding: string;
  continuousUpdates: boolean;
  fenceSupported: boolean;
}

export function buildScreenWebSocketUrl(projectId: string): string {
  const base = API_BASE_URL.replace(/\/+$/, '');
  const wsBase = base.replace(/^http:/i, 'ws:').replace(/^https:/i, 'wss:');
  return `${wsBase}/api/v1/projects/${encodeURIComponent(projectId)}/workbench/screen/stream`;
}

export async function requestScreenSession(projectId: string, signal?: AbortSignal): Promise<ScreenSessionTicket> {
  return apiRawRequest<ScreenSessionTicket>(`${workspaceEndpoint(projectId)}/screen/session`, {
    method: 'POST',
    signal,
    timeoutMs: 90_000,
  });
}

class SocketByteReader {
  private buf = new Uint8Array(0);
  private pos = 0;
  private closed = false;
  private waiter: (() => void) | null = null;

  push(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    const rem = this.buf.subarray(this.pos);
    const next = new Uint8Array(rem.length + chunk.length);
    next.set(rem, 0);
    next.set(chunk, rem.length);
    this.buf = next;
    this.pos = 0;
    const w = this.waiter;
    this.waiter = null;
    if (w) w();
  }

  markClosed(): void {
    this.closed = true;
    const w = this.waiter;
    this.waiter = null;
    if (w) w();
  }

  async ensure(needed: number): Promise<void> {
    if (needed > MAX_RFB_PACKET) throw new Error('RFB packet exceeds size limit');
    while (this.buf.length - this.pos < needed) {
      if (this.closed) throw new Error('RFB socket closed');
      await new Promise<void>(resolve => {
        this.waiter = resolve;
      });
    }
  }

  async readExact(len: number): Promise<Uint8Array> {
    await this.ensure(len);
    const out = this.buf.slice(this.pos, this.pos + len);
    this.pos += len;
    if (this.pos === this.buf.length) {
      this.buf = new Uint8Array(0);
      this.pos = 0;
    }
    return out;
  }

  async skip(len: number): Promise<void> {
    await this.ensure(len);
    this.pos += len;
    if (this.pos === this.buf.length) {
      this.buf = new Uint8Array(0);
      this.pos = 0;
    }
  }

  async u8(): Promise<number> {
    await this.ensure(1);
    const v = this.buf[this.pos];
    this.pos += 1;
    return v;
  }

  async u16be(): Promise<number> {
    const b = await this.readExact(2);
    return (b[0] << 8) | b[1];
  }

  async u32be(): Promise<number> {
    const b = await this.readExact(4);
    return ((b[0] << 24) | (b[1] << 16) | (b[2] << 8) | b[3]) >>> 0;
  }

  async i32be(): Promise<number> {
    return (await this.u32be()) | 0;
  }
}

function buildInitBatch(width: number, height: number): Uint8Array {
  // SetPixelFormat: 32bpp, depth 24, LE, R=0 G=8 B=16 -> wire [R, G, B, X] (Canvas native RGBA!)
  const pixelFormat = new Uint8Array([
    0, 0, 0, 0,
    32, 24, 0, 1,
    0, 255, 0, 255, 0, 255,
    0, 8, 16,
    0, 0, 0,
  ]);
  const encodings = [
    ENC_TIGHT,
    ENC_COPY_RECT,
    ENC_ZRLE,
    ENC_ZLIB,
    ENC_RAW,
    ENC_COMPRESS_LEVEL_2,
    ...(canDecodeTightJpeg() ? [ENC_QUALITY_LEVEL_6] : []),
    ENC_CURSOR,
    ENC_EXTENDED_DESKTOP_SIZE,
    ENC_DESKTOP_SIZE,
    ENC_CONTINUOUS_UPDATES,
    ENC_FENCE,
  ];
  const encPacket = new Uint8Array(4 + encodings.length * 4);
  const encView = new DataView(encPacket.buffer);
  encPacket[0] = 2;
  encPacket[1] = 0;
  encView.setUint16(2, encodings.length, false);
  encodings.forEach((enc, idx) => encView.setInt32(4 + idx * 4, enc, false));
  const fbReq = encodeFramebufferUpdateRequest(false, width, height);

  const combined = new Uint8Array(pixelFormat.length + encPacket.length + fbReq.length);
  combined.set(pixelFormat, 0);
  combined.set(encPacket, pixelFormat.length);
  combined.set(fbReq, pixelFormat.length + encPacket.length);
  return combined;
}

export interface RfbClientCallbacks {
  onConnected: (width: number, height: number) => void;
  onFrame: (fb: RfbFramebuffer) => void;
  onStats?: (stats: RfbDiagnosticsStats) => void;
  onDisconnected: (reason?: string) => void;
}

export class RfbWebSocketClient {
  private ws: WebSocket;
  private reader = new SocketByteReader();
  private zlib = new PersistentZlibReader();
  private zrle = new PersistentZlibReader();
  private tightStreams: PersistentZlibReader[] = [
    new PersistentZlibReader(),
    new PersistentZlibReader(),
    new PersistentZlibReader(),
    new PersistentZlibReader(),
  ];
  private fb: RfbFramebuffer | null = null;
  private screenMeta: { id: number; flags: number } | null = null;
  private pendingResize: [number, number] | null = null;
  private continuousSupported = false;
  private continuousActive = false;
  private fenceSupported = false;
  private fencePingTimer: ReturnType<typeof setInterval> | null = null;
  private pendingPing: { seq: number; sentAt: number } | null = null;
  private pingSeq = 0;
  private rttMs: number | null = null;
  private lastEncoding = 'Tight';
  private frameTimestamps: number[] = [];
  private closed = false;

  constructor(
    wsUrl: string,
    ticket: ScreenSessionTicket,
    private readonly callbacks: RfbClientCallbacks,
  ) {
    this.ws = new WebSocket(wsUrl, [
      ticket.protocol,
      `${ticket.ticket_protocol_prefix}${ticket.ticket}`,
    ]);
    this.ws.binaryType = 'arraybuffer';
    this.ws.onmessage = event => {
      if (event.data instanceof ArrayBuffer) {
        this.reader.push(new Uint8Array(event.data));
      }
    };
    this.ws.onclose = () => {
      this.reader.markClosed();
      this.stopPingTimer();
      if (!this.closed) {
        this.closed = true;
        this.callbacks.onDisconnected('Stream closed');
      }
    };
    this.ws.onerror = () => {
      this.reader.markClosed();
    };
    this.ws.onopen = () => {
      void this.runLoop();
    };
  }

  private stopPingTimer(): void {
    if (this.fencePingTimer !== null) {
      clearInterval(this.fencePingTimer);
      this.fencePingTimer = null;
    }
  }

  private emitStats(): void {
    if (!this.callbacks.onStats) return;
    const now = Date.now();
    this.frameTimestamps = this.frameTimestamps.filter(t => now - t <= 1000);
    this.callbacks.onStats({
      fps: this.frameTimestamps.length,
      rttMs: this.rttMs,
      encoding: this.lastEncoding,
      continuousUpdates: this.continuousActive,
      fenceSupported: this.fenceSupported,
    });
  }

  private sendFencePing(): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN || !this.fenceSupported) return;
    this.pingSeq = (this.pingSeq + 1) & 0xffff;
    const payload = new Uint8Array([0x50, 0x4f, (this.pingSeq >> 8) & 0xff, this.pingSeq & 0xff]);
    this.pendingPing = { seq: this.pingSeq, sentAt: Date.now() };
    try {
      // Bit 31 (0x80000000) = Request fence echo from server.
      this.sendRaw(encodeFence(0x8000_0000, payload));
    } catch {
      // Ignore transient write errors during shutdown.
    }
  }

  private startFenceProbeLoop(): void {
    if (this.fencePingTimer !== null) return;
    this.sendFencePing();
    this.fencePingTimer = setInterval(() => this.sendFencePing(), 3_000);
  }

  sendCommand(cmd: RfbCommand): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) return;
    if (cmd.kind === 'pointer') {
      const pkt = new Uint8Array(6);
      const view = new DataView(pkt.buffer);
      pkt[0] = 5;
      pkt[1] = cmd.mask;
      view.setUint16(2, cmd.x, false);
      view.setUint16(4, cmd.y, false);
      this.ws.send(pkt);
      return;
    }
    if (cmd.kind === 'key') {
      const pkt = new Uint8Array(8);
      const view = new DataView(pkt.buffer);
      pkt[0] = 4;
      pkt[1] = cmd.down ? 1 : 0;
      view.setUint32(4, cmd.keysym >>> 0, false);
      this.ws.send(pkt);
      return;
    }
    if (this.screenMeta) {
      this.ws.send(encodeSetDesktopSize(cmd.width, cmd.height, this.screenMeta.id, this.screenMeta.flags));
    } else {
      this.pendingResize = [cmd.width, cmd.height];
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopPingTimer();
    this.reader.markClosed();
    this.zlib.close();
    this.zrle.close();
    for (const s of this.tightStreams) s.close();
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
      this.ws.close(1000);
    }
  }

  private sendRaw(bytes: Uint8Array): void {
    if (this.closed || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('RFB socket closed');
    }
    this.ws.send(bytes);
  }

  private async negotiate(): Promise<RfbFramebuffer> {
    const greeting = await this.reader.readExact(12);
    const text = new TextDecoder().decode(greeting);
    if (!text.startsWith('RFB ') || !text.endsWith('\n')) {
      throw new Error('Invalid RFB greeting');
    }
    const minor = Number.parseInt(text.slice(8, 11), 10);
    let minorVer = 3;
    let reply = 'RFB 003.003\n';
    if (minor >= 8) {
      minorVer = 8;
      reply = 'RFB 003.008\n';
    } else if (minor === 7) {
      minorVer = 7;
      reply = 'RFB 003.007\n';
    }
    this.sendRaw(new TextEncoder().encode(reply));

    if (minorVer >= 7) {
      const count = await this.reader.u8();
      if (count === 0) {
        const len = await this.reader.u32be();
        await this.reader.skip(len);
        throw new Error('RFB authentication rejected');
      }
      const types = await this.reader.readExact(count);
      if (!types.includes(1)) throw new Error('RFB security type None unsupported');
      this.sendRaw(new Uint8Array([1]));
      if (minorVer === 8 && (await this.reader.u32be()) !== 0) {
        const len = await this.reader.u32be();
        await this.reader.skip(len);
        throw new Error('RFB security handshake failed');
      }
    } else if ((await this.reader.u32be()) !== 1) {
      throw new Error('RFB 3.3 auth unsupported');
    }

    // ClientInit (shared = 1)
    this.sendRaw(new Uint8Array([1]));
    const width = await this.reader.u16be();
    const height = await this.reader.u16be();
    await this.reader.skip(16);
    const nameLen = await this.reader.u32be();
    if (nameLen > 65536) throw new Error('RFB desktop name too long');
    await this.reader.skip(nameLen);

    const fb = new RfbFramebuffer(width, height);
    this.sendRaw(buildInitBatch(width, height));
    return fb;
  }

  private async handlePseudoRect(
    fb: RfbFramebuffer,
    rect: { x: number; y: number; w: number; h: number },
    enc: number,
  ): Promise<{ nextFb: RfbFramebuffer; resized: boolean; deferredResize: Uint8Array | null } | null> {
    const { x, y, w, h } = rect;
    if (enc === ENC_DESKTOP_SIZE) {
      const nextFb = w !== fb.width || h !== fb.height ? new RfbFramebuffer(w, h) : fb;
      return { nextFb, resized: nextFb !== fb, deferredResize: null };
    }
    if (enc === ENC_CURSOR) {
      await this.reader.skip(w * h * 4 + Math.ceil(w / 8) * h);
      return { nextFb: fb, resized: false, deferredResize: null };
    }
    if (enc === ENC_CONTINUOUS_UPDATES) {
      this.continuousSupported = true;
      this.continuousActive = true;
      this.sendRaw(encodeEnableContinuousUpdates(true, fb.width, fb.height));
      this.emitStats();
      return { nextFb: fb, resized: false, deferredResize: null };
    }
    if (enc === ENC_FENCE) {
      this.fenceSupported = true;
      this.startFenceProbeLoop();
      this.emitStats();
      return { nextFb: fb, resized: false, deferredResize: null };
    }
    if (enc === ENC_EXTENDED_DESKTOP_SIZE) {
      const screens = await this.reader.u8();
      await this.reader.skip(3);
      let first: { id: number; flags: number } | null = null;
      for (let i = 0; i < screens; i += 1) {
        const id = await this.reader.u32be();
        await this.reader.skip(8);
        const flags = await this.reader.u32be();
        if (i === 0) first = { id, flags };
      }
      this.screenMeta = first ?? { id: 0, flags: 0 };
      let deferredResize: Uint8Array | null = null;
      if (this.pendingResize) {
        const [pw, ph] = this.pendingResize;
        this.pendingResize = null;
        deferredResize = encodeSetDesktopSize(pw, ph, this.screenMeta.id, this.screenMeta.flags);
      }
      const rejected = x === 1 && y !== 0;
      const nextFb = !rejected && (w !== fb.width || h !== fb.height) ? new RfbFramebuffer(w, h) : fb;
      return { nextFb, resized: nextFb !== fb, deferredResize };
    }
    return null;
  }

  private async handleRectangle(fb: RfbFramebuffer): Promise<{
    painted: boolean;
    nextFb: RfbFramebuffer;
    resized: boolean;
    deferredResize: Uint8Array | null;
  }> {
    const x = await this.reader.u16be();
    const y = await this.reader.u16be();
    const w = await this.reader.u16be();
    const h = await this.reader.u16be();
    const enc = await this.reader.i32be();

    const pseudo = await this.handlePseudoRect(fb, { x, y, w, h }, enc);
    if (pseudo) {
      return { painted: false, ...pseudo };
    }

    if (enc === ENC_TIGHT) {
      this.lastEncoding = await decodeTightRect({
        fb,
        rect: { x, y, w, h },
        reader: this.reader,
        streams: this.tightStreams,
      });
      return { painted: true, nextFb: fb, resized: false, deferredResize: null };
    }
    if (enc === ENC_RAW) {
      fb.checkRect(x, y, w, h);
      const raw = await this.reader.readExact(w * h * 4);
      fb.blitRgba(x, y, w, h, raw);
      this.lastEncoding = 'Raw';
      return { painted: true, nextFb: fb, resized: false, deferredResize: null };
    }
    if (enc === ENC_COPY_RECT) {
      const sx = await this.reader.u16be();
      const sy = await this.reader.u16be();
      fb.copyRect({ x, y, w, h }, { x: sx, y: sy });
      return { painted: true, nextFb: fb, resized: false, deferredResize: null };
    }
    if (enc === ENC_ZLIB) {
      fb.checkRect(x, y, w, h);
      const len = await this.reader.u32be();
      this.zlib.pushCompressed(await this.reader.readExact(len));
      fb.blitRgba(x, y, w, h, await this.zlib.readExact(w * h * 4));
      this.lastEncoding = 'Zlib';
      return { painted: true, nextFb: fb, resized: false, deferredResize: null };
    }
    if (enc === ENC_ZRLE) {
      fb.checkRect(x, y, w, h);
      const len = await this.reader.u32be();
      this.zrle.pushCompressed(await this.reader.readExact(len));
      await decodeZrleRect(fb, { x, y, w, h }, this.zrle);
      this.lastEncoding = 'ZRLE';
      return { painted: true, nextFb: fb, resized: false, deferredResize: null };
    }
    throw new Error(`Unsupported RFB encoding ${enc}`);
  }

  private async handleServerFence(): Promise<void> {
    await this.reader.skip(3);
    const flags = await this.reader.u32be();
    const len = await this.reader.u8();
    const payload = len > 0 ? await this.reader.readExact(len) : new Uint8Array(0);
    const isRequest = (flags & 0x8000_0000) !== 0;
    if (isRequest) {
      this.fenceSupported = true;
      this.sendRaw(encodeFence(flags & 0x07, payload));
      this.startFenceProbeLoop();
      return;
    }
    if (this.pendingPing && payload.length === 4 && payload[0] === 0x50 && payload[1] === 0x4f) {
      const seq = (payload[2] << 8) | payload[3];
      if (seq === this.pendingPing.seq) {
        this.rttMs = Math.max(1, Date.now() - this.pendingPing.sentAt);
        this.pendingPing = null;
        this.emitStats();
      }
    }
  }

  private async handleFramebufferUpdate(fb: RfbFramebuffer): Promise<RfbFramebuffer> {
    await this.reader.u8();
    const rectCount = await this.reader.u16be();
    let current = fb;
    let painted = false;
    let resized = false;
    let deferredResize: Uint8Array | null = null;
    for (let i = 0; i < rectCount; i += 1) {
      const res = await this.handleRectangle(current);
      current = res.nextFb;
      painted = painted || res.painted;
      resized = resized || res.resized;
      deferredResize = res.deferredResize ?? deferredResize;
    }
    this.fb = current;
    if (painted) {
      this.frameTimestamps.push(Date.now());
      this.callbacks.onFrame(current);
      this.emitStats();
    }
    if (deferredResize) this.sendRaw(deferredResize);
    if (resized && this.continuousSupported) {
      this.continuousActive = true;
      this.sendRaw(encodeEnableContinuousUpdates(true, current.width, current.height));
      this.sendRaw(encodeFramebufferUpdateRequest(false, current.width, current.height));
    } else if (!this.continuousActive || resized) {
      this.sendRaw(encodeFramebufferUpdateRequest(!resized, current.width, current.height));
    }
    return current;
  }

  private async runLoop(): Promise<void> {
    try {
      let fb = await this.negotiate();
      this.fb = fb;
      this.callbacks.onConnected(fb.width, fb.height);

      while (!this.closed) {
        const msgType = await this.reader.u8();
        if (msgType === 0) {
          fb = await this.handleFramebufferUpdate(fb);
        } else if (msgType === 1) {
          await this.reader.u8();
          await this.reader.u16be();
          const count = await this.reader.u16be();
          await this.reader.skip(count * 6);
        } else if (msgType === 2) {
          // Bell
        } else if (msgType === 3) {
          await this.reader.skip(3);
          const len = await this.reader.u32be();
          await this.reader.skip(len);
        } else if (msgType === 150) {
          // EndOfContinuousUpdates: TigerVNC announces ContinuousUpdates support with
          // an initial msg 150; immediately enable continuous streaming (Rust rfb/mod.rs:493).
          if (!this.continuousSupported) {
            this.continuousSupported = true;
            this.continuousActive = true;
            this.sendRaw(encodeEnableContinuousUpdates(true, fb.width, fb.height));
          } else {
            this.continuousActive = false;
            this.sendRaw(encodeFramebufferUpdateRequest(true, fb.width, fb.height));
          }
          this.emitStats();
        } else if (msgType === 248) {
          await this.handleServerFence();
        } else {
          throw new Error(`Unsupported RFB server message ${msgType}`);
        }
      }
    } catch (error) {
      if (!this.closed) {
        this.closed = true;
        this.stopPingTimer();
        this.callbacks.onDisconnected(error instanceof Error ? error.message : 'Screen disconnected');
      }
    }
  }
}
