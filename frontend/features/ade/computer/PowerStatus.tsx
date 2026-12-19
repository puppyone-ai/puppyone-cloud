'use client';

import React from 'react';
import { useAdeRuntime } from '../store/adeRuntime';
import { useAdeI18n } from '../i18n';
import { computerPower } from './power';

/** `• Asleep` / `• Waking up` / `• Awake` beside a computer's name. */
export function PowerStatus({ projectId }: { projectId: string }) {
  const { t } = useAdeI18n();
  const { pool } = useAdeRuntime();
  const power = computerPower(pool.getComputeState(projectId));
  return (
    <span className="ade-power" data-power={power}>
      <span className="ade-power-dot" aria-hidden="true" />
      <span className="ade-power-label">{t(`pc.${power}`)}</span>
    </span>
  );
}
