/**
 * BLAKE3 for short inputs (one 1 KiB chunk), enough for project ids. The
 * desktop derives a legacy Cloud Machine's look from `blake3(project_id)`
 * (`deterministic_appearance_seed`), so the web must hash the same way for
 * both apps to draw the same computer.
 */
const IV = [
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
];
const MSG_PERMUTATION = [2, 6, 3, 10, 7, 0, 4, 13, 1, 11, 12, 5, 9, 14, 15, 8];
const CHUNK_START = 1;
const CHUNK_END = 2;
const ROOT = 8;
const BLOCK_LEN = 64;
const CHUNK_LEN = 1024;

const rotr = (x: number, n: number) => ((x >>> n) | (x << (32 - n))) >>> 0;

function g(s: number[], [a, b, c, d]: readonly [number, number, number, number], mx: number, my: number) {
  s[a] = (s[a] + s[b] + mx) >>> 0;
  s[d] = rotr(s[d] ^ s[a], 16);
  s[c] = (s[c] + s[d]) >>> 0;
  s[b] = rotr(s[b] ^ s[c], 12);
  s[a] = (s[a] + s[b] + my) >>> 0;
  s[d] = rotr(s[d] ^ s[a], 8);
  s[c] = (s[c] + s[d]) >>> 0;
  s[b] = rotr(s[b] ^ s[c], 7);
}

function round(s: number[], m: number[]) {
  g(s, [0, 4, 8, 12], m[0], m[1]);
  g(s, [1, 5, 9, 13], m[2], m[3]);
  g(s, [2, 6, 10, 14], m[4], m[5]);
  g(s, [3, 7, 11, 15], m[6], m[7]);
  g(s, [0, 5, 10, 15], m[8], m[9]);
  g(s, [1, 6, 11, 12], m[10], m[11]);
  g(s, [2, 7, 8, 13], m[12], m[13]);
  g(s, [3, 4, 9, 14], m[14], m[15]);
}

function compress(cv: number[], block: number[], blockLen: number, flags: number): number[] {
  const s = [...cv, IV[0], IV[1], IV[2], IV[3], 0, 0, blockLen, flags];
  let m = block;
  for (let r = 0; r < 7; r++) {
    round(s, m);
    if (r < 6) m = MSG_PERMUTATION.map(i => m[i]);
  }
  for (let i = 0; i < 8; i++) {
    s[i] = (s[i] ^ s[i + 8]) >>> 0;
    s[i + 8] = (s[i + 8] ^ cv[i]) >>> 0;
  }
  return s;
}

function blockWords(bytes: Uint8Array, offset: number, len: number): number[] {
  const words = new Array<number>(16).fill(0);
  for (let i = 0; i < len; i++) words[i >> 2] |= bytes[offset + i] << (8 * (i & 3));
  return words.map(w => w >>> 0);
}

/** The first 32 bytes of BLAKE3(`input`); inputs up to 1024 bytes. */
export function blake3Short(input: Uint8Array): Uint8Array {
  if (input.length > CHUNK_LEN) throw new Error('blake3Short handles one chunk only');
  let cv = IV.slice();
  const blocks = Math.max(1, Math.ceil(input.length / BLOCK_LEN));
  let out: number[] = [];
  for (let b = 0; b < blocks; b++) {
    const offset = b * BLOCK_LEN;
    const len = Math.min(BLOCK_LEN, input.length - offset);
    let flags = 0;
    if (b === 0) flags |= CHUNK_START;
    if (b === blocks - 1) flags |= CHUNK_END | ROOT;
    out = compress(cv, blockWords(input, offset, len), len, flags);
    cv = out.slice(0, 8);
  }
  const digest = new Uint8Array(32);
  for (let i = 0; i < 8; i++) {
    for (let j = 0; j < 4; j++) digest[i * 4 + j] = (out[i] >>> (8 * j)) & 0xff;
  }
  return digest;
}
