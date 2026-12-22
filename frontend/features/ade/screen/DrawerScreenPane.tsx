'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useAdeRuntime } from '../store/adeRuntime';
import { useOptionalWorkspaceNavigation } from '@/features/workspace/navigation';
import { domButtonBit, mapPointer, type ScreenInputState } from './keys';
import { ScreenActivateView, ScreenOverlayNotices, ScreenToolbar } from './ScreenChrome';
import {
  AdeScreenRuntime,
  deriveScreenGateFlags,
} from './screenRuntime';
import { useAdeI18n } from '../i18n';

const WHEEL_STEP_PX = 24;
const MAX_WHEEL_STEPS = 16;
const COMPACT_TOOLBAR_WIDTH = 380;

function ScreenViewportStage({
  stageRef,
  canvasRef,
  runtime,
  input,
  frameDims,
  interactive,
  offGlass,
  showPicture,
  shutterActive,
  wakingGlow,
  onReleaseControl,
  children,
}: {
  stageRef: React.RefObject<HTMLDivElement>;
  canvasRef: React.RefObject<HTMLCanvasElement>;
  runtime: AdeScreenRuntime;
  input: ScreenInputState;
  frameDims: [number, number];
  interactive: boolean;
  offGlass: boolean;
  showPicture: boolean;
  shutterActive: boolean;
  wakingGlow: boolean;
  onReleaseControl: () => void;
  children: React.ReactNode;
}) {
  const lastMoveAtRef = useRef<number>(0);
  const wheelAccRef = useRef<{ x: number; y: number }>({ x: 0, y: 0 });

  // If the user presses a mouse button inside the remote picture and drags outside
  // before releasing, release the remote button cleanly without edge-clamping (S08).
  useEffect(() => {
    if (!interactive) return;
    const onWindowMouseUp = (e: MouseEvent) => {
      if (input.buttons === 0) return;
      const bit = domButtonBit(e.button);
      if (bit === null || (input.buttons & bit) === 0) return;
      const el = stageRef.current;
      const mapped = el
        ? mapPointer(el.getBoundingClientRect(), e.clientX, e.clientY, frameDims[0], frameDims[1])
        : null;
      input.buttons &= ~bit;
      const pos = mapped ?? input.lastPos;
      if (mapped) input.lastPos = mapped;
      runtime.sendCommand({ kind: 'pointer', mask: input.buttons, x: pos[0], y: pos[1] });
    };
    window.addEventListener('mouseup', onWindowMouseUp);
    return () => window.removeEventListener('mouseup', onWindowMouseUp);
  }, [frameDims, input, interactive, runtime, stageRef]);

  const sendPointer = (clientX: number, clientY: number, maskOverride?: number): boolean => {
    if (!interactive || !stageRef.current) return false;
    const pos = mapPointer(
      stageRef.current.getBoundingClientRect(),
      clientX,
      clientY,
      frameDims[0],
      frameDims[1],
    );
    if (!pos) return false;
    input.lastPos = pos;
    const mask = maskOverride ?? input.buttons;
    runtime.sendCommand({ kind: 'pointer', mask, x: pos[0], y: pos[1] });
    return true;
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!interactive) return;
    const now = performance.now();
    const interval = input.buttons !== 0 ? 8 : 16;
    if (now - lastMoveAtRef.current < interval) return;
    lastMoveAtRef.current = now;
    sendPointer(e.clientX, e.clientY);
  };

  const handleMouseButton = (e: React.MouseEvent, down: boolean) => {
    if (!interactive) return;
    const bit = domButtonBit(e.button);
    if (bit === null) return;
    const el = stageRef.current;
    const mapped = el
      ? mapPointer(el.getBoundingClientRect(), e.clientX, e.clientY, frameDims[0], frameDims[1])
      : null;

    if (down) {
      // Strictly ignore mouse-down outside the actual aspect-fit picture rectangle (S08).
      if (!mapped) return;
      e.preventDefault();
      el?.focus();
      input.buttons |= bit;
      input.lastPos = mapped;
      runtime.sendCommand({ kind: 'pointer', mask: input.buttons, x: mapped[0], y: mapped[1] });
      return;
    }

    if ((input.buttons & bit) === 0) return;
    input.buttons &= ~bit;
    const pos = mapped ?? input.lastPos;
    if (mapped) input.lastPos = mapped;
    runtime.sendCommand({ kind: 'pointer', mask: input.buttons, x: pos[0], y: pos[1] });
  };

  const handleWheel = (e: React.WheelEvent) => {
    if (!interactive || !stageRef.current) return;
    const mapped = mapPointer(
      stageRef.current.getBoundingClientRect(),
      e.clientX,
      e.clientY,
      frameDims[0],
      frameDims[1],
    );
    if (!mapped) return;
    e.preventDefault();
    input.lastPos = mapped;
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
        runtime.sendCommand({ kind: 'pointer', mask: input.buttons | bit, x: mapped[0], y: mapped[1] });
        runtime.sendCommand({ kind: 'pointer', mask: input.buttons, x: mapped[0], y: mapped[1] });
      }
    }
    if (stepsX !== 0) {
      wheelAccRef.current.x -= stepsX * WHEEL_STEP_PX;
      const bit = stepsX < 0 ? 1 << 5 : 1 << 6;
      for (let i = 0; i < Math.abs(stepsX); i += 1) {
        runtime.sendCommand({ kind: 'pointer', mask: input.buttons | bit, x: mapped[0], y: mapped[1] });
        runtime.sendCommand({ kind: 'pointer', mask: input.buttons, x: mapped[0], y: mapped[1] });
      }
    }
  };

  const handleKey = (e: React.KeyboardEvent, down: boolean) => {
    if (!interactive) return;
    if (e.metaKey) return;
    if (down && e.key === 'Escape' && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      e.stopPropagation();
      onReleaseControl();
      return;
    }
    e.preventDefault();
    const cmds = down ? input.keyDown(e) : input.keyUp(e);
    for (const cmd of cmds) runtime.sendCommand(cmd);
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
          style={{ opacity: showPicture && !offGlass ? 1 : 0 }}
        />
        {shutterActive && <div className="ade-screen-shutter" />}
        {wakingGlow && <div className="ade-screen-crt-wake" aria-hidden="true" />}
        {children}
      </div>
    </div>
  );
}

/**
 * Use the tab-scoped shared `AdeScreenRuntime` from context, falling back to a local
 * instance only in isolated unit tests that mock `useAdeRuntime` without `screen`.
 */
function useResolvedScreenRuntime(): AdeScreenRuntime {
  const runtime = useAdeRuntime();
  const poolStateRef = useRef(runtime.poolState);
  poolStateRef.current = runtime.poolState;
  const fallbackRef = useRef<AdeScreenRuntime | null>(null);
  if (!runtime.screen) {
    if (!fallbackRef.current) {
      fallbackRef.current = new AdeScreenRuntime(
        runtime.pool,
        runtime.userId ?? 'test',
        () => poolStateRef.current,
      );
    }
  }
  useEffect(() => {
    const local = fallbackRef.current;
    if (!local) return;
    return () => {
      local.dispose();
      fallbackRef.current = null;
    };
  }, []);
  const screen = runtime.screen ?? fallbackRef.current!;
  // Ensure isolated tests reconcile whenever mocked poolState updates.
  useEffect(() => {
    if (!runtime.screen) screen.reconcileTarget();
  }, [runtime.poolState, runtime.screen, screen]);
  return screen;
}

function useScreenHostEffects(args: {
  projectId: string;
  screen: AdeScreenRuntime;
  screenState: ReturnType<AdeScreenRuntime['getSnapshot']>;
  paneRef: React.RefObject<HTMLDivElement>;
  canvasRef: React.RefObject<HTMLCanvasElement>;
  stageRef: React.RefObject<HTMLDivElement>;
  onMeasureDisplay?: (rect: DOMRect) => void;
}) {
  const { projectId, screen, screenState, paneRef, canvasRef, stageRef, onMeasureDisplay } = args;
  const [compactToolbar, setCompactToolbar] = useState(false);

  useEffect(() => screen.bindHost(projectId), [projectId, screen]);

  useEffect(() => {
    const el = canvasRef.current;
    if (!el || screenState.targetProjectId !== projectId) return;
    return screen.attachCanvas(el);
  }, [canvasRef, projectId, screen, screenState.targetProjectId, screenState.hasLiveFrame, screenState.hasRetainedPicture]);

  useEffect(() => {
    const el = paneRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const update = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setCompactToolbar(w < COMPACT_TOOLBAR_WIDTH);
      if (onMeasureDisplay && stageRef.current) {
        onMeasureDisplay(stageRef.current.getBoundingClientRect());
      }
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    return () => ro.disconnect();
  }, [onMeasureDisplay, paneRef, stageRef]);

  useEffect(() => {
    if (!screenState.expanded) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !screenState.interactive && !e.defaultPrevented) {
        e.preventDefault();
        e.stopPropagation();
        screen.setExpanded(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [screen, screenState.expanded, screenState.interactive]);

  return compactToolbar;
}

function deriveSharedScreenView(
  projectId: string,
  runtime: ReturnType<typeof useAdeRuntime>,
  screenState: ReturnType<AdeScreenRuntime['getSnapshot']>,
) {
  const compute = runtime.poolState.agentCompute?.[projectId] ?? { status: 'cold' as const };
  const sandbox = runtime.poolState.sandbox[projectId] ?? null;
  const gates = deriveScreenGateFlags(
    sandbox,
    Boolean(screenState.planLocked[projectId]),
    Boolean(screenState.entitlementUnavailable[projectId]),
  );
  const spaceAccess = runtime.getSpaceAccess
    ? runtime.getSpaceAccess(projectId)
    : { orgId: null, spaceName: null, isSpaceOwner: true };
  const agentWorking = runtime.getMachineSummary(projectId).running > 0;
  const isBound = screenState.targetProjectId === projectId;
  const phase = isBound ? screenState.phase : 'connecting';
  const hasLiveFrame = isBound && screenState.hasLiveFrame;
  const hasRetainedPicture = isBound && screenState.hasRetainedPicture;
  const displaySleeping = isBound && screenState.displaySleeping;
  const interactive = isBound && screenState.interactive;
  const expanded = isBound && screenState.expanded;
  const offGlass = gates.streamOff || displaySleeping || phase === 'asleep' || phase === 'failed';
  return {
    gates,
    spaceAccess,
    agentWorking,
    operatorName: agentWorking ? 'PuppyOne Agent' : null,
    isBound,
    phase,
    hasLiveFrame,
    hasRetainedPicture,
    displaySleeping,
    interactive,
    expanded,
    offGlass,
    showPicture: hasLiveFrame || (hasRetainedPicture && phase === 'connecting'),
    statusError: compute.status === 'failed' ? compute.message : screenState.statusError,
  };
}

/**
 * Shared rounded, vertically centered ADE Cloud Screen monitor used by both
 * Home's focused monitor stage and the single-computer ContextDrawer (M08–M10 / T02).
 */
export function SharedMachineScreen({
  projectId,
  hostKind = 'drawer',
  onMeasureDisplay,
}: {
  projectId: string;
  hostKind?: 'home' | 'drawer';
  onMeasureDisplay?: (rect: DOMRect) => void;
}) {
  const navigation = useOptionalWorkspaceNavigation();
  const runtime = useAdeRuntime();
  const screen = useResolvedScreenRuntime();
  const screenState = useSyncExternalStore(screen.subscribe, screen.getSnapshot, screen.getSnapshot);

  const paneRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);
  const compactToolbar = useScreenHostEffects({
    projectId,
    screen,
    screenState,
    paneRef,
    canvasRef,
    stageRef,
    onMeasureDisplay,
  });

  const openBilling = useCallback(() => {
    if (navigation) navigation.navigate('/billing');
    else window.location.assign('/billing');
  }, [navigation]);

  const vm = useMemo(
    () => deriveSharedScreenView(projectId, runtime, screenState),
    [projectId, runtime, screenState],
  );

  const handleTakeControl = useCallback(() => {
    if (screen.takeControl()) stageRef.current?.focus();
  }, [screen]);

  if (vm.gates.needsActivation || vm.gates.planRequired || vm.gates.entitlementUnavailable) {
    return (
      <div ref={paneRef} className="ade-screen-pane" data-host={hostKind}>
        <ScreenActivateView
          activating={Boolean(screenState.activating[projectId])}
          planRequired={vm.gates.planRequired}
          entitlementUnavailable={vm.gates.entitlementUnavailable}
          isSpaceOwner={vm.spaceAccess.isSpaceOwner}
          spaceName={vm.spaceAccess.spaceName}
          error={screenState.activateError[projectId] ?? null}
          onActivate={() => void screen.activateScreen(projectId)}
          onOpenBilling={openBilling}
          checkingAccess={Boolean(screenState.checkingAccess[projectId])}
          onCheckAccess={() => void screen.checkAccess(projectId)}
        />
      </div>
    );
  }

  return (
    <div
      ref={paneRef}
      className={vm.expanded ? 'ade-screen-pane ade-screen-lightbox' : 'ade-screen-pane'}
      data-host={hostKind}
      data-project={projectId}
    >
      <div className="ade-screen-monitor-unit">
        <ScreenViewportStage
          stageRef={stageRef}
          canvasRef={canvasRef}
          runtime={screen}
          input={screen.input}
          frameDims={screenState.frameDims}
          interactive={vm.interactive}
          offGlass={vm.offGlass}
          showPicture={vm.showPicture}
          shutterActive={vm.isBound && screenState.shutterActive}
          wakingGlow={vm.isBound && screenState.wakingGlow}
          onReleaseControl={screen.releaseControl}
        >
          {vm.isBound && screenState.poweringOff && <div className="ade-screen-crt-off" aria-hidden="true" />}
          <ScreenOverlayNotices
            phase={vm.phase}
            streamOff={vm.gates.streamOff}
            displaySleeping={vm.displaySleeping}
            interactive={vm.interactive}
            hasLiveFrame={vm.hasLiveFrame}
            hasRetainedPicture={vm.hasRetainedPicture}
            agentWorking={vm.agentWorking}
            operatorName={vm.operatorName}
            statusError={vm.statusError}
            activating={Boolean(screenState.activating[projectId])}
            onTakeControl={handleTakeControl}
            onWakeDisplay={() => screen.wakeDisplay()}
            onWakeComputer={() => void screen.wakeComputer(projectId)}
            onReconnect={() => screen.reconnect()}
            onEnableStream={() => void screen.activateScreen(projectId)}
          />
        </ScreenViewportStage>

        <ScreenToolbar
          phase={vm.phase}
          displaySleeping={vm.displaySleeping || vm.gates.streamOff}
          interactive={vm.interactive}
          hasPicture={vm.hasLiveFrame && !vm.offGlass}
          hasLiveFrame={vm.hasLiveFrame}
          compact={compactToolbar && !vm.expanded}
          screenshotCopied={vm.isBound && screenState.screenshotCopied}
          expanded={vm.expanded}
          agentWorking={vm.agentWorking}
          operatorName={vm.operatorName}
          stats={vm.isBound ? screenState.stats : null}
          frameDims={screenState.frameDims}
          requestedRes={screenState.requestedRes}
          onToggleControl={() => (vm.interactive ? screen.releaseControl() : handleTakeControl())}
          onScreenshot={() => void screen.copyScreenshot()}
          onToggleExpand={() => screen.toggleExpanded()}
          onSelectResolution={(w, h) => screen.setResolution(w, h)}
          onReconnect={() => screen.reconnect()}
          onPressPower={() => screen.pressPower()}
        />
      </div>
    </div>
  );
}

/** Single-computer right drawer wrapper around the shared monitor. */
export function DrawerScreenPane({ projectId }: { projectId: string }) {
  return <SharedMachineScreen projectId={projectId} hostKind="drawer" />;
}
