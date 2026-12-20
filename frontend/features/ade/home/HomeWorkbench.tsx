'use client';

import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { MessageSquare, Monitor, X } from 'lucide-react';
import { useAdeRuntime } from '../store/adeRuntime';
import { useAdeI18n } from '../i18n';
import { isComposingKey } from '../keys';
import { AgentBench } from '../bench/AgentBench';
import { ComputerMark } from '../computer/ComputerMark';
import {
  HOME_BASE_MIN_CHAT_WIDTH,
  HOME_BASE_MIN_COMPUTERS_WIDTH,
  HOME_FLIGHT_MS,
  clampHomeSplitRatio,
  type HomeResponsiveLayout,
} from './homeLayout';
import { HomeGridView } from './HomeGridView';
import { HomeFocusView } from './HomeFocusView';
import { HomeDetailPane } from './HomeDetailPane';

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || !window.matchMedia) return true;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/**
 * Compute and play a pure FLIP transition on the visible screen glass when moving
 * between Home's grid, top strip, and focused stage (M07 / V07–V09).
 * Retains only measured rectangles — never mounts a second monitor or decoder.
 */
function useHomeFlipMotion(
  transitionKey: string,
  glassRefs: React.MutableRefObject<Map<string, HTMLElement>>,
  pendingFromRef: React.MutableRefObject<Map<string, DOMRect> | null>,
) {
  useLayoutEffect(() => {
    const fromRects = pendingFromRef.current;
    pendingFromRef.current = null;
    if (!fromRects || fromRects.size === 0 || prefersReducedMotion()) return;

    const animated: HTMLElement[] = [];
    for (const [id, el] of glassRefs.current.entries()) {
      const prev = fromRects.get(id);
      if (!prev || prev.width <= 0 || prev.height <= 0) continue;
      const target = el.querySelector<HTMLElement>('.ade-screen-bezel') ?? (el.querySelector('.ade-screen-activate') ? null : el);
      if (!target) continue;
      const next = target.getBoundingClientRect();
      if (next.width <= 0 || next.height <= 0) continue;
      const dx = prev.left - next.left;
      const dy = prev.top - next.top;
      const sx = prev.width / next.width;
      const sy = prev.height / next.height;
      if (Math.abs(dx) < 1 && Math.abs(dy) < 1 && Math.abs(sx - 1) < 0.01 && Math.abs(sy - 1) < 0.01) {
        continue;
      }
      target.style.transition = 'none';
      target.style.transformOrigin = 'top left';
      target.style.transform = `translate3d(${dx}px, ${dy}px, 0) scale(${sx}, ${sy})`;
      animated.push(target);
    }

    if (animated.length === 0) return;
    // Commit starting transform before animating to identity.
    void document.body.offsetHeight;
    let rafId = window.requestAnimationFrame(() => {
      rafId = 0;
      for (const el of animated) {
        el.style.transition = `transform ${HOME_FLIGHT_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`;
        el.style.transform = 'translate3d(0, 0, 0) scale(1, 1)';
      }
    });
    const timer = window.setTimeout(() => {
      for (const el of animated) {
        el.style.transition = '';
        el.style.transform = '';
        el.style.transformOrigin = '';
      }
    }, HOME_FLIGHT_MS + 32);

    return () => {
      if (rafId) window.cancelAnimationFrame(rafId);
      window.clearTimeout(timer);
      for (const el of animated) {
        el.style.transition = '';
        el.style.transform = '';
        el.style.transformOrigin = '';
      }
    };
  }, [glassRefs, pendingFromRef, transitionKey]);
}

function HomeSplitSash({
  workspaceRef,
  chatMinWidth,
}: {
  workspaceRef: React.RefObject<HTMLDivElement>;
  chatMinWidth: number;
}) {
  const { t } = useAdeI18n();
  const { home, homeState } = useAdeRuntime();
  const [dragging, setDragging] = useState(false);
  const cancelRef = useRef<(() => void) | null>(null);

  useEffect(() => () => { cancelRef.current?.(); }, []);

  const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.preventDefault();
    cancelRef.current?.();
    const container = workspaceRef.current;
    if (!container) return;
    const rect = container.getBoundingClientRect();
    const totalW = Math.max(1, rect.width);
    const initialRatio = homeState.splitRatio;
    const minChat = Math.min(chatMinWidth, totalW * 0.5);
    const minRight = Math.min(HOME_BASE_MIN_COMPUTERS_WIDTH, totalW * 0.5);
    setDragging(true);

    const finish = (commit: boolean) => {
      setDragging(false);
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', onCancel);
      cancelRef.current = null;
      if (!commit) home.setSplitRatio(initialRatio);
    };

    const onMove = (moveEvent: PointerEvent) => {
      const chatW = Math.max(minChat, Math.min(totalW - minRight, moveEvent.clientX - rect.left));
      const rightShare = clampHomeSplitRatio((totalW - chatW) / totalW);
      home.setSplitRatio(rightShare);
    };
    const onUp = () => finish(true);
    const onCancel = () => finish(false);
    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key === 'Escape' && !isComposingKey(keyEvent)) {
        keyEvent.preventDefault();
        keyEvent.stopPropagation();
        onCancel();
      }
    };
    cancelRef.current = onCancel;
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', onCancel);
  };

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const step = event.shiftKey ? 40 : 16;
    const delta = event.key === 'ArrowRight' ? step : -step;
    const totalW = workspaceRef.current?.getBoundingClientRect().width || 1000;
    home.stepSplit(delta, totalW);
  };

  return (
    <div
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t('home.resizeSplit')}
      aria-valuenow={Math.round((homeState.splitRatio ?? 0.5) * 100)}
      aria-valuemin={24}
      aria-valuemax={72}
      className="ade-home-split-sash"
      data-dragging={dragging ? 'true' : 'false'}
      onPointerDown={handlePointerDown}
      onKeyDown={handleKeyDown}
    />
  );
}

export function HomeNewChatPickerDialog() {
  const { t } = useAdeI18n();
  const {
    dark,
    machines,
    getIdentity,
    getMachineSummary,
    newChatPickerOpen,
    setNewChatPickerOpen,
    openNewChat,
  } = useAdeRuntime();

  useEffect(() => {
    if (!newChatPickerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isComposingKey(e)) {
        e.preventDefault();
        e.stopPropagation();
        setNewChatPickerOpen(false);
      }
    };
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, [newChatPickerOpen, setNewChatPickerOpen]);

  if (!newChatPickerOpen) return null;

  return (
    <div
      className="ade-modal-backdrop"
      onClick={e => {
        if (e.target === e.currentTarget) setNewChatPickerOpen(false);
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('home.pickComputer')}
        className="ade-home-picker-dialog"
      >
        <div className="ade-home-picker-header">
          <h2 className="ade-home-picker-title">{t('home.pickComputer')}</h2>
          <button
            type="button"
            className="ade-home-icon-btn"
            aria-label={t('close')}
            onClick={() => setNewChatPickerOpen(false)}
          >
            <X size={14} strokeWidth={1.85} />
          </button>
        </div>
        <div className="ade-home-picker-list">
          {machines.map(machine => {
            const identity = getIdentity(machine.id);
            const summary = getMachineSummary(machine.id);
            return (
              <button
                key={machine.id}
                type="button"
                className="ade-home-picker-item"
                onClick={() => {
                  setNewChatPickerOpen(false);
                  openNewChat(machine.id);
                }}
              >
                <ComputerMark
                  shape={identity.shape}
                  color={identity.color}
                  size={18}
                  dark={dark}
                  busy={summary.running > 0}
                />
                <span className="ade-home-picker-name">{identity.name || machine.name}</span>
                {machine.spaceLabel && <span className="ade-space-label">{machine.spaceLabel}</span>}
              </button>
            );
          })}
        </div>
      </div>
    </div>
  );
}

export function HomeRouteErrorStage() {
  const { t } = useAdeI18n();
  const { homeState, goHome, retryRouteSession } = useAdeRuntime();
  const err = homeState.routeError;
  if (!err) return null;

  const isSession = err.kind === 'session_unavailable';
  return (
    <main className="ade-bench-main ade-route-error-stage" data-route-error={err.kind}>
      <div className="ade-home-center-state">
        <h1 className="ade-home-empty-title">
          {isSession ? t('home.sessionUnavailable') : t('home.projectUnavailable')}
        </h1>
        <p className="ade-home-empty-detail">
          {isSession ? t('home.sessionUnavailableDetail') : t('home.projectUnavailableDetail')}
        </p>
        <div className="ade-route-error-actions">
          {isSession && (
            <button type="button" className="ade-btn ade-btn-secondary" onClick={retryRouteSession}>
              {t('retry')}
            </button>
          )}
          <button type="button" className="ade-btn ade-btn-primary" onClick={goHome}>
            {t('home.returnHome')}
          </button>
        </div>
      </div>
    </main>
  );
}

function HomeComputersSurface({
  inEndPane,
  onFocusScreen,
  onBackToGrid,
  onStepComputer,
  onRegisterGlass,
  onColsChange,
}: {
  inEndPane: boolean;
  onFocusScreen: (projectId: string) => void;
  onBackToGrid: () => void;
  onStepComputer: (delta: number) => void;
  onRegisterGlass: (projectId: string, el: HTMLElement | null) => void;
  onColsChange: (cols: number) => void;
}) {
  const { home, homeState } = useAdeRuntime();
  if (homeState.detail) {
    return <HomeDetailPane detail={homeState.detail} onClose={() => home.closeDetail()} />;
  }
  if (homeState.focusedProjectId) {
    return (
      <HomeFocusView
        projectId={homeState.focusedProjectId}
        inEndPane={inEndPane}
        onBackToGrid={onBackToGrid}
        onSelectComputer={onFocusScreen}
        onStepComputer={onStepComputer}
        onRegisterGlass={onRegisterGlass}
      />
    );
  }
  return (
    <HomeGridView
      inEndPane={inEndPane}
      onFocusScreen={onFocusScreen}
      onRegisterGlass={onRegisterGlass}
      onColsChange={onColsChange}
    />
  );
}

export function HomeWorkbench({
  responsive,
  chatMinWidth,
  onColsChange,
}: {
  responsive: HomeResponsiveLayout;
  chatMinWidth: number;
  onColsChange: (cols: number) => void;
}) {
  const { t } = useAdeI18n();
  const { home, homeState, screen, machines } = useAdeRuntime();
  const workspaceRef = useRef<HTMLDivElement>(null);
  const glassRefs = useRef<Map<string, HTMLElement>>(new Map());
  const pendingFromRef = useRef<Map<string, DOMRect> | null>(null);

  const registerGlass = useCallback((projectId: string, el: HTMLElement | null) => {
    if (el) glassRefs.current.set(projectId, el);
    else glassRefs.current.delete(projectId);
  }, []);

  const snapshotRects = useCallback(() => {
    const rects = new Map<string, DOMRect>();
    for (const [id, el] of glassRefs.current.entries()) {
      const target = el.querySelector<HTMLElement>('.ade-screen-bezel') ?? el;
      rects.set(id, target.getBoundingClientRect());
    }
    pendingFromRef.current = rects;
  }, []);

  const handleFocusScreen = useCallback(
    (projectId: string) => {
      snapshotRects();
      home.focusScreen(projectId);
    },
    [home, snapshotRects],
  );

  const handleBackToGrid = useCallback(() => {
    snapshotRects();
    screen.onReturnToGrid();
    home.backToGrid();
  }, [home, screen, snapshotRects]);

  const handleStepComputer = useCallback(
    (delta: number) => {
      const eligible = machines.map(m => m.id);
      if (eligible.length <= 1) return;
      snapshotRects();
      home.stepFocus(delta, eligible);
    },
    [home, machines, snapshotRects],
  );

  const transitionKey = `${homeState.focusedProjectId ?? 'grid'}:${homeState.detail?.kind ?? 'none'}`;
  useHomeFlipMotion(transitionKey, glassRefs, pendingFromRef);

  const showingChat = Boolean(homeState.chat);
  const singleMode = showingChat && responsive.mode === 'single';
  const dualMode = showingChat && responsive.mode === 'dual';
  const showChatPane = showingChat && (!singleMode || homeState.narrowPane === 'chat');
  const showComputersPane = !singleMode || homeState.narrowPane === 'computers';

  const chatStyle: React.CSSProperties = dualMode
    ? { width: responsive.chatWidth, minWidth: Math.min(HOME_BASE_MIN_CHAT_WIDTH, responsive.chatWidth), flex: '0 0 auto' }
    : { flex: 1, minWidth: 0 };
  const computersStyle: React.CSSProperties = dualMode
    ? { width: responsive.computersWidth, minWidth: Math.min(HOME_BASE_MIN_COMPUTERS_WIDTH, responsive.computersWidth), flex: '1 1 0%' }
    : { flex: 1, minWidth: 0 };

  return (
    <div
      ref={workspaceRef}
      className="ade-home-workbench"
      data-mode={responsive.mode}
      data-showing-chat={showingChat ? 'true' : 'false'}
    >
      {singleMode && (
        <div className="ade-home-narrow-bar" role="tablist" aria-label={t('home.title')}>
          <button
            type="button"
            role="tab"
            aria-selected={homeState.narrowPane === 'chat'}
            className="ade-home-narrow-tab"
            data-active={homeState.narrowPane === 'chat' ? 'true' : 'false'}
            onClick={() => home.setNarrowPane('chat')}
          >
            <MessageSquare size={13} strokeWidth={1.8} />
            <span>{t('home.narrowChat')}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={homeState.narrowPane === 'computers'}
            className="ade-home-narrow-tab"
            data-active={homeState.narrowPane === 'computers' ? 'true' : 'false'}
            onClick={() => home.setNarrowPane('computers')}
          >
            <Monitor size={13} strokeWidth={1.8} />
            <span>{t('home.narrowComputers')}</span>
          </button>
        </div>
      )}

      <div className="ade-home-split-body">
        {showChatPane && (
          <div className="ade-home-chat-pane" style={chatStyle}>
            <AgentBench />
          </div>
        )}

        {dualMode && <HomeSplitSash workspaceRef={workspaceRef} chatMinWidth={chatMinWidth} />}

        {showComputersPane && (
          <div className="ade-home-computers-pane" style={computersStyle}>
            <HomeComputersSurface
              inEndPane={showingChat && !singleMode}
              onFocusScreen={handleFocusScreen}
              onBackToGrid={handleBackToGrid}
              onStepComputer={handleStepComputer}
              onRegisterGlass={registerGlass}
              onColsChange={onColsChange}
            />
          </div>
        )}
      </div>
    </div>
  );
}
