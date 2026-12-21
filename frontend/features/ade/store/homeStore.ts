'use client';

import type { AdeCard, CloudMachineCatalogItem, PreviewTarget } from '../types';
import { clampHomeSplitRatio, HOME_SPLIT_DEFAULT } from '../home/homeLayout';

export type AdeWorkspaceView = 'home' | 'computer';
export type HomeGridLayoutMode = 'auto' | 'stack';

export type HomeDetailSurface =
  | { kind: 'files'; projectId: string; cardId: string | null }
  | { kind: 'preview'; projectId: string; cardId: string | null; target: PreviewTarget; fromFiles?: boolean }
  | { kind: 'browser'; projectId: string; cardId: string | null; url: string };

export interface HomeChatBookmark {
  projectId: string;
  cardId: string;
  sessionId?: string | null;
}

export interface HomeRouteError {
  kind: 'project_unavailable' | 'session_unavailable';
  projectId: string;
  sessionId?: string | null;
}

export interface HomePresentationState {
  view: AdeWorkspaceView;
  /** Window-local chat bookmark while in Home. `null` = chat collapsed, computers full-width. */
  chat: HomeChatBookmark | null;
  /** Focused computer screen in Home. `null` = All computers grid. */
  focusedProjectId: string | null;
  /** Keyboard highlight cursor in Home grid (NOT navigation, chat target, or screen binding). */
  cursorProjectId: string | null;
  layoutMode: HomeGridLayoutMode;
  /** Right-pane share in [0.24, 0.72] when Home shows chat beside computers; independent of drawer.width. */
  splitRatio: number | null;
  /** Temporary chat resource occupying Home's computers surface without overwriting focusedProjectId. */
  detail: HomeDetailSurface | null;
  scrollTop: number;
  /** Active pane on narrow viewports where dual panes cannot fit side by side. */
  narrowPane: 'chat' | 'computers';
  /** Monotonic generation incremented on view/target/account resets to fence async results. */
  generation: number;
  /** Bumped whenever the grid should scroll the highlighted/returned computer into view. */
  revealTick: number;
  /** Alt/Option+S quick-switch cycling state. */
  cycling: boolean;
  /** Deep-link error (unknown/unauthorized project or unverified session). */
  routeError: HomeRouteError | null;
}

export function createInitialHomeState(initialView: AdeWorkspaceView = 'home'): HomePresentationState {
  return {
    view: initialView,
    chat: null,
    focusedProjectId: null,
    cursorProjectId: null,
    layoutMode: 'auto',
    splitRatio: null,
    detail: null,
    scrollTop: 0,
    narrowPane: 'computers',
    generation: 1,
    revealTick: 0,
    cycling: false,
    routeError: null,
  };
}

/**
 * Tab-scoped, account-scoped presentation store for ADE Home (All computers).
 *
 * Owns ONLY presentation bookmarks, grid/focus layout, temporary chat resource
 * overlays and Home's independent split ratio. Never duplicates transcripts,
 * drafts, screen connections, or permissions.
 */
function reconcileChatBookmark(
  chat: HomeChatBookmark | null,
  machineIds: ReadonlySet<string>,
  cards: readonly AdeCard[],
): HomeChatBookmark | null {
  if (!chat || !machineIds.has(chat.projectId)) return null;
  const exists = cards.some(c => c.id === chat.cardId && c.projectId === chat.projectId);
  return exists ? chat : null;
}

function reconcileDetailSurface(
  detail: HomeDetailSurface | null,
  nextChat: HomeChatBookmark | null,
  machineIds: ReadonlySet<string>,
): HomeDetailSurface | null {
  if (!detail || !nextChat) return null;
  if (!machineIds.has(detail.projectId) || detail.projectId !== nextChat.projectId) return null;
  return detail;
}

export class AdeHomeStore {
  private state: HomePresentationState;
  private listeners = new Set<() => void>();

  constructor(initialView: AdeWorkspaceView = 'home') {
    this.state = createInitialHomeState(initialView);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): HomePresentationState => this.state;

  private commit(next: HomePresentationState) {
    if (next === this.state) return;
    this.state = next;
    for (const listener of this.listeners) listener();
  }

  /**
   * Enter Home (All computers). Clicking Home while already in Home is a no-op
   * (preserves chat, focused screen, detail, ratio and scroll position).
   */
  enterHome(currentProjectId?: string | null) {
    if (this.state.view === 'home' && !this.state.routeError) return;
    const cursor = this.state.focusedProjectId ?? currentProjectId ?? this.state.cursorProjectId;
    this.commit({
      ...this.state,
      view: 'home',
      cursorProjectId: cursor,
      cycling: false,
      routeError: null,
      generation: this.state.generation + 1,
      revealTick: this.state.revealTick + 1,
    });
  }

  /** Leave Home for a dedicated single-computer workspace while preserving Home bookmarks. */
  enterComputer() {
    if (this.state.view === 'computer' && !this.state.detail && !this.state.cycling && !this.state.routeError) {
      return;
    }
    this.commit({
      ...this.state,
      view: 'computer',
      detail: null,
      cycling: false,
      routeError: null,
      generation: this.state.generation + 1,
    });
  }

  /** Open or switch the chat pane beside Home computers without leaving Home or changing focused screen. */
  openChat(bookmark: HomeChatBookmark) {
    const switchingChat =
      this.state.chat?.cardId !== bookmark.cardId || this.state.chat?.projectId !== bookmark.projectId;
    this.commit({
      ...this.state,
      view: 'home',
      chat: bookmark,
      // Closing stale temporary resources when switching to another chat prevents cross-computer leakage.
      detail: switchingChat ? null : this.state.detail,
      narrowPane: 'chat',
      routeError: null,
    });
  }

  /** Hide the chat pane while staying in Home; keeps focused screen intact. */
  closeChat() {
    if (!this.state.chat && !this.state.detail) return;
    this.commit({
      ...this.state,
      chat: null,
      detail: null,
      narrowPane: 'computers',
    });
  }

  /** Zoom Home's computers surface into one computer without touching active chat or leaving Home. */
  focusScreen(projectId: string) {
    if (
      this.state.view === 'home' &&
      this.state.focusedProjectId === projectId &&
      !this.state.detail &&
      this.state.narrowPane === 'computers'
    ) {
      return;
    }
    this.commit({
      ...this.state,
      view: 'home',
      focusedProjectId: projectId,
      cursorProjectId: projectId,
      detail: null,
      narrowPane: 'computers',
      generation: this.state.generation + 1,
    });
  }

  /** Return Home's computers surface from a focused screen back to the Auto/Stack grid without closing chat. */
  backToGrid() {
    if (!this.state.focusedProjectId && !this.state.detail) return;
    this.commit({
      ...this.state,
      focusedProjectId: null,
      detail: null,
      revealTick: this.state.revealTick + 1,
      generation: this.state.generation + 1,
    });
  }

  /** Step through authorized, enterable computers while in Home's focused screen state. */
  stepFocus(delta: number, eligibleProjectIds: readonly string[]): string | null {
    const current = this.state.focusedProjectId;
    if (!current || eligibleProjectIds.length <= 1) return null;
    const idx = eligibleProjectIds.indexOf(current);
    const start = idx >= 0 ? idx : 0;
    const nextIdx = ((start + delta) % eligibleProjectIds.length + eligibleProjectIds.length) % eligibleProjectIds.length;
    const nextId = eligibleProjectIds[nextIdx];
    if (!nextId || nextId === current) return null;
    this.focusScreen(nextId);
    return nextId;
  }

  /** Open a temporary chat resource (Files / Preview / Browser) bound to the chat's projectId. */
  openDetail(detail: HomeDetailSurface) {
    this.commit({
      ...this.state,
      detail,
      narrowPane: 'computers',
    });
  }

  /** Close the temporary chat resource and restore Home's prior focused screen or grid. */
  closeDetail() {
    if (!this.state.detail) return;
    this.commit({
      ...this.state,
      detail: null,
      narrowPane: this.state.chat ? 'chat' : 'computers',
    });
  }

  setLayoutMode(mode: HomeGridLayoutMode) {
    if (this.state.layoutMode === mode) return;
    this.commit({ ...this.state, layoutMode: mode });
  }

  setSplitRatio(ratio: number | null) {
    const next = ratio === null ? null : clampHomeSplitRatio(ratio);
    if (this.state.splitRatio === next) return;
    this.commit({ ...this.state, splitRatio: next });
  }

  stepSplit(deltaPx: number, availWidth: number) {
    if (!this.state.chat || availWidth <= 1) return;
    const current = this.state.splitRatio ?? HOME_SPLIT_DEFAULT;
    // Moving the divider left grows the right computers pane.
    this.setSplitRatio(current - deltaPx / availWidth);
  }

  setCursor(projectId: string | null) {
    if (this.state.cursorProjectId === projectId) return;
    this.commit({ ...this.state, cursorProjectId: projectId });
  }

  moveCursor(
    direction: 'cycle' | 'left' | 'right' | 'up' | 'down',
    projectIds: readonly string[],
    cols: number,
  ): string | null {
    if (projectIds.length === 0) return null;
    const currentIndex = this.state.cursorProjectId ? projectIds.indexOf(this.state.cursorProjectId) : -1;
    const index = currentIndex >= 0 ? currentIndex : 0;
    const stepCols = Math.max(1, cols);
    let nextIndex: number | null = null;

    if (direction === 'cycle') {
      nextIndex = currentIndex < 0 ? 0 : (index + 1) % projectIds.length;
    } else if (direction === 'left') {
      nextIndex = index > 0 ? index - 1 : null;
    } else if (direction === 'right') {
      nextIndex = index + 1 < projectIds.length ? index + 1 : null;
    } else if (direction === 'up') {
      nextIndex = index - stepCols >= 0 ? index - stepCols : null;
    } else if (direction === 'down') {
      nextIndex = index + stepCols < projectIds.length ? index + stepCols : null;
    }

    if (nextIndex === null) return null;
    const target = projectIds[nextIndex] ?? null;
    if (!target) return null;
    this.commit({
      ...this.state,
      cursorProjectId: target,
      revealTick: this.state.revealTick + 1,
    });
    return target;
  }

  setScrollTop(scrollTop: number) {
    const clamped = Math.max(0, Math.round(scrollTop));
    if (this.state.scrollTop === clamped) return;
    this.commit({ ...this.state, scrollTop: clamped });
  }

  setNarrowPane(pane: 'chat' | 'computers') {
    if (this.state.narrowPane === pane) return;
    this.commit({ ...this.state, narrowPane: pane });
  }

  setCycling(cycling: boolean) {
    if (this.state.cycling === cycling) return;
    this.commit({ ...this.state, cycling });
  }

  setRouteError(routeError: HomeRouteError | null) {
    if (
      this.state.routeError?.kind === routeError?.kind &&
      this.state.routeError?.projectId === routeError?.projectId &&
      this.state.routeError?.sessionId === routeError?.sessionId
    ) {
      return;
    }
    this.commit({ ...this.state, routeError });
  }

  /**
   * Independently revalidate Home bookmarks against the settled authorized catalog
   * and card library. Invalid chat collapses chat without changing focused screen;
   * invalid screen returns to grid without closing chat. Never substitutes another computer.
   */
  reconcile(
    machines: readonly CloudMachineCatalogItem[],
    cards: readonly AdeCard[],
    catalogSettled: boolean,
    _sessionsLoaded?: Readonly<Record<string, boolean>>,
  ) {
    if (!catalogSettled) return;
    const machineIds = new Set(machines.map(m => m.id));
    const nextFocused = this.state.focusedProjectId && machineIds.has(this.state.focusedProjectId)
      ? this.state.focusedProjectId
      : null;
    const nextCursor = this.state.cursorProjectId && machineIds.has(this.state.cursorProjectId)
      ? this.state.cursorProjectId
      : null;
    const nextChat = reconcileChatBookmark(this.state.chat, machineIds, cards);
    const nextDetail = reconcileDetailSurface(this.state.detail, nextChat, machineIds);

    if (
      nextChat === this.state.chat &&
      nextFocused === this.state.focusedProjectId &&
      nextDetail === this.state.detail &&
      nextCursor === this.state.cursorProjectId
    ) {
      return;
    }

    this.commit({
      ...this.state,
      chat: nextChat,
      focusedProjectId: nextFocused,
      detail: nextDetail,
      cursorProjectId: nextCursor,
      generation: this.state.generation + 1,
    });
  }

  /** Clear all bookmarks and temporary overlays on sign-out or account switch. */
  reset(initialView: AdeWorkspaceView = 'home') {
    this.commit({
      ...createInitialHomeState(initialView),
      generation: this.state.generation + 1,
    });
  }
}
