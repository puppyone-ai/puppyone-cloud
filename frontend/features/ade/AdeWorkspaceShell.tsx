'use client';

import React, { useEffect, useMemo, useRef } from 'react';
import { X } from 'lucide-react';
import UserMenuPanel from '@/components/UserMenuPanel';
import { SlackIntegration } from './chatApps/SlackIntegration';
import { ActivityStack } from '@/components/ActivityStack';
import { useHasTaskProvider } from '@/contexts/TaskProvider';
import { setWorkspaceViewMode, useWorkspacePreferences } from '@/lib/workspacePreferences';
import { AdeRuntimeProvider, useAdeRuntime } from './store/adeRuntime';
import { CollapsiblePaneFrame } from './motion/motionPrimitives';
import { SIDEBAR_RAIL_WIDTH, useAdePanes } from './motion/useAdePanes';
import { AgentSidebar } from './sidebar/AgentSidebar';
import { CollapsedSidebarRail } from './sidebar/SidebarChrome';
import { AgentBench } from './bench/AgentBench';
import { ContextDrawer } from './drawer/ContextDrawer';
import { NewCloudMachineModal } from './bench/NewCloudMachineModal';
import type { AdeNotice } from './types';
import './ade.css';
import { useAdeI18n } from './i18n';
import { isComposingKey } from './keys';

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
    const targetId = ctx.activeMachine?.id;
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
      if (event.defaultPrevented || event.repeat || isComposingKey(event)) return;
      if (event.target instanceof Element && event.target.closest(
        'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="application"],.xterm,.cm-editor,.ade-screen-viewport',
      )) return;
      // Portalled menus and modals may not have taken keyboard focus yet.
      if (document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"],dialog[open]')) return;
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
    machines,
    notices,
    dismissNotice,
    settingsTab,
    closeSettings,
  } = useAdeRuntime();
  const prefs = useWorkspacePreferences();
  const hasTaskProvider = useHasTaskProvider();
  const panes = useAdePanes(library, libraryState, Boolean(activeMachine));
  // The panes re-render every pointer frame of a drag; their contents read the runtime themselves.
  const sidebarContent = useMemo(() => <AgentSidebar />, []);
  const sidebarRail = useMemo(() => <CollapsedSidebarRail />, []);
  const bench = useMemo(() => <AgentBench />, []);
  const drawerContent = useMemo(() => <ContextDrawer />, []);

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
      data-resizing={panes.sidebar.dragging || panes.drawer.dragging ? 'true' : 'false'}
    >
      <CollapsiblePaneFrame
        side="left"
        open={panes.sidebar.open}
        width={panes.sidebar.width}
        resizing={panes.sidebar.tracking}
        keepResizeHandle={panes.sidebar.dragging}
        collapsedContent={sidebarRail}
        collapsedWidth={SIDEBAR_RAIL_WIDTH}
        className="ade-pane-wrap"
        resizeHandle={
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t('shell.resizeLeft')}
            aria-valuenow={libraryState.sidebarWidth}
            className="ade-resize-gutter ade-resize-gutter-right"
            data-dragging={panes.sidebar.dragging ? 'true' : 'false'}
            onPointerDown={panes.sidebar.onPointerDown}
            onKeyDown={e => handleGutterKeyDown('left', e)}
          />
        }
      >
        {sidebarContent}
      </CollapsiblePaneFrame>

      {bench}

      <CollapsiblePaneFrame
        side="right"
        open={panes.drawer.open}
        width={panes.drawer.width}
        resizing={panes.drawer.tracking}
        keepResizeHandle={panes.drawer.dragging}
        className="ade-pane-wrap"
        resizeHandle={
          <div
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={t('shell.resizeRight')}
            aria-valuenow={libraryState.drawer.width}
            className="ade-resize-gutter ade-resize-gutter-left"
            data-dragging={panes.drawer.dragging ? 'true' : 'false'}
            onPointerDown={panes.drawer.onPointerDown}
            onKeyDown={e => handleGutterKeyDown('right', e)}
          />
        }
      >
        {drawerContent}
      </CollapsiblePaneFrame>

      <NewCloudMachineModal />
      <AdeNoticeStack notices={notices} onDismiss={dismissNotice} />
      {hasTaskProvider && <ActivityStack projectId={activeMachine?.id} />}

      <UserMenuPanel
        isOpen={settingsTab !== null}
        onClose={closeSettings}
        initialTab={settingsTab ?? 'account'}
        chatIntegration={<SlackIntegration machines={machines} current={activeMachine?.id} />}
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
