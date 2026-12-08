'use client';

import React, { useEffect, useRef, useState } from 'react';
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

export const RESOLUTION_PRESETS = [
  { w: 1024, h: 768, ratio: '4:3', tag: 'Default' },
  { w: 1280, h: 720, ratio: '16:9', tag: '' },
  { w: 1280, h: 800, ratio: '16:10', tag: '' },
  { w: 1440, h: 900, ratio: '16:10', tag: '' },
  { w: 1920, h: 1080, ratio: '16:9', tag: '' },
  { w: 900, h: 1200, ratio: '3:4', tag: 'Tall' },
] as const;

export type StreamPhase = 'idle' | 'connecting' | 'connected' | 'asleep' | 'failed';

export function ScreenActivateView({
  activating,
  planRequired,
  error,
  onActivate,
  onOpenBilling,
}: {
  activating: boolean;
  planRequired: boolean;
  error: string | null;
  onActivate: () => void;
  onOpenBilling: () => void;
}) {
  let title = 'Activate Cloud Screen';
  let detail = 'Install the live desktop environment in place while keeping all your workspace files.';
  if (activating) {
    title = 'Activating Screen…';
    detail = 'Updating your Cloud Computer profile and enabling live screen streaming.';
  } else if (planRequired) {
    title = 'Upgrade to unlock Cloud Screen';
    detail = 'Live Cloud Computer desktop streaming requires a plan with desktop sandboxes enabled.';
  }

  return (
    <div className="ade-screen-activate">
      <div className="ade-screen-activate-badge">
        <Monitor size={22} strokeWidth={1.5} />
      </div>
      <div className="ade-screen-activate-title">{title}</div>
      <div className="ade-screen-activate-detail">{detail}</div>
      {planRequired ? (
        <button
          type="button"
          className="ade-btn ade-btn-primary ade-screen-activate-btn"
          onClick={onOpenBilling}
        >
          <span>Upgrade / Top up</span>
        </button>
      ) : (
        <button
          type="button"
          className="ade-btn ade-btn-primary ade-screen-activate-btn"
          disabled={activating}
          onClick={onActivate}
        >
          {activating ? <AdeSpinner size={12} ariaLabel="Activating" /> : <Monitor size={13} strokeWidth={1.8} />}
          <span>{activating ? 'Activating Screen…' : 'Activate Screen'}</span>
        </button>
      )}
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
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const close = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [menuOpen]);

  return (
    <div className="ade-screen-menu-anchor" ref={menuRef}>
      <button
        type="button"
        className="ade-screen-icon-btn"
        aria-label="Display options"
        disabled={displaySleeping}
        onClick={() => setMenuOpen(o => !o)}
      >
        <MoreHorizontal size={14} strokeWidth={1.8} />
      </button>

      {menuOpen && (
        <div className="ade-popover-menu ade-screen-res-menu" role="menu">
          <div className="ade-menu-section-title">
            Resolution · {frameDims[0]} × {frameDims[1]}
          </div>
          {RESOLUTION_PRESETS.map(p => {
            const selected = requestedRes[0] === p.w && requestedRes[1] === p.h;
            const suffix = p.tag ? `${p.ratio} · ${p.tag}` : p.ratio;
            return (
              <button
                key={`${p.w}x${p.h}`}
                type="button"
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
              <span>Diagnostics</span>
            </div>
            <div className="ade-screen-diag-grid">
              <span>Transport</span>
              <span>{stats?.continuousUpdates ? 'RFB · Continuous' : 'RFB 3.8'}</span>
              <span>Encoding</span>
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
            className="ade-menu-item"
            onClick={() => {
              setMenuOpen(false);
              onReconnect();
            }}
          >
            <RefreshCw size={13} strokeWidth={1.8} />
            <span className="ade-menu-item-label">Reconnect</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function ScreenToolbar({
  phase,
  displaySleeping,
  interactive,
  hasPicture,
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
  const liveConnected = phase === 'connected' && !displaySleeping;
  const poweredOff = displaySleeping || phase === 'asleep';
  let ledTone: 'on' | 'sleep' | 'off' = 'off';
  if (poweredOff || phase === 'connecting') ledTone = 'sleep';
  else if (liveConnected) ledTone = 'on';

  const powerLabel = poweredOff || phase === 'failed' ? 'Wake display' : 'Sleep display';
  const expandLabel = expanded ? 'Exit fullscreen' : 'Expand screen';

  return (
    <div className="ade-screen-toolbar">
      <div className="ade-screen-toolbar-group">
        {interactive ? (
          <button
            type="button"
            className="ade-screen-tb-btn ade-screen-tb-btn-active"
            onClick={onToggleControl}
          >
            <MousePointer2 size={12.5} strokeWidth={1.8} />
            <span>Release control</span>
            <kbd className="ade-screen-esc-hint">esc</kbd>
          </button>
        ) : (
          <button
            type="button"
            className="ade-screen-tb-btn"
            disabled={!liveConnected}
            onClick={onToggleControl}
          >
            <MousePointer2 size={12.5} strokeWidth={1.75} />
            <span>Take control</span>
          </button>
        )}

        <button
          type="button"
          className="ade-screen-tb-btn"
          data-copied={screenshotCopied ? 'true' : 'false'}
          disabled={!hasPicture}
          onClick={onScreenshot}
        >
          {screenshotCopied ? <Check size={12.5} strokeWidth={2} /> : <Scissors size={12.5} strokeWidth={1.75} />}
          <span>{screenshotCopied ? 'Copied' : 'Screenshot'}</span>
        </button>

        {agentWorking && operatorName && (
          <span className="ade-screen-operator-badge" title={`${operatorName} is operating this desktop`}>
            <Bot size={11.5} strokeWidth={1.9} />
            <span>{operatorName}</span>
          </span>
        )}
      </div>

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
  if (streamOff) {
    return (
      <div className="ade-screen-notice">
        <p className="ade-screen-notice-msg">Showing the screen is turned off for this project.</p>
        <button
          type="button"
          className="ade-screen-notice-btn"
          disabled={activating}
          onClick={onEnableStream}
        >
          {activating ? 'Turning on…' : 'Show screen'}
        </button>
      </div>
    );
  }
  if (displaySleeping) {
    const caption =
      agentWorking && operatorName
        ? `${operatorName} is working · Click to wake display`
        : 'Display asleep · Click to wake';
    return (
      <button type="button" className="ade-screen-sleep-glass" onClick={onWakeDisplay}>
        <span className="ade-screen-sleep-caption">{caption}</span>
      </button>
    );
  }
  if (phase === 'connected' && !interactive) {
    return (
      <div className="ade-screen-hover-veil">
        <button type="button" className="ade-screen-glass-pill" onClick={onTakeControl}>
          <MousePointer2 size={14} strokeWidth={2} />
          <span>Take control</span>
        </button>
      </div>
    );
  }
  if (phase === 'connecting') {
    return (
      <div className="ade-screen-notice ade-screen-connecting-stage">
        <div className="ade-screen-connecting-glow" aria-hidden="true" />
        <AdeLoadingMark layout="area" size="md" ariaHidden />
        <span className="ade-screen-glass-pill ade-screen-glass-pill-sm">
          <span>Connecting this computer…</span>
        </span>
      </div>
    );
  }
  if (phase === 'asleep') {
    return (
      <div className="ade-screen-notice">
        <p className="ade-screen-notice-msg">Cloud Computer is sleeping.</p>
        <button type="button" className="ade-screen-notice-btn" onClick={onWakeComputer}>
          Wake it
        </button>
      </div>
    );
  }
  if (phase === 'failed') {
    return (
      <div className="ade-screen-notice">
        <p className="ade-screen-notice-msg">{statusError || 'Screen disconnected.'}</p>
        <button type="button" className="ade-screen-notice-btn" onClick={onReconnect}>
          Reconnect
        </button>
      </div>
    );
  }
  return null;
}
