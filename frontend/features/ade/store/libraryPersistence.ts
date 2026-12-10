'use client';

import { getWorkspacePreferences } from '@/lib/workspacePreferences';
import type {
  ActiveContext,
  AdeCard,
  AdeDrawerState,
  AdeSpace,
  ComputerIdentity,
} from '../types';

export const LIBRARY_STORAGE_KEY = 'puppyone_ade_library_v1';

export const MAX_DISMISSED_CLOUD = 500;

export interface PersistedLibrary {
  spaces: AdeSpace[];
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
}

export interface AdeLibraryState {
  spaces: AdeSpace[];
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

export function createInitialDrawer(open = true, width = 560): AdeDrawerState {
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
    sidebarWidth: 320,
    sidebarCollapsed: false,
    drawer: createInitialDrawer(true, 560),
  };
}

function loadPersisted(storageKey: string): Partial<PersistedLibrary> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.localStorage.getItem(storageKey);
    if (!raw) return {};
    return JSON.parse(raw) as Partial<PersistedLibrary>;
  } catch {
    return {};
  }
}

/** Rust `Sessions::listed`: a card appears in the Left Sidebar ONLY once at least one session has started. */
export function isCardListed(card: AdeCard): boolean {
  return card.sessions.some(s => s.remoteSessionId !== null);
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
    result.push(kept.length === card.sessions.length ? card : { ...card, sessions: kept });
  }
  return result;
}

export function hydrateLibraryState(storageKey: string): AdeLibraryState {
  const saved = loadPersisted(storageKey);
  const base = createEmptyLibraryState();
  const dismissed = Array.isArray(saved.dismissedCloud)
    ? saved.dismissedCloud.filter((v): v is string => typeof v === 'string').slice(-MAX_DISMISSED_CLOUD)
    : [];
  return {
    ...base,
    spaces: Array.isArray(saved.spaces) ? saved.spaces : [],
    cards: Array.isArray(saved.cards)
      ? deduplicateCardThreads(saved.cards.filter(isCardListed))
      : [],
    identities: saved.identities && typeof saved.identities === 'object' ? saved.identities : {},
    foldedMachines:
      saved.foldedMachines && typeof saved.foldedMachines === 'object' ? saved.foldedMachines : {},
    dismissedCloud: dismissed,
    restoredProjectId: typeof saved.lastProjectId === 'string' ? saved.lastProjectId : null,
    sidebarWidth:
      typeof saved.sidebarWidth === 'number'
        ? Math.min(520, Math.max(220, saved.sidebarWidth))
        : 320,
    sidebarCollapsed: saved.sidebarCollapsed === true,
    drawer: createInitialDrawer(
      typeof saved.drawerOpen === 'boolean' ? saved.drawerOpen : true,
      typeof saved.drawerWidth === 'number'
        ? Math.max(320, saved.drawerWidth)
        : 560,
    ),
  };
}

export function persistLibraryState(storageKey: string, next: AdeLibraryState): void {
  if (typeof window === 'undefined') return;
  const payload: PersistedLibrary = {
    spaces: next.spaces,
    cards: next.cards.filter(isCardListed),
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
