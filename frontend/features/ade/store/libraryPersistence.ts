'use client';

import { getWorkspacePreferences } from '@/lib/workspacePreferences';
import { leafNode, MAX_CARD_PANES, removePane } from './paneTree';
import type {
  ActiveContext,
  AdeCard,
  AdeDrawerState,
  SessionGroup,
  ComputerIdentity,
  PaneNode,
} from '../types';

export const LIBRARY_STORAGE_KEY = 'puppyone_ade_library_v1';

export const MAX_DISMISSED_CLOUD = 500;

export interface PersistedLibrary {
  spaces: SessionGroup[];
  cards: AdeCard[];
  identities: Record<string, ComputerIdentity>;
  foldedMachines: Record<string, boolean>;
  dismissedCloud: string[];
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  drawerOpen: boolean;
  drawerWidth: number;
  /** The computer that was active, restored on the next visit. */
  lastProjectId?: string | null;
  lastCards?: Record<string, string>;
}

export interface AdeLibraryState {
  spaces: SessionGroup[];
  cards: AdeCard[];
  identities: Record<string, ComputerIdentity>;
  foldedMachines: Record<string, boolean>;
  dismissedCloud: string[];
  arrivedMachineId: string | null;
  /** The computer active on the last visit; chosen again once the catalog has it. */
  restoredProjectId: string | null;
  active: ActiveContext;
  sidebarWidth: number;
  sidebarCollapsed: boolean;
  drawer: AdeDrawerState;
}

export function makeLibraryId(prefix: string): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return `${prefix}_${crypto.randomUUID().slice(0, 12)}`;
  }
  return `${prefix}_${Math.random().toString(36).slice(2, 12)}`;
}

export const GRID_SIDEBAR_WIDTH = 290;
export const ADE_DRAWER_WIDTH = 360;

export function createInitialDrawer(open = true, width = ADE_DRAWER_WIDTH): AdeDrawerState {
  return {
    open,
    width,
    surface: 'files',
    settingsSubview: 'overview',
    filesView: getWorkspacePreferences().adeFilesView,
    currentDir: '',
    dirHistory: [''],
    dirHistoryIndex: 0,
    forwardFile: null,
    preview: null,
    browserUrl: null,
  };
}

export function createEmptyLibraryState(): AdeLibraryState {
  return {
    spaces: [],
    cards: [],
    identities: {},
    foldedMachines: {},
    dismissedCloud: [],
    arrivedMachineId: null,
    restoredProjectId: null,
    active: { generation: 1, projectId: null, cardId: null, focusedSessionId: null },
    sidebarWidth: getWorkspacePreferences().leftSidebarLayout === 'computer_grid' ? GRID_SIDEBAR_WIDTH : 320,
    sidebarCollapsed: false,
    drawer: createInitialDrawer(),
  };
}

function loadPersisted(storageKey: string): Partial<PersistedLibrary> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/** Rust `Sessions::listed`: a card appears in the Left Sidebar ONLY once at least one session has started. */
export function isCardListed(card: AdeCard): boolean {
  return card.sessions.some(s => s.remoteSessionId !== null);
}

export function findEntryCard(
  { cards, active }: AdeLibraryState,
  recent: ReadonlyMap<string, string>,
  projectId: string,
  preferredSessionId?: string | null,
) {
  if (preferredSessionId) {
    return cards.find(c => c.projectId === projectId && c.sessions.some(s => s.remoteSessionId === preferredSessionId));
  }
  const id = active.projectId === projectId ? active.cardId : recent.get(projectId);
  const previous = cards.find(c => c.projectId === projectId && c.id === id);
  return previous ?? cards.find(c => c.projectId === projectId && isCardListed(c));
}

/** Enforces 1:1 thread ownership on hydration (no remoteSessionId appears in two cards). */
export function deduplicateCardThreads(cards: readonly AdeCard[]): AdeCard[] {
  const seenRemote = new Set<string>();
  const result: AdeCard[] = [];
  for (const card of cards) {
    const kept = card.sessions.filter(s => {
      if (!s.remoteSessionId) return true;
      const key = `${card.projectId}:${s.remoteSessionId}`;
      if (seenRemote.has(key)) return false;
      seenRemote.add(key);
      return true;
    });
    if (kept.length === 0) continue;
    if (kept.length === card.sessions.length) {
      result.push(card);
      continue;
    }
    let layout = card.layout;
    for (const session of card.sessions) {
      if (!kept.includes(session)) layout = removePane(layout, session.id) ?? layout;
    }
    const focusedSessionId = kept.find(s => s.id === card.focusedSessionId)?.id ?? kept[0]!.id;
    result.push({ ...card, layout, focusedSessionId, sessions: kept });
  }
  return result;
}

// Validate before recursing into cached trees. Older schemas or one damaged
// branch should cost a split ratio, never the other conversations.
function validTree(node: PaneNode, remaining: Set<string>, depth = 0): boolean {
  if (!node || depth >= MAX_CARD_PANES) return false;
  if (node.kind === 'leaf') return remaining.delete(node.sessionId);
  if (node.kind !== 'split' || !['vertical', 'horizontal'].includes(node.axis)) return false;
  return Number.isFinite(node.ratio) && node.ratio > 0 && node.ratio < 1 &&
    validTree(node.first, remaining, depth + 1) && validTree(node.second, remaining, depth + 1);
}

function repairLayout(card: AdeCard, ids: string[]) {
  const remaining = new Set(ids);
  if (validTree(card.layout, remaining) && !remaining.size) return card.layout;
  return ids.slice(1).map(leafNode).reduce<PaneNode>((first, second) => ({
    kind: 'split', axis: 'horizontal', ratio: 0.5, first, second,
  }), leafNode(ids[0]!));
}

function recoverCards(saved: AdeCard[]) {
  const seen = new Set<string>();
  const result: AdeCard[] = [];
  for (const card of saved) {
    if (!card || typeof card.projectId !== 'string' || !Array.isArray(card.sessions)) continue;
    const valid = card.sessions.filter(s => s && s.projectId === card.projectId &&
      (s.remoteSessionId === null || typeof s.remoteSessionId === 'string'));
    for (let i = 0; i < valid.length; i += MAX_CARD_PANES) {
      const sessions = valid.slice(i, i + MAX_CARD_PANES).map(s => {
        const id = typeof s.id === 'string' && s.id && !seen.has(s.id) ? s.id : makeLibraryId('sess');
        seen.add(id);
        return { ...s, id };
      });
      const ids = sessions.map(s => s.id);
      const id = typeof card.id === 'string' && card.id && !seen.has(card.id) ? card.id : makeLibraryId('card');
      seen.add(id);
      result.push({ ...card, id, sessions, title: typeof card.title === 'string' ? card.title : null,
        focusedSessionId: ids.includes(card.focusedSessionId) ? card.focusedSessionId : ids[0]!, layout: repairLayout(card, ids) });
    }
  }
  return deduplicateCardThreads(result.filter(isCardListed));
}

export function hydrateLibraryState(storageKey: string, recent?: Map<string, string>): AdeLibraryState {
  const saved = loadPersisted(storageKey);
  const base = createEmptyLibraryState();
  const cards = Array.isArray(saved.cards) ? recoverCards(saved.cards) : [];
  if (recent && saved.lastCards) {
    for (const card of cards) {
      if (saved.lastCards[card.projectId] === card.id) recent.set(card.projectId, card.id);
    }
  }
  const dismissed = Array.isArray(saved.dismissedCloud)
    ? saved.dismissedCloud.filter((v): v is string => typeof v === 'string').slice(-MAX_DISMISSED_CLOUD)
    : [];
  return {
    ...base,
    spaces: Array.isArray(saved.spaces) ? saved.spaces.filter(s => typeof s?.id === 'string' && typeof s.name === 'string' && typeof s.projectId === 'string') : [],
    cards,
    identities: saved.identities && typeof saved.identities === 'object' ? saved.identities : {},
    foldedMachines:
      saved.foldedMachines && typeof saved.foldedMachines === 'object' ? saved.foldedMachines : {},
    dismissedCloud: dismissed,
    restoredProjectId: typeof saved.lastProjectId === 'string' ? saved.lastProjectId : null,
    sidebarWidth:
      typeof saved.sidebarWidth === 'number'
        ? Math.min(520, Math.max(220, saved.sidebarWidth))
        : base.sidebarWidth,
    sidebarCollapsed: saved.sidebarCollapsed === true,
    drawer: createInitialDrawer(
      typeof saved.drawerOpen === 'boolean' ? saved.drawerOpen : true,
      typeof saved.drawerWidth === 'number'
        ? Math.max(320, saved.drawerWidth)
        : base.drawer.width,
    ),
  };
}

export function persistLibraryState(storageKey: string, next: AdeLibraryState, recent?: ReadonlyMap<string, string>): void {
  if (typeof window === 'undefined') return;
  const cards = next.cards.filter(isCardListed);
  const payload: PersistedLibrary = {
    spaces: next.spaces,
    cards,
    lastCards: Object.fromEntries(cards.filter(c => recent?.get(c.projectId) === c.id).map(c => [c.projectId, c.id])),
    identities: next.identities,
    foldedMachines: next.foldedMachines,
    dismissedCloud: next.dismissedCloud.slice(-MAX_DISMISSED_CLOUD),
    sidebarWidth: next.sidebarWidth,
    sidebarCollapsed: next.sidebarCollapsed,
    drawerOpen: next.drawer.open,
    drawerWidth: next.drawer.width,
    lastProjectId: next.active.projectId ?? next.restoredProjectId,
  };
  try {
    window.localStorage.setItem(storageKey, JSON.stringify(payload));
  } catch {
    // Ignore storage quota issues.
  }
}
