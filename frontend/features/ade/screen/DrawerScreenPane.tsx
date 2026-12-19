'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { useOptionalWorkspaceNavigation } from '@/features/workspace/navigation';
import { useAdeRuntime } from '../store/adeRuntime';
import { domButtonBit, mapPointer, ScreenInputState } from './keys';
import {
  RfbWebSocketClient,
  buildScreenWebSocketUrl,
  requestScreenSession,
  type RfbDiagnosticsStats,
} from './rfbClient';
import type { RfbFramebuffer } from './rfbDecoder';
import { WebRtcScreenClient, offersWebRtc, type ScreenTransportClient, type WebRtcScreenTicket } from './webrtcClient';
import {
  ScreenActivateView,
  ScreenOverlayNotices,
  ScreenToolbar,
  type StreamPhase,
} from './ScreenChrome';
import type { ComputeState, WorkbenchSandboxInfo } from '../types';
import { getErrorCode, getErrorStatus } from '../store/machinePoolHelpers';
import { useAdeI18n, adeT } from '../i18n';

const WHEEL_STEP_PX = 24;
const MAX_WHEEL_STEPS = 16;

function resolveScreenFeature(sandbox: WorkbenchSandboxInfo | null) {
  return sandbox?.features.find(f => f.id === 'screen_stream') ?? null;
}

function ScreenViewportStage({
  stageRef,
  canvasRef,
  clientRef,
  inputRef,
  frameDims,
  interactive,
  offGlass,
  hasPicture,
  shutterActive,
  wakingGlow,
  onReleaseControl,
  children,
}: {
  stageRef: React.RefObject<HTMLDivElement>;
  canvasRef: React.RefObject<HTMLCanvasElement>;
  clientRef: React.MutableRefObject<ScreenTransportClient | null>;
  inputRef: React.MutableRefObject<ScreenInputState>;
  frameDims: [number, number];
  interactive: boolean;
  offGlass: boolean;
  hasPicture: boolean;
  shutterActive: boolean;
  wakingGlow: boolean;
  onReleaseControl: () => void;
  children: React.ReactNode;
}) {
  const lastMoveAtRef = useRef<number>(0);
  const wheelAccRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  const sendPointer = (clientX: number, clientY: number, maskOverride?: number) => {
    if (!interactive || !stageRef.current || !clientRef.current) return;
    const pos = mapPointer(
      stageRef.current.getBoundingClientRect(),
      clientX,
      clientY,
      frameDims[0],
      frameDims[1],
    );
    if (!pos) return;
    inputRef.current.lastPos = pos;
    const mask = maskOverride ?? inputRef.current.buttons;
    clientRef.current.sendCommand({ kind: 'pointer', mask, x: pos[0], y: pos[1] });
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!interactive) return;
    const now = performance.now();
    // 120Hz (8ms) while dragging a button, 60Hz (16ms) while hovering.
    const interval = inputRef.current.buttons !== 0 ? 8 : 16;
    if (now - lastMoveAtRef.current < interval) return;
    lastMoveAtRef.current = now;
    sendPointer(e.clientX, e.clientY);
  };

  const handleMouseButton = (e: React.MouseEvent, down: boolean) => {
    if (!interactive) return;
    if (down) {
      e.preventDefault();
      stageRef.current?.focus();
    }
    const bit = domButtonBit(e.button);
    if (bit === null) return;
    inputRef.current.buttons = down ? inputRef.current.buttons | bit : inputRef.current.buttons & ~bit;
    sendPointer(e.clientX, e.clientY);
  };

  const handleWheel = (e: React.WheelEvent) => {
    if (!interactive) return;
    e.preventDefault();
    let scale = 1;
    if (e.deltaMode === 1) scale = WHEEL_STEP_PX;
    else if (e.deltaMode === 2) scale = 240;
    wheelAccRef.current.x += e.deltaX * scale;
    wheelAccRef.current.y += e.deltaY * scale;

    const stepsY = Math.max(
      -MAX_WHEEL_STEPS,
      Math.min(MAX_WHEEL_STEPS, Math.trunc(wheelAccRef.current.y / WHEEL_STEP_PX)),
    );
    const stepsX = Math.max(
      -MAX_WHEEL_STEPS,
      Math.min(MAX_WHEEL_STEPS, Math.trunc(wheelAccRef.current.x / WHEEL_STEP_PX)),
    );

    if (stepsY !== 0) {
      wheelAccRef.current.y -= stepsY * WHEEL_STEP_PX;
      const bit = stepsY < 0 ? 1 << 3 : 1 << 4;
      for (let i = 0; i < Math.abs(stepsY); i += 1) {
        sendPointer(e.clientX, e.clientY, inputRef.current.buttons | bit);
        sendPointer(e.clientX, e.clientY, inputRef.current.buttons);
      }
    }
    if (stepsX !== 0) {
      wheelAccRef.current.x -= stepsX * WHEEL_STEP_PX;
      const bit = stepsX < 0 ? 1 << 5 : 1 << 6;
      for (let i = 0; i < Math.abs(stepsX); i += 1) {
        sendPointer(e.clientX, e.clientY, inputRef.current.buttons | bit);
        sendPointer(e.clientX, e.clientY, inputRef.current.buttons);
      }
    }
  };

  const handleKey = (e: React.KeyboardEvent, down: boolean) => {
    if (!interactive) return;
    if (e.metaKey) return;
    if (down && e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      onReleaseControl();
      return;
    }
    e.preventDefault();
    const cmds = down ? inputRef.current.keyDown(e) : inputRef.current.keyUp(e);
    for (const cmd of cmds) clientRef.current?.sendCommand(cmd);
  };

  return (
    <div className="ade-screen-bezel">
      <div
        ref={stageRef}
        tabIndex={0}
        className="ade-screen-viewport"
        data-interactive={interactive ? 'true' : 'false'}
        data-off={offGlass ? 'true' : 'false'}
        style={{ aspectRatio: `${frameDims[0]} / ${frameDims[1]}` }}
        onBlur={onReleaseControl}
        onContextMenu={e => {
          if (interactive) e.preventDefault();
        }}
        onMouseMove={handleMouseMove}
        onMouseDown={e => handleMouseButton(e, true)}
        onMouseUp={e => handleMouseButton(e, false)}
        onWheel={handleWheel}
        onKeyDown={e => handleKey(e, true)}
        onKeyUp={e => handleKey(e, false)}
      >
        <canvas
          ref={canvasRef}
          className="ade-screen-canvas"
          style={{ opacity: hasPicture && !offGlass ? 1 : 0 }}
        />
        {shutterActive && <div className="ade-screen-shutter" />}
        {wakingGlow && <div className="ade-screen-crt-wake" aria-hidden="true" />}
        {children}
      </div>
    </div>
  );
}

/** WebRTC when the machine offers it and it hasn't just failed, else RFB. */
function openScreenClient(opts: {
  projectId: string;
  ticket: WebRtcScreenTicket;
  preferWebRtc: boolean;
  onConnected: (width: number, height: number) => void;
  paintFrame: (fb: RfbFramebuffer) => void;
  paintVideo: (video: HTMLVideoElement) => void;
  onStats: (stats: RfbDiagnosticsStats) => void;
  onDisconnected: (end: { reason: string; webrtcNeverShowed: boolean }) => void;
}): ScreenTransportClient {
  if (opts.preferWebRtc && offersWebRtc(opts.ticket)) {
    return new WebRtcScreenClient(opts.projectId, opts.ticket, {
      onConnected: opts.onConnected,
      onVideoFrame: opts.paintVideo,
      onStats: opts.onStats,
      onDisconnected: (reason, beforeFirstFrame) =>
        opts.onDisconnected({ reason, webrtcNeverShowed: beforeFirstFrame }),
    });
  }
  return new RfbWebSocketClient(buildScreenWebSocketUrl(opts.projectId), opts.ticket, {
    onConnected: opts.onConnected,
    onFrame: opts.paintFrame,
    onStats: opts.onStats,
    onDisconnected: reason =>
      opts.onDisconnected({ reason: reason ?? adeT('dr.streamDisconnected'), webrtcNeverShowed: false }),
  });
}

function useScreenStreamConnection(opts: {
  projectId: string;
  computeStatus: string;
  machineKey: string;
  disabled: boolean;
  reconnectSeq: number;
  clientRef: React.MutableRefObject<ScreenTransportClient | null>;
  retryCountRef: React.MutableRefObject<number>;
  paintFrame: (fb: RfbFramebuffer) => void;
  paintVideo: (video: HTMLVideoElement) => void;
  triggerWakePulse: () => void;
  setFrameDims: (dims: [number, number]) => void;
  releaseControl: () => void;
  setPlanLocked: (next: boolean) => void;
  setReconnectSeq: React.Dispatch<React.SetStateAction<number>>;
}) {
  const {
    projectId,
    computeStatus,
    machineKey,
    disabled,
    reconnectSeq,
    clientRef,
    retryCountRef,
    paintFrame,
    paintVideo,
    triggerWakePulse,
    setFrameDims,
    releaseControl,
    setPlanLocked,
    setReconnectSeq,
  } = opts;
  /** WebRTC first, like the desktop; off after it failed before a picture, back on after an RFB drop. */
  const preferWebRtcRef = useRef(true);
  const [phase, setPhase] = useState<StreamPhase>('idle');
  const [statusError, setStatusError] = useState<string | null>(null);
  const [stats, setStats] = useState<RfbDiagnosticsStats | null>(null);

  useEffect(() => {
    if (disabled) {
      clientRef.current?.close();
      clientRef.current = null;
      return;
    }
    if (computeStatus !== 'live') {
      clientRef.current?.close();
      clientRef.current = null;
      setPhase(computeStatus === 'connecting' || computeStatus === 'failed' ? computeStatus : 'asleep');
      return;
    }

    const ctrl = new AbortController();
    let disconnected = false;
    let retryTimer = 0;
    setPhase('connecting');
    setStatusError(null);

    const scheduleRetry = (reason: string) => {
      if (retryCountRef.current < 3) {
        retryCountRef.current += 1;
        retryTimer = window.setTimeout(() => {
          if (!ctrl.signal.aborted) setReconnectSeq(n => n + 1);
        }, retryCountRef.current * 800);
        return;
      }
      setPhase('failed');
      setStatusError(reason);
    };

    const onConnected = (w: number, h: number) => {
      if (ctrl.signal.aborted || disconnected) return;
      retryCountRef.current = 0;
      setFrameDims([w, h]);
      setPhase('connected');
      triggerWakePulse();
    };

    void requestScreenSession(projectId, ctrl.signal)
      .then(ticket => {
        if (ctrl.signal.aborted) return;
        clientRef.current = openScreenClient({
          projectId,
          ticket,
          preferWebRtc: preferWebRtcRef.current,
          onConnected,
          paintFrame: frame => { if (!ctrl.signal.aborted && !disconnected) paintFrame(frame); },
          paintVideo: video => { if (!ctrl.signal.aborted && !disconnected) paintVideo(video); },
          onStats: value => { if (!ctrl.signal.aborted && !disconnected) setStats(value); },
          onDisconnected: ({ reason, webrtcNeverShowed }) => {
            if (ctrl.signal.aborted || disconnected) return;
            disconnected = true;
            releaseControl();
            setPhase('connecting');
            if (webrtcNeverShowed) {
              // No picture over WebRTC (old image, blocked UDP): straight to RFB with a fresh ticket.
              preferWebRtcRef.current = false;
              setReconnectSeq(n => n + 1);
              return;
            }
            preferWebRtcRef.current = true;
            scheduleRetry(reason);
          },
        });
      })
      .catch(err => {
        if (ctrl.signal.aborted) return;
        const code = getErrorCode(err);
        if (code === 'desktop_plan_required') setPlanLocked(true);
        else if (getErrorStatus(err) === 403 || getErrorStatus(err) === 401) {
          setPhase('failed');
          setStatusError(adeT('run.denied'));
        } else if (code === 'screen_unavailable' || code === 'screen_install_failed') {
          setPhase('failed');
          setStatusError(adeT('dr.screenUnavailable'));
        } else if (code === 'desktop_entitlement_unavailable') {
          setPhase('failed');
          setStatusError(adeT('dr.accessUnavailable'));
        } else if (code === 'workbench_not_running' || code === 'workbench_not_found') setPhase('asleep');
        else scheduleRetry(err instanceof Error ? err.message : adeT('dr.screenUnavailable'));
      });

    return () => {
      ctrl.abort();
      if (retryTimer) window.clearTimeout(retryTimer);
      releaseControl();
      clientRef.current?.close();
      clientRef.current = null;
    };
  }, [
    clientRef,
    computeStatus,
    machineKey,
    disabled,
    paintFrame,
    paintVideo,
    projectId,
    reconnectSeq,
    retryCountRef,
    setFrameDims,
    releaseControl,
    setPlanLocked,
    setReconnectSeq,
    triggerWakePulse,
  ]);

  return { phase, setPhase, statusError, stats };
}

function deriveScreenGateFlags(
  sandbox: WorkbenchSandboxInfo | null,
  planLocked: boolean,
) {
  const feature = resolveScreenFeature(sandbox);
  const planRequired =
    planLocked || sandbox?.desktop_entitled === false ||
    sandbox?.features.some(f => (f.id === 'screen_stream' || f.id === 'desktop') && f.reason === 'not_entitled') === true;
  const streamOff = feature?.reason === 'user_disabled';
  const needsActivation =
    feature !== null &&
    !planRequired &&
    !streamOff &&
    (!feature.installed || feature.reason === 'not_installed');
  return { planRequired, streamOff, needsActivation };
}

async function copyCanvasPngToClipboard(canvas: HTMLCanvasElement): Promise<void> {
  const blob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'));
  if (blob && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
  }
}

/** Exact port of Rust `features/cloud/screen/{mod.rs, stage.rs, motion.rs}` + Tight/Continuous/Fence + Lightbox. */
export function DrawerScreenPane({ projectId }: { projectId: string }) {
  // An input lease, framebuffer and fallback transport are scoped to exactly one computer.
  return <MachineScreen key={projectId} projectId={projectId} />;
}

function liveMachineKey(compute?: ComputeState) {
  return compute?.status === 'live' ? JSON.stringify([compute.workbenchId, compute.generation]) : '';
}

function MachineScreen({ projectId }: { projectId: string }) {
  const { t } = useAdeI18n();
  const navigation = useOptionalWorkspaceNavigation();
  const openBilling = () => {
    if (navigation) navigation.navigate('/billing');
    else window.location.assign('/billing');
  };
  const { pool, poolState, getMachineSummary } = useAdeRuntime();
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const clientRef = useRef<ScreenTransportClient | null>(null);
  const inputRef = useRef(new ScreenInputState());
  const retryCountRef = useRef(0);
  const preExpandResRef = useRef<[number, number] | null>(null);

  const compute = poolState.agentCompute?.[projectId] ?? { status: 'cold' as const };
  const [inspecting, setInspecting] = useState(true);
  const machineKey = liveMachineKey(compute);
  const agentWorking = getMachineSummary(projectId).running > 0;
  const operatorName = agentWorking ? 'PuppyOne Agent' : null;

  const [interactive, setInteractive] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const [lightboxClosing, setLightboxClosing] = useState(false);
  const [displaySleeping, setDisplaySleeping] = useState(false);
  const [poweringOff, setPoweringOff] = useState(false);
  const [wakingGlow, setWakingGlow] = useState(false);
  const [activating, setActivating] = useState(false);
  const [activateErr, setActivateErr] = useState<string | null>(null);
  const [checkingAccess, setCheckingAccess] = useState(false);
  const [planLocked, setPlanLocked] = useState(false);
  const [frameDims, setFrameDims] = useState<[number, number]>([1024, 768]);
  const [requestedRes, setRequestedRes] = useState<[number, number]>([1024, 768]);
  const [hasPicture, setHasPicture] = useState(false);
  const [screenshotCopied, setScreenshotCopied] = useState(false);
  const [shutterActive, setShutterActive] = useState(false);
  const [reconnectSeq, setReconnectSeq] = useState(0);

  const { planRequired, streamOff, needsActivation } = deriveScreenGateFlags(
    poolState.sandbox[projectId] ?? null,
    planLocked,
  );

  useEffect(() => {
    const ctrl = new AbortController();
    setInspecting(true);
    void Promise.all([pool.peekWorkbench(projectId), pool.peekAgentCompute(projectId, ctrl.signal)]).finally(() => {
      if (!ctrl.signal.aborted) setInspecting(false);
    });
    return () => ctrl.abort();
  }, [pool, projectId]);

  useEffect(() => { setHasPicture(false); }, [machineKey]);

  const restoreExpandedRes = useCallback(() => {
    const restore = preExpandResRef.current;
    preExpandResRef.current = null;
    if (!restore) return;
    setRequestedRes(restore);
    clientRef.current?.sendCommand({ kind: 'resize', width: restore[0], height: restore[1] });
  }, []);

  const closeExpandedLightbox = useCallback(() => {
    setLightboxClosing(true);
    window.setTimeout(() => {
      setLightboxClosing(false);
      setExpanded(false);
      restoreExpandedRes();
    }, 240);
  }, [restoreExpandedRes]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !interactive) {
        closeExpandedLightbox();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [closeExpandedLightbox, expanded, interactive]);

  const paintFrame = useCallback((fb: RfbFramebuffer) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (canvas.width !== fb.width || canvas.height !== fb.height) {
      canvas.width = fb.width;
      canvas.height = fb.height;
      setFrameDims([fb.width, fb.height]);
    }
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    ctx.putImageData(new ImageData(new Uint8ClampedArray(fb.pixels), fb.width, fb.height), 0, 0);
    setHasPicture(true);
  }, []);

  const paintVideo = useCallback((video: HTMLVideoElement) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    if (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      setFrameDims([video.videoWidth, video.videoHeight]);
    }
    canvas.getContext('2d')?.drawImage(video, 0, 0);
    setHasPicture(true);
  }, []);

  const releaseControl = useCallback(() => {
    setInteractive(false);
    for (const cmd of inputRef.current.releaseAll()) clientRef.current?.sendCommand(cmd);
  }, []);

  const takeControl = useCallback(() => {
    setInteractive(true);
    stageRef.current?.focus();
  }, []);

  const triggerWakePulse = useCallback(() => {
    setWakingGlow(true);
    window.setTimeout(() => setWakingGlow(false), 260);
  }, []);

  const { phase, setPhase, statusError, stats } = useScreenStreamConnection({
    projectId,
    computeStatus: inspecting ? 'connecting' : compute.status,
    machineKey,
    disabled: needsActivation || planRequired || streamOff || displaySleeping,
    reconnectSeq,
    clientRef,
    retryCountRef,
    paintFrame,
    paintVideo,
    triggerWakePulse,
    setFrameDims,
    releaseControl,
    setPlanLocked,
    setReconnectSeq,
  });

  const handleCheckAccess = async () => {
    setCheckingAccess(true);
    setActivateErr(null);
    try {
      const entitled = await pool.checkScreenAccess(projectId);
      if (entitled === undefined) setActivateErr(t('dr.accessUnavailable'));
      else setPlanLocked(!entitled);
    } finally {
      setCheckingAccess(false);
    }
  };

  const handleActivate = async () => {
    setActivating(true);
    setActivateErr(null);
    try {
      await pool.updateSandboxSettings(projectId, {
        desktop: true,
        screen_stream: true,
        apply_now: true,
      });
      await pool.wakeForScreen(projectId);
      retryCountRef.current = 0;
      setReconnectSeq(n => n + 1);
    } catch (err) {
      const code = getErrorCode(err);
      if (code === 'desktop_plan_required') setPlanLocked(true);
      else if (code === 'desktop_entitlement_unavailable') setActivateErr(t('dr.accessUnavailable'));
      else setActivateErr(err instanceof Error ? err.message : t('dr.activateCloudFailed'));
    } finally {
      setActivating(false);
    }
  };

  const handleWake = () => {
    retryCountRef.current = 0;
    setDisplaySleeping(false);
    setPhase('connecting');
    triggerWakePulse();
    // A stale live status may have produced an asleep ticket response. Retry even if the VM ID didn't change.
    const wasLive = compute.status === 'live';
    void pool.wakeForScreen(projectId).then(id => { if (id && wasLive) setReconnectSeq(n => n + 1); });
  };

  const handleSleepDisplay = () => {
    releaseControl();
    setPoweringOff(true);
    window.setTimeout(() => {
      setPoweringOff(false);
      setDisplaySleeping(true);
    }, 220);
  };

  const handleToggleExpand = () => {
    if (!expanded) {
      setLightboxClosing(false);
      setExpanded(true);
      if (frameDims[0] <= 1024 && frameDims[1] <= 768) {
        preExpandResRef.current = [frameDims[0], frameDims[1]];
        setRequestedRes([1440, 900]);
        clientRef.current?.sendCommand({ kind: 'resize', width: 1440, height: 900 });
      }
      return;
    }
    closeExpandedLightbox();
  };

  const handleScreenshot = async () => {
    const canvas = canvasRef.current;
    if (!canvas || !hasPicture) return;
    setShutterActive(true);
    window.setTimeout(() => setShutterActive(false), 140);
    try {
      await copyCanvasPngToClipboard(canvas);
      setScreenshotCopied(true);
      window.setTimeout(() => setScreenshotCopied(false), 1600);
    } catch {
      // Clipboard write may be denied on non-HTTPS; ignore cleanly.
    }
  };

  const handleWakeDisplay = () => {
    retryCountRef.current = 0;
    setDisplaySleeping(false);
    triggerWakePulse();
  };

  const handleReconnect = () => {
    if (compute.status === 'failed') return handleWake();
    retryCountRef.current = 0;
    setReconnectSeq(n => n + 1);
  };

  const handlePressPower = () => {
    if (displaySleeping) handleWakeDisplay();
    else if (phase === 'asleep' || phase === 'failed') handleWake();
    else handleSleepDisplay();
  };

  if (needsActivation || planRequired) {
    return (
      <ScreenActivateView
        activating={activating}
        planRequired={planRequired}
        error={activateErr}
        onActivate={() => void handleActivate()}
        onOpenBilling={openBilling}
        checkingAccess={checkingAccess}
        onCheckAccess={() => void handleCheckAccess()}
      />
    );
  }

  const offGlass = streamOff || displaySleeping || phase === 'asleep' || phase === 'failed';

  return (
    <div
      className={expanded ? 'ade-screen-pane ade-screen-lightbox' : 'ade-screen-pane'}
      data-closing={lightboxClosing ? 'true' : 'false'}
    >
      <ScreenViewportStage
        stageRef={stageRef}
        canvasRef={canvasRef}
        clientRef={clientRef}
        inputRef={inputRef}
        frameDims={frameDims}
        interactive={interactive}
        offGlass={offGlass}
        hasPicture={hasPicture}
        shutterActive={shutterActive}
        wakingGlow={wakingGlow}
        onReleaseControl={releaseControl}
      >
        {poweringOff && <div className="ade-screen-crt-off" aria-hidden="true" />}
        <ScreenOverlayNotices
          phase={phase}
          streamOff={streamOff}
          displaySleeping={displaySleeping}
          interactive={interactive}
          agentWorking={agentWorking}
          operatorName={operatorName}
          statusError={compute.status === 'failed' ? compute.message : statusError}
          activating={activating}
          onTakeControl={takeControl}
          onWakeDisplay={handleWakeDisplay}
          onWakeComputer={handleWake}
          onReconnect={handleReconnect}
          onEnableStream={() => void handleActivate()}
        />
      </ScreenViewportStage>

      <ScreenToolbar
        phase={phase}
        displaySleeping={displaySleeping || streamOff}
        interactive={interactive}
        hasPicture={hasPicture && !offGlass}
        screenshotCopied={screenshotCopied}
        expanded={expanded}
        agentWorking={agentWorking}
        operatorName={operatorName}
        stats={stats}
        frameDims={frameDims}
        requestedRes={requestedRes}
        onToggleControl={() => (interactive ? releaseControl() : takeControl())}
        onScreenshot={() => void handleScreenshot()}
        onToggleExpand={handleToggleExpand}
        onSelectResolution={(w, h) => {
          setRequestedRes([w, h]);
          clientRef.current?.sendCommand({ kind: 'resize', width: w, height: h });
        }}
        onReconnect={handleReconnect}
        onPressPower={handlePressPower}
      />
    </div>
  );
}
