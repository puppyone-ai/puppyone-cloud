export type LiveryFamily = "camo" | "stars" | "tartan" | "topo" | "crackle" | "signal";

export const LIVERY_FAMILIES: readonly LiveryFamily[] = [
  "camo",
  "stars",
  "tartan",
  "topo",
  "crackle",
  "signal",
] as const;

export const LIVERY_SEED_MODULO = 10_000;

export type LiverySpec = Readonly<{
  family: LiveryFamily;
  seed: number;
}>;

export type LiveryStarMember = Readonly<{
  id: string;
  here: boolean;
  working: boolean;
}>;

export type LiveryPaintOptions = Readonly<{
  members?: readonly LiveryStarMember[];
  /** 60 normalized 0..1 samples over the last hour, oldest -> newest. */
  activityBuckets?: readonly number[];
  /** Live animation tick for signal livery. */
  tick?: number;
  /** When true, generate a lively sample waveform for static thumbnails/previews. */
  previewMode?: boolean;
}>;

export type LiveryPaintMeta = Readonly<{
  accent: string;
  /** Variant key for camo ("woodland" | "desert" | "urban" | "arctic") + digital flag. */
  camoStyle?: "woodland" | "desert" | "urban" | "arctic";
  camoDigital?: boolean;
  /** Coordinates (CSS px) of working stars to overlay twinkle animations. */
  liveStars?: readonly (readonly [number, number])[];
}>;

const DPR = 2;
/** Pictures kept; each is at most 1920 x 96 pixels (~0.7 MB). */
const MAX_CACHE_ENTRIES = 24;

/**
 * Every livery is painted once, this wide (CSS px), whatever the banner's
 * width. Banners show the picture 1:1 and crop it, so resizing or dragging a
 * pane never paints anything (desktop `workspace::cloud::livery`).
 */
export const LIVERY_CANVAS_WIDTH = 960;

/** Where a banner holds the picture it crops. */
export type LiveryAnchor = "center" | "end";

/** Signal keeps its newest activity in view (right edge); the rest sit centred. */
export function liveryAnchor(family: LiveryFamily): LiveryAnchor {
  return family === "signal" ? "end" : "center";
}

/** Swatches and chips (28 px tall or less) show one bright star, not a constellation. */
const STAR_CHIP_MAX_HEIGHT = 28;
/** Signal samples one point every this many CSS px. */
const SIGNAL_SAMPLE_STEP = 6;

const CAMO_PALETTES = {
  woodland: ["#A99D72", "#5D6A3A", "#6A4E31", "#272720"],
  desert: ["#DCCDA6", "#C0A57A", "#8E7454", "#5B4C3A"],
  urban: ["#CDD0D3", "#91979D", "#5C6167", "#2C2F33"],
  arctic: ["#F2F4F5", "#D2D9DE", "#A4AFB8", "#6B7783"],
} as const;

const CAMO_STYLE_KEYS = ["woodland", "desert", "urban", "arctic"] as const;

const TARTAN_THREADS: Record<string, string> = {
  navy: "#1E2B4A",
  forest: "#24453A",
  red: "#9B2C2C",
  gold: "#C9A23A",
  black: "#18191B",
  cream: "#E9E2CF",
  azure: "#5E86B5",
  plum: "#4E3A63",
  rust: "#A0522D",
};
const TARTAN_THREAD_NAMES = Object.keys(TARTAN_THREADS);

const TOPO_INKS = [
  ["#EDE5D3", "#9A7447"],
  ["#E7EBE1", "#5E7A5A"],
  ["#E9E6EE", "#6A5E86"],
  ["#E4ECEE", "#3F7183"],
] as const;

const CRACKLE_GLAZES = [
  ["#C7D4C2", "#B4C6B2"],
  ["#D9D3C1", "#C8BFA8"],
  ["#C9D2D8", "#B3C0C9"],
] as const;

const SIGNAL_HUES = ["#F2B84B", "#7FE0B0", "#8FC3FF"] as const;

const MEMBER_AVATAR_COLORS = [
  "#C9765C",
  "#5B86B8",
  "#8A72B8",
  "#4E9A84",
  "#B88B3E",
  "#5E7BC0",
  "#B5607F",
  "#7C8A3E",
  "#6A7F8F",
  "#A86A4E",
  "#5A9AA0",
  "#8E6D4F",
] as const;

export function isLiveryFamily(value: unknown): value is LiveryFamily {
  return typeof value === "string" && (LIVERY_FAMILIES as readonly string[]).includes(value);
}

export function normalizeLiverySeed(seed: unknown): number | null {
  if (typeof seed !== "number" || !Number.isInteger(seed) || seed < 0 || seed >= LIVERY_SEED_MODULO) {
    return null;
  }
  return seed;
}

/** Deterministic FNV-1a 32-bit hash matching the v1.1 prototype. */
export function hashLiveryString(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Resolve a Space's livery, falling back deterministically to its ID when unset. */
export function resolveSpaceLivery(space: Readonly<{
  id: string;
  liveryFamily?: LiveryFamily | null;
  liverySeed?: number | null;
}>): LiverySpec {
  const family = isLiveryFamily(space.liveryFamily)
    ? space.liveryFamily
    : LIVERY_FAMILIES[hashLiveryString(`family:${space.id}`) % LIVERY_FAMILIES.length]!;
  const explicitSeed = normalizeLiverySeed(space.liverySeed);
  const seed = explicitSeed ?? (hashLiveryString(`space:${space.id}`) % LIVERY_SEED_MODULO);
  return { family, seed };
}

/** Compute the next seed within the same family ("换一身"). */
export function rerollLiverySeed(seed: number): number {
  const safe = Number.isFinite(seed) ? Math.abs(Math.trunc(seed)) % LIVERY_SEED_MODULO : 0;
  return (safe * 48271 + 7) % LIVERY_SEED_MODULO;
}

export function formatLiverySerial(seed: number): string {
  return `No.${String(Math.abs(Math.trunc(seed)) % LIVERY_SEED_MODULO).padStart(4, "0")}`;
}

export function memberAvatarColor(identity: string): string {
  return MEMBER_AVATAR_COLORS[hashLiveryString(identity || "member") % MEMBER_AVATAR_COLORS.length]!;
}

export function memberAvatarInitial(name?: string | null, email?: string | null): string {
  const source = (name || email || "?").trim();
  const first = Array.from(source)[0];
  return (first || "?").toLocaleUpperCase();
}

function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function noise2(seed: number): (x: number, y: number) => number {
  const r = rng(seed);
  const p = Array.from({ length: 256 }, (_, i) => i);
  for (let i = 255; i > 0; i -= 1) {
    const j = Math.floor(r() * (i + 1));
    [p[i], p[j]] = [p[j]!, p[i]!];
  }
  const perm = new Uint16Array(512);
  for (let i = 0; i < 512; i += 1) perm[i] = p[i & 255]!;
  const val = new Float32Array(256);
  for (let i = 0; i < 256; i += 1) val[i] = r();
  const fade = (t: number) => t * t * (3 - 2 * t);
  return (x: number, y: number) => {
    const xi = Math.floor(x);
    const yi = Math.floor(y);
    const u = fade(x - xi);
    const v = fade(y - yi);
    const X = xi & 255;
    const Y = yi & 255;
    const a = val[perm[X + perm[Y]!]!]!;
    const b = val[perm[X + 1 + perm[Y]!]!]!;
    const c = val[perm[X + perm[Y + 1]!]!]!;
    const d = val[perm[X + 1 + perm[Y + 1]!]!]!;
    return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v;
  };
}

function fbm(n: (x: number, y: number) => number, x: number, y: number, oct = 4): number {
  let s = 0;
  let amp = 0.5;
  let f = 1;
  let norm = 0;
  for (let i = 0; i < oct; i += 1) {
    s += amp * n(x * f + i * 17.3, y * f - i * 9.1);
    norm += amp;
    amp *= 0.5;
    f *= 2.03;
  }
  return s / norm;
}

function hexToRgb(hex: string): readonly [number, number, number] {
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function quantile(arr: Float32Array, q: number): number {
  const sampleCount = Math.max(1, Math.ceil(arr.length / 7));
  const sample = new Float32Array(sampleCount);
  let idx = 0;
  for (let i = 0; i < arr.length; i += 7) {
    sample[idx] = arr[i]!;
    idx += 1;
  }
  sample.sort();
  return sample[Math.floor(q * (idx - 1))] ?? 0;
}

/** Deterministic accent color without touching a Canvas (SSR/test safe). */
export function resolveLiveryAccent(family: LiveryFamily, seed: number): string {
  const safeSeed = Math.abs(Math.trunc(seed)) % LIVERY_SEED_MODULO;
  switch (family) {
    case "camo": {
      const style = CAMO_STYLE_KEYS[safeSeed % CAMO_STYLE_KEYS.length]!;
      return CAMO_PALETTES[style][1];
    }
    case "stars":
      return "#E8C46A";
    case "tartan": {
      const r = rng(safeSeed);
      const first = TARTAN_THREAD_NAMES[Math.floor(r() * TARTAN_THREAD_NAMES.length)]!;
      return TARTAN_THREADS[first]!;
    }
    case "topo":
      return TOPO_INKS[safeSeed % TOPO_INKS.length]![1];
    case "crackle":
      return "#B98A3E";
    case "signal":
      return SIGNAL_HUES[safeSeed % SIGNAL_HUES.length]!;
  }
}

function paintCamo(ctx: CanvasRenderingContext2D, w: number, h: number, seed: number): LiveryPaintMeta {
  const r = rng(seed);
  const style = CAMO_STYLE_KEYS[seed % CAMO_STYLE_KEYS.length]!;
  const pal = CAMO_PALETTES[style].map(hexToRgb);
  const digital = Math.floor(seed / 7) % 2 === 1;
  const n1 = noise2(seed);
  const n2 = noise2(seed + 101);
  const ox = r() * 500;
  const oy = r() * 500;
  const cell = digital ? 3 * DPR : 1;
  const vals = new Float32Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const cx = digital ? (Math.floor(x / cell) + 0.5) * cell : x;
      const cy = digital ? (Math.floor(y / cell) + 0.5) * cell : y;
      const sx = (cx / DPR + ox) / 30;
      const sy = (cy / DPR + oy) / 17;
      const q = fbm(n2, sx * 0.6, sy * 0.6, 3);
      vals[y * w + x] = fbm(n1, sx + 2.1 * q, sy + 2.1 * q, digital ? 3 : 4);
    }
  }
  const t1 = quantile(vals, 0.3);
  const t2 = quantile(vals, 0.58);
  const t3 = quantile(vals, 0.82);
  const img = ctx.createImageData(w, h);
  for (let i = 0; i < vals.length; i += 1) {
    const v = vals[i]!;
    let col = pal[3]!;
    if (v < t1) col = pal[0]!;
    else if (v < t2) col = pal[1]!;
    else if (v < t3) col = pal[2]!;
    img.data[i * 4] = col[0];
    img.data[i * 4 + 1] = col[1];
    img.data[i * 4 + 2] = col[2];
    img.data[i * 4 + 3] = 255;
  }
  ctx.putImageData(img, 0, 0);
  return { accent: CAMO_PALETTES[style][1], camoStyle: style, camoDigital: digital };
}

function paintTartan(ctx: CanvasRenderingContext2D, w: number, h: number, seed: number): LiveryPaintMeta {
  const r = rng(seed);
  const pick: string[] = [];
  while (pick.length < 4) {
    const n = TARTAN_THREAD_NAMES[Math.floor(r() * TARTAN_THREAD_NAMES.length)]!;
    if (!pick.includes(n)) pick.push(n);
  }
  const widths = [2, 2, 4, 4, 6, 8, 10, 14, 18, 24];
  const sett: Array<{ c: string; w: number }> = [];
  const k = 5 + Math.floor(r() * 3);
  for (let i = 0; i < k; i += 1) {
    let col: string;
    do {
      col = pick[Math.floor(r() * pick.length)]!;
    } while (sett.length > 0 && sett[sett.length - 1]!.c === col);
    sett.push({ c: col, w: widths[Math.floor(r() * widths.length)]! });
  }
  const full = sett.concat(sett.slice(1, -1).reverse());
  const line: Array<readonly [number, number, number]> = [];
  for (const s of full) {
    const c = hexToRgb(TARTAN_THREADS[s.c]!);
    for (let i = 0; i < s.w; i += 1) line.push(c);
  }
  const T = line.length;
  const off = Math.floor(r() * T);
  const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const tx = Math.floor(x / DPR);
      const ty = Math.floor(y / DPR);
      const warp = ((tx + ty) % 4) < 2;
      const col = warp ? line[(tx + off) % T]! : line[(ty + off) % T]!;
      const shade = warp ? 1 : 0.9;
      const idx = (y * w + x) * 4;
      img.data[idx] = col[0] * shade;
      img.data[idx + 1] = col[1] * shade;
      img.data[idx + 2] = col[2] * shade;
      img.data[idx + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return { accent: TARTAN_THREADS[pick[0]!]! };
}

function findClosestTreeEdge(
  pts: ReadonlyArray<readonly [number, number]>,
  inTree: readonly number[],
): { a: number; b: number; d: number } | null {
  let best: { a: number; b: number; d: number } | null = null;
  for (const a of inTree) {
    for (let b = 0; b < pts.length; b += 1) {
      if (inTree.includes(b)) continue;
      const d = Math.hypot(pts[a]![0] - pts[b]![0], pts[a]![1] - pts[b]![1]);
      if (!best || d < best.d) best = { a, b, d };
    }
  }
  return best;
}

function paintConstellationEdges(
  ctx: CanvasRenderingContext2D,
  pts: ReadonlyArray<readonly [number, number]>,
): void {
  if (pts.length < 2) return;
  const inTree = [0];
  const edges: Array<readonly [number, number]> = [];
  while (inTree.length < pts.length) {
    const best = findClosestTreeEdge(pts, inTree);
    if (!best) break;
    edges.push([best.a, best.b]);
    inTree.push(best.b);
  }
  ctx.strokeStyle = "rgba(170,190,235,.42)";
  ctx.lineWidth = 0.7;
  for (const [a, b] of edges) {
    ctx.beginPath();
    ctx.moveTo(pts[a]![0], pts[a]![1]);
    ctx.lineTo(pts[b]![0], pts[b]![1]);
    ctx.stroke();
  }
}

function paintStars(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  seed: number,
  opt: LiveryPaintOptions,
): LiveryPaintMeta {
  const r = rng(seed);
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  const g = ctx.createLinearGradient(0, 0, W, H);
  g.addColorStop(0, "#0B1120");
  g.addColorStop(1, "#141C33");
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);

  // Declination arcs & right-ascension curves
  ctx.strokeStyle = "rgba(130,160,220,.16)";
  ctx.lineWidth = 0.6;
  for (let i = 0; i < 3; i += 1) {
    ctx.beginPath();
    ctx.arc(W * (0.3 + r() * 0.4), H + 160 + i * 34, 190 + i * 34, Math.PI * 1.1, Math.PI * 1.9);
    ctx.stroke();
  }
  for (let i = 0; i < 5; i += 1) {
    const x = ((i + r()) * W) / 5;
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.quadraticCurveTo(x + 14, H / 2, x + 4, H);
    ctx.stroke();
  }
  const starCount = Math.floor((W * H) / 55);
  for (let i = 0; i < starCount; i += 1) {
    ctx.fillStyle = `rgba(235,240,255,${0.15 + r() * 0.55})`;
    const s = r() < 0.9 ? 0.55 : 1;
    ctx.fillRect(r() * W, r() * H, s, s);
  }

  const liveStars: Array<readonly [number, number]> = [];
  if (H <= STAR_CHIP_MAX_HEIGHT) {
    // Swatches see only the middle of the picture: one star just right of it.
    const x = W / 2 + 1.5;
    const y = H * 0.45;
    const gl = ctx.createRadialGradient(x, y, 0, x, y, 7);
    gl.addColorStop(0, "rgba(255,236,180,.95)");
    gl.addColorStop(1, "rgba(255,236,180,0)");
    ctx.fillStyle = gl;
    ctx.fillRect(x - 7, y - 7, 14, 14);
    ctx.fillStyle = "#FFF6DC";
    ctx.beginPath();
    ctx.arc(x, y, 1.4, 0, Math.PI * 2);
    ctx.fill();
    return { accent: "#E8C46A", liveStars };
  }

  const stars: readonly LiveryStarMember[] =
    opt.members && opt.members.length > 0
      ? opt.members
      : [
          { id: "s0", here: true, working: false },
          { id: "s1", here: false, working: false },
          { id: "s2", here: false, working: false },
        ];

  // Banners show the middle of the picture, between the label and the
  // avatars; the constellation spreads with the banner's height (126 px
  // either side on the 48 px composer banner).
  const halfSpan = Math.max(8, H - 12) * 3.5;
  const left = W / 2 - halfSpan;
  const right = W / 2 + halfSpan;
  const minY = Math.max(6, H * 0.18);
  const spanY = Math.max(8, H * 0.64);
  const pts: Array<readonly [number, number]> = stars.map((member) => {
    const mr = rng(hashLiveryString(`${seed}:${member.id}`));
    return [left + mr() * (right - left), minY + mr() * spanY];
  });

  paintConstellationEdges(ctx, pts);

  stars.forEach((m, i) => {
    const [x, y] = pts[i]!;
    if (m.here) {
      const gl = ctx.createRadialGradient(x, y, 0, x, y, 6);
      gl.addColorStop(0, "rgba(255,236,180,.9)");
      gl.addColorStop(1, "rgba(255,236,180,0)");
      ctx.fillStyle = gl;
      ctx.fillRect(x - 6, y - 6, 12, 12);
    }
    ctx.fillStyle = m.here ? "#FFF6DC" : "rgba(200,210,235,.45)";
    ctx.beginPath();
    ctx.arc(x, y, m.here ? 1.6 : 0.9, 0, Math.PI * 2);
    ctx.fill();
    if (m.working) liveStars.push([x, y]);
  });

  return { accent: "#E8C46A", liveStars };
}

function paintTopo(ctx: CanvasRenderingContext2D, w: number, h: number, seed: number): LiveryPaintMeta {
  const n = noise2(seed);
  const r = rng(seed);
  const ox = r() * 400;
  const oy = r() * 400;
  const [paperHex, inkHex] = TOPO_INKS[seed % TOPO_INKS.length]!;
  const paper = hexToRgb(paperHex);
  const ink = hexToRgb(inkHex);
  const L = 11;
  const band = new Int16Array(w * h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const sx = (x / DPR + ox) / 70;
      const sy = (y / DPR + oy) / 70;
      band[y * w + x] = Math.floor(fbm(n, sx, sy, 4) * L * 2.2);
    }
  }
  const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const i = y * w + x;
      const b = band[i]!;
      const rightB = x + 1 < w ? band[i + 1]! : b;
      const downB = y + 1 < h ? band[i + w]! : b;
      const edge = rightB !== b || downB !== b;
      const isIndex = edge && Math.max(b, rightB, downB) % 5 === 0;
      const near =
        !edge &&
        ((x > 0 && band[i - 1] !== b && b % 5 === 0) ||
          (y > 0 && band[i - w] !== b && b % 5 === 0));
      let a = 0;
      if (isIndex || near) a = 0.85;
      else if (edge) a = 0.5;
      const o = i * 4;
      img.data[o] = paper[0] * (1 - a) + ink[0] * a;
      img.data[o + 1] = paper[1] * (1 - a) + ink[1] * a;
      img.data[o + 2] = paper[2] * (1 - a) + ink[2] * a;
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return { accent: inkHex };
}

/**
 * Crackle's cracks run where a pixel is about as near its second-nearest
 * point as its nearest. Points are bucketed in a grid of ~2 per cell and
 * looked up ring by ring, so a pixel checks a couple dozen points instead
 * of hundreds; the answer is the same as checking all of them.
 */
export class NearestTwoGrid {
  private readonly cell: number;
  private readonly cols: number;
  private readonly rows: number;
  private readonly starts: Int32Array;
  private readonly xs: Float64Array;
  private readonly ys: Float64Array;

  constructor(pts: readonly (readonly [number, number])[], width: number, height: number) {
    this.cell = Math.max(1, Math.sqrt((2 * width * height) / Math.max(1, pts.length)));
    this.cols = Math.max(1, Math.ceil(width / this.cell));
    this.rows = Math.max(1, Math.ceil(height / this.cell));
    const cellOf = (x: number, y: number) =>
      Math.min(this.rows - 1, Math.max(0, Math.floor(y / this.cell))) * this.cols +
      Math.min(this.cols - 1, Math.max(0, Math.floor(x / this.cell)));
    this.starts = new Int32Array(this.cols * this.rows + 1);
    for (const [x, y] of pts) this.starts[cellOf(x, y) + 1] = this.starts[cellOf(x, y) + 1]! + 1;
    for (let i = 1; i < this.starts.length; i += 1) this.starts[i] = this.starts[i]! + this.starts[i - 1]!;
    const fill = this.starts.slice(0, -1);
    this.xs = new Float64Array(pts.length);
    this.ys = new Float64Array(pts.length);
    for (const [x, y] of pts) {
      const c = cellOf(x, y);
      const at = fill[c]!;
      fill[c] = at + 1;
      this.xs[at] = x;
      this.ys[at] = y;
    }
  }

  private d1 = 0;
  private d2 = 0;

  /** sqrt(second-nearest squared distance) - sqrt(nearest squared distance). */
  gap(x: number, y: number): number {
    const { cell, cols, rows } = this;
    const cx = Math.min(cols - 1, Math.max(0, Math.floor(x / cell)));
    const cy = Math.min(rows - 1, Math.max(0, Math.floor(y / cell)));
    this.d1 = 1e9;
    this.d2 = 1e9;
    for (let ring = 0; ; ring += 1) {
      if (ring === 0) {
        this.visit(cx, cy, x, y);
      } else {
        for (let col = cx - ring; col <= cx + ring; col += 1) {
          this.visit(col, cy - ring, x, y);
          this.visit(col, cy + ring, x, y);
        }
        for (let row = cy - ring + 1; row <= cy + ring - 1; row += 1) {
          this.visit(cx - ring, row, x, y);
          this.visit(cx + ring, row, x, y);
        }
      }
      const coversAll = cx - ring <= 0 && cy - ring <= 0 && cx + ring >= cols - 1 && cy + ring >= rows - 1;
      // Any point not seen yet lies outside the searched square of cells.
      const reach = Math.min(
        x - (cx - ring) * cell,
        (cx + ring + 1) * cell - x,
        y - (cy - ring) * cell,
        (cy + ring + 1) * cell - y,
      );
      if (coversAll || (reach > 0 && this.d2 <= reach * reach)) break;
    }
    return Math.sqrt(this.d2) - Math.sqrt(this.d1);
  }

  private visit(col: number, row: number, x: number, y: number): void {
    if (col < 0 || col >= this.cols || row < 0 || row >= this.rows) return;
    const c = row * this.cols + col;
    const end = this.starts[c + 1]!;
    for (let i = this.starts[c]!; i < end; i += 1) {
      const d = (this.xs[i]! - x) ** 2 + (this.ys[i]! - y) ** 2;
      if (d < this.d1) {
        this.d2 = this.d1;
        this.d1 = d;
      } else if (d < this.d2) {
        this.d2 = d;
      }
    }
  }
}

interface CrackleDims {
  W: number;
  H: number;
  w: number;
  h: number;
}

function paintCrackle(
  ctx: CanvasRenderingContext2D,
  dims: CrackleDims,
  seed: number,
): LiveryPaintMeta {
  const { W, H, w, h } = dims;
  const r = rng(seed);
  const n = noise2(seed + 3);
  const [g0Hex, g1Hex] = CRACKLE_GLAZES[seed % CRACKLE_GLAZES.length]!;
  const g0 = hexToRgb(g0Hex);
  const g1 = hexToRgb(g1Hex);
  const big = Array.from({ length: Math.max(4, Math.round((W * H) / 700)) }, () => [
    r() * W,
    r() * H,
  ] as const);
  const small = Array.from({ length: Math.max(10, Math.round((W * H) / 110)) }, () => [
    r() * W,
    r() * H,
  ] as const);
  const bigGrid = new NearestTwoGrid(big, W, H);
  const smallGrid = new NearestTwoGrid(small, W, H);
  const iron = hexToRgb("#3B372F");
  const gold = hexToRgb("#B98A3E");
  const img = ctx.createImageData(w, h);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const lx = x / DPR;
      const ly = y / DPR;
      const m = fbm(n, lx / 26, ly / 26, 3);
      const wx = lx + (m - 0.5) * 7;
      const wy = ly + (fbm(n, lx / 26 + 40, ly / 26, 3) - 0.5) * 7;
      const c0 = g0[0] + (g1[0] - g0[0]) * m;
      const c1 = g0[1] + (g1[1] - g0[1]) * m;
      const c2 = g0[2] + (g1[2] - g0[2]) * m;
      let a = 0;
      let ink = iron;
      const db = bigGrid.gap(wx, wy);
      if (db < 0.75) {
        a = 0.78 * (1 - db / 0.75) + 0.2;
      } else {
        const ds = smallGrid.gap(wx, wy);
        if (ds < 0.45) {
          a = 0.55 * (1 - ds / 0.45);
          ink = gold;
        }
      }
      const o = (y * w + x) * 4;
      img.data[o] = c0 * (1 - a) + ink[0] * a;
      img.data[o + 1] = c1 * (1 - a) + ink[1] * a;
      img.data[o + 2] = c2 * (1 - a) + ink[2] * a;
      img.data[o + 3] = 255;
    }
  }
  ctx.putImageData(img, 0, 0);
  return { accent: "#B98A3E" };
}

function paintSignal(
  ctx: CanvasRenderingContext2D,
  W: number,
  H: number,
  seed: number,
  opt: LiveryPaintOptions,
): LiveryPaintMeta {
  ctx.setTransform(DPR, 0, 0, DPR, 0, 0);
  ctx.fillStyle = "#121418";
  ctx.fillRect(0, 0, W, H);
  ctx.strokeStyle = "rgba(255,255,255,.05)";
  ctx.lineWidth = 0.6;
  for (let x = 6; x < W; x += 12) {
    ctx.beginPath();
    ctx.moveTo(x, 0);
    ctx.lineTo(x, H);
    ctx.stroke();
  }
  for (let y = 6; y < H; y += 12) {
    ctx.beginPath();
    ctx.moveTo(0, y);
    ctx.lineTo(W, y);
    ctx.stroke();
  }

  const N = Math.floor(W / SIGNAL_SAMPLE_STEP) + 1;
  const tick = opt.tick ?? 0;
  const data: number[] = [];
  const buckets = opt.activityBuckets;
  const workingCount = opt.members?.filter((m) => m.working).length ?? 0;

  if (!opt.previewMode && buckets && buckets.length > 0) {
    for (let i = 0; i < N; i += 1) {
      const pos = (i / (N - 1)) * (buckets.length - 1);
      const lo = Math.floor(pos);
      const hi = Math.min(buckets.length - 1, lo + 1);
      const frac = pos - lo;
      const sample = (buckets[lo] ?? 0) * (1 - frac) + (buckets[hi] ?? 0) * frac;
      const baseline = workingCount > 0 ? 0.14 : 0.06;
      data.push(Math.min(1, Math.max(baseline, sample)));
    }
  } else {
    const busy = opt.previewMode ? 2 : Math.max(1, workingCount);
    const rr = rng(seed + tick * 13);
    let level = 0.1;
    for (let i = 0; i < N; i += 1) {
      if (rr() < 0.07) level = 0.25 + rr() * 0.75 * Math.min(1, busy / 2);
      level *= 0.93;
      data.push(level);
    }
  }

  const color = SIGNAL_HUES[seed % SIGNAL_HUES.length]!;
  ctx.save();
  ctx.shadowColor = color;
  ctx.shadowBlur = 5;
  ctx.strokeStyle = color;
  ctx.lineWidth = 1.1;
  ctx.beginPath();
  const maxAmp = Math.max(2, H / 2 - 5);
  for (let i = 0; i < N; i += 1) {
    const x = (i / (N - 1)) * W;
    const a = data[i]! * maxAmp;
    const y = H / 2 + Math.sin(i * 1.7 + seed + tick * 0.35) * a;
    if (i === 0) ctx.moveTo(x, y);
    else ctx.lineTo(x, y);
  }
  ctx.stroke();
  ctx.restore();
  return { accent: color };
}

/** A livery painted once at `LIVERY_CANVAS_WIDTH` x its banner's height, 2x. */
export type LiveryPicture = Readonly<{
  canvas: HTMLCanvasElement;
  meta: LiveryPaintMeta;
}>;

export type LiveryPictureRequest = Readonly<{
  family: LiveryFamily;
  seed: number;
  /** The banner's height in CSS px; its width never matters. */
  height: number;
  opt?: LiveryPaintOptions;
}>;

const pictures = new Map<string, LiveryPicture>();

/** What a picture is painted from: never the banner's width. */
export function liveryPictureKey(request: LiveryPictureRequest): string {
  const { family, opt = {} } = request;
  const seed = Math.abs(Math.trunc(request.seed)) % LIVERY_SEED_MODULO;
  const parts: Array<string | number> = [family, seed, Math.max(1, Math.round(request.height))];
  if (family === "stars") {
    parts.push(opt.members?.map((m) => `${m.id}:${m.here ? 1 : 0}${m.working ? 1 : 0}`).join(",") ?? "");
  } else if (family === "signal") {
    parts.push(
      opt.previewMode ? "p" : "l",
      opt.tick ?? 0,
      opt.activityBuckets ? opt.activityBuckets.map((v) => Math.round(v * 20)).join(",") : "",
      opt.members?.filter((m) => m.working).length ?? 0,
    );
  }
  return parts.join("|");
}

/**
 * The livery's one picture, painted the first time it is asked for and kept.
 * `null` where there is no canvas (server rendering, tests without one).
 */
export function liveryPicture(request: LiveryPictureRequest): LiveryPicture | null {
  const key = liveryPictureKey(request);
  const hit = pictures.get(key);
  if (hit) {
    // Refresh LRU order.
    pictures.delete(key);
    pictures.set(key, hit);
    return hit;
  }
  if (typeof document === "undefined") return null;

  const { family, opt = {} } = request;
  const seed = Math.abs(Math.trunc(request.seed)) % LIVERY_SEED_MODULO;
  const W = LIVERY_CANVAS_WIDTH;
  const H = Math.max(1, Math.round(request.height));
  const canvas = document.createElement("canvas");
  canvas.width = W * DPR;
  canvas.height = H * DPR;
  const ctx = canvas.getContext("2d");
  if (!ctx) return null;

  let meta: LiveryPaintMeta;
  switch (family) {
    case "camo":
      meta = paintCamo(ctx, canvas.width, canvas.height, seed);
      break;
    case "stars":
      meta = paintStars(ctx, W, H, seed, opt);
      break;
    case "tartan":
      meta = paintTartan(ctx, canvas.width, canvas.height, seed);
      break;
    case "topo":
      meta = paintTopo(ctx, canvas.width, canvas.height, seed);
      break;
    case "crackle":
      meta = paintCrackle(ctx, { W, H, w: canvas.width, h: canvas.height }, seed);
      break;
    case "signal":
      meta = paintSignal(ctx, W, H, seed, opt);
      break;
  }

  const picture: LiveryPicture = { canvas, meta };
  pictures.set(key, picture);
  while (pictures.size > MAX_CACHE_ENTRIES) {
    const oldest = pictures.keys().next().value;
    if (oldest === undefined) break;
    pictures.delete(oldest);
  }
  return picture;
}
