import { hashLiveryString, resolveSpaceLivery, type LiveryFamily } from '../livery/liveryEngine';
import { liveryIsDark } from '../livery/liveryHelpers';
import type { ComputerBanner, ComputerIdentity, ComputerShape } from '../types';

export interface ComputerShapeMeta {
  id: ComputerShape;
  label: string;
  realName: string;
  year: number;
  /** Screen rect [x, y, w, h] in 24×24 coordinates for blinking busy cursor. */
  screen: readonly [number, number, number, number] | null;
  /** LED center [cx, cy] in 24×24 coordinates for headless machines. */
  led: readonly [number, number] | null;
}

/** Display order matching Rust `ComputerShape::ALL` (2 rows of 6). */
export const COMPUTER_SHAPES: readonly ComputerShape[] = [
  'macbook',
  'apple2',
  'lisa',
  'mac1984',
  'nextcube',
  'imacg3',
  'imacg4',
  'macpro13',
  'thinkpad',
  'spectrum',
  'cray1',
  'alto',
] as const;

/** Auto-assignment order for Cloud Computers matching Rust `CLOUD_ORDER`. */
export const CLOUD_SHAPE_ORDER: readonly ComputerShape[] = [
  'imacg3',
  'nextcube',
  'imacg4',
  'mac1984',
  'apple2',
  'spectrum',
  'cray1',
  'thinkpad',
  'alto',
  'lisa',
  'macpro13',
  'macbook',
] as const;

/** 11 retro models offered in New Cloud Machine picker (`CLOUD_PICKER_ORDER`). */
export const CLOUD_PICKER_SHAPES: readonly ComputerShape[] = [
  'imacg3',
  'nextcube',
  'imacg4',
  'apple2',
  'lisa',
  'mac1984',
  'thinkpad',
  'macpro13',
  'spectrum',
  'cray1',
  'alto',
] as const;

export const COMPUTER_SHAPE_META: Record<ComputerShape, ComputerShapeMeta> = {
  macbook: { id: 'macbook', label: 'MacBook', realName: 'MacBook', year: 2006, screen: [4.6, 5.0, 14.8, 9.4], led: null },
  apple2: { id: 'apple2', label: 'Green screen', realName: 'Apple II', year: 1977, screen: [7.6, 3.4, 8.8, 7.4], led: null },
  lisa: { id: 'lisa', label: 'Lisa', realName: 'Lisa', year: 1983, screen: [3.2, 5.7, 10.6, 8.4], led: null },
  mac1984: { id: 'mac1984', label: '1984', realName: 'Macintosh', year: 1984, screen: [6.4, 3.6, 11.2, 9.0], led: null },
  nextcube: { id: 'nextcube', label: 'Cube', realName: 'NeXT Cube', year: 1988, screen: null, led: [7.0, 15.6] },
  imacg3: { id: 'imacg3', label: 'Bondi', realName: 'iMac G3', year: 1998, screen: [5.0, 4.0, 14.0, 9.6], led: null },
  imacg4: { id: 'imacg4', label: 'Lamp', realName: 'iMac G4', year: 2002, screen: [4.9, 3.4, 14.2, 8.0], led: null },
  macpro13: { id: 'macpro13', label: 'Trash can', realName: 'Mac Pro', year: 2013, screen: null, led: [12.0, 17.6] },
  thinkpad: { id: 'thinkpad', label: 'Red dot', realName: 'ThinkPad', year: 1992, screen: [4.6, 5.0, 14.8, 9.4], led: null },
  spectrum: { id: 'spectrum', label: 'Rainbow', realName: 'ZX Spectrum', year: 1982, screen: null, led: [4.2, 15.6] },
  cray1: { id: 'cray1', label: 'Love seat', realName: 'Cray-1', year: 1976, screen: null, led: [12.0, 9.0] },
  alto: { id: 'alto', label: 'Portrait', realName: 'Xerox Alto', year: 1973, screen: [7.4, 2.8, 9.2, 12.4], led: null },
};

/** 8 curated quiet computer colors matching Rust `COMPUTER_COLORS`. */
export const COMPUTER_COLORS: readonly { value: number; label: string }[] = [
  { value: 0x5f6670, label: 'Slate' },
  { value: 0x5d7d9c, label: 'Steel blue' },
  { value: 0x8c71a8, label: 'Muted violet' },
  { value: 0x618f78, label: 'Sage green' },
  { value: 0x9c7c57, label: 'Warm ochre' },
  { value: 0x9c616e, label: 'Dusty rose' },
  { value: 0x7a8c5c, label: 'Olive' },
  { value: 0x5c8a8a, label: 'Muted teal' },
] as const;

export const CLOUD_COLOR_ORDER: readonly number[] = [
  0x5d7d9c, 0x8c71a8, 0x618f78, 0x9c7c57, 0x9c616e, 0x7a8c5c, 0x5c8a8a, 0x5f6670,
];

export function numberToHex(color: number): string {
  return `#${(color & 0xffffff).toString(16).padStart(6, '0')}`;
}

function rgbParts(color: number): [number, number, number] {
  return [((color >> 16) & 0xff) / 255, ((color >> 8) & 0xff) / 255, (color & 0xff) / 255];
}

function toHexFromUnit(r: number, g: number, b: number): string {
  const byte = (v: number) => Math.round(Math.max(0, Math.min(1, v)) * 255);
  return `#${[byte(r), byte(g), byte(b)].map(n => n.toString(16).padStart(2, '0')).join('')}`;
}

/** Exact port of Rust `theme::computer_mark_body(color, dark)`. */
export function computerMarkBodyHex(color: number, dark: boolean): string {
  if (!dark) return numberToHex(color);
  if (color === 0x5f6670) return '#8a929e';
  const [r, g, b] = rgbParts(color);
  const tint = (c: number) => c * 0.84 + 0.16;
  return toHexFromUnit(tint(r), tint(g), tint(b));
}

/** Exact port of Rust `theme::computer_banner_surface(color, canvas, text, dark)`. */
export function computerBannerSurfaceCss(color: number, dark: boolean): {
  bg: string;
  ink: string;
  muted: string;
  hoverBg: string;
} {
  const [br, bgc, bb] = rgbParts(color);
  const mid = (br + bgc + bb) / 3;
  const boost = (c: number) => Math.max(0, Math.min(1, mid + (c - mid) * 1.45));
  const vividHex = toHexFromUnit(boost(br), boost(bgc), boost(bb));
  if (dark) {
    return {
      bg: `color-mix(in srgb, ${vividHex} 34%, var(--po-canvas) 66%)`,
      ink: `color-mix(in srgb, ${vividHex} 20%, var(--po-text) 80%)`,
      muted: `color-mix(in srgb, ${vividHex} 42%, var(--po-text) 58%)`,
      hoverBg: `color-mix(in srgb, ${vividHex} 26%, transparent)`,
    };
  }
  return {
    bg: `color-mix(in srgb, ${vividHex} 28%, var(--po-canvas) 72%)`,
    ink: `color-mix(in srgb, ${vividHex} 28%, var(--po-text) 72%)`,
    muted: `color-mix(in srgb, ${vividHex} 48%, var(--po-text) 52%)`,
    hoverBg: `color-mix(in srgb, ${vividHex} 16%, transparent)`,
  };
}

/** Exact port of Rust `livery_is_dark` for direct-on-livery legibility. */
export function isLiveryFamilyDark(family: LiveryFamily, seed: number): boolean {
  return liveryIsDark(family, seed);
}

export function defaultCloudComputerIdentity(
  projectId: string,
  index: number,
  claimedIdentities: readonly ComputerIdentity[] = [],
): ComputerIdentity {
  const claimedPairs = new Set(claimedIdentities.map(id => `${id.shape}:${id.color}`));
  let shape = CLOUD_SHAPE_ORDER[index % CLOUD_SHAPE_ORDER.length] ?? 'imacg3';
  let color = CLOUD_COLOR_ORDER[index % CLOUD_COLOR_ORDER.length] ?? 0x5d7d9c;
  if (claimedPairs.has(`${shape}:${color}`)) {
    const claimedShapes = new Set(claimedIdentities.map(id => id.shape));
    const unclaimedShape = CLOUD_SHAPE_ORDER.find(s => !claimedShapes.has(s));
    const claimedColors = new Set(claimedIdentities.map(id => id.color));
    const unclaimedColor = CLOUD_COLOR_ORDER.find(c => !claimedColors.has(c));
    if (unclaimedShape) shape = unclaimedShape;
    if (unclaimedColor !== undefined) color = unclaimedColor;
  }
  const livery = resolveSpaceLivery({ id: projectId });
  return {
    shape,
    color,
    banner: { kind: 'livery', family: livery.family, seed: livery.seed },
  };
}

/** Picks a fresh unclaimed retro shape + color for New Cloud Machine modal (Rust `25ce1ac01`). */
export function pickFreshCloudModel(
  claimedIdentities: readonly ComputerIdentity[],
): { shape: ComputerShape; color: number } {
  const claimedShapes = new Set(claimedIdentities.map(id => id.shape));
  const claimedColors = new Set(claimedIdentities.map(id => id.color));
  const freeShapes = CLOUD_PICKER_SHAPES.filter(s => !claimedShapes.has(s));
  const shapePool = freeShapes.length > 0 ? freeShapes : CLOUD_PICKER_SHAPES;
  const freeColors = CLOUD_COLOR_ORDER.filter(c => !claimedColors.has(c));
  const colorPool = freeColors.length > 0 ? freeColors : CLOUD_COLOR_ORDER;
  const shape = shapePool[Math.floor(Math.random() * shapePool.length)] ?? 'imacg3';
  const color = colorPool[Math.floor(Math.random() * colorPool.length)] ?? CLOUD_COLOR_ORDER[0];
  return { shape, color };
}

export function uniqueDefaultComputerName(shape: ComputerShape, existingNames: readonly string[]): string {
  const base = COMPUTER_SHAPE_META[shape].label;
  const taken = new Set(existingNames.map(n => n.trim().toLowerCase()));
  if (!taken.has(base.toLowerCase())) return base;
  for (let i = 2; i < 100; i += 1) {
    const candidate = `${base} ${i}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${base} ${hashLiveryString(base) % 99}`;
}

export function resolveBannerFromLegacy(banner: ComputerBanner | undefined, projectId: string): ComputerBanner {
  if (banner) return banner;
  const spec = resolveSpaceLivery({ id: projectId });
  return { kind: 'livery', family: spec.family, seed: spec.seed };
}

/** Builds an SVG rounded-rect path string in 24×24 viewBox (clockwise for EvenOdd). */
export function roundedRectPath(x: number, y: number, w: number, h: number, r: number): string {
  const rad = Math.min(r, w / 2, h / 2);
  if (rad <= 0.001) {
    return `M${x} ${y}H${x + w}V${y + h}H${x}Z`;
  }
  return [
    `M${x + rad} ${y}`,
    `H${x + w - rad}`,
    `A${rad} ${rad} 0 0 1 ${x + w} ${y + rad}`,
    `V${y + h - rad}`,
    `A${rad} ${rad} 0 0 1 ${x + w - rad} ${y + h}`,
    `H${x + rad}`,
    `A${rad} ${rad} 0 0 1 ${x} ${y + h - rad}`,
    `V${y + rad}`,
    `A${rad} ${rad} 0 0 1 ${x + rad} ${y}Z`,
  ].join(' ');
}

export function ellipsePath(cx: number, cy: number, rx: number, ry: number): string {
  return `M${cx - rx} ${cy}A${rx} ${ry} 0 1 0 ${cx + rx} ${cy}A${rx} ${ry} 0 1 0 ${cx - rx} ${cy}Z`;
}

export function polygonPath(points: readonly (readonly [number, number])[]): string {
  if (points.length === 0) return '';
  const [first, ...rest] = points;
  return `M${first[0]} ${first[1]}${rest.map(([px, py]) => `L${px} ${py}`).join('')}Z`;
}
