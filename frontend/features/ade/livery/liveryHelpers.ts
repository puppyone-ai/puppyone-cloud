import type { LiveryFamily } from './liveryEngine';

const CAMO_PALETTES = [
  ['#A99D72', '#5D6A3A', '#6A4E31', '#272720'],
  ['#DCCDA6', '#C0A57A', '#8E7454', '#5B4C3A'],
  ['#CDD0D3', '#91979D', '#5C6167', '#2C2F33'],
  ['#F2F4F5', '#D2D9DE', '#A4AFB8', '#6B7783'],
] as const;

const TARTAN_HEX = [
  '#1E2B4A',
  '#24453A',
  '#9B2C2C',
  '#C9A23A',
  '#18191B',
  '#E9E2CF',
  '#5E86B5',
  '#4E3A63',
  '#A0522D',
] as const;

function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) | 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function luminance(hex: string): number {
  const n = parseInt(hex.slice(1), 16);
  const r = (n >> 16) & 0xff;
  const g = (n >> 8) & 0xff;
  const b = n & 0xff;
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
}

/** Exact port of Rust `workspace::cloud::livery::livery_is_dark`. */
export function liveryIsDark(family: LiveryFamily, seed: number): boolean {
  if (family === 'stars' || family === 'signal') return true;
  if (family === 'topo' || family === 'crackle') return false;
  const safeSeed = Math.abs(Math.trunc(seed));
  if (family === 'camo') {
    const palette = CAMO_PALETTES[safeSeed % CAMO_PALETTES.length] ?? CAMO_PALETTES[0];
    const weighted =
      0.3 * luminance(palette[0]) +
      0.28 * luminance(palette[1]) +
      0.24 * luminance(palette[2]) +
      0.18 * luminance(palette[3]);
    return weighted < 0.5;
  }
  const rand = mulberry32(safeSeed);
  const pickedIndices: number[] = [];
  while (pickedIndices.length < 4) {
    const idx = Math.floor(rand() * TARTAN_HEX.length);
    if (!pickedIndices.includes(idx)) pickedIndices.push(idx);
  }
  const avg =
    pickedIndices.reduce((sum, idx) => sum + luminance(TARTAN_HEX[idx] ?? TARTAN_HEX[0]), 0) /
    pickedIndices.length;
  return avg * 0.95 < 0.52;
}

export interface LiveryBannerForeground {
  ink: string;
  muted: string;
  hoverBg: string;
  iconInk: string;
}

/** Exact port of Rust `theme::livery_banner_foreground(livery_dark)`. */
export function liveryBannerForeground(dark: boolean): LiveryBannerForeground {
  if (dark) {
    return {
      ink: 'rgba(255, 255, 255, 0.96)',
      muted: 'rgba(255, 255, 255, 0.76)',
      hoverBg: 'rgba(255, 255, 255, 0.14)',
      iconInk: 'rgba(255, 255, 255, 0.94)',
    };
  }
  return {
    ink: 'rgba(26, 29, 33, 0.94)',
    muted: 'rgba(26, 29, 33, 0.66)',
    hoverBg: 'rgba(26, 29, 33, 0.08)',
    iconInk: 'rgba(26, 29, 33, 0.88)',
  };
}

/** Exact port of Rust `ui/livery.rs` `apply_banner_edge_scrim` horizontal envelope. */
export function liveryEdgeScrimGradient(family: LiveryFamily, seed: number): string {
  const dark = liveryIsDark(family, seed);
  const rgb = dark ? '10, 12, 16' : '248, 247, 244';
  let leftPeak = 0.26;
  if (family === 'stars' || family === 'signal') {
    leftPeak = 0.18;
  } else if (family === 'camo' || family === 'tartan') {
    leftPeak = dark ? 0.48 : 0.52;
  }
  const rightPeak = Number((leftPeak * 0.42).toFixed(3));
  const midLeft = Number((leftPeak * 0.5).toFixed(3));
  return [
    `linear-gradient(90deg,`,
    `rgba(${rgb}, ${leftPeak}) 0%,`,
    `rgba(${rgb}, ${leftPeak}) 16%,`,
    `rgba(${rgb}, ${midLeft}) 34%,`,
    `rgba(${rgb}, 0) 52%,`,
    `rgba(${rgb}, 0) 78%,`,
    `rgba(${rgb}, ${rightPeak}) 100%)`,
  ].join(' ');
}

export const LIVERY_LABELS: Record<LiveryFamily, string> = {
  camo: 'Camo',
  stars: 'Star map',
  tartan: 'Tartan',
  topo: 'Topo',
  crackle: 'Crackle',
  signal: 'Signal',
};

export interface ResolvedBannerStyle {
  stripBg: string;
  fgColor: string;
  mutedColor: string;
  hoverBg: string;
  iconInk?: string;
  isLivery: boolean;
  isDarkSurface: boolean;
}

export function resolveBannerStyle(
  banner: { kind: 'neutral' } | { kind: 'color'; color: number } | { kind: 'livery'; family: LiveryFamily; seed: number },
  dark: boolean,
  colorSurfaceFn: (color: number, dark: boolean) => { bg: string; ink: string; muted: string; hoverBg: string },
): ResolvedBannerStyle {
  if (banner.kind === 'livery') {
    const liveryDark = liveryIsDark(banner.family, banner.seed);
    const fg = liveryBannerForeground(liveryDark);
    return {
      stripBg: 'transparent',
      fgColor: fg.ink,
      mutedColor: fg.muted,
      hoverBg: fg.hoverBg,
      iconInk: fg.iconInk,
      isLivery: true,
      isDarkSurface: liveryDark,
    };
  }
  if (banner.kind === 'color') {
    const surface = colorSurfaceFn(banner.color, dark);
    return {
      stripBg: surface.bg,
      fgColor: surface.ink,
      mutedColor: surface.muted,
      hoverBg: surface.hoverBg,
      isLivery: false,
      isDarkSurface: dark,
    };
  }
  return {
    stripBg: 'var(--po-ade-banner-neutral)',
    fgColor: 'var(--po-text)',
    mutedColor: 'var(--po-text-muted)',
    hoverBg: 'color-mix(in srgb, var(--po-hover) 90%, transparent)',
    isLivery: false,
    isDarkSurface: dark,
  };
}
