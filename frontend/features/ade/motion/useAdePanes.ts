'use client';

/**
 * The ADE side panes on Desktop's pane gesture (`useCollapsiblePaneResize`,
 * as Desktop's `ProjectShell` uses it): React owns the live width, a drag past
 * the collapse boundary previews the collapse, and release commits once to the
 * library. Nothing writes pane widths to the DOM directly, so Show always
 * reopens a pane at its stored width.
 */
import { useSyncExternalStore } from 'react';
import {
  useCollapsiblePaneResize,
  type CollapsiblePaneGestureCommit,
  type CollapsiblePaneResizeState,
} from '@puppyone/shared-ui';
import type { AdeLibraryStore } from '../store/libraryStore';
import type { AdeLibraryState } from '../store/libraryPersistence';

export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 520;
export const DRAWER_MIN_WIDTH = 320;
/** The collapsed web sidebar: a 60px rail of computer tiles plus its 1px edge. */
export const SIDEBAR_RAIL_WIDTH = 61;
/** The bench keeps at least this much room beside an open drawer. */
const BENCH_MIN_WIDTH = 320;
/** On `<body>` while a pane drag runs: the resize cursor follows the pointer anywhere. */
export const PANE_RESIZE_BODY_CLASS = 'ade-pane-resizing';
const FALLBACK_VIEWPORT_WIDTH = 1440;

export type AdePane = Readonly<{
  /** The pane's open state as drawn, including a collapse the drag is previewing. */
  open: boolean;
  /** Content width; a collapsed pane keeps its stored width so it reopens unchanged. */
  width: number;
  dragging: boolean;
  /** True while the pointer drives the width directly (no width transition). */
  tracking: boolean;
  onPointerDown: CollapsiblePaneResizeState['onPointerDown'];
}>;

function subscribeViewport(onChange: () => void) {
  window.addEventListener('resize', onChange);
  return () => window.removeEventListener('resize', onChange);
}

function useViewportWidth() {
  return useSyncExternalStore(
    subscribeViewport,
    () => window.innerWidth,
    () => FALLBACK_VIEWPORT_WIDTH,
  );
}

export function drawerMaxWidth(viewportWidth: number, sidebarWidth: number) {
  return Math.max(DRAWER_MIN_WIDTH, viewportWidth - sidebarWidth - BENCH_MIN_WIDTH);
}

/** Desktop's commit mapping: a collapse also stores the width Show will reopen at. */
function applyCommit(
  commit: CollapsiblePaneGestureCommit,
  setWidth: (width: number) => void,
  setOpen: (open: boolean) => void,
) {
  if (commit.type === 'collapse') {
    setWidth(commit.restoreWidth);
    setOpen(false);
    return;
  }
  if (commit.type === 'expand') {
    if (commit.width !== undefined) setWidth(commit.width);
    setOpen(true);
    return;
  }
  setWidth(commit.width);
}

function toPane(resize: CollapsiblePaneResizeState, storedWidth: number): AdePane {
  return {
    open: !resize.collapsed,
    width: resize.collapsed ? storedWidth : resize.width,
    dragging: resize.dragging,
    tracking: resize.dragging && resize.phase === 'resizing',
    onPointerDown: resize.onPointerDown,
  };
}

export function useAdePanes(
  library: AdeLibraryStore,
  state: AdeLibraryState,
  hasComputer: boolean,
): Readonly<{ sidebar: AdePane; drawer: AdePane; railOnly: boolean }> {
  const viewportWidth = useViewportWidth();
  const drawerOpen = state.drawer.open && hasComputer;
  const railOnly = hasComputer && viewportWidth < state.sidebarWidth + BENCH_MIN_WIDTH +
    (drawerOpen ? DRAWER_MIN_WIDTH : 0);
  const sidebar = useCollapsiblePaneResize({
    bodyClassName: PANE_RESIZE_BODY_CLASS,
    collapsed: railOnly || state.sidebarCollapsed,
    collapseThreshold: SIDEBAR_MIN_WIDTH / 2,
    collapsible: true,
    direction: 'ltr',
    maxWidth: SIDEBAR_MAX_WIDTH,
    minWidth: SIDEBAR_MIN_WIDTH,
    side: 'inline-start',
    width: state.sidebarWidth,
    onCommit: commit =>
      applyCommit(
        commit,
        width => library.setSidebarWidth(width),
        open => library.setSidebarCollapsed(!open),
      ),
  });
  const drawer = useCollapsiblePaneResize({
    bodyClassName: PANE_RESIZE_BODY_CLASS,
    collapsed: !drawerOpen,
    collapseThreshold: DRAWER_MIN_WIDTH / 2,
    collapsible: true,
    direction: 'ltr',
    enabled: hasComputer,
    maxWidth: drawerMaxWidth(viewportWidth, sidebar.collapsed ? SIDEBAR_RAIL_WIDTH : sidebar.width),
    minWidth: DRAWER_MIN_WIDTH,
    side: 'inline-end',
    width: state.drawer.width,
    onCommit: commit =>
      applyCommit(
        commit,
        width => library.setDrawerWidth(width),
        open => library.setDrawerOpen(open),
      ),
  });
  return {
    railOnly,
    sidebar: toPane(sidebar, state.sidebarWidth),
    drawer: toPane(drawer, state.drawer.width),
  };
}
