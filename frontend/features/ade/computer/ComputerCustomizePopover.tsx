'use client';

import React, { useEffect, useRef, useState } from 'react';
import { RefreshCw } from 'lucide-react';
import {
  COMPUTER_COLORS,
  COMPUTER_SHAPES,
  COMPUTER_SHAPE_META,
  colorLabel,
  shapeLabel,
  computerMarkBodyHex,
} from './computerShapes';
import { ComputerMark } from './ComputerMark';
import {
  LIVERY_FAMILIES,
  formatLiverySerial,
  rerollLiverySeed,
  resolveSpaceLivery,
} from '../livery/liveryEngine';
import { LIVERY_LABELS } from '../livery/liveryHelpers';
import { LiveryBanner } from '../livery/LiveryBanner';
import type { ComputerIdentity } from '../types';
import { useAdeI18n } from '../i18n';

export interface ComputerCustomizePopoverProps {
  projectId: string;
  defaultName: string;
  identity: ComputerIdentity;
  dark: boolean;
  anchor: { x: number; y: number };
  onChange: (next: ComputerIdentity) => void;
  onClose: () => void;
}

/** Exact port of Rust `agent_sidebar/customize.rs` (292px popover, radius 12px, pad 14px). */
export function ComputerCustomizePopover({
  projectId,
  defaultName,
  identity,
  dark,
  anchor,
  onChange,
  onClose,
}: ComputerCustomizePopoverProps) {
  const { t } = useAdeI18n();
  const ref = useRef<HTMLDivElement>(null);
  const [nameDraft, setNameDraft] = useState(identity.name ?? defaultName);

  useEffect(() => {
    const onPointerDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) {
        onClose();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('mousedown', onPointerDown);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('mousedown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [onClose]);

  const commitName = (raw: string) => {
    const trimmed = raw.trim();
    onChange({
      ...identity,
      name: trimmed && trimmed !== defaultName ? trimmed : undefined,
    });
  };

  const left = Math.min(
    typeof window !== 'undefined' ? window.innerWidth - 304 : anchor.x,
    Math.max(12, anchor.x + 8),
  );
  const top = Math.min(
    typeof window !== 'undefined' ? window.innerHeight - 420 : anchor.y,
    Math.max(12, anchor.y),
  );

  const activeLivery = identity.banner.kind === 'livery' ? identity.banner : null;
  const fallbackSeed = resolveSpaceLivery({ id: projectId }).seed;
  const previewSeed = activeLivery?.seed ?? fallbackSeed;

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={t('look.customize')}
      className="ade-customize-popover"
      style={{ left, top }}
    >
      {/* Header: 42px ComputerMark + live-synced name input */}
      <div className="ade-customize-header">
        <ComputerMark shape={identity.shape} color={identity.color} size={42} dark={dark} />
        <input
          type="text"
          className="ade-customize-name-input"
          autoFocus
          maxLength={60}
          value={nameDraft}
          placeholder={defaultName}
          onChange={e => {
            const next = e.target.value;
            setNameDraft(next);
            commitName(next);
          }}
          onBlur={e => commitName(e.target.value)}
          onKeyDown={e => {
            if (e.key === 'Enter') {
              commitName(nameDraft);
              onClose();
            }
          }}
        />
      </div>

      {/* Looks like: 6×2 shape grid */}
      <div className="ade-customize-section">
        <div className="ade-customize-label">{t('look.shape')}</div>
        <div className="ade-shape-grid">
          {COMPUTER_SHAPES.map(shape => {
            const active = identity.shape === shape;
            const meta = COMPUTER_SHAPE_META[shape];
            return (
              <button
                key={shape}
                type="button"
                className="ade-shape-tile"
                data-active={active ? 'true' : 'false'}
                title={`${meta.realName} · ${meta.year}`}
                onClick={() => onChange({ ...identity, shape })}
              >
                <ComputerMark shape={shape} color={identity.color} size={20} dark={dark} />
              </button>
            );
          })}
        </div>
      </div>

      {/* Color: 8 curated quiet swatches (lifted in dark mode via computerMarkBodyHex) */}
      <div className="ade-customize-section">
        <div className="ade-customize-label">{t('look.color')}</div>
        <div className="ade-color-row">
          {COMPUTER_COLORS.map(swatch => {
            const active = identity.color === swatch.value;
            return (
              <button
                key={swatch.value}
                type="button"
                className="ade-color-swatch"
                data-active={active ? 'true' : 'false'}
                title={colorLabel(swatch.value)}
                aria-label={colorLabel(swatch.value)}
                onClick={() => onChange({ ...identity, color: swatch.value })}
              >
                <span
                  className="ade-color-dot"
                  style={{ backgroundColor: computerMarkBodyHex(swatch.value, dark) }}
                />
              </button>
            );
          })}
        </div>
      </div>

      {/* Banner: Neutral + 6 procedural liveries + left-aligned serial & right Reroll */}
      <div className="ade-customize-section">
        <div className="ade-customize-banner-header">
          <span className="ade-customize-banner-title-group">
            <span className="ade-customize-label">{t('look.banner')}</span>
            {activeLivery && (
              <span className="ade-livery-serial">{formatLiverySerial(activeLivery.seed)}</span>
            )}
          </span>
          {activeLivery && (
            <button
              type="button"
              className="ade-livery-reroll"
              onClick={() =>
                onChange({
                  ...identity,
                  banner: {
                    kind: 'livery',
                    family: activeLivery.family,
                    seed: rerollLiverySeed(activeLivery.seed),
                  },
                })
              }
            >
              <RefreshCw size={10} strokeWidth={2} />
              <span>{t('look.reroll')}</span>
            </button>
          )}
        </div>
        <div className="ade-banner-grid">
          <button
            type="button"
            className="ade-banner-tile"
            data-active={identity.banner.kind === 'neutral' ? 'true' : 'false'}
            onClick={() => onChange({ ...identity, banner: { kind: 'neutral' } })}
          >
            <span className="ade-banner-swatch-ring">
              <span className="ade-banner-preview ade-banner-preview-neutral" />
            </span>
            <span className="ade-banner-label">{t('look.neutral')}</span>
          </button>
          {LIVERY_FAMILIES.map(family => {
            const active = identity.banner.kind === 'livery' && identity.banner.family === family;
            return (
              <button
                key={family}
                type="button"
                className="ade-banner-tile"
                data-active={active ? 'true' : 'false'}
                onClick={() =>
                  onChange({
                    ...identity,
                    banner: { kind: 'livery', family, seed: previewSeed },
                  })
                }
              >
                <span className="ade-banner-swatch-ring">
                  <span className="ade-banner-preview">
                    <LiveryBanner family={family} seed={previewSeed} previewMode />
                  </span>
                </span>
                <span className="ade-banner-label">{LIVERY_LABELS[family]}</span>
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}
