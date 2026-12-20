'use client';

import React, { useRef, useState } from 'react';
import {
  Activity,
  Bot,
  Check,
  Maximize2,
  Minimize2,
  Monitor,
  MoreHorizontal,
  MousePointer2,
  Power,
  RefreshCw,
  Scissors,
} from 'lucide-react';
import { AdeLoadingMark, AdeSpinner } from '../loading/AdeLoadingMark';
import type { RfbDiagnosticsStats } from './rfbClient';
import { useAdeI18n } from '../i18n';
import { AdeMenu, useAdeMenuDismiss } from '../menu/AdeMenu';

export const RESOLUTION_PRESETS = [
  { w: 1024, h: 768, ratio: '4:3', tag: 'dr.tagDefault' as const },
  { w: 1280, h: 720, ratio: '16:9', tag: '' },
  { w: 1280, h: 800, ratio: '16:10', tag: '' },
  { w: 1440, h: 900, ratio: '16:10', tag: '' },
  { w: 1920, h: 1080, ratio: '16:9', tag: '' },
  { w: 900, h: 1200, ratio: '3:4', tag: 'dr.tagTall' as const },
] as const;

export type StreamPhase = 'idle' | 'connecting' | 'connected' | 'asleep' | 'failed';

function ScreenActivateActions({
  activating,
  planRequired,
  entitlementUnavailable,
  isSpaceOwner,
  checkingAccess,
  onActivate,
  onOpenBilling,
  onCheckAccess,
}: {
  activating: boolean;
  planRequired: boolean;
  entitlementUnavailable: boolean;
  isSpaceOwner: boolean | null;
  checkingAccess: boolean;
  onActivate: () => void;
  onOpenBilling: () => void;
  onCheckAccess: () => void;
}) {
  const { t } = useAdeI18n();
  if (entitlementUnavailable) {
    return (
      <button type="button" className="ade-btn ade-btn-secondary" disabled={checkingAccess} onClick={onCheckAccess}>
        {checkingAccess && <AdeSpinner size={12} ariaLabel="" />}
        <span>{t('picker.refresh')}</span>
      </button>
    );
  }
  if (planRequired) {
    return (
      <>
        {isSpaceOwner === true ? (
          <button type="button" className="ade-btn ade-btn-primary ade-screen-activate-btn" onClick={onOpenBilling}>
            <span>{t('dr.upgradeTopUp')}</span>
          </button>
        ) : (
          <div className="ade-screen-activate-owner-hint">{t('dr.contactSpaceOwner')}</div>
        )}
        <button type="button" className="ade-btn ade-btn-secondary" disabled={checkingAccess} onClick={onCheckAccess}>
          {checkingAccess && <AdeSpinner size={12} ariaLabel="" />}
          <span>{t('picker.refresh')}</span>
        </button>
      </>
    );
  }
  return (
    <button
      type="button"
      className="ade-btn ade-btn-primary ade-screen-activate-btn"
      disabled={activating}
      onClick={onActivate}
    >
      {activating ? <AdeSpinner size={12} ariaLabel={t('dr.activatingShort')} /> : <Monitor size={13} strokeWidth={1.8} />}
      <span>{activating ? t('dr.activatingScreen') : t('dr.activateScreen')}</span>
    </button>
  );
}

export function ScreenActivateView({
  activating,
  planRequired,
  entitlementUnavailable = false,
  isSpaceOwner = true,
  spaceName = null,
  error,
  onActivate,
  onOpenBilling,
  checkingAccess,
  onCheckAccess,
}: {
  activating: boolean;
  planRequired: boolean;
  entitlementUnavailable?: boolean;
  isSpaceOwner?: boolean | null;
  spaceName?: string | null;
  error: string | null;
  onActivate: () => void;
  onOpenBilling: () => void;
  checkingAccess: boolean;
  onCheckAccess: () => void;
}) {
  const { t } = useAdeI18n();
  let title = t('dr.activateCloudScreen');
  let detail = t('dr.installDetail');
  if (activating) {
    title = t('dr.activatingScreen');
    detail = t('dr.updatingDetail');
  } else if (entitlementUnavailable) {
    title = t('dr.screenUnavailable');
    detail = t('dr.accessUnavailable');
  } else if (planRequired) {
    title = t('dr.upgradeUnlock');
    detail = isSpaceOwner === true ? t('dr.planDetail') : t('dr.planDetailMember');
  }

  return (
    <div className="ade-screen-activate" data-plan-required={planRequired ? 'true' : 'false'}>
      <div className="ade-screen-activate-badge">
        <Monitor size={22} strokeWidth={1.5} />
      </div>
      <div className="ade-screen-activate-title">{title}</div>
      {spaceName && (planRequired || entitlementUnavailable) && (
        <div className="ade-screen-activate-space">{spaceName}</div>
      )}
      <div className="ade-screen-activate-detail">{detail}</div>
      <ScreenActivateActions
        activating={activating}
        planRequired={planRequired}
        entitlementUnavailable={entitlementUnavailable}
        isSpaceOwner={isSpaceOwner}
        checkingAccess={checkingAccess}
        onActivate={onActivate}
        onOpenBilling={onOpenBilling}
        onCheckAccess={onCheckAccess}
      />
      {error && <div className="ade-screen-activate-err">{error}</div>}
    </div>
  );
}

function ScreenDisplayMenu({
  liveConnected,
  displaySleeping,
  stats,
  frameDims,
  requestedRes,
  onSelectResolution,
  onReconnect,
}: {
  liveConnected: boolean;
  displaySleeping: boolean;
  stats: RfbDiagnosticsStats | null;
  frameDims: [number, number];
  requestedRes: [number, number];
  onSelectResolution: (w: number, h: number) => void;
  onReconnect: () => void;
}) {
  const { t } = useAdeI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useAdeMenuDismiss({ rootRef: menuRef, open: menuOpen, onDismiss: () => setMenuOpen(false) });

  return (
    <div className="ade-screen-menu-anchor" ref={menuRef}>
      <button
        type="button"
        className="ade-screen-icon-btn"
        aria-label={t('dr.displayOptions')}
        aria-haspopup="menu"
        aria-expanded={menuOpen}
        disabled={displaySleeping}
        onClick={() => setMenuOpen(o => !o)}
      >
        <MoreHorizontal size={14} strokeWidth={1.8} />
      </button>

      {menuOpen && (
        <AdeMenu className="ade-screen-res-menu" label={t('dr.displayOptions')}>
          <div className="ade-menu-section-title">
            {t('dr.resolution', { width: frameDims[0], height: frameDims[1] })}
          </div>
          {RESOLUTION_PRESETS.map(p => {
            const selected = requestedRes[0] === p.w && requestedRes[1] === p.h;
            const suffix = p.tag ? `${p.ratio} · ${t(p.tag)}` : p.ratio;
            return (
              <button
                key={`${p.w}x${p.h}`}
                type="button"
                role="menuitemradio"
                aria-checked={selected}
                className="ade-menu-item"
                disabled={!liveConnected}
                onClick={() => {
                  setMenuOpen(false);
                  onSelectResolution(p.w, p.h);
                }}
              >
                <span className="ade-menu-item-check">{selected ? <Check size={12} /> : null}</span>
                <span className="ade-menu-item-label">
                  {p.w} × {p.h}
                </span>
                <span className="ade-screen-res-ratio">{suffix}</span>
              </button>
            );
          })}

          <div className="ade-menu-divider" />
          <div className="ade-screen-diag-section">
            <div className="ade-screen-diag-heading">
              <Activity size={11} strokeWidth={1.8} />
              <span>{t('dr.diagnostics')}</span>
            </div>
            <div className="ade-screen-diag-grid">
              <span>{t('dr.transport')}</span>
              <span>{stats?.continuousUpdates ? 'RFB · Continuous' : 'RFB 3.8'}</span>
              <span>{t('dr.encoding')}</span>
              <span>{stats?.encoding ?? '—'}</span>
              <span>FPS</span>
              <span>{liveConnected ? `${stats?.fps ?? 0}` : '0'}</span>
              <span>RTT</span>
              <span>{stats?.rttMs != null ? `${stats.rttMs} ms` : '—'}</span>
            </div>
          </div>

          <div className="ade-menu-divider" />
          <button
            type="button"
            role="menuitem"
            className="ade-menu-item"
            onClick={() => {
              setMenuOpen(false);
              onReconnect();
            }}
          >
            <RefreshCw size={13} strokeWidth={1.8} />
            <span className="ade-menu-item-label">{t('dr.reconnect')}</span>
          </button>
        </AdeMenu>
      )}
    </div>
  );
}

function ToolbarPrimaryControls({
  interactive,
  liveConnected,
  hasPicture,
  compact,
  screenshotCopied,
  agentWorking,
  operatorName,
  onToggleControl,
  onScreenshot,
}: {
  interactive: boolean;
  liveConnected: boolean;
  hasPicture: boolean;
  compact: boolean;
  screenshotCopied: boolean;
  agentWorking: boolean;
  operatorName: string | null;
  onToggleControl: () => void;
  onScreenshot: () => void;
}) {
  const { t } = useAdeI18n();
  const screenshotLabel = screenshotCopied ? t('copied') : t('screenshot');
  return (
    <div className="ade-screen-toolbar-group">
      {interactive ? (
        <button
          type="button"
          className="ade-screen-tb-btn ade-screen-tb-btn-active"
          aria-label={t('dr.releaseControl')}
          title={t('dr.releaseControl')}
          onClick={onToggleControl}
        >
          <MousePointer2 size={12.5} strokeWidth={1.8} />
          {!compact && <span>{t('dr.releaseControl')}</span>}
          {!compact && <kbd className="ade-screen-esc-hint">esc</kbd>}
        </button>
      ) : (
        <button
          type="button"
          className="ade-screen-tb-btn"
          aria-label={t('dr.takeControl')}
          title={t('dr.takeControl')}
          disabled={!liveConnected}
          onClick={onToggleControl}
        >
          <MousePointer2 size={12.5} strokeWidth={1.75} />
          {!compact && <span>{t('dr.takeControl')}</span>}
        </button>
      )}

      <button
        type="button"
        className="ade-screen-tb-btn"
        aria-label={screenshotLabel}
        title={screenshotLabel}
        data-copied={screenshotCopied ? 'true' : 'false'}
        disabled={!hasPicture || !liveConnected}
        onClick={onScreenshot}
      >
        {screenshotCopied ? <Check size={12.5} strokeWidth={2} /> : <Scissors size={12.5} strokeWidth={1.75} />}
        {!compact && <span>{screenshotLabel}</span>}
      </button>

      {agentWorking && operatorName && !compact && (
        <span className="ade-screen-operator-badge" title={`${operatorName} is operating this desktop`}>
          <Bot size={11.5} strokeWidth={1.9} />
          <span>{operatorName}</span>
        </span>
      )}
    </div>
  );
}

export function ScreenToolbar({
  phase,
  displaySleeping,
  interactive,
  hasPicture,
  hasLiveFrame = hasPicture,
  compact = false,
  screenshotCopied,
  expanded,
  agentWorking,
  operatorName,
  stats,
  frameDims,
  requestedRes,
  onToggleControl,
  onScreenshot,
  onToggleExpand,
  onSelectResolution,
  onReconnect,
  onPressPower,
}: {
  phase: StreamPhase;
  displaySleeping: boolean;
  interactive: boolean;
  hasPicture: boolean;
  hasLiveFrame?: boolean;
  compact?: boolean;
  screenshotCopied: boolean;
  expanded: boolean;
  agentWorking: boolean;
  operatorName: string | null;
  stats: RfbDiagnosticsStats | null;
  frameDims: [number, number];
  requestedRes: [number, number];
  onToggleControl: () => void;
  onScreenshot: () => void;
  onToggleExpand: () => void;
  onSelectResolution: (w: number, h: number) => void;
  onReconnect: () => void;
  onPressPower: () => void;
}) {
  const { t } = useAdeI18n();
  const liveConnected = phase === 'connected' && hasLiveFrame && !displaySleeping;
  const poweredOff = displaySleeping || phase === 'asleep';
  let ledTone: 'on' | 'sleep' | 'off' = 'off';
  if (poweredOff || phase === 'connecting') ledTone = 'sleep';
  else if (liveConnected) ledTone = 'on';

  const powerLabel = poweredOff || phase === 'failed' ? t('dr.wakeDisplay') : t('dr.sleepDisplay');
  const expandLabel = expanded ? t('dr.exitFullscreen') : t('dr.expandScreen');

  return (
    <div className="ade-screen-toolbar" data-compact={compact ? 'true' : 'false'}>
      <ToolbarPrimaryControls
        interactive={interactive}
        liveConnected={liveConnected}
        hasPicture={hasPicture}
        compact={compact}
        screenshotCopied={screenshotCopied}
        agentWorking={agentWorking}
        operatorName={operatorName}
        onToggleControl={onToggleControl}
        onScreenshot={onScreenshot}
      />

      <div className="ade-screen-toolbar-group">
        <button
          type="button"
          className="ade-screen-icon-btn"
          aria-label={expandLabel}
          title={expandLabel}
          disabled={!liveConnected && !expanded}
          onClick={onToggleExpand}
        >
          {expanded ? <Minimize2 size={13.5} strokeWidth={1.8} /> : <Maximize2 size={13.5} strokeWidth={1.8} />}
        </button>

        <ScreenDisplayMenu
          liveConnected={liveConnected}
          displaySleeping={displaySleeping}
          stats={stats}
          frameDims={frameDims}
          requestedRes={requestedRes}
          onSelectResolution={onSelectResolution}
          onReconnect={onReconnect}
        />

        <span className="ade-screen-tb-sep" />

        <span
          className="ade-screen-led"
          data-tone={ledTone}
          data-phase={phase}
          data-working={liveConnected && agentWorking ? 'true' : 'false'}
        />
        <button
          type="button"
          className="ade-screen-power-btn"
          data-sleeping={poweredOff ? 'true' : 'false'}
          aria-label={powerLabel}
          title={powerLabel}
          onClick={onPressPower}
        >
          <Power size={12.5} strokeWidth={2} />
        </button>
      </div>
    </div>
  );
}

export function ScreenOverlayNotices({
  phase,
  streamOff,
  displaySleeping,
  interactive,
  hasLiveFrame = phase === 'connected',
  hasRetainedPicture = false,
  agentWorking,
  operatorName,
  statusError,
  activating,
  onTakeControl,
  onWakeDisplay,
  onWakeComputer,
  onReconnect,
  onEnableStream,
}: {
  phase: StreamPhase;
  streamOff: boolean;
  displaySleeping: boolean;
  interactive: boolean;
  hasLiveFrame?: boolean;
  hasRetainedPicture?: boolean;
  agentWorking: boolean;
  operatorName: string | null;
  statusError: string | null;
  activating: boolean;
  onTakeControl: () => void;
  onWakeDisplay: () => void;
  onWakeComputer: () => void;
  onReconnect: () => void;
  onEnableStream: () => void;
}) {
  const { t } = useAdeI18n();
  if (streamOff) {
    return (
      <div className="ade-screen-notice">
        <p className="ade-screen-notice-msg">{t('dr.screenOff')}</p>
        <button
          type="button"
          className="ade-screen-notice-btn"
          disabled={activating}
          onClick={onEnableStream}
        >
          {activating ? t('dr.turningOn') : t('dr.showScreen')}
        </button>
      </div>
    );
  }
  if (displaySleeping) {
    const caption =
      agentWorking && operatorName
        ? `${operatorName} is working · Click to wake display`
        : t('dr.displayAsleep');
    return (
      <button type="button" className="ade-screen-sleep-glass" onClick={onWakeDisplay}>
        <span className="ade-screen-sleep-caption">{caption}</span>
      </button>
    );
  }
  if (phase === 'connected' && hasLiveFrame && !interactive) {
    return (
      <div className="ade-screen-hover-veil">
        <button type="button" className="ade-screen-glass-pill" onClick={onTakeControl}>
          <MousePointer2 size={14} strokeWidth={2} />
          <span>{t('dr.takeControl')}</span>
        </button>
      </div>
    );
  }
  if (phase === 'connecting' && hasRetainedPicture) {
    return (
      <div className="ade-screen-reconnecting-badge" role="status" aria-live="polite">
        <AdeSpinner size={11} ariaLabel="" />
        <span>{t('dr.reconnecting')}</span>
      </div>
    );
  }
  if (phase === 'connecting') {
    return (
      <div className="ade-screen-notice ade-screen-connecting-stage">
        <div className="ade-screen-connecting-glow" aria-hidden="true" />
        <AdeLoadingMark layout="area" size="md" ariaHidden />
        <span className="ade-screen-glass-pill ade-screen-glass-pill-sm">
          <span>{t('dr.connectingComputer')}</span>
        </span>
      </div>
    );
  }
  if (phase === 'asleep') {
    return (
      <div className="ade-screen-notice">
        <p className="ade-screen-notice-msg">{t('dr.sleeping')}</p>
        <button type="button" className="ade-screen-notice-btn" onClick={onWakeComputer}>
          {t('dr.wakeIt')}
        </button>
      </div>
    );
  }
  if (phase === 'failed') {
    return (
      <div className="ade-screen-notice">
        <p className="ade-screen-notice-msg">{statusError || t('dr.screenDisconnected')}</p>
        <button type="button" className="ade-screen-notice-btn" onClick={onReconnect}>
          {t('dr.reconnect')}
        </button>
      </div>
    );
  }
  return null;
}
