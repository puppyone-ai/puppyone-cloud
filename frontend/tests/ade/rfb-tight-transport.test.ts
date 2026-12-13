// @vitest-environment node
import { deflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  PersistentZlibReader,
  RfbFramebuffer,
  encodeEnableContinuousUpdates,
  encodeFence,
} from '@/features/ade/screen/rfbDecoder';
import { decodeTightRect, type TightByteReader } from '@/features/ade/screen/rfbTight';

class ArrayTightReader implements TightByteReader {
  private offset = 0;
  constructor(private readonly data: Uint8Array) {}
  async u8(): Promise<number> {
    if (this.offset >= this.data.length) throw new Error('EOF');
    const b = this.data[this.offset];
    this.offset += 1;
    return b;
  }
  async readExact(len: number): Promise<Uint8Array> {
    if (this.offset + len > this.data.length) throw new Error('EOF');
    const slice = this.data.subarray(this.offset, this.offset + len);
    this.offset += len;
    return slice;
  }
}

function encodeCompactLen(len: number): number[] {
  if (len < 0x80) return [len];
  if (len < 0x4000) return [(len & 0x7f) | 0x80, (len >> 7) & 0x7f];
  return [(len & 0x7f) | 0x80, ((len >> 7) & 0x7f) | 0x80, (len >> 14) & 0xff];
}

function freshStreams(): PersistentZlibReader[] {
  return [
    new PersistentZlibReader(),
    new PersistentZlibReader(),
    new PersistentZlibReader(),
    new PersistentZlibReader(),
  ];
}

describe('RFB Tight + ContinuousUpdates + Fence Transport', () => {
  it('decodes Tight Fill (0x80), raw Copy (<12 bytes), and zlib Copy (>=12 bytes)', async () => {
    const fb = new RfbFramebuffer(4, 4);
    const streams = freshStreams();

    // 1. Tight Fill: compControl = 0x80, RGB = (10, 20, 30)
    const fillKind = await decodeTightRect({
      fb,
      rect: { x: 0, y: 0, w: 4, h: 4 },
      reader: new ArrayTightReader(new Uint8Array([0x80, 10, 20, 30])),
      streams,
    });
    expect(fillKind).toBe('Tight-Fill');
    expect(Array.from(fb.pixels.slice(0, 4))).toEqual([10, 20, 30, 255]);

    // 2. Tight Copy uncompressed (2x1 = 6 bytes < 12)
    const copySmall = new Uint8Array([0x00, 100, 110, 120, 200, 210, 220]);
    const smallKind = await decodeTightRect({
      fb,
      rect: { x: 0, y: 0, w: 2, h: 1 },
      reader: new ArrayTightReader(copySmall),
      streams,
    });
    expect(smallKind).toBe('Tight');
    expect(Array.from(fb.pixels.slice(0, 8))).toEqual([100, 110, 120, 255, 200, 210, 220, 255]);

    // 3. Tight Copy zlib-compressed (2x2 = 12 bytes >= 12)
    const rawRgb = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]);
    const deflated = new Uint8Array(deflateSync(rawRgb));
    const zlibPacket = new Uint8Array([0x00, ...encodeCompactLen(deflated.length), ...deflated]);
    await decodeTightRect({
      fb,
      rect: { x: 2, y: 2, w: 2, h: 2 },
      reader: new ArrayTightReader(zlibPacket),
      streams,
    });
    const idx = (2 * 4 + 2) * 4;
    expect(Array.from(fb.pixels.slice(idx, idx + 8))).toEqual([1, 2, 3, 255, 4, 5, 6, 255]);
  });

  it('decodes Tight 1-bit monochrome Palette, 8-bit Palette, and Gradient filters', async () => {
    const fb = new RfbFramebuffer(4, 2);
    const streams = freshStreams();

    // 1. 1-bit palette (2 colors): compControl=0x40 (filter bit), filterId=1 (palette), numColors-1=1
    // Palette: idx0=(1,2,3), idx1=(250,240,230). Row 0 bits = 0b1010_0000 = 0xa0 (1 byte < 12).
    const monoPacket = new Uint8Array([0x40, 1, 1, 1, 2, 3, 250, 240, 230, 0xa0]);
    await decodeTightRect({
      fb,
      rect: { x: 0, y: 0, w: 4, h: 1 },
      reader: new ArrayTightReader(monoPacket),
      streams,
    });
    expect(Array.from(fb.pixels.slice(0, 8))).toEqual([250, 240, 230, 255, 1, 2, 3, 255]);

    // 2. 8-bit palette (3 colors): numColors-1=2, 4 pixels = 4 bytes (< 12 raw)
    const pal3Packet = new Uint8Array([
      0x40, 1, 2,
      10, 0, 0,
      0, 20, 0,
      0, 0, 30,
      0, 1, 2, 1,
    ]);
    await decodeTightRect({
      fb,
      rect: { x: 0, y: 1, w: 4, h: 1 },
      reader: new ArrayTightReader(pal3Packet),
      streams,
    });
    const row1 = 4 * 4;
    expect(Array.from(fb.pixels.slice(row1, row1 + 12))).toEqual([
      10, 0, 0, 255,
      0, 20, 0, 255,
      0, 0, 30, 255,
    ]);

    // 3. Gradient filter (filterId=2): 2x1 = 6 bytes (< 12 raw)
    // px0 pred=(0,0,0) + (10,20,30) = (10,20,30)
    // px1 pred=(10,20,30) + (5,5,5) = (15,25,35)
    const gradPacket = new Uint8Array([0x40, 2, 10, 20, 30, 5, 5, 5]);
    await decodeTightRect({
      fb,
      rect: { x: 0, y: 0, w: 2, h: 1 },
      reader: new ArrayTightReader(gradPacket),
      streams,
    });
    expect(Array.from(fb.pixels.slice(0, 8))).toEqual([10, 20, 30, 255, 15, 25, 35, 255]);
  });

  it('encodes EnableContinuousUpdates (msg 150) and Fence (msg 248) frames cleanly', () => {
    const cu = encodeEnableContinuousUpdates(true, 1440, 900);
    expect(cu.length).toBe(10);
    expect(cu[0]).toBe(150);
    expect(cu[1]).toBe(1);
    const cuView = new DataView(cu.buffer);
    expect(cuView.getUint16(6, false)).toBe(1440);
    expect(cuView.getUint16(8, false)).toBe(900);

    const payload = new Uint8Array([1, 2, 3, 4]);
    const fence = encodeFence(0x80000001, payload);
    expect(fence.length).toBe(13);
    expect(fence[0]).toBe(248);
    expect(new DataView(fence.buffer).getUint32(4, false)).toBe(0x80000001);
    expect(fence[8]).toBe(4);
    expect(Array.from(fence.slice(9))).toEqual([1, 2, 3, 4]);
  });
});
