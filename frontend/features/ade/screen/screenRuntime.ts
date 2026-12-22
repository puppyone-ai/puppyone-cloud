'use client';

/**
 * Tab-scoped, account-scoped single-connection owner for Cloud Screen.
 *
 * Mirrors Rust `features/cloud/screen/{mod.rs, session.rs}` (@ 576c0776d / cafb38e56):
 * - At most ONE active screen transport/decoder and ONE input lease per ADE tab.
 * - Home focused monitor, single-computer Screen drawer, and fullscreen lightbox
 *   borrow this exact runtime so moving the same authorized live computer across
 *   hosts never renegotiates or issues a second ticket.
 * - Transport open !== valid first frame !== input control.
 * - Reconnects release all held keys/buttons BEFORE closing transport, may retain
 *   the last authorized picture read-only while reconnecting, and never auto-transfer
 *   input control when fresh video resumes.
 * - Fullscreen is presentation-only and never sends a remote `resize`.
 */
import { getErrorCode, getErrorStatus } from '@/features/agent/runtime/errors';
import { adeT } from '../i18n';
import type { ComputeState, WorkbenchSandboxInfo } from '../types';
import type { AdeMachinePool } from '../store/machinePool';
import { ScreenInputState, type RfbCommand } from './keys';
import { requestScreenSession } from './rfbClient';
import type { ScreenTransportClient } from './webrtcClient';
import type { StreamPhase } from './ScreenChrome';
import {
  DEFAULT_DESKTOP_RES,
  MAX_RECONNECT_ATTEMPTS,
  captureStillDataUrl,
  createBackingCanvas,
  createInitialScreenSnapshot,
  deriveScreenGateFlags,
  isValidRfbFrame,
  liveMachineKey,
  openTransportClient,
  resolveScreenGlance,
  safeCanvas2d,
  type ScreenGlance,
  type ScreenRuntimeSnapshot,
} from './screenRuntimeHelpers';

export {
  deriveScreenGateFlags,
  liveMachineKey,
  resolveScreenFeature,
  type ScreenGlance,
  type ScreenRuntimeSnapshot,
  type SeenScreenFrame,
} from './screenRuntimeHelpers';

type PoolSlice = Pick<ReturnType<AdeMachinePool['getSnapshot']>, 'agentCompute' | 'sandbox'>;

export class AdeScreenRuntime {
  private listeners = new Set<() => void>();
  private snapshot: ScreenRuntimeSnapshot;
  private client: ScreenTransportClient | null = null;
  private ticketAbort: AbortController | null = null;
  private inspectAbort = new Map<string, AbortController>();
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryCount = 0;
  private preferWebRtc = true;
  private connectionGen = 0;
  private allowReconnect = false;
  private activeHostCount = 0;
  private backingCanvas: HTMLCanvasElement | null = null;
  private attachedCanvases = new Set<HTMLCanvasElement>();
  private disposed = false;
  private readonly getPoolSnapshot: () => PoolSlice;
  readonly input = new ScreenInputState();

  constructor(
    private readonly pool: AdeMachinePool,
    ownerUserId: string | null = null,
    getPoolSnapshot?: () => PoolSlice,
  ) {
    this.getPoolSnapshot = getPoolSnapshot ?? (() => this.pool.getSnapshot());
    this.snapshot = createInitialScreenSnapshot(ownerUserId);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): ScreenRuntimeSnapshot => this.snapshot;

  private emit(patch: Partial<ScreenRuntimeSnapshot>) {
    if (this.disposed) return;
    this.snapshot = { ...this.snapshot, ...patch, revision: this.snapshot.revision + 1 };
    for (const listener of this.listeners) listener();
  }

  attachCanvas(canvas: HTMLCanvasElement | null): () => void {
    if (!canvas) return () => {};
    this.attachedCanvases.add(canvas);
    this.mirrorBackingTo(canvas);
    return () => {
      this.attachedCanvases.delete(canvas);
    };
  }

  private mirrorBackingTo(canvas: HTMLCanvasElement) {
    const src = this.backingCanvas;
    if (!src || src.width <= 0 || src.height <= 0) return;
    if (!this.snapshot.hasLiveFrame && !this.snapshot.hasRetainedPicture) return;
    if (canvas.width !== src.width || canvas.height !== src.height) {
      canvas.width = src.width;
      canvas.height = src.height;
    }
    safeCanvas2d(canvas)?.drawImage(src, 0, 0);
  }

  private clearBacking() {
    this.backingCanvas = null;
    for (const canvas of this.attachedCanvases) {
      safeCanvas2d(canvas)?.clearRect(0, 0, canvas.width, canvas.height);
    }
  }

  private rememberCurrentFrame() {
    const { ownerUserId, targetProjectId, targetMachineKey, hasLiveFrame, displaySleeping, frameDims } =
      this.snapshot;
    if (!ownerUserId || !targetProjectId || !hasLiveFrame || displaySleeping) return;
    if (this.snapshot.planLocked[targetProjectId]) return;
    const dataUrl = captureStillDataUrl(this.backingCanvas);
    if (!dataUrl) return;
    this.emit({
      seen: {
        ...this.snapshot.seen,
        [targetProjectId]: {
          dataUrl,
          width: frameDims[0],
          height: frameDims[1],
          atMs: Date.now(),
          userId: ownerUserId,
          machineKey: targetMachineKey,
        },
      },
    });
  }

  forgetFrame(projectId: string) {
    if (!(projectId in this.snapshot.seen)) return;
    const next = { ...this.snapshot.seen };
    delete next[projectId];
    this.emit({ seen: next });
  }

  /** Synchronously flush all held keys, modifiers and mouse buttons BEFORE closing transport (S05). */
  releaseControl = () => {
    const cmds = this.input.releaseAll();
    if (this.client) {
      for (const cmd of cmds) this.client.sendCommand(cmd);
    }
    if (this.snapshot.interactive) {
      this.emit({ interactive: false });
    }
  };

  sendCommand(cmd: RfbCommand) {
    this.client?.sendCommand(cmd);
  }

  takeControl(): boolean {
    const { targetProjectId, phase, hasLiveFrame, displaySleeping, interactive } = this.snapshot;
    if (interactive) return true;
    if (!targetProjectId || phase !== 'connected' || !hasLiveFrame || displaySleeping || !this.client) {
      return false;
    }
    if (this.snapshot.planLocked[targetProjectId] || this.snapshot.entitlementUnavailable[targetProjectId]) {
      return false;
    }
    this.emit({ interactive: true });
    return true;
  }

  /** Presentation-only fullscreen toggle (`cafb38e56` / S10): NEVER resizes remote desktop. */
  setExpanded(expanded: boolean) {
    const next = expanded && Boolean(this.snapshot.targetProjectId);
    if (this.snapshot.expanded !== next) this.emit({ expanded: next });
  }

  toggleExpanded() {
    this.setExpanded(!this.snapshot.expanded);
  }

  setResolution(width: number, height: number) {
    const w = Math.max(320, Math.min(4096, width & ~1));
    const h = Math.max(240, Math.min(4096, height & ~1));
    if (this.snapshot.displaySleeping) this.wakeDisplay();
    this.emit({ requestedRes: [w, h] });
    this.client?.sendCommand({ kind: 'resize', width: w, height: h });
  }

  private clearRetryTimer() {
    if (this.retryTimer !== null) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
  }

  private abortTransport(opts: { retainPicture?: boolean } = {}) {
    this.releaseControl();
    this.ticketAbort?.abort();
    this.ticketAbort = null;
    this.clearRetryTimer();
    this.client?.close();
    this.client = null;
    if (!opts.retainPicture) this.clearBacking();
  }

  async inspectTarget(projectId: string) {
    if (this.disposed) return;
    const owner = this.snapshot.ownerUserId;
    this.inspectAbort.get(projectId)?.abort();
    const ctrl = new AbortController();
    this.inspectAbort.set(projectId, ctrl);
    this.emit({ inspecting: { ...this.snapshot.inspecting, [projectId]: true } });
    try {
      await Promise.all([
        this.pool.peekWorkbench(projectId),
        this.pool.peekAgentCompute(projectId, ctrl.signal),
      ]);
    } finally {
      if (!ctrl.signal.aborted && !this.disposed && this.snapshot.ownerUserId === owner) {
        this.inspectAbort.delete(projectId);
        this.emit({ inspecting: { ...this.snapshot.inspecting, [projectId]: false } });
        this.reconcileTarget();
      }
    }
  }

  bindHost(projectId: string): () => void {
    this.activeHostCount += 1;
    this.allowReconnect = true;
    if (this.snapshot.targetProjectId !== projectId) this.switchTarget(projectId);
    else this.reconcileTarget();
    return () => {
      this.activeHostCount = Math.max(0, this.activeHostCount - 1);
    };
  }

  private switchTarget(projectId: string) {
    if (this.snapshot.targetProjectId && this.snapshot.targetProjectId !== projectId) {
      this.rememberCurrentFrame();
    }
    this.connectionGen += 1;
    this.abortTransport({ retainPicture: false });
    this.retryCount = 0;
    this.preferWebRtc = true;
    const compute = this.getPoolSnapshot().agentCompute?.[projectId];
    this.emit({
      targetProjectId: projectId,
      targetMachineKey: liveMachineKey(compute),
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
    });
    void this.inspectTarget(projectId);
  }

  onReturnToGrid() {
    this.releaseControl();
    this.allowReconnect = false;
    this.clearRetryTimer();
    this.rememberCurrentFrame();
    if (this.snapshot.expanded) this.emit({ expanded: false });
    if (this.snapshot.phase !== 'connected' || !this.snapshot.hasLiveFrame) {
      this.connectionGen += 1;
      this.abortTransport({ retainPicture: false });
      this.emit({
        phase: 'idle',
        hasLiveFrame: false,
        hasRetainedPicture: false,
        targetProjectId: null,
        targetMachineKey: '',
      });
    }
  }

  onOcclude() {
    this.releaseControl();
    this.allowReconnect = false;
    this.rememberCurrentFrame();
    this.connectionGen += 1;
    this.abortTransport({ retainPicture: false });
    this.emit({ expanded: false, hasLiveFrame: false, hasRetainedPicture: false, phase: 'idle' });
  }

  private handleGenerationChange(projectId: string, machineKey: string) {
    if (this.snapshot.targetMachineKey && machineKey && this.snapshot.targetMachineKey !== machineKey) {
      this.forgetFrame(projectId);
      this.connectionGen += 1;
      this.abortTransport({ retainPicture: false });
      this.retryCount = 0;
      this.preferWebRtc = true;
      this.emit({
        targetMachineKey: machineKey,
        hasLiveFrame: false,
        hasRetainedPicture: false,
        frameDims: [...DEFAULT_DESKTOP_RES],
        requestedRes: [...DEFAULT_DESKTOP_RES],
        phase: 'idle',
        statusError: null,
      });
    } else if (machineKey !== this.snapshot.targetMachineKey) {
      this.emit({ targetMachineKey: machineKey });
    }
  }

  private handleGatedState(projectId: string, forget: boolean) {
    if (forget) this.forgetFrame(projectId);
    if (this.client || this.ticketAbort || this.retryTimer) {
      this.connectionGen += 1;
      this.abortTransport({ retainPicture: false });
      this.emit({ hasLiveFrame: false, hasRetainedPicture: false, phase: 'idle' });
    }
  }

  private handleNonLiveCompute(compute: ComputeState, effectiveStatus: ComputeState['status']) {
    if (this.client || this.ticketAbort || this.retryTimer) {
      this.connectionGen += 1;
      this.abortTransport({ retainPicture: false });
    }
    const nextPhase: StreamPhase =
      effectiveStatus === 'connecting' || effectiveStatus === 'failed' ? effectiveStatus : 'asleep';
    if (this.snapshot.phase !== nextPhase || this.snapshot.hasLiveFrame) {
      this.emit({
        phase: nextPhase,
        hasLiveFrame: false,
        hasRetainedPicture: false,
        statusError: compute.status === 'failed' ? compute.message : null,
      });
    }
  }

  reconcileTarget() {
    const projectId = this.snapshot.targetProjectId;
    if (this.disposed || !projectId || this.activeHostCount === 0) return;

    const poolState = this.getPoolSnapshot();
    const compute = poolState.agentCompute?.[projectId] ?? { status: 'cold' as const };
    const sandbox = poolState.sandbox[projectId] ?? null;
    const machineKey = liveMachineKey(compute);
    this.handleGenerationChange(projectId, machineKey);

    const flags = deriveScreenGateFlags(
      sandbox,
      Boolean(this.snapshot.planLocked[projectId]),
      Boolean(this.snapshot.entitlementUnavailable[projectId]),
    );
    const gated =
      flags.planRequired || flags.entitlementUnavailable || flags.streamOff || flags.needsActivation || this.snapshot.displaySleeping;
    if (gated) {
      this.handleGatedState(projectId, flags.planRequired || this.snapshot.displaySleeping);
      return;
    }

    const effectiveStatus = this.snapshot.inspecting[projectId] ? 'connecting' : compute.status;
    if (effectiveStatus !== 'live') {
      this.handleNonLiveCompute(compute, effectiveStatus);
      return;
    }

    if (!this.client && !this.ticketAbort && !this.retryTimer && this.snapshot.phase !== 'failed') {
      this.startStream(projectId, machineKey, false);
    }
  }

  private paintValidFrame(w: number, h: number, draw: (ctx: CanvasRenderingContext2D) => void) {
    if (w <= 0 || h <= 0) return;
    if (!this.backingCanvas || this.backingCanvas.width !== w || this.backingCanvas.height !== h) {
      this.backingCanvas = createBackingCanvas(w, h);
    }
    const bctx = safeCanvas2d(this.backingCanvas);
    if (bctx) draw(bctx);
    for (const canvas of this.attachedCanvases) {
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      const ctx = safeCanvas2d(canvas);
      if (ctx) {
        if (this.backingCanvas && bctx) ctx.drawImage(this.backingCanvas, 0, 0);
        else draw(ctx);
      }
    }
    const dimsChanged = this.snapshot.frameDims[0] !== w || this.snapshot.frameDims[1] !== h;
    if (!this.snapshot.hasLiveFrame || this.snapshot.phase !== 'connected' || dimsChanged) {
      this.retryCount = 0;
      this.emit({ phase: 'connected', hasLiveFrame: true, hasRetainedPicture: false, frameDims: [w, h] });
    }
  }

  private handleTicketFailure(projectId: string, err: unknown, scheduleRetry: (reason: string) => void) {
    const code = getErrorCode(err);
    const status = getErrorStatus(err);
    if (code === 'desktop_plan_required') {
      this.forgetFrame(projectId);
      this.clearBacking();
      this.emit({
        planLocked: { ...this.snapshot.planLocked, [projectId]: true },
        entitlementUnavailable: { ...this.snapshot.entitlementUnavailable, [projectId]: false },
        hasLiveFrame: false,
        hasRetainedPicture: false,
        phase: 'idle',
      });
      return;
    }
    if (code === 'desktop_entitlement_unavailable') {
      this.clearBacking();
      this.emit({
        entitlementUnavailable: { ...this.snapshot.entitlementUnavailable, [projectId]: true },
        hasLiveFrame: false,
        hasRetainedPicture: false,
        phase: 'failed',
        statusError: adeT('dr.accessUnavailable'),
      });
      return;
    }
    if (status === 403 || status === 401) {
      this.forgetFrame(projectId);
      this.clearBacking();
      this.emit({ phase: 'failed', hasLiveFrame: false, hasRetainedPicture: false, statusError: adeT('run.denied') });
      return;
    }
    if (code === 'screen_unavailable' || code === 'screen_install_failed') {
      this.clearBacking();
      this.emit({ phase: 'failed', hasLiveFrame: false, hasRetainedPicture: false, statusError: adeT('dr.screenUnavailable') });
      return;
    }
    if (code === 'workbench_not_running' || code === 'workbench_not_found') {
      this.clearBacking();
      this.emit({ phase: 'asleep', hasLiveFrame: false, hasRetainedPicture: false });
      return;
    }
    scheduleRetry(err instanceof Error ? err.message : adeT('dr.screenUnavailable'));
  }

  private startStream(projectId: string, machineKey: string, retainPicture: boolean) {
    if (this.disposed || !this.allowReconnect) return;
    const owner = this.snapshot.ownerUserId;
    const gen = ++this.connectionGen;
    const keepStill = retainPicture && Boolean(this.backingCanvas) && !this.snapshot.displaySleeping;
    this.abortTransport({ retainPicture: keepStill });

    const ctrl = new AbortController();
    this.ticketAbort = ctrl;
    this.emit({ phase: 'connecting', hasLiveFrame: false, hasRetainedPicture: keepStill, statusError: null });

    const isCurrent = () =>
      !this.disposed &&
      !ctrl.signal.aborted &&
      this.connectionGen === gen &&
      this.snapshot.ownerUserId === owner &&
      this.snapshot.targetProjectId === projectId;

    const scheduleRetry = (reason: string) => {
      if (!isCurrent()) return;
      if (!this.allowReconnect || this.retryCount >= MAX_RECONNECT_ATTEMPTS) {
        this.clearBacking();
        this.emit({ phase: 'failed', hasLiveFrame: false, hasRetainedPicture: false, statusError: reason });
        return;
      }
      this.retryCount += 1;
      const waitMs = this.retryCount * 800;
      this.emit({ phase: 'connecting', hasLiveFrame: false, statusError: null });
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        if (isCurrent()) this.startStream(projectId, machineKey, Boolean(this.backingCanvas));
      }, waitMs);
    };

    void requestScreenSession(projectId, ctrl.signal)
      .then(ticket => {
        if (!isCurrent()) return;
        this.ticketAbort = null;
        let disconnected = false;
        const opened = openTransportClient({
          projectId,
          ticket,
          preferWebRtc: this.preferWebRtc,
          onConnected: (w, h) => {
            if (!isCurrent() || disconnected) return;
            this.retryCount = 0;
            if (w > 0 && h > 0) this.emit({ frameDims: [w, h] });
          },
          paintFrame: fb => {
            if (!isCurrent() || disconnected || !isValidRfbFrame(fb)) return;
            this.paintValidFrame(fb.width, fb.height, ctx => {
              if (typeof ImageData !== 'undefined') {
                ctx.putImageData(new ImageData(new Uint8ClampedArray(fb.pixels), fb.width, fb.height), 0, 0);
              }
            });
          },
          paintVideo: video => {
            if (!isCurrent() || disconnected || !video.videoWidth || !video.videoHeight) return;
            this.paintValidFrame(video.videoWidth, video.videoHeight, ctx => ctx.drawImage(video, 0, 0));
          },
          onStats: stats => {
            if (isCurrent() && !disconnected) this.emit({ stats });
          },
          onDisconnected: ({ reason, webrtcNeverShowed }) => {
            if (!isCurrent() || disconnected) return;
            disconnected = true;
            this.releaseControl();
            const old = this.client;
            this.client = null;
            old?.close();
            if (webrtcNeverShowed) {
              this.preferWebRtc = false;
              this.startStream(projectId, machineKey, Boolean(this.backingCanvas));
              return;
            }
            this.preferWebRtc = true;
            scheduleRetry(reason);
          },
        });
        this.client = opened.client;
        this.emit({ transportKind: opened.kind });
      })
      .catch(err => {
        if (!isCurrent()) return;
        this.ticketAbort = null;
        this.handleTicketFailure(projectId, err, scheduleRetry);
      });
  }

  async checkAccess(projectId: string) {
    if (this.disposed) return;
    const owner = this.snapshot.ownerUserId;
    this.emit({
      checkingAccess: { ...this.snapshot.checkingAccess, [projectId]: true },
      activateError: { ...this.snapshot.activateError, [projectId]: null },
    });
    try {
      const entitled = await this.pool.checkScreenAccess(projectId);
      if (this.disposed || this.snapshot.ownerUserId !== owner) return;
      if (entitled === undefined) {
        this.emit({
          entitlementUnavailable: { ...this.snapshot.entitlementUnavailable, [projectId]: true },
          activateError: { ...this.snapshot.activateError, [projectId]: adeT('dr.accessUnavailable') },
        });
      } else {
        this.emit({
          planLocked: { ...this.snapshot.planLocked, [projectId]: !entitled },
          entitlementUnavailable: { ...this.snapshot.entitlementUnavailable, [projectId]: false },
        });
        this.reconcileTarget();
      }
    } finally {
      if (!this.disposed && this.snapshot.ownerUserId === owner) {
        this.emit({ checkingAccess: { ...this.snapshot.checkingAccess, [projectId]: false } });
      }
    }
  }

  async activateScreen(projectId: string) {
    if (this.disposed) return;
    const owner = this.snapshot.ownerUserId;
    this.emit({
      activating: { ...this.snapshot.activating, [projectId]: true },
      activateError: { ...this.snapshot.activateError, [projectId]: null },
    });
    try {
      await this.pool.updateSandboxSettings(projectId, { desktop: true, screen_stream: true, apply_now: true });
      if (this.disposed || this.snapshot.ownerUserId !== owner) return;
      await this.pool.wakeForScreen(projectId);
      if (this.disposed || this.snapshot.ownerUserId !== owner) return;
      this.retryCount = 0;
      this.emit({
        planLocked: { ...this.snapshot.planLocked, [projectId]: false },
        entitlementUnavailable: { ...this.snapshot.entitlementUnavailable, [projectId]: false },
      });
      this.reconcileTarget();
    } catch (err) {
      if (this.disposed || this.snapshot.ownerUserId !== owner) return;
      const code = getErrorCode(err);
      if (code === 'desktop_plan_required') {
        this.emit({
          planLocked: { ...this.snapshot.planLocked, [projectId]: true },
          entitlementUnavailable: { ...this.snapshot.entitlementUnavailable, [projectId]: false },
        });
      } else if (code === 'desktop_entitlement_unavailable') {
        this.emit({
          entitlementUnavailable: { ...this.snapshot.entitlementUnavailable, [projectId]: true },
          activateError: { ...this.snapshot.activateError, [projectId]: adeT('dr.accessUnavailable') },
        });
      } else {
        this.emit({
          activateError: {
            ...this.snapshot.activateError,
            [projectId]: err instanceof Error ? err.message : adeT('dr.activateCloudFailed'),
          },
        });
      }
    } finally {
      if (!this.disposed && this.snapshot.ownerUserId === owner) {
        this.emit({ activating: { ...this.snapshot.activating, [projectId]: false } });
      }
    }
  }

  async wakeComputer(projectId: string) {
    if (this.disposed) return;
    const owner = this.snapshot.ownerUserId;
    this.retryCount = 0;
    this.triggerWakePulse();
    const wasLive = this.getPoolSnapshot().agentCompute?.[projectId]?.status === 'live';
    const wbId = await this.pool.wakeForScreen(projectId);
    if (this.disposed || this.snapshot.ownerUserId !== owner || this.snapshot.targetProjectId !== projectId) return;
    const compute = this.getPoolSnapshot().agentCompute?.[projectId];
    if (wbId && wasLive && compute?.status === 'live') {
      this.startStream(projectId, liveMachineKey(compute), false);
    } else {
      this.reconcileTarget();
    }
  }

  sleepDisplay() {
    this.releaseControl();
    if (this.snapshot.targetProjectId) this.forgetFrame(this.snapshot.targetProjectId);
    this.emit({ poweringOff: true });
    setTimeout(() => {
      if (this.disposed) return;
      this.connectionGen += 1;
      this.abortTransport({ retainPicture: false });
      this.emit({
        poweringOff: false,
        displaySleeping: true,
        hasLiveFrame: false,
        hasRetainedPicture: false,
        phase: 'idle',
      });
    }, 180);
  }

  wakeDisplay() {
    this.retryCount = 0;
    this.emit({ displaySleeping: false });
    this.triggerWakePulse();
    this.reconcileTarget();
  }

  reconnect() {
    const projectId = this.snapshot.targetProjectId;
    if (!projectId) return;
    const compute = this.getPoolSnapshot().agentCompute?.[projectId];
    if (!compute || compute.status === 'failed' || compute.status === 'cold') {
      void this.wakeComputer(projectId);
      return;
    }
    this.retryCount = 0;
    this.allowReconnect = true;
    this.startStream(projectId, liveMachineKey(compute), Boolean(this.backingCanvas));
  }

  pressPower() {
    const { targetProjectId, displaySleeping, phase } = this.snapshot;
    if (!targetProjectId) return;
    if (displaySleeping) this.wakeDisplay();
    else if (phase === 'asleep' || phase === 'failed') void this.wakeComputer(targetProjectId);
    else this.sleepDisplay();
  }

  private triggerWakePulse() {
    this.emit({ wakingGlow: true });
    setTimeout(() => {
      if (!this.disposed) this.emit({ wakingGlow: false });
    }, 260);
  }

  async copyScreenshot(): Promise<boolean> {
    if (
      this.snapshot.phase !== 'connected' ||
      !this.snapshot.hasLiveFrame ||
      this.snapshot.hasRetainedPicture ||
      this.snapshot.displaySleeping ||
      !this.backingCanvas
    ) {
      return false;
    }
    this.emit({ shutterActive: true });
    setTimeout(() => {
      if (!this.disposed) this.emit({ shutterActive: false });
    }, 140);
    const canvas = this.backingCanvas;
    if (typeof ClipboardItem === 'undefined' || !navigator.clipboard?.write || typeof canvas.toBlob !== 'function') {
      return false;
    }
    try {
      const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
      if (!blob) return false;
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      if (!this.disposed) {
        this.emit({ screenshotCopied: true });
        setTimeout(() => {
          if (!this.disposed) this.emit({ screenshotCopied: false });
        }, 1600);
      }
      return true;
    } catch {
      return false;
    }
  }

  getGlance(
    projectId: string,
    compute: ComputeState | undefined,
    sandbox: WorkbenchSandboxInfo | null | undefined,
  ): ScreenGlance {
    return resolveScreenGlance(this.snapshot, projectId, compute, sandbox);
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.connectionGen += 1;
    this.allowReconnect = false;
    for (const ctrl of this.inspectAbort.values()) ctrl.abort();
    this.inspectAbort.clear();
    this.abortTransport({ retainPicture: false });
    this.attachedCanvases.clear();
    this.listeners.clear();
  }
}
