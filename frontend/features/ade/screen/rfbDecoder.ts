/**
 * Pure RFC 6143 RFB 3.8 framebuffer & encoding decoders (Raw, CopyRect, Zlib,
 * ZRLE, ExtendedDesktopSize) using native `DecompressionStream('deflate')`.
 * Exact 1:1 port of Rust `features/cloud/screen/rfb.rs`.
 */

export const MAX_RFB_DIM = 8192;
export const MAX_RFB_PACKET = 32 * 1024 * 1024;

export const ENC_RAW = 0;
export const ENC_COPY_RECT = 1;
export const ENC_ZLIB = 6;
export const ENC_TIGHT = 7;
export const ENC_ZRLE = 16;
export const ENC_COMPRESS_LEVEL_2 = -254;
export const ENC_QUALITY_LEVEL_6 = -26;
export const ENC_DESKTOP_SIZE = -223;
export const ENC_CURSOR = -239;
export const ENC_EXTENDED_DESKTOP_SIZE = -308;
export const ENC_FENCE = -312;
export const ENC_CONTINUOUS_UPDATES = -313;

/** Framebuffer in native HTML Canvas RGBA8 layout (`[R, G, B, 0xff]`). */
export class RfbFramebuffer {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;

  constructor(width: number, height: number) {
    if (width <= 0 || height <= 0 || width > MAX_RFB_DIM || height > MAX_RFB_DIM) {
      throw new Error('Invalid RFB framebuffer dimensions');
    }
    this.width = width;
    this.height = height;
    this.pixels = new Uint8ClampedArray(width * height * 4);
    for (let i = 3; i < this.pixels.length; i += 4) {
      this.pixels[i] = 0xff;
    }
  }

  checkRect(x: number, y: number, w: number, h: number): void {
    if (x + w > this.width || y + h > this.height) {
      throw new Error('RFB rectangle out of framebuffer bounds');
    }
  }

  blitRgba(x: number, y: number, w: number, h: number, src: Uint8Array): void {
    this.checkRect(x, y, w, h);
    const rowBytes = w * 4;
    if (src.length < rowBytes * h) {
      throw new Error('RFB raw rectangle truncated');
    }
    const stride = this.width * 4;
    for (let row = 0; row < h; row += 1) {
      const dstOff = (y + row) * stride + x * 4;
      const srcOff = row * rowBytes;
      this.pixels.set(src.subarray(srcOff, srcOff + rowBytes), dstOff);
      for (let a = dstOff + 3; a < dstOff + rowBytes; a += 4) {
        this.pixels[a] = 0xff;
      }
    }
  }

  copyRect(
    dst: { x: number; y: number; w: number; h: number },
    src: { x: number; y: number },
  ): void {
    const { x, y, w, h } = dst;
    const { x: sx, y: sy } = src;
    this.checkRect(x, y, w, h);
    this.checkRect(sx, sy, w, h);
    if (w === 0 || h === 0 || (x === sx && y === sy)) return;
    const stride = this.width * 4;
    const rowBytes = w * 4;
    const scratch = new Uint8ClampedArray(rowBytes);
    if (sy < y) {
      for (let row = h - 1; row >= 0; row -= 1) {
        const s = (sy + row) * stride + sx * 4;
        const d = (y + row) * stride + x * 4;
        scratch.set(this.pixels.subarray(s, s + rowBytes));
        this.pixels.set(scratch, d);
      }
    } else {
      for (let row = 0; row < h; row += 1) {
        const s = (sy + row) * stride + sx * 4;
        const d = (y + row) * stride + x * 4;
        scratch.set(this.pixels.subarray(s, s + rowBytes));
        this.pixels.set(scratch, d);
      }
    }
  }

  putPixel(x: number, y: number, r: number, g: number, b: number): void {
    const idx = (y * this.width + x) * 4;
    this.pixels[idx] = r;
    this.pixels[idx + 1] = g;
    this.pixels[idx + 2] = b;
    this.pixels[idx + 3] = 0xff;
  }

  fillRect(
    rect: { x: number; y: number; w: number; h: number },
    rgb: [number, number, number],
  ): void {
    const { x, y, w, h } = rect;
    const [r, g, b] = rgb;
    const stride = this.width * 4;
    for (let row = 0; row < h; row += 1) {
      const start = (y + row) * stride + x * 4;
      const end = start + w * 4;
      for (let i = start; i < end; i += 4) {
        this.pixels[i] = r;
        this.pixels[i + 1] = g;
        this.pixels[i + 2] = b;
        this.pixels[i + 3] = 0xff;
      }
    }
  }
}

/** Stateful persistent RFC 1950 zlib decompressor backed by native `DecompressionStream`. */
export class PersistentZlibReader {
  private writer: WritableStreamDefaultWriter<BufferSource>;
  private reader: ReadableStreamDefaultReader<Uint8Array>;
  private buf = new Uint8Array(0);
  private pos = 0;
  private writeChain: Promise<void> = Promise.resolve();

  constructor() {
    const stream = new DecompressionStream('deflate');
    this.writer = stream.writable.getWriter();
    this.reader = stream.readable.getReader();
  }

  pushCompressed(chunk: Uint8Array): void {
    const copy = new Uint8Array(chunk.byteLength);
    copy.set(chunk);
    this.writeChain = this.writeChain
      .then(() => this.writer.write(copy))
      .catch(() => {});
  }

  async ensure(needed: number): Promise<void> {
    if (needed > MAX_RFB_PACKET) throw new Error('Inflated RFB payload exceeds limit');
    while (this.buf.length - this.pos < needed) {
      const rem = this.buf.subarray(this.pos);
      const { done, value } = await this.reader.read();
      if (done || !value) throw new Error('Unexpected EOF in RFB zlib stream');
      const next = new Uint8Array(rem.length + value.length);
      next.set(rem, 0);
      next.set(value, rem.length);
      this.buf = next;
      this.pos = 0;
    }
  }

  async readExact(n: number): Promise<Uint8Array> {
    await this.ensure(n);
    const slice = this.buf.slice(this.pos, this.pos + n);
    this.pos += n;
    if (this.pos === this.buf.length) {
      this.buf = new Uint8Array(0);
      this.pos = 0;
    }
    return slice;
  }

  async u8(): Promise<number> {
    await this.ensure(1);
    const v = this.buf[this.pos];
    this.pos += 1;
    return v;
  }

  async cpixel(): Promise<[number, number, number]> {
    await this.ensure(3);
    const r = this.buf[this.pos];
    const g = this.buf[this.pos + 1];
    const b = this.buf[this.pos + 2];
    this.pos += 3;
    return [r, g, b];
  }

  async rleLen(max: number): Promise<number> {
    let len = 1;
    for (;;) {
      const b = await this.u8();
      len += b;
      if (len > max) throw new Error('RFB ZRLE run exceeds tile bounds');
      if (b !== 255) return len;
    }
  }

  close(): void {
    void this.reader.cancel().catch(() => {});
    void this.writer.abort().catch(() => {});
  }
}

async function decodeZrlePackedPalette(
  fb: RfbFramebuffer,
  tile: { x: number; y: number; w: number; h: number },
  size: number,
  reader: PersistentZlibReader,
): Promise<void> {
  const pal: Array<[number, number, number]> = [];
  for (let i = 0; i < size; i += 1) pal.push(await reader.cpixel());
  let bits = 4;
  if (size === 2) bits = 1;
  else if (size <= 4) bits = 2;
  const mask = (1 << bits) - 1;
  for (let py = 0; py < tile.h; py += 1) {
    let byte = 0;
    let shift = 0;
    for (let px = 0; px < tile.w; px += 1) {
      if (shift === 0) {
        byte = await reader.u8();
        shift = 8;
      }
      shift -= bits;
      const idx = (byte >> shift) & mask;
      if (idx >= size) throw new Error('RFB ZRLE palette index out of range');
      const [r, g, b] = pal[idx];
      fb.putPixel(tile.x + px, tile.y + py, r, g, b);
    }
  }
}

async function decodeZrlePaletteRle(
  fb: RfbFramebuffer,
  tile: { x: number; y: number; w: number; h: number },
  size: number,
  reader: PersistentZlibReader,
): Promise<void> {
  const pal: Array<[number, number, number]> = [];
  for (let i = 0; i < size; i += 1) pal.push(await reader.cpixel());
  const total = tile.w * tile.h;
  let i = 0;
  while (i < total) {
    const b = await reader.u8();
    const idx = b & 0x7f;
    if (idx >= size) throw new Error('RFB ZRLE RLE palette index out of range');
    const run = (b & 0x80) === 0 ? 1 : await reader.rleLen(total - i);
    const [r, g, bCh] = pal[idx];
    for (let k = 0; k < run; k += 1) {
      fb.putPixel(tile.x + (i % tile.w), tile.y + Math.floor(i / tile.w), r, g, bCh);
      i += 1;
    }
  }
}

async function decodeZrleTile(
  fb: RfbFramebuffer,
  tile: { x: number; y: number; w: number; h: number },
  reader: PersistentZlibReader,
): Promise<void> {
  const sub = await reader.u8();
  if (sub === 0) {
    for (let py = 0; py < tile.h; py += 1) {
      for (let px = 0; px < tile.w; px += 1) {
        const [r, g, b] = await reader.cpixel();
        fb.putPixel(tile.x + px, tile.y + py, r, g, b);
      }
    }
    return;
  }
  if (sub === 1) {
    const rgb = await reader.cpixel();
    fb.fillRect(tile, rgb);
    return;
  }
  if (sub >= 2 && sub <= 16) {
    await decodeZrlePackedPalette(fb, tile, sub, reader);
    return;
  }
  if (sub === 128) {
    const total = tile.w * tile.h;
    let i = 0;
    while (i < total) {
      const [r, g, b] = await reader.cpixel();
      const run = await reader.rleLen(total - i);
      for (let k = 0; k < run; k += 1) {
        fb.putPixel(tile.x + (i % tile.w), tile.y + Math.floor(i / tile.w), r, g, b);
        i += 1;
      }
    }
    return;
  }
  if (sub >= 130 && sub <= 255) {
    await decodeZrlePaletteRle(fb, tile, sub - 128, reader);
    return;
  }
  throw new Error(`Unsupported RFB ZRLE subencoding ${sub}`);
}

export async function decodeZrleRect(
  fb: RfbFramebuffer,
  rect: { x: number; y: number; w: number; h: number },
  reader: PersistentZlibReader,
): Promise<void> {
  for (let ty = 0; ty < rect.h; ty += 64) {
    const th = Math.min(64, rect.h - ty);
    for (let tx = 0; tx < rect.w; tx += 64) {
      const tw = Math.min(64, rect.w - tx);
      await decodeZrleTile(fb, { x: rect.x + tx, y: rect.y + ty, w: tw, h: th }, reader);
    }
  }
}

export function encodeSetDesktopSize(width: number, height: number, id: number, flags: number): Uint8Array {
  const w = Math.max(320, Math.min(4096, width & ~1));
  const h = Math.max(240, Math.min(4096, height & ~1));
  const out = new Uint8Array(24);
  const view = new DataView(out.buffer);
  out[0] = 251;
  out[1] = 0;
  view.setUint16(2, w, false);
  view.setUint16(4, h, false);
  out[6] = 1;
  out[7] = 0;
  view.setUint32(8, id, false);
  view.setUint16(12, 0, false);
  view.setUint16(14, 0, false);
  view.setUint16(16, w, false);
  view.setUint16(18, h, false);
  view.setUint32(20, flags, false);
  return out;
}

export function encodeFramebufferUpdateRequest(incremental: boolean, width: number, height: number): Uint8Array {
  const out = new Uint8Array(10);
  const view = new DataView(out.buffer);
  out[0] = 3;
  out[1] = incremental ? 1 : 0;
  view.setUint16(2, 0, false);
  view.setUint16(4, 0, false);
  view.setUint16(6, width, false);
  view.setUint16(8, height, false);
  return out;
}

/** RFB EnableContinuousUpdates (client message 150). */
export function encodeEnableContinuousUpdates(
  enable: boolean,
  width: number,
  height: number,
): Uint8Array {
  const out = new Uint8Array(10);
  const view = new DataView(out.buffer);
  out[0] = 150;
  out[1] = enable ? 1 : 0;
  view.setUint16(2, 0, false);
  view.setUint16(4, 0, false);
  view.setUint16(6, width, false);
  view.setUint16(8, height, false);
  return out;
}

/** RFB Fence (client message 248) for echo reply or RTT ping probe. */
export function encodeFence(flags: number, payload: Uint8Array): Uint8Array {
  const clamped = payload.subarray(0, 64);
  const out = new Uint8Array(9 + clamped.length);
  const view = new DataView(out.buffer);
  out[0] = 248;
  view.setUint32(4, flags >>> 0, false);
  out[8] = clamped.length;
  out.set(clamped, 9);
  return out;
}
