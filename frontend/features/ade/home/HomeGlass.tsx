'use client';

import React, { useEffect, useRef } from 'react';
import { Clock } from 'lucide-react';
import { useAdeRuntime } from '../store/adeRuntime';
import { useAdeI18n } from '../i18n';
import { compactTime } from '../sidebar/sidebarHelpers';
import type { ScreenGlance } from '../screen/screenRuntime';

function resolveGlanceNotice(
  glance: ScreenGlance,
  mini: boolean,
  t: ReturnType<typeof useAdeI18n>['t'],
): { text: string | null; hint: string | null; litDot: boolean } {
  switch (glance.kind) {
    case 'connecting':
      return { text: t('home.glass.connecting'), hint: null, litDot: false };
    case 'asleep':
      return { text: t('home.glass.asleep'), hint: null, litDot: true };
    case 'off':
      return { text: t('home.glass.off'), hint: null, litDot: true };
    case 'none':
      return { text: t('home.glass.none'), hint: mini ? null : t('home.glass.noneHint'), litDot: false };
    case 'plan_required':
      return { text: t('home.glass.planRequired'), hint: null, litDot: false };
    case 'entitlement_unavailable':
      return { text: t('home.glass.entitlementUnavailable'), hint: null, litDot: false };
    case 'failed':
      return { text: glance.message || t('dr.screenDisconnected'), hint: null, litDot: false };
    default:
      return { text: null, hint: null, litDot: false };
  }
}

function HomeGlassMedia({
  glance,
  mini,
  miniAttr,
  canvasRef,
}: {
  glance: Extract<ScreenGlance, { kind: 'live' | 'reconnecting' | 'last' }>;
  mini: boolean;
  miniAttr: 'true' | 'false';
  canvasRef: React.RefObject<HTMLCanvasElement>;
}) {
  const { t, lang } = useAdeI18n();
  if (glance.kind === 'live') {
    return (
      <div className="ade-home-glass" data-mini={miniAttr} data-state="live">
        <canvas ref={canvasRef} className="ade-home-glass-canvas" />
      </div>
    );
  }
  if (glance.kind === 'reconnecting') {
    return (
      <div className="ade-home-glass" data-mini={miniAttr} data-state="reconnecting">
        {glance.frame && <img src={glance.frame.dataUrl} alt="" className="ade-home-glass-still" draggable={false} />}
        <span className="ade-home-glass-stamp">{t('home.glass.reconnecting')}</span>
      </div>
    );
  }
  const ago = compactTime(glance.frame.atMs, lang, t) ?? t('sb.timeNow');
  const label = t('home.glass.lastSeen', { time: ago });
  return (
    <div className="ade-home-glass" data-mini={miniAttr} data-state="last">
      <img src={glance.frame.dataUrl} alt="" className="ade-home-glass-still" draggable={false} />
      <span className="ade-home-glass-stamp" title={label} aria-label={label}>
        {mini ? <Clock size={10} strokeWidth={2} aria-hidden="true" /> : label}
      </span>
    </div>
  );
}

/**
 * Passive dark-glass preview for a computer tile in Home's grid or focus strip.
 * NEVER initiates a screen ticket, WebRTC/RFB connection, or compute wake (S01 / S07).
 */
export function HomeGlass({
  projectId,
  creating = false,
  creatingFailed = false,
  mini = false,
}: {
  projectId: string | null;
  creating?: boolean;
  creatingFailed?: boolean;
  mini?: boolean;
}) {
  const { t } = useAdeI18n();
  const { screen, screenState, poolState } = useAdeRuntime();
  const canvasRef = useRef<HTMLCanvasElement>(null);

  const compute = projectId ? poolState.agentCompute?.[projectId] : undefined;
  const sandbox = projectId ? poolState.sandbox[projectId] : undefined;
  const glance: ScreenGlance =
    creating || !projectId ? { kind: 'unknown' } : screen.getGlance(projectId, compute, sandbox);

  useEffect(() => {
    if (!projectId || glance.kind !== 'live' || !canvasRef.current) return;
    return screen.attachCanvas(canvasRef.current);
  }, [glance.kind, projectId, screen, screenState.revision]);

  const miniAttr = mini ? 'true' : 'false';
  if (creating) {
    return (
      <div className="ade-home-glass" data-mini={miniAttr} data-state="creating">
        <span className="ade-home-glass-label">
          {creatingFailed ? t('sb.failed') : t('home.glass.starting')}
        </span>
      </div>
    );
  }
  if (glance.kind === 'live' || glance.kind === 'reconnecting' || glance.kind === 'last') {
    return <HomeGlassMedia glance={glance} mini={mini} miniAttr={miniAttr} canvasRef={canvasRef} />;
  }

  const { text, hint, litDot } = resolveGlanceNotice(glance, mini, t);
  return (
    <div className="ade-home-glass" data-mini={miniAttr} data-state={glance.kind}>
      {text && !mini && (
        <div className="ade-home-glass-copy">
          <span className="ade-home-glass-label">
            {litDot && <span className="ade-home-glass-dot" aria-hidden="true" />}
            <span>{text}</span>
          </span>
          {hint && <span className="ade-home-glass-hint">{hint}</span>}
        </div>
      )}
    </div>
  );
}
