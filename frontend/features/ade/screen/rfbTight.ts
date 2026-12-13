import { PersistentZlibReader, type RfbFramebuffer } from './rfbDecoder';

export interface TightByteReader {
  u8(): Promise<number>;
  readExact(len: number): Promise<Uint8Array>;
}

export type JpegDecoderFn = (
  jpegBytes: Uint8Array,
  width: number,
  height: number,
) => Promise<Uint8Array>;

export async function readTightCompactLength(reader: TightByteReader): Promise<number> {
  const b0 = await reader.u8();
  let len = b0 & 0x7f;
  if ((b0 & 0x80) === 0) return len;
  const b1 = await reader.u8();
  len |= (b1 & 0x7f) << 7;
  if ((b1 & 0x80) === 0) return len;
  const b2 = await reader.u8();
  len |= b2 << 14;
  return len;
}

async function readTightPayload(
  reader: TightByteReader,
  stream: PersistentZlibReader,
  expectedBytes: number,
): Promise<Uint8Array> {
  if (expectedBytes < 12) {
    return reader.readExact(expectedBytes);
  }
  const compLen = await readTightCompactLength(reader);
  const compressed = await reader.readExact(compLen);
  stream.pushCompressed(compressed);
  return stream.readExact(expectedBytes);
}

export function canDecodeTightJpeg(): boolean {
  return (
    typeof createImageBitmap === 'function' &&
    (typeof OffscreenCanvas === 'function' || typeof document !== 'undefined')
  );
}

async function defaultDecodeJpeg(
  jpegBytes: Uint8Array,
  width: number,
  height: number,
): Promise<Uint8Array> {
  const copy = new Uint8Array(jpegBytes.byteLength);
  copy.set(jpegBytes);
  const blob = new Blob([copy.buffer], { type: 'image/jpeg' });
  const bitmap = await createImageBitmap(blob);
  try {
    if (typeof OffscreenCanvas === 'function') {
      const canvas = new OffscreenCanvas(width, height);
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('OffscreenCanvas 2d context unavailable');
      ctx.drawImage(bitmap, 0, 0, width, height);
      const img = ctx.getImageData(0, 0, width, height);
      return new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
    }
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2d context unavailable');
    ctx.drawImage(bitmap, 0, 0, width, height);
    const img = ctx.getImageData(0, 0, width, height);
    return new Uint8Array(img.data.buffer, img.data.byteOffset, img.data.byteLength);
  } finally {
    bitmap.close();
  }
}

function blitRgb24(
  fb: RfbFramebuffer,
  rect: { x: number; y: number; w: number; h: number },
  rgb: Uint8Array,
): void {
  let offset = 0;
  for (let py = 0; py < rect.h; py += 1) {
    for (let px = 0; px < rect.w; px += 1) {
      fb.putPixel(rect.x + px, rect.y + py, rgb[offset], rgb[offset + 1], rgb[offset + 2]);
      offset += 3;
    }
  }
}

async function decodeTightPalette(params: {
  fb: RfbFramebuffer;
  rect: { x: number; y: number; w: number; h: number };
  reader: TightByteReader;
  stream: PersistentZlibReader;
}): Promise<void> {
  const { fb, rect, reader, stream } = params;
  const numColors = (await reader.u8()) + 1;
  const palBytes = await reader.readExact(numColors * 3);

  if (numColors <= 2) {
    const rowBytes = Math.ceil(rect.w / 8);
    const bits = await readTightPayload(reader, stream, rowBytes * rect.h);
    for (let py = 0; py < rect.h; py += 1) {
      const rowOff = py * rowBytes;
      for (let px = 0; px < rect.w; px += 1) {
        const byte = bits[rowOff + (px >> 3)];
        const idx = (byte >> (7 - (px & 7))) & 1;
        const pOff = idx * 3;
        fb.putPixel(rect.x + px, rect.y + py, palBytes[pOff], palBytes[pOff + 1], palBytes[pOff + 2]);
      }
    }
    return;
  }

  const indices = await readTightPayload(reader, stream, rect.w * rect.h);
  let i = 0;
  for (let py = 0; py < rect.h; py += 1) {
    for (let px = 0; px < rect.w; px += 1) {
      const idx = indices[i];
      i += 1;
      const pOff = (idx < numColors ? idx : 0) * 3;
      fb.putPixel(rect.x + px, rect.y + py, palBytes[pOff], palBytes[pOff + 1], palBytes[pOff + 2]);
    }
  }
}

function decodeTightGradientPixels(
  fb: RfbFramebuffer,
  rect: { x: number; y: number; w: number; h: number },
  deltas: Uint8Array,
): void {
  const rowStride = rect.w * 3;
  let prevRow = new Uint8Array(rowStride);
  let curRow = new Uint8Array(rowStride);
  let srcOff = 0;

  for (let py = 0; py < rect.h; py += 1) {
    for (let px = 0; px < rect.w; px += 1) {
      const base = px * 3;
      for (let c = 0; c < 3; c += 1) {
        const left = px > 0 ? curRow[base - 3 + c] : 0;
        const above = py > 0 ? prevRow[base + c] : 0;
        const diag = px > 0 && py > 0 ? prevRow[base - 3 + c] : 0;
        const pred = Math.max(0, Math.min(255, left + above - diag));
        curRow[base + c] = (pred + deltas[srcOff]) & 0xff;
        srcOff += 1;
      }
      fb.putPixel(rect.x + px, rect.y + py, curRow[base], curRow[base + 1], curRow[base + 2]);
    }
    const swap = prevRow;
    prevRow = curRow;
    curRow = swap;
  }
}

/**
 * Decodes one RFB Tight (encoding 7) rectangle assuming 24-bit RGB TPIXEL format
 * (`32bpp, depth 24, Rshift=0, Gshift=8, Bshift=16`).
 */
export async function decodeTightRect(params: {
  fb: RfbFramebuffer;
  rect: { x: number; y: number; w: number; h: number };
  reader: TightByteReader;
  streams: PersistentZlibReader[];
  jpegDecoder?: JpegDecoderFn;
}): Promise<'Tight-Fill' | 'Tight-JPEG' | 'Tight'> {
  const { fb, rect, reader, streams, jpegDecoder = defaultDecodeJpeg } = params;
  fb.checkRect(rect.x, rect.y, rect.w, rect.h);

  const compControl = await reader.u8();
  for (let i = 0; i < 4; i += 1) {
    if ((compControl & (1 << i)) !== 0) {
      streams[i]?.close();
      streams[i] = new PersistentZlibReader();
    }
  }

  const subencoding = compControl >> 4;
  if (subencoding === 0x08) {
    const rgb = await reader.readExact(3);
    fb.fillRect(rect, [rgb[0], rgb[1], rgb[2]]);
    return 'Tight-Fill';
  }
  if (subencoding === 0x09) {
    const jpegLen = await readTightCompactLength(reader);
    const jpegBytes = await reader.readExact(jpegLen);
    const rgba = await jpegDecoder(jpegBytes, rect.w, rect.h);
    fb.blitRgba(rect.x, rect.y, rect.w, rect.h, rgba);
    return 'Tight-JPEG';
  }
  if (subencoding > 0x07) {
    throw new Error(`Unsupported RFB Tight subencoding 0x${subencoding.toString(16)}`);
  }

  const streamId = (compControl >> 4) & 0x03;
  const stream = streams[streamId];
  const hasFilter = (compControl & 0x40) !== 0;
  const filterId = hasFilter ? await reader.u8() : 0;

  if (filterId === 0) {
    const rgb = await readTightPayload(reader, stream, rect.w * rect.h * 3);
    blitRgb24(fb, rect, rgb);
    return 'Tight';
  }
  if (filterId === 1) {
    await decodeTightPalette({ fb, rect, reader, stream });
    return 'Tight';
  }
  if (filterId === 2) {
    const deltas = await readTightPayload(reader, stream, rect.w * rect.h * 3);
    decodeTightGradientPixels(fb, rect, deltas);
    return 'Tight';
  }
  throw new Error(`Unsupported RFB Tight filter ${filterId}`);
}
