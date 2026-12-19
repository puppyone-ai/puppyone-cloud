import { adeT } from '../i18n';
import type { ComputeState, WorkbenchSandboxInfo } from '../types';
import {
  RfbWebSocketClient,
  buildScreenWebSocketUrl,
  type RfbDiagnosticsStats,
} from './rfbClient';
import type { RfbFramebuffer } from './rfbDecoder';
import {
  WebRtcScreenClient,
  offersWebRtc,
  type ScreenTransportClient,
  type WebRtcScreenTicket,
} from './webrtcClient';
import type { StreamPhase } from './ScreenChrome';

export const DEFAULT_DESKTOP_RES: [number, number] = [1024, 768];
export const MAX_STILL_WIDTH = 480;
export const MAX_RECONNECT_ATTEMPTS = 3;

export interface SeenScreenFrame {
  dataUrl: string;
  width: number;
  height: number;
  atMs: number;
  userId: string;
  machineKey: string;
}

export type ScreenGlance =
  | { kind: 'live' }
  | { kind: 'reconnecting'; frame: SeenScreenFrame | null }
  | { kind: 'last'; frame: SeenScreenFrame }
  | { kind: 'connecting' }
  | { kind: 'asleep' }
  | { kind: 'off' }
  | { kind: 'none' }
  | { kind: 'plan_required' }
  | { kind: 'entitlement_unavailable' }
  | { kind: 'failed'; message: string | null }
  | { kind: 'unknown' };

export interface ScreenRuntimeSnapshot {
  ownerUserId: string | null;
  targetProjectId: string | null;
  targetMachineKey: string;
  phase: StreamPhase;
  /** True ONLY after a valid non-empty frame has arrived for the current connection generation. */
  hasLiveFrame: boolean;
  /** True while reconnecting to the same authorized machine with a read-only retained image. */
  hasRetainedPicture: boolean;
  displaySleeping: boolean;
  interactive: boolean;
  expanded: boolean;
  frameDims: [number, number];
  requestedRes: [number, number];
  stats: RfbDiagnosticsStats | null;
  transportKind: 'webrtc' | 'rfb' | null;
  statusError: string | null;
  inspecting: Readonly<Record<string, boolean>>;
  planLocked: Readonly<Record<string, boolean>>;
  entitlementUnavailable: Readonly<Record<string, boolean>>;
  activating: Readonly<Record<string, boolean>>;
  activateError: Readonly<Record<string, string | null>>;
  checkingAccess: Readonly<Record<string, boolean>>;
  /** In-memory only; never persisted to storage, URL, or logs. */
  seen: Readonly<Record<string, SeenScreenFrame>>;
  wakingGlow: boolean;
  poweringOff: boolean;
  screenshotCopied: boolean;
  shutterActive: boolean;
  revision: number;
}

export function resolveScreenFeature(sandbox: WorkbenchSandboxInfo | null) {
  return sandbox?.features.find(f => f.id === 'screen_stream') ?? null;
}

export function liveMachineKey(compute?: ComputeState): string {
  return compute?.status === 'live' ? JSON.stringify([compute.workbenchId, compute.generation]) : '';
}

export function deriveScreenGateFlags(
  sandbox: WorkbenchSandboxInfo | null,
  planLocked: boolean,
  entitlementUnavailable: boolean,
) {
  const feature = resolveScreenFeature(sandbox);
  const planDeniedByFeature =
    sandbox?.features.some(
      f =>
        (f.id === 'screen_stream' || f.id === 'desktop') &&
        (f.reason === 'not_entitled' || f.reason === 'desktop_plan_required'),
    ) === true;
  const planRequired =
    !entitlementUnavailable && (planLocked || sandbox?.desktop_entitled === false || planDeniedByFeature);
  const streamOff = feature?.reason === 'user_disabled';
  const needsActivation =
    feature !== null &&
    !planRequired &&
    !entitlementUnavailable &&
    !streamOff &&
    (!feature.installed || feature.reason === 'not_installed');
  return { planRequired, entitlementUnavailable, streamOff, needsActivation };
}

export function isValidRfbFrame(fb: RfbFramebuffer | null | undefined): fb is RfbFramebuffer {
  return Boolean(
    fb &&
      fb.width > 0 &&
      fb.height > 0 &&
      fb.pixels &&
      fb.pixels.length >= fb.width * fb.height * 4,
  );
}

export function createBackingCanvas(w: number, h: number): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  return canvas;
}

export function safeCanvas2d(canvas: HTMLCanvasElement | null): CanvasRenderingContext2D | null {
  if (!canvas) return null;
  try {
    return canvas.getContext('2d');
  } catch {
    return null;
  }
}

export function captureStillDataUrl(source: HTMLCanvasElement | null): string | null {
  if (!source || source.width <= 0 || source.height <= 0) return null;
  const scale = source.width > MAX_STILL_WIDTH ? MAX_STILL_WIDTH / source.width : 1;
  const w = Math.max(1, Math.round(source.width * scale));
  const h = Math.max(1, Math.round(source.height * scale));
  const thumb = createBackingCanvas(w, h);
  const ctx = safeCanvas2d(thumb);
  if (!thumb || !ctx) return null;
  try {
    ctx.drawImage(source, 0, 0, w, h);
    return thumb.toDataURL('image/jpeg', 0.72);
  } catch {
    return null;
  }
}

export function openTransportClient(opts: {
  projectId: string;
  ticket: WebRtcScreenTicket;
  preferWebRtc: boolean;
  onConnected: (w: number, h: number) => void;
  paintFrame: (fb: RfbFramebuffer) => void;
  paintVideo: (video: HTMLVideoElement) => void;
  onStats: (stats: RfbDiagnosticsStats) => void;
  onDisconnected: (info: { reason: string; webrtcNeverShowed: boolean }) => void;
}): { client: ScreenTransportClient; kind: 'webrtc' | 'rfb' } {
  if (opts.preferWebRtc && offersWebRtc(opts.ticket)) {
    return {
      kind: 'webrtc',
      client: new WebRtcScreenClient(opts.projectId, opts.ticket, {
        onConnected: opts.onConnected,
        onVideoFrame: opts.paintVideo,
        onStats: opts.onStats,
        onDisconnected: (reason, beforeFirstFrame) =>
          opts.onDisconnected({ reason, webrtcNeverShowed: beforeFirstFrame }),
      }),
    };
  }
  return {
    kind: 'rfb',
    client: new RfbWebSocketClient(buildScreenWebSocketUrl(opts.projectId), opts.ticket, {
      onConnected: opts.onConnected,
      onFrame: opts.paintFrame,
      onStats: opts.onStats,
      onDisconnected: reason =>
        opts.onDisconnected({ reason: reason || adeT('dr.streamDisconnected'), webrtcNeverShowed: false }),
    }),
  };
}

function resolveStillGlance(
  snapshot: ScreenRuntimeSnapshot,
  projectId: string,
  compute: ComputeState | undefined,
): ScreenGlance | null {
  const machineKey = liveMachineKey(compute);
  const still = snapshot.seen[projectId];
  if (!still || still.userId !== snapshot.ownerUserId || snapshot.planLocked[projectId]) return null;
  if (machineKey && still.machineKey && still.machineKey !== machineKey) return null;
  return { kind: 'last', frame: still };
}

function resolveGateGlance(
  snapshot: ScreenRuntimeSnapshot,
  projectId: string,
  sandbox: WorkbenchSandboxInfo | null | undefined,
): ScreenGlance | null {
  const flags = deriveScreenGateFlags(
    sandbox ?? null,
    Boolean(snapshot.planLocked[projectId]),
    Boolean(snapshot.entitlementUnavailable[projectId]),
  );
  if (flags.entitlementUnavailable) return { kind: 'entitlement_unavailable' };
  if (flags.planRequired) return { kind: 'plan_required' };
  if (flags.streamOff) return { kind: 'off' };
  if (flags.needsActivation) return { kind: 'none' };
  return null;
}

/** Read-only glance projection for Home grid and thumbnail strip (never starts a stream). */
export function resolveScreenGlance(
  snapshot: ScreenRuntimeSnapshot,
  projectId: string,
  compute: ComputeState | undefined,
  sandbox: WorkbenchSandboxInfo | null | undefined,
): ScreenGlance {
  const isBound = snapshot.targetProjectId === projectId;
  if (isBound && snapshot.phase === 'connected' && snapshot.hasLiveFrame && !snapshot.displaySleeping) {
    return { kind: 'live' };
  }
  if (isBound && snapshot.phase === 'connecting' && snapshot.hasRetainedPicture) {
    return { kind: 'reconnecting', frame: snapshot.seen[projectId] ?? null };
  }
  if (snapshot.inspecting[projectId] || compute?.status === 'connecting') {
    return { kind: 'connecting' };
  }

  const still = resolveStillGlance(snapshot, projectId, compute);
  if (still) return still;

  const gate = resolveGateGlance(snapshot, projectId, sandbox);
  if (gate) return gate;

  if (compute?.status === 'failed') return { kind: 'failed', message: compute.message };
  if (compute?.status === 'cold' || compute?.status === 'live') return { kind: 'asleep' };
  return { kind: 'unknown' };
}

export function createInitialScreenSnapshot(ownerUserId: string | null): ScreenRuntimeSnapshot {
  return {
    ownerUserId,
    targetProjectId: null,
    targetMachineKey: '',
    phase: 'idle',
    hasLiveFrame: false,
    hasRetainedPicture: false,
    displaySleeping: false,
    interactive: false,
    expanded: false,
    frameDims: [...DEFAULT_DESKTOP_RES],
    requestedRes: [...DEFAULT_DESKTOP_RES],
    stats: null,
    transportKind: null,
    statusError: null,
    inspecting: {},
    planLocked: {},
    entitlementUnavailable: {},
    activating: {},
    activateError: {},
    checkingAccess: {},
    seen: {},
    wakingGlow: false,
    poweringOff: false,
    screenshotCopied: false,
    shutterActive: false,
    revision: 0,
  };
}
