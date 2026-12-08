'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import UserMenuPanel from '@/components/UserMenuPanel';
import { ActivityStack } from '@/components/ActivityStack';
import { useHasTaskProvider } from '@/contexts/TaskProvider';
import { setWorkspaceViewMode, useWorkspacePreferences } from '@/lib/workspacePreferences';
import { AdeRuntimeProvider, useAdeRuntime } from './store/adeRuntime';
import { CollapsiblePaneFrame } from './motion/motionPrimitives';
import { AgentSidebar } from './sidebar/AgentSidebar';
import { AgentBench } from './bench/AgentBench';
import { ContextDrawer } from './drawer/ContextDrawer';
import { NewCloudMachineModal } from './bench/NewCloudMachineModal';
import type { AdeNotice } from './types';
import './ade.css';
import { useAdeI18n } from './i18n';

function AdeNoticeStack({
  notices,
  onDismiss,
}: {
  notices: readonly AdeNotice[];
  onDismiss: (id: string) => void;
}) {
  const { t } = useAdeI18n();
  if (notices.length === 0) return null;
  return (
    <div className="ade-notice-stack" role="status" aria-live="polite">
      {notices.map(notice => (
        <div key={notice.id} className="ade-notice-toast" data-tone={notice.tone}>
          <span className="ade-notice-text">{notice.message}</span>
          <button
            type="button"
            className="ade-notice-close"
            aria-label={t('shell.dismissNotice')}
            onClick={() => onDismiss(notice.id)}
          >
            <X size={12} strokeWidth={1.9} />
          </button>
        </div>
      ))}
    </div>
  );
}

function handleModShortcut(
  event: KeyboardEvent,
  ctx: ReturnType<typeof useAdeRuntime>,
): boolean {
  const key = event.key.toLowerCase();
  if (!event.shiftKey) {
    if (key === 'k') {
      ctx.requestSidebarSearch();
      return true;
    }
    if (event.key === '\\') {
      ctx.library.setSidebarCollapsed(!ctx.libraryState.sidebarCollapsed);
      return true;
    }
    if (key === 'j') {
      ctx.library.setDrawerOpen(!ctx.libraryState.drawer.open);
      return true;
    }
    if (event.key === ',') {
      ctx.openSettings('account');
      return true;
    }
    return false;
  }
  if (key === 'e') {
    const isFilesOpen = ctx.libraryState.drawer.open && ctx.libraryState.drawer.surface === 'files';
    if (isFilesOpen) ctx.library.setDrawerOpen(false);
    else ctx.library.openDrawerSurface('files');
    return true;
  }
  if (key === 'a') {
    setWorkspaceViewMode('ide');
    return true;
  }
  return false;
}

function handleAltShortcut(
  event: KeyboardEvent,
  ctx: ReturnType<typeof useAdeRuntime>,
): boolean {
  if (!event.shiftKey && event.key.toLowerCase() === 'n') {
    const targetId = ctx.libraryState.active.projectId ?? ctx.activeMachine?.id ?? null;
    if (targetId) ctx.library.createBlankCard(targetId, null);
    return true;
  }
  if (!event.shiftKey || !ctx.activeCard?.focusedSessionId) return false;
  if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
    ctx.library.splitSession(ctx.activeCard.id, ctx.activeCard.focusedSessionId, 'horizontal');
    return true;
  }
  if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
    ctx.library.splitSession(ctx.activeCard.id, ctx.activeCard.focusedSessionId, 'vertical');
    return true;
  }
  return false;
}

function useAdeGlobalShortcuts() {
  const ctx = useAdeRuntime();
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      const mod = event.metaKey || event.ctrlKey;
      let handled = false;
      if (mod && !event.altKey) {
        handled = handleModShortcut(event, ctxRef.current);
      } else if (event.altKey && !mod) {
        handled = handleAltShortcut(event, ctxRef.current);
      }
      if (handled) event.preventDefault();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);
}

function AdeShellInner() {
  const { t } = useAdeI18n();
  const {
    library,
    libraryState,
    activeMachine,
    notices,
    dismissNotice,
    settingsTab,
    closeSettings,
  } = useAdeRuntime();
  const prefs = useWorkspacePreferences();
  const hasTaskProvider = useHasTaskProvider();
  const [draggingEdge, setDraggingEdge] = useState<'left' | 'right' | null>(null);
  const leftWrapRef = useRef<HTMLDivElement>(null);
  const rightWrapRef = useRef<HTMLDivElement>(null);

  useAdeGlobalShortcuts();

  // Apply ADE sub-theme and typography scale attributes on root for live CSS variable switching.
  useEffect(() => {
    const root = document.documentElement;
    root.dataset.adeSubtheme = prefs.adeSubTheme;
    root.dataset.adeScale = prefs.adeUiScale;
    return () => {
      delete root.dataset.adeSubtheme;
      delete root.dataset.adeScale;
    };
  }, [prefs.adeSubTheme, prefs.adeUiScale]);

  /** Silky 60fps direct DOM resize with Escape cancel — persists to store ONLY on mouseup. */
  const startResize = useCallback(
    (side: 'left' | 'right', event: React.MouseEvent) => {
      event.preventDefault();
      setDraggingEdge(side);
      const startX = event.clientX;
      const startWidth =
        side === 'left' ? libraryState.sidebarWidth : libraryState.drawer.width;
      const maxDrawerWidth = Math.max(
        320,
        window.innerWidth - (libraryState.sidebarCollapsed ? 0 : libraryState.sidebarWidth) - 320,
      );
      let latestWidth = startWidth;
      let shouldCollapse = false;
      let rafId = 0;

      const applyVisual = (width: number) => {
        if (side === 'left' && leftWrapRef.current) {
          const pxVal = `${Math.min(520, Math.max(220, Math.round(width)))}px`;
          leftWrapRef.current.style.setProperty('--ade-pane-frame-width', pxVal);
          leftWrapRef.current.style.setProperty('--ade-pane-content-width', pxVal);
        } else if (side === 'right' && rightWrapRef.current) {
          const pxVal = `${Math.min(maxDrawerWidth, Math.max(320, Math.round(width)))}px`;
          rightWrapRef.current.style.setProperty('--ade-pane-frame-width', pxVal);
          rightWrapRef.current.style.setProperty('--ade-pane-content-width', pxVal);
        }
      };

      const finish = (commit: boolean) => {
        if (rafId) window.cancelAnimationFrame(rafId);
        setDraggingEdge(null);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        window.removeEventListener('keydown', onKeyDown);
        if (!commit) {
          applyVisual(startWidth);
          return;
        }
        if (side === 'left') {
          if (shouldCollapse) library.setSidebarCollapsed(true);
          else library.setSidebarWidth(latestWidth);
        } else if (shouldCollapse) {
          library.setDrawerOpen(false);
        } else {
          library.setDrawerWidth(Math.min(maxDrawerWidth, latestWidth));
        }
      };

      const onMove = (moveEvent: MouseEvent) => {
        const delta = moveEvent.clientX - startX;
        latestWidth = side === 'left' ? startWidth + delta : startWidth - delta;
        shouldCollapse = side === 'left' ? latestWidth < 110 : latestWidth < 160;
        if (!rafId) {
          rafId = window.requestAnimationFrame(() => {
            rafId = 0;
            applyVisual(latestWidth);
          });
        }
      };
      const onUp = () => finish(true);
      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === 'Escape') finish(false);
      };

      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      window.addEventListener('keydown', onKeyDown);
    },
    [library, libraryState.drawer.width, libraryState.sidebarCollapsed, libraryState.sidebarWidth],
  );

  const handleGutterKeyDown = (side: 'left' | 'right', event: React.KeyboardEvent) => {
    const step = event.shiftKey ? 40 : 16;
    if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
    event.preventDefault();
    const delta = event.key === 'ArrowRight' ? step : -step;
    if (side === 'left') {
      library.setSidebarWidth(libraryState.sidebarWidth + delta);
    } else {
      library.setDrawerWidth(libraryState.drawer.width - delta);
    }
  };

  return (
    <div
      className="ade-shell"
      data-workspace-view="ade"
      data-resizing={draggingEdge ? 'true' : 'false'}
    >
      <CollapsiblePaneFrame
        side="left"
        open={!libraryState.sidebarCollapsed}
        width={libraryState.sidebarWidth}
        resizing={draggingEdge === 'left'}
        frameRef={leftWrapRef}
        className="ade-pane-wrap"
        resizeHandle={
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t('shell.resizeLeft')}
            aria-valuenow={libraryState.sidebarWidth}
            className="ade-resize-gutter ade-resize-gutter-right"
            data-dragging={draggingEdge === 'left' ? 'true' : 'false'}
            onMouseDown={e => startResize('left', e)}
            onKeyDown={e => handleGutterKeyDown('left', e)}
          />
        }
      >
        <AgentSidebar />
      </CollapsiblePaneFrame>

      <AgentBench />

      <CollapsiblePaneFrame
        side="right"
        open={libraryState.drawer.open && Boolean(activeMachine)}
        width={libraryState.drawer.width}
        resizing={draggingEdge === 'right'}
        frameRef={rightWrapRef}
        className="ade-pane-wrap"
        resizeHandle={
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t('shell.resizeRight')}
            aria-valuenow={libraryState.drawer.width}
            className="ade-resize-gutter ade-resize-gutter-left"
            data-dragging={draggingEdge === 'right' ? 'true' : 'false'}
            onMouseDown={e => startResize('right', e)}
            onKeyDown={e => handleGutterKeyDown('right', e)}
          />
        }
      >
        <ContextDrawer />
      </CollapsiblePaneFrame>

      <NewCloudMachineModal />
      <AdeNoticeStack notices={notices} onDismiss={dismissNotice} />
      {hasTaskProvider && <ActivityStack projectId={activeMachine?.id} />}

      <UserMenuPanel
        isOpen={settingsTab !== null}
        onClose={closeSettings}
        initialTab={settingsTab ?? 'account'}
      />
    </div>
  );
}

export interface AdeWorkspaceShellProps {
  initialProjectId?: string | null;
  initialSessionId?: string | null;
}

export function AdeWorkspaceShell({
  initialProjectId,
  initialSessionId,
}: AdeWorkspaceShellProps) {
  return (
    <AdeRuntimeProvider
      initialProjectId={initialProjectId}
      initialSessionId={initialSessionId}
    >
      <AdeShellInner />
    </AdeRuntimeProvider>
  );
}
