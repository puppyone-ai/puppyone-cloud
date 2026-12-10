'use client';

/**
 * Agent marks, drawn the way the desktop draws them
 * (`desktop/ui/src/ui/agent_brand_mark.rs` over each provider's
 * `ProviderBrandSpec`). Three places, three treatments:
 *
 * - Sidebar rows (`tile_glyph_at`): a brand with a launcher drawing (Codex's
 *   OpenAI knot, Copilot) is that drawing in the muted ink; the others are
 *   their colour picture at 85%.
 * - Chat header (`monochrome_mark`): every brand's one-colour drawing in the
 *   title's ink.
 * - Composer and Agent menu (`launcher_icon`): the launcher drawing in the
 *   control's ink, else the colour picture, at the brand's opacity.
 *
 * A one-colour drawing is the SVG used as a mask over `currentColor`, which is
 * what GPUI's `svg()` does with `text_color`.
 */
import React from 'react';
import type { CardProvider } from './sidebar/sidebarHelpers';

interface BrandSpec {
  light: string;
  dark: string;
  monochrome: string;
  launcherSvg: string | null;
  launcherSvgScale: number;
  tileSvgScale: number;
  opticalScale: number;
  tileOpticalScale: number;
  launcherRadius: number | null;
  launcherOpacity: number | null;
}

const DIR = '/icons/agents/';

const BRANDS: Record<CardProvider, BrandSpec> = {
  hosted: {
    light: `${DIR}built-in-agent.svg`,
    dark: `${DIR}built-in-agent-dark.svg`,
    monochrome: `${DIR}built-in-agent.svg`,
    launcherSvg: null,
    launcherSvgScale: 1,
    tileSvgScale: 1,
    opticalScale: 1,
    tileOpticalScale: 1.19,
    launcherRadius: 5,
    launcherOpacity: 1,
  },
  codex: {
    light: `${DIR}codex-light.png`,
    dark: `${DIR}codex-dark.png`,
    monochrome: `${DIR}chatgpt-mark.svg`,
    launcherSvg: `${DIR}chatgpt-mark.svg`,
    launcherSvgScale: 1,
    tileSvgScale: 11 / 12,
    opticalScale: 1,
    tileOpticalScale: 1.19,
    launcherRadius: 4,
    launcherOpacity: 0.9,
  },
  claude: {
    light: `${DIR}claude-code.svg`,
    dark: `${DIR}claude-code.svg`,
    monochrome: `${DIR}claude-code.svg`,
    launcherSvg: null,
    launcherSvgScale: 1,
    tileSvgScale: 1,
    opticalScale: 0.84,
    tileOpticalScale: 1,
    launcherRadius: null,
    launcherOpacity: null,
  },
  copilot: {
    light: `${DIR}github-copilot.svg`,
    dark: `${DIR}github-copilot-dark.svg`,
    monochrome: `${DIR}github-copilot.svg`,
    launcherSvg: `${DIR}github-copilot.svg`,
    launcherSvgScale: 0.92,
    tileSvgScale: 1,
    opticalScale: 1,
    tileOpticalScale: 1.19,
    launcherRadius: null,
    launcherOpacity: 0.9,
  },
};

/** One-colour drawing: the SVG's shape filled with `color`. */
function MaskGlyph({ src, size, color }: { src: string; size: number; color: string }) {
  const url = `url("${src}")`;
  return (
    <span
      aria-hidden="true"
      className="ade-agent-mask"
      style={{ width: size, height: size, backgroundColor: color, WebkitMaskImage: url, maskImage: url }}
    />
  );
}

function BrandPicture({ src, size, opacity }: { src: string; size: number; opacity?: number }) {
  return (
    <img
      src={src}
      alt=""
      aria-hidden="true"
      draggable={false}
      width={size}
      height={size}
      className="ade-agent-picture"
      style={{ width: size, height: size, opacity }}
    />
  );
}

function Slot({ size, children }: { size: number; children: React.ReactNode }) {
  return (
    <span className="ade-agent-slot" style={{ width: size, height: size }}>
      {children}
    </span>
  );
}

/** Sidebar rows and two-line meta (`card_mark::row_glyph` → `tile_glyph_at`). */
export function AgentTileGlyph({ brand, dark, size }: { brand: CardProvider; dark: boolean; size: number }) {
  const spec = BRANDS[brand];
  return (
    <Slot size={size}>
      {spec.launcherSvg ? (
        <MaskGlyph src={spec.launcherSvg} size={size * spec.tileSvgScale} color="var(--po-text-muted)" />
      ) : (
        <BrandPicture src={dark ? spec.dark : spec.light} size={size * spec.tileOpticalScale} opacity={0.85} />
      )}
    </Slot>
  );
}

/** Chat header (`agent_bench::pane::agent_mark` → `monochrome_mark`), in the surrounding ink. */
export function AgentMonoMark({ brand, size = 14 }: { brand: CardProvider; size?: number }) {
  return (
    <Slot size={size}>
      <MaskGlyph src={BRANDS[brand].monochrome} size={size} color="currentColor" />
    </Slot>
  );
}

/**
 * Composer trigger (`compact`, 14px) and Agent menu rows (18px): `launcher_icon`.
 * `lit` (menu open, row chosen) shows the mark at full strength.
 */
export function AgentLauncherIcon({
  brand,
  dark,
  compact,
  lit = false,
}: {
  brand: CardProvider;
  dark: boolean;
  compact: boolean;
  lit?: boolean;
}) {
  const spec = BRANDS[brand];
  const size = compact ? 14 : 18;
  const radius = spec.launcherRadius ?? (compact ? 3 : 4);
  const opacity = lit ? 1 : (spec.launcherOpacity ?? (compact ? 0.78 : 0.72));
  return (
    <span
      className="ade-agent-launcher"
      style={{ width: size, height: size, borderRadius: radius, opacity }}
    >
      {spec.launcherSvg ? (
        <MaskGlyph src={spec.launcherSvg} size={size * spec.launcherSvgScale} color="currentColor" />
      ) : (
        <BrandPicture src={dark ? spec.dark : spec.light} size={size * spec.opticalScale} />
      )}
    </span>
  );
}
