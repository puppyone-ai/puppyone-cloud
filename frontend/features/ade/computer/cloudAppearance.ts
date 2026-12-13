/**
 * A Cloud Machine's look (shape, color, banner) as stored on the Project
 * (`projects.appearance`, cloud #1575) — the web twin of the desktop's
 * `ComputerIdentity::{to,from}_cloud_appearance` + `cloud_deterministic`.
 *
 * The cloud copy wins whenever it exists, so a change made on the desktop
 * shows up here and the other way round. Machines that never had one get
 * the desktop's deterministic look from `blake3(project_id)`, so both apps
 * draw them the same without writing anything.
 */
import type { ProjectAppearance } from '@/lib/projectsApi';
import { isLiveryFamily, resolveSpaceLivery } from '../livery/liveryEngine';
import type { ComputerBanner, ComputerIdentity, ComputerShape } from '../types';
import { blake3Short } from './blake3';
import { CLOUD_PICKER_SHAPES, COMPUTER_COLORS } from './computerShapes';

/** Desktop `ComputerShape::parse_id`, legacy aliases included. */
const SHAPE_IDS: Record<string, ComputerShape> = {
  macbook: 'macbook',
  laptop: 'macbook',
  apple2: 'apple2',
  crt: 'apple2',
  lisa: 'lisa',
  mac1984: 'mac1984',
  classic: 'mac1984',
  nextcube: 'nextcube',
  imacg3: 'imacg3',
  imac: 'imacg3',
  imacg4: 'imacg4',
  macpro13: 'macpro13',
  tower: 'macpro13',
  thinkpad: 'thinkpad',
  spectrum: 'spectrum',
  mini: 'spectrum',
  cray1: 'cray1',
  handheld: 'cray1',
  alto: 'alto',
  tablet: 'alto',
};

export function parseShapeId(raw: string | null | undefined): ComputerShape | null {
  if (!raw) return null;
  return SHAPE_IDS[raw.trim().toLowerCase()] ?? null;
}

export function formatHexColor(rgb: number): string {
  return `#${(rgb & 0xffffff).toString(16).toUpperCase().padStart(6, '0')}`;
}

export function parseHexColor(raw: string | null | undefined): number | null {
  const match = /^#([0-9a-fA-F]{6})$/.exec(raw?.trim() ?? '');
  return match ? parseInt(match[1], 16) : null;
}

const le32 = (bytes: Uint8Array, offset: number) =>
  (bytes[offset] | (bytes[offset + 1] << 8) | (bytes[offset + 2] << 16) | (bytes[offset + 3] << 24)) >>> 0;

/** Desktop `ComputerIdentity::cloud_deterministic`: same id, same look, any device. */
export function cloudDeterministicIdentity(projectId: string): ComputerIdentity {
  const seed = blake3Short(new TextEncoder().encode(projectId));
  const vibrant = COMPUTER_COLORS.slice(1);
  const livery = resolveSpaceLivery({ id: projectId });
  return {
    shape: CLOUD_PICKER_SHAPES[le32(seed, 0) % CLOUD_PICKER_SHAPES.length],
    color: vibrant[le32(seed, 4) % vibrant.length].value,
    banner: { kind: 'livery', family: livery.family, seed: livery.seed },
  };
}

function bannerToWire(banner: ComputerBanner): NonNullable<ProjectAppearance['banner']> {
  switch (banner.kind) {
    case 'neutral':
      return { kind: 'neutral' };
    case 'color':
      return { kind: 'color', color: formatHexColor(banner.color) };
    case 'livery':
      return { kind: 'livery', family: banner.family, seed: banner.seed };
  }
}

/** Desktop `to_cloud_appearance`; keeps keys newer clients added (`extra`). */
export function identityToAppearance(identity: ComputerIdentity, previous?: ProjectAppearance | null): ProjectAppearance {
  return {
    ...(previous ?? {}),
    version: 1,
    shape: identity.shape,
    color: formatHexColor(identity.color),
    banner: bannerToWire(identity.banner),
  };
}

function bannerFromWire(projectId: string, raw: ProjectAppearance['banner']): ComputerBanner | null {
  if (!raw) return null;
  switch (raw.kind?.trim().toLowerCase()) {
    case 'neutral':
      return { kind: 'neutral' };
    case 'color': {
      const color = parseHexColor(raw.color);
      return color === null ? null : { kind: 'color', color };
    }
    case 'livery': {
      const family = raw.family?.trim();
      if (!isLiveryFamily(family)) return null;
      const seed = typeof raw.seed === 'number' ? raw.seed : resolveSpaceLivery({ id: projectId }).seed;
      return { kind: 'livery', family, seed };
    }
    default:
      return null;
  }
}

/**
 * Desktop `from_cloud_appearance`: the cloud fields win; missing or unknown
 * ones keep the local look (or the deterministic one). A local nickname stays.
 */
export function identityFromAppearance(
  projectId: string,
  appearance: ProjectAppearance,
  existing?: ComputerIdentity | null,
): ComputerIdentity {
  const base = existing ?? cloudDeterministicIdentity(projectId);
  return {
    ...base,
    shape: parseShapeId(appearance.shape) ?? base.shape,
    color: parseHexColor(appearance.color) ?? base.color,
    banner: bannerFromWire(projectId, appearance.banner) ?? base.banner,
  };
}

export function sameLook(a: ComputerIdentity | null | undefined, b: ComputerIdentity | null | undefined): boolean {
  if (!a || !b) return a === b;
  return a.shape === b.shape && a.color === b.color && JSON.stringify(a.banner) === JSON.stringify(b.banner);
}
