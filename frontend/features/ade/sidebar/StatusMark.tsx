'use client';

import React from 'react';
import type { SidebarStatusPriority } from '../types';
import { useAdeI18n } from '../i18n';

export interface StatusMarkProps {
  kind: SidebarStatusPriority;
  size?: number;
  dark?: boolean;
}

/**
 * Exact port of Rust `ui/components/sidebar_status.rs` (commit `3a6af342c`):
 * - `running`: quiet monochrome rotating ink ring (`spinner-track` + `spinner-arc`)
 * - `waiting`: amber dot inside a soft 22% amber halo
 * - `failed`: crisp red dot (`var(--po-danger)`)
 * - `unread`: quiet monochrome text-ink dot (`var(--po-text)`)
 */
export function StatusMark({ kind, size = 16 }: StatusMarkProps) {
  const { t } = useAdeI18n();
  if (kind === 'running') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-label={t('sb.running')}
        className="ade-status-ring"
        style={{ flexShrink: 0, display: 'block' }}
      >
        <circle
          cx="12"
          cy="12"
          r="7.5"
          stroke="var(--po-text)"
          strokeOpacity="0.2"
          strokeWidth="2.2"
        />
        <path
          d="M12 4.5A7.5 7.5 0 0 1 19.5 12"
          stroke="var(--po-text)"
          strokeOpacity="0.78"
          strokeWidth="2.2"
          strokeLinecap="round"
        />
      </svg>
    );
  }

  if (kind === 'waiting') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-label={t('sb.waitingApproval')}
        style={{ flexShrink: 0, display: 'block' }}
      >
        <circle cx="12" cy="12" r="7.5" fill="var(--po-ade-running-amber)" fillOpacity="0.22" />
        <circle cx="12" cy="12" r="3.6" fill="var(--po-ade-running-amber)" />
      </svg>
    );
  }

  if (kind === 'failed') {
    return (
      <svg
        width={size}
        height={size}
        viewBox="0 0 24 24"
        fill="none"
        aria-label={t('sb.failed')}
        style={{ flexShrink: 0, display: 'block' }}
      >
        <circle cx="12" cy="12" r="4" fill="var(--po-danger)" />
      </svg>
    );
  }

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-label={t('sb.unread')}
      style={{ flexShrink: 0, display: 'block' }}
    >
      <circle cx="12" cy="12" r="3.5" fill="var(--po-text)" fillOpacity="0.82" />
    </svg>
  );
}
