'use client';

import { useEffect, useRef } from 'react';
import { useSelectWorkspaceView } from '@/lib/workspacePreferences';
import type { useAdeRuntime } from './store/adeRuntime';
import { isComposingKey } from './keys';

type Runtime = ReturnType<typeof useAdeRuntime>;

const INTERACTIVE_INPUT_SELECTOR =
  'input,textarea,select,[contenteditable]:not([contenteditable="false"]),[role="textbox"],[role="application"],.xterm,.cm-editor,.ade-screen-viewport';

function hasOpenModalOrMenu(): boolean {
  return Boolean(
    document.querySelector('[role="dialog"],[role="alertdialog"],[role="menu"],dialog[open]'),
  );
}

function handleModShortcut(event: KeyboardEvent, ctx: Runtime, selectView: ReturnType<typeof useSelectWorkspaceView>): boolean {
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
      // Do not open hidden single-computer drawer while in Home (K04).
      if (ctx.homeState.view === 'home') return true;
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
    if (ctx.homeState.view === 'home') {
      if (ctx.homeState.detail?.kind === 'files') {
        ctx.home.closeDetail();
      } else if (ctx.homeState.chat) {
        ctx.openChatResource({
          kind: 'files',
          projectId: ctx.homeState.chat.projectId,
          cardId: ctx.homeState.chat.cardId,
        });
      }
      return true;
    }
    const isFilesOpen = ctx.libraryState.drawer.open && ctx.libraryState.drawer.surface === 'files';
    if (isFilesOpen) ctx.library.setDrawerOpen(false);
    else ctx.library.openDrawerSurface('files');
    return true;
  }
  if (key === 'a') {
    selectView('ide');
    return true;
  }
  return false;
}

function handleAltShortcut(event: KeyboardEvent, ctx: Runtime): boolean {
  const key = event.key.toLowerCase();
  if (!event.shiftKey && (key === 'n' || event.code === 'KeyN')) {
    ctx.openNewChat();
    return true;
  }
  if (!event.shiftKey && key === 's') {
    const eligible = ctx.machines.map(m => m.id);
    if (eligible.length === 0) return false;
    if (ctx.homeState.view !== 'home') {
      ctx.goHome();
    }
    if (ctx.homeState.detail) ctx.home.closeDetail();
    if (ctx.homeState.focusedProjectId) {
      ctx.screen.onReturnToGrid();
      ctx.home.backToGrid();
    }
    ctx.home.setCycling(true);
    ctx.home.moveCursor('cycle', eligible, 1);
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

/**
 * Single-layer Escape unwind in Home (K01):
 * remote control -> fullscreen -> temporary resource -> grid -> collapse chat -> stay in grid.
 */
function unwindHomeEscape(ctx: Runtime): boolean {
  if (ctx.screenState.interactive) {
    ctx.screen.releaseControl();
    return true;
  }
  if (ctx.screenState.expanded) {
    ctx.screen.setExpanded(false);
    return true;
  }
  if (ctx.homeState.detail) {
    ctx.home.closeDetail();
    return true;
  }
  if (ctx.homeState.focusedProjectId) {
    ctx.screen.onReturnToGrid();
    ctx.home.backToGrid();
    return true;
  }
  if (ctx.homeState.chat) {
    ctx.home.closeChat();
    return true;
  }
  return false;
}

function handleHomeUnmodifiedKey(event: KeyboardEvent, ctx: Runtime, gridCols: number): boolean {
  if (ctx.homeState.view !== 'home') return false;
  if (ctx.screenState.interactive) return false;

  if (event.key === 'Escape') {
    return unwindHomeEscape(ctx);
  }
  if (ctx.homeState.detail) return false;

  const eligible = ctx.machines.map(m => m.id);
  if (ctx.homeState.focusedProjectId) {
    if (event.key === 'ArrowLeft') {
      ctx.home.stepFocus(-1, eligible);
      return true;
    }
    if (event.key === 'ArrowRight') {
      ctx.home.stepFocus(1, eligible);
      return true;
    }
    return false;
  }

  // Grid navigation: cursor only on arrows; Enter / 1..9 focuses screen (K02).
  if (event.key === 'ArrowLeft') {
    ctx.home.moveCursor('left', eligible, gridCols);
    return true;
  }
  if (event.key === 'ArrowRight') {
    ctx.home.moveCursor('right', eligible, gridCols);
    return true;
  }
  if (event.key === 'ArrowUp') {
    ctx.home.moveCursor('up', eligible, gridCols);
    return true;
  }
  if (event.key === 'ArrowDown') {
    ctx.home.moveCursor('down', eligible, gridCols);
    return true;
  }
  if (event.key === 'Enter' && ctx.homeState.cursorProjectId) {
    const target = ctx.homeState.cursorProjectId;
    if (eligible.includes(target)) {
      ctx.home.focusScreen(target);
      return true;
    }
    return false;
  }
  if (/^[1-9]$/.test(event.key)) {
    const target = eligible[Number(event.key) - 1];
    if (target) {
      ctx.home.focusScreen(target);
      return true;
    }
  }
  return false;
}

export function useAdeGlobalShortcuts(ctx: Runtime, gridColsRef: React.MutableRefObject<number>) {
  const selectView = useSelectWorkspaceView();
  const ctxRef = useRef(ctx);
  ctxRef.current = ctx;

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.repeat || isComposingKey(event)) return;
      if (event.target instanceof Element && event.target.closest(INTERACTIVE_INPUT_SELECTOR)) return;
      if (hasOpenModalOrMenu()) return;

      const cur = ctxRef.current;
      const mod = event.metaKey || event.ctrlKey;
      let handled = false;
      if (mod && !event.altKey) {
        handled = handleModShortcut(event, cur, selectView);
      } else if (event.altKey && !mod) {
        handled = handleAltShortcut(event, cur);
      } else if (!mod && !event.altKey && !event.shiftKey) {
        handled = handleHomeUnmodifiedKey(event, cur, gridColsRef.current);
      }
      if (handled) event.preventDefault();
    };

    const onKeyUp = (event: KeyboardEvent) => {
      const cur = ctxRef.current;
      if (event.key === 'Alt' && cur.homeState.cycling) {
        const target = cur.homeState.cursorProjectId;
        cur.home.setCycling(false);
        if (target && !hasOpenModalOrMenu()) {
          cur.enterComputer(target);
        }
      }
    };

    const onBlur = () => {
      const cur = ctxRef.current;
      if (cur.homeState.cycling) cur.home.setCycling(false);
    };

    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [gridColsRef, selectView]);
}
