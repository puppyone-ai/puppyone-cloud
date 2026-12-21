'use client';

import type { WorkspaceLocation } from '@/features/workspace/navigation/routes';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { X } from 'lucide-react';
import UserMenuPanel from '@/components/UserMenuPanel';
import { SlackIntegration } from './chatApps/SlackIntegration';
import { ActivityStack } from '@/components/ActivityStack';
import { useHasTaskProvider } from '@/contexts/TaskProvider';
import { useWorkspacePreferences } from '@/lib/workspacePreferences';
import { AdeRuntimeProvider, useAdeRuntime } from './store/adeRuntime';
import type { AdeWorkspaceView } from './store/homeStore';
import { resolveVisibleReadingCardId } from './store/useAdeNavigation';
import { computeSubtreeMinSize } from './store/paneTree';
import { CollapsiblePaneFrame } from './motion/motionPrimitives';
import { SIDEBAR_RAIL_WIDTH, useAdePanes } from './motion/useAdePanes';
import { AgentSidebar } from './sidebar/AgentSidebar';
import { CollapsedSidebarRail } from './sidebar/SidebarChrome';
import { AgentBench } from './bench/AgentBench';
import { ContextDrawer } from './drawer/ContextDrawer';
import { NewCloudMachineModal } from './bench/NewCloudMachineModal';
import {
  HomeNewChatPickerDialog,
  HomeRouteErrorStage,
  HomeWorkbench,
} from './home/HomeWorkbench';
import { HOME_BASE_MIN_CHAT_WIDTH, resolveHomeResponsiveLayout } from './home/homeLayout';
import { useAdeGlobalShortcuts } from './useAdeGlobalShortcuts';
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

function useShellWidth(shellRef: React.RefObject<HTMLDivElement>): number {
  const [width, setWidth] = useState<number>(() =>
    typeof window !== 'undefined' ? window.innerWidth || 1440 : 1440,
  );
  useEffect(() => {
    const update = () => {
      const measured = shellRef.current?.getBoundingClientRect().width;
      const next = measured && measured > 0 ? measured : window.innerWidth || 1440;
      setWidth(prev => (Math.abs(prev - next) >= 1 ? next : prev));
    };
    update();
    window.addEventListener('resize', update);
    if (typeof ResizeObserver === 'undefined' || !shellRef.current) {
      return () => window.removeEventListener('resize', update);
    }
    const ro = new ResizeObserver(update);
    ro.observe(shellRef.current);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', update);
    };
  }, [shellRef]);
  return width;
}

function useSidebarDisclosure(runtime: ReturnType<typeof useAdeRuntime>, panes: ReturnType<typeof useAdePanes>, homeCollapsed: boolean) {
  const { library, libraryState, activeMachine, activeCard, homeState } = runtime;
  const inHome = homeState.view === 'home';
  const compact = inHome ? homeCollapsed : panes.railOnly;
  const [showOverlay, setShowOverlay] = useState(false);
  const overlay = compact && showOverlay && !libraryState.sidebarCollapsed;
  useEffect(() => {
    setShowOverlay(false);
  }, [activeMachine?.id, activeCard?.id, inHome]);
  useEffect(() => {
    if (libraryState.sidebarCollapsed || !compact) setShowOverlay(false);
  }, [libraryState.sidebarCollapsed, compact]);
  const sidebarOpen = overlay || (!compact && panes.sidebar.open);
  const expandSidebar = useCallback(() => {
    library.setSidebarCollapsed(false);
    setShowOverlay(true);
  }, [library]);

  return { sidebarOpen, overlay, expandSidebar };
}

function AdeShellInner() {
  const { t } = useAdeI18n();
  const runtime = useAdeRuntime();
  const {
    library,
    libraryState,
    homeState,
    activeMachine,
    activeCard,
    machines,
    notices,
    dismissNotice,
    settingsTab,
    closeSettings,
  } = runtime;
  const prefs = useWorkspacePreferences();
  const hasTaskProvider = useHasTaskProvider();
  const shellRef = useRef<HTMLDivElement>(null);
  const gridColsRef = useRef(1);
  const shellWidth = useShellWidth(shellRef);

  const inHome = homeState.view === 'home';
  const hasRouteError = !inHome && Boolean(homeState.routeError);
  const chatMinWidth = useMemo(
    () =>
      Math.max(
        HOME_BASE_MIN_CHAT_WIDTH,
        activeCard ? computeSubtreeMinSize(activeCard.layout, 280, 260).width : HOME_BASE_MIN_CHAT_WIDTH,
      ),
    [activeCard],
  );

  const homeResponsive = useMemo(
    () =>
      resolveHomeResponsiveLayout({
        viewportWidth: shellWidth,
        sidebarCollapsed: libraryState.sidebarCollapsed,
        sidebarWidth: libraryState.sidebarWidth,
        sidebarRailWidth: SIDEBAR_RAIL_WIDTH,
        showingChat: inHome && Boolean(homeState.chat),
        chatMinWidth,
        splitRatio: homeState.splitRatio,
      }),
    [
      chatMinWidth,
      homeState.chat,
      homeState.splitRatio,
      inHome,
      libraryState.sidebarCollapsed,
      libraryState.sidebarWidth,
      shellWidth,
    ],
  );

  // Sync the card currently visible and read by the user so background completions mark hidden cards unread (M03 / C03).
  useEffect(() => {
    const readingId = resolveVisibleReadingCardId(
      homeState,
      activeCard,
      inHome && homeResponsive.mode === 'single',
    );
    library.setReadingCard(readingId);
  }, [activeCard, homeResponsive.mode, homeState, inHome, library]);

  const panes = useAdePanes(library, libraryState, !inHome && !hasRouteError && Boolean(activeMachine));
  const { sidebarOpen, overlay, expandSidebar } =
    useSidebarDisclosure(runtime, panes, homeResponsive.effectiveSidebarCollapsed);
  const sidebarContent = useMemo(() => <AgentSidebar />, []);
  const sidebarRail = useMemo(() => <CollapsedSidebarRail onExpand={expandSidebar} />, [expandSidebar]);
  const bench = useMemo(() => <AgentBench />, []);
  const drawerContent = useMemo(() => <ContextDrawer />, []);

  const handleColsChange = useCallback((cols: number) => {
    gridColsRef.current = cols;
  }, []);

  useAdeGlobalShortcuts(runtime, gridColsRef);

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

  let mainWorkspace: React.ReactNode;
  if (inHome) {
    mainWorkspace = (
      <HomeWorkbench
        responsive={homeResponsive}
        chatMinWidth={chatMinWidth}
        onColsChange={handleColsChange}
      />
    );
  } else if (hasRouteError) {
    mainWorkspace = <HomeRouteErrorStage />;
  } else {
    mainWorkspace = (
      <>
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
      </>
    );
  }

  return (
    <div
      ref={shellRef}
      className="ade-shell"
      data-workspace-view="ade"
      data-ade-view={homeState.view}
      data-sidebar-overlay={overlay || undefined}
      data-resizing={panes.sidebar.dragging || panes.drawer.dragging ? 'true' : 'false'}
    >
      <CollapsiblePaneFrame
        side="left"
        open={sidebarOpen}
        width={panes.sidebar.width}
        resizing={panes.sidebar.tracking || (inHome && homeResponsive.effectiveSidebarCollapsed !== libraryState.sidebarCollapsed)}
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

      {mainWorkspace}

      <NewCloudMachineModal />
      <HomeNewChatPickerDialog />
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
  initialView?: AdeWorkspaceView;
  initialProjectId?: string | null;
  initialLocation?: WorkspaceLocation | null;
  initialSessionId?: string | null;
}

export function AdeWorkspaceShell({
  initialView,
  initialProjectId,
  initialLocation,
  initialSessionId,
}: AdeWorkspaceShellProps) {
  return (
    <AdeRuntimeProvider
      initialView={initialView}
      initialProjectId={initialProjectId}
      initialLocation={initialLocation}
      initialSessionId={initialSessionId}
    >
      <AdeShellInner />
    </AdeRuntimeProvider>
  );
}
