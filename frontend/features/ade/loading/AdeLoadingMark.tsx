'use client';

import React, { type CSSProperties, type ReactNode } from 'react';
import {
  useWorkspacePreferences,
  type AdeLoadingStyle,
} from '@/lib/workspacePreferences';
import { OrderedDither } from './OrderedDither';
import type { OrderedDitherLight } from './orderedDitherField';
import { useAdeI18n } from '../i18n';

export type AdeLoaderSize = 'xs' | 'sm' | 'md';
export type AdeLoaderTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';
export type AdeLoadingMarkLayout = 'inline' | 'area';

/** Exact Rust `assets/ui-assets.json` geometry for Relay & Gather figures. */
const RELAY_SIZE: Readonly<Record<AdeLoaderSize, { unit: number; gap: number }>> = {
  xs: { unit: 3, gap: 2 },
  sm: { unit: 4, gap: 3 },
  md: { unit: 5, gap: 4 },
};

const GATHER_BOX: Readonly<Record<AdeLoaderSize, number>> = {
  xs: 12,
  sm: 16,
  md: 24,
};

const DITHER_SIZE: Readonly<Record<AdeLoaderSize, { unit: number; gap: number }>> = {
  xs: { unit: 4, gap: 2 },
  sm: { unit: 5, gap: 2 },
  md: { unit: 6, gap: 3 },
};

const TONE_INK: Readonly<Record<AdeLoaderTone, string>> = {
  neutral: 'var(--po-text-muted)',
  info: 'var(--po-ade-accent-text)',
  success: 'var(--po-success)',
  warning: 'var(--po-warning)',
  danger: 'var(--po-danger)',
};

const UNITS = [0, 1, 2] as const;

export const LOADING_MARK_DITHER_LIGHT: Readonly<OrderedDitherLight> = Object.freeze({
  base: 0.2,
  peak: 0.85,
  halo: 0,
  haloInk: 0,
  width: 5,
  angle: 0,
  period: 1.2,
});

export interface AdeLoadingMarkProps {
  size?: AdeLoaderSize;
  tone?: AdeLoaderTone;
  layout?: AdeLoadingMarkLayout;
  loadingStyle?: AdeLoadingStyle;
  className?: string;
  style?: CSSProperties;
  ariaLabel?: string;
  ariaHidden?: boolean;
}

function resolveFigure(
  style: AdeLoadingStyle,
  layout: AdeLoadingMarkLayout,
): 'blocks' | 'gather' | 'relay' {
  if (style === 'dither') return 'blocks';
  return layout === 'area' ? 'gather' : 'relay';
}

/**
 * Exact 1:1 port of Rust `ui/loading/mod.rs` + Qubits `LoadingMark.tsx`:
 * - `inline` (rounded): 3-dot elastic Relay capsule (`1.5s cubic-bezier(0.65, 0, 0.35, 1)`)
 * - `area` (rounded): 3-dot Gather coalescence (`1.8s cubic-bezier(0.65, 0, 0.35, 1)`)
 * - `dither`: 3 pixel blocks lit by an 8×8 Bayer ordered-dither light sweep
 */
export function AdeLoadingMark({
  size = 'sm',
  tone = 'neutral',
  layout = 'inline',
  loadingStyle,
  className,
  style,
  ariaLabel,
  ariaHidden = false,
}: AdeLoadingMarkProps) {
  const { t } = useAdeI18n();
  const { adeLoadingStyle } = useWorkspacePreferences();
  const resolvedStyle = loadingStyle ?? adeLoadingStyle;
  const dither = resolvedStyle === 'dither';
  const figure = resolveFigure(resolvedStyle, layout);
  const geometry: Record<string, string> =
    figure === 'gather'
      ? { '--po-loading-mark-box': `${GATHER_BOX[size]}px` }
      : {
          '--po-loading-mark-unit': `${(dither ? DITHER_SIZE : RELAY_SIZE)[size].unit}px`,
          '--po-loading-mark-gap': `${(dither ? DITHER_SIZE : RELAY_SIZE)[size].gap}px`,
        };

  return (
    <span
      {...(ariaHidden
        ? { 'aria-hidden': true }
        : { role: 'status', 'aria-label': ariaLabel ?? t('loading.generic') })}
      data-puppy-loader="mark"
      data-loading-style={resolvedStyle}
      data-loading-layout={layout}
      data-loading-figure={figure}
      className={`po-loading-mark${dither ? ' po-placeholder-surface' : ''}${className ? ` ${className}` : ''}`}
      style={{ ...geometry, '--po-loading-mark-ink': TONE_INK[tone], ...style } as CSSProperties}
    >
      {UNITS.map(index => (
        <span
          key={index}
          data-loading-mark-unit={index}
          {...(dither ? { 'data-placeholder-shape': '' } : {})}
        />
      ))}
      {figure === 'relay' && <span data-loading-mark-baton="" />}
      {dither && <OrderedDither light={LOADING_MARK_DITHER_LIGHT} />}
    </span>
  );
}

/**
 * Exact 1:1 port of Rust `app/agent_bench/pending.rs` + `ProjectOpeningLoading`:
 * Centered `LoadingMark layout="area" size="md"` with quiet muted caption hanging
 * underneath so text arriving or changing never shifts the optical center.
 */
export function AdeLoadingArea({
  label,
  size = 'md',
  tone = 'neutral',
  className,
  children,
}: {
  label?: ReactNode | null;
  size?: AdeLoaderSize;
  tone?: AdeLoaderTone;
  className?: string;
  children?: ReactNode;
}) {
  const { t } = useAdeI18n();
  const aria = typeof label === 'string' ? label : t('loading.generic');
  return (
    <div
      className={`ade-loading-area${className ? ` ${className}` : ''}`}
      role="status"
      aria-live="polite"
      aria-label={aria}
    >
      <AdeLoadingMark layout="area" size={size} tone={tone} ariaHidden />
      {(label != null || children != null) && (
        <div className="ade-loading-area-detail">
          {label != null && <span className="ade-loading-area-label">{label}</span>}
          {children}
        </div>
      )}
    </div>
  );
}

/** Inline Relay mark paired with a quiet single-line label. */
export function AdeInlineLoading({
  label,
  size = 'xs',
  tone = 'neutral',
  className,
}: {
  label?: ReactNode | null;
  size?: AdeLoaderSize;
  tone?: AdeLoaderTone;
  className?: string;
}) {
  const { t } = useAdeI18n();
  const aria = typeof label === 'string' ? label : t('loading.generic');
  return (
    <span
      className={`ade-inline-loading${className ? ` ${className}` : ''}`}
      role="status"
      aria-label={aria}
    >
      <AdeLoadingMark layout="inline" size={size} tone={tone} ariaHidden />
      {label != null && <span>{label}</span>}
    </span>
  );
}

/**
 * Exact 1:1 port of Rust `ui/components/spinner.rs`:
 * Crisp 900ms thin-track ring with rotating top arc for compact boot steps & status slots.
 */
export function AdeSpinner({
  size = 12,
  ariaLabel,
  className,
}: {
  size?: number;
  ariaLabel?: string;
  className?: string;
}) {
  const { t } = useAdeI18n();
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      role="status"
      aria-label={ariaLabel ?? t('loading.generic')}
      className={`ade-rust-spinner${className ? ` ${className}` : ''}`}
    >
      <circle
        cx="8"
        cy="8"
        r="5.6"
        stroke="currentColor"
        strokeOpacity="0.22"
        strokeWidth="1.8"
      />
      <path
        d="M8 2.4A5.6 5.6 0 0 1 13.6 8"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
      />
    </svg>
  );
}

function AdePlaceholderSurface({
  className,
  halo = false,
  children,
}: {
  className?: string;
  halo?: boolean;
  children: ReactNode;
}) {
  const { adeLoadingStyle } = useWorkspacePreferences();
  return (
    <div className={`po-placeholder-surface${className ? ` ${className}` : ''}`}>
      {children}
      {adeLoadingStyle === 'dither' && <OrderedDither halo={halo} />}
    </div>
  );
}

const SIDEBAR_SKELETON_ROWS = [
  { kind: 'machine', width: '54%' },
  { kind: 'card', width: '72%' },
  { kind: 'card', width: '58%' },
  { kind: 'card', width: '66%' },
  { kind: 'machine', width: '46%' },
  { kind: 'card', width: '64%' },
  { kind: 'card', width: '48%' },
] as const;

/** Exact port of Rust `ProjectPreparation::explorer_skeleton` tailored to ADE Machine+Chat rows. */
export function AdeSidebarSkeleton() {
  const { t } = useAdeI18n();
  return (
    <div className="ade-sidebar-skeleton" role="status" aria-label={t('loading.machines')}>
      <AdePlaceholderSurface className="ade-sidebar-skeleton-list" halo>
        {SIDEBAR_SKELETON_ROWS.map((row, idx) => (
          <div key={idx} className="ade-skel-row" data-kind={row.kind}>
            <span className="ade-skel-icon" data-placeholder-shape="" />
            <span
              className="ade-skel-bar"
              data-placeholder-shape=""
              style={{ width: row.width }}
            />
          </div>
        ))}
      </AdePlaceholderSurface>
    </div>
  );
}

const FILES_ICON_SKELETON = [0, 1, 2, 3, 4, 5] as const;
const FILES_LIST_SKELETON = ['58%', '44%', '70%', '52%', '62%', '40%'] as const;

export function AdeFilesSkeleton({
  viewMode,
  label,
}: {
  viewMode: 'icons' | 'list' | 'outline';
  label?: string;
}) {
  const { t } = useAdeI18n();
  return (
    <div className="ade-files-skeleton-host" role="status" aria-label={label ?? t('loading.files')}>
      <AdePlaceholderSurface className="ade-files-skeleton-surface" halo>
        {viewMode === 'icons' ? (
          <div className="ade-files-skeleton-grid">
            {FILES_ICON_SKELETON.map(idx => (
              <div key={idx} className="ade-files-skel-tile">
                <span className="ade-files-skel-thumb" data-placeholder-shape="" />
                <span className="ade-files-skel-caption" data-placeholder-shape="" />
              </div>
            ))}
          </div>
        ) : (
          <div className="ade-files-skeleton-rows">
            {FILES_LIST_SKELETON.map((width, idx) => (
              <div key={idx} className="ade-skel-row" data-kind="card">
                <span className="ade-skel-icon" data-placeholder-shape="" />
                <span
                  className="ade-skel-bar"
                  data-placeholder-shape=""
                  style={{ width }}
                />
              </div>
            ))}
          </div>
        )}
      </AdePlaceholderSurface>
      <div className="ade-files-skeleton-footer">
        <AdeLoadingMark layout="inline" size="xs" ariaHidden />
        <span>{label}</span>
      </div>
    </div>
  );
}

const HISTORY_SKELETON_WIDTHS = ['68%', '54%', '76%', '48%', '62%'] as const;

export function AdeHistorySkeleton() {
  const { t } = useAdeI18n();
  return (
    <div className="ade-history-skeleton" role="status" aria-label={t('loading.history')}>
      <AdePlaceholderSurface className="ade-history-skeleton-list" halo>
        {HISTORY_SKELETON_WIDTHS.map((width, idx) => (
          <div key={idx} className="ade-history-skel-row">
            <span
              className="ade-skel-bar ade-history-skel-title"
              data-placeholder-shape=""
              style={{ width }}
            />
            <span className="ade-skel-bar ade-history-skel-meta" data-placeholder-shape="" />
          </div>
        ))}
      </AdePlaceholderSurface>
    </div>
  );
}
