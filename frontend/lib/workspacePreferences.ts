'use client';

import { createContext, useCallback, useContext, useSyncExternalStore } from 'react';

export type WorkspaceViewMode = 'ade' | 'ide';
export type AdeSidebarCardMark = 'minimap' | 'badge';
export type AdeFilesViewMode = 'icons' | 'list' | 'outline';
export type AdeSidebarLayoutMode =
  | 'default'
  | 'computer_rail'
  | 'computer_grid'
  | 'machine_sections'
  | 'two_line';
export type AdeSubTheme = 'neutral' | 'warm' | 'graphite' | 'github' | 'newspaper';
export type AdeUiScale = 'small' | 'medium' | 'large';
/** `system` follows the browser's languages, like the desktop's default. */
export type AdeLanguage = 'system' | 'en' | 'zh';
export type AdeLoadingStyle = 'rounded' | 'dither';
export type ResolvedAdeLanguage = 'en' | 'zh';

function browserLanguages(): readonly string[] {
  if (typeof navigator === 'undefined') return [];
  return navigator.languages?.length ? navigator.languages : [navigator.language];
}

/** `system` resolves from the browser's languages (desktop `system_locale`). */
export function resolveAdeLanguage(
  preference: AdeLanguage,
  languages: readonly string[] = browserLanguages(),
): ResolvedAdeLanguage {
  if (preference === 'en' || preference === 'zh') return preference;
  for (const raw of languages) {
    const lower = raw.toLowerCase();
    if (lower.startsWith('zh')) return 'zh';
    if (lower.startsWith('en')) return 'en';
  }
  return 'en';
}

export interface WorkspacePreferences {
  workspaceView: WorkspaceViewMode;
  leftSidebarCardMark: AdeSidebarCardMark;
  leftSidebarLayout: AdeSidebarLayoutMode;
  /** Sections / Two-line: computer headings without their logo. */
  leftSidebarHideComputerLogo: boolean;
  /** Sections / Two-line: three chats per computer, then "N more". */
  leftSidebarSectionPreviewCap: boolean;
  /** Computer rail: two-line chat rows. */
  leftSidebarRailTwoLine: boolean;
  /** Computer grid: two-line chat rows. */
  leftSidebarGridTwoLine: boolean;
  adeAllSpaces: boolean;
  adeShowHiddenFiles: boolean;
  adeFilesView: AdeFilesViewMode;
  adeSubTheme: AdeSubTheme;
  adeUiScale: AdeUiScale;
  adeLanguage: AdeLanguage;
  adeLoadingStyle: AdeLoadingStyle;
}

const VALID_SIDEBAR_LAYOUTS = new Set<AdeSidebarLayoutMode>([
  'default',
  'computer_rail',
  'computer_grid',
  'machine_sections',
  'two_line',
]);
const VALID_SUB_THEMES = new Set<AdeSubTheme>([
  'neutral',
  'warm',
  'graphite',
  'github',
  'newspaper',
]);
const VALID_UI_SCALES = new Set<AdeUiScale>(['small', 'medium', 'large']);
const VALID_LANGUAGES = new Set<AdeLanguage>(['system', 'en', 'zh']);

const STORAGE_KEY = 'puppyone_workspace_preferences_v1';

/**
 * ADE View is the default, matching the desktop (`WorkspaceView::Agent`); IDE
 * View remains available from Settings › Experimental. A deployment may flip
 * the default back with `NEXT_PUBLIC_DEFAULT_WORKSPACE_VIEW=ide`.
 */
function resolveDefaultWorkspaceView(): WorkspaceViewMode {
  return process.env.NEXT_PUBLIC_DEFAULT_WORKSPACE_VIEW === 'ide' ? 'ide' : 'ade';
}

export const DEFAULT_WORKSPACE_PREFERENCES: WorkspacePreferences = {
  workspaceView: resolveDefaultWorkspaceView(),
  leftSidebarCardMark: 'minimap',
  leftSidebarLayout: 'computer_grid',
  leftSidebarHideComputerLogo: false,
  leftSidebarSectionPreviewCap: true,
  leftSidebarRailTwoLine: false,
  leftSidebarGridTwoLine: false,
  adeAllSpaces: false,
  adeShowHiddenFiles: false,
  adeFilesView: 'icons',
  adeSubTheme: 'neutral',
  adeUiScale: 'medium',
  adeLanguage: 'system',
  adeLoadingStyle: 'rounded',
};

const listeners = new Set<() => void>();
let cachedSnapshot: WorkspacePreferences = DEFAULT_WORKSPACE_PREFERENCES;
let initialized = false;
let storageBound = false;

const flag = (value: unknown, fallback: boolean): boolean =>
  typeof value === 'boolean' ? value : fallback;

function parsePreferences(raw: string | null): WorkspacePreferences {
  if (!raw) return DEFAULT_WORKSPACE_PREFERENCES;
  try {
    const parsed = JSON.parse(raw) as Partial<WorkspacePreferences>;
    return {
      workspaceView:
        parsed.workspaceView === 'ide' || parsed.workspaceView === 'ade'
          ? parsed.workspaceView
          : DEFAULT_WORKSPACE_PREFERENCES.workspaceView,
      leftSidebarCardMark:
        parsed.leftSidebarCardMark === 'badge' || parsed.leftSidebarCardMark === 'minimap'
          ? parsed.leftSidebarCardMark
          : DEFAULT_WORKSPACE_PREFERENCES.leftSidebarCardMark,
      leftSidebarLayout:
        parsed.leftSidebarLayout && VALID_SIDEBAR_LAYOUTS.has(parsed.leftSidebarLayout)
          ? parsed.leftSidebarLayout
          : DEFAULT_WORKSPACE_PREFERENCES.leftSidebarLayout,
      leftSidebarHideComputerLogo: flag(
        parsed.leftSidebarHideComputerLogo,
        DEFAULT_WORKSPACE_PREFERENCES.leftSidebarHideComputerLogo,
      ),
      leftSidebarSectionPreviewCap: flag(
        parsed.leftSidebarSectionPreviewCap,
        DEFAULT_WORKSPACE_PREFERENCES.leftSidebarSectionPreviewCap,
      ),
      leftSidebarRailTwoLine: flag(
        parsed.leftSidebarRailTwoLine,
        DEFAULT_WORKSPACE_PREFERENCES.leftSidebarRailTwoLine,
      ),
      leftSidebarGridTwoLine: flag(
        parsed.leftSidebarGridTwoLine,
        DEFAULT_WORKSPACE_PREFERENCES.leftSidebarGridTwoLine,
      ),
      // Existing Web installations used the cross-space overview.
      adeAllSpaces: flag(parsed.adeAllSpaces, Boolean(parsed.leftSidebarLayout)),
      adeShowHiddenFiles: flag(parsed.adeShowHiddenFiles, DEFAULT_WORKSPACE_PREFERENCES.adeShowHiddenFiles),
      adeFilesView:
        parsed.adeFilesView === 'icons' ||
        parsed.adeFilesView === 'list' ||
        parsed.adeFilesView === 'outline'
          ? parsed.adeFilesView
          : DEFAULT_WORKSPACE_PREFERENCES.adeFilesView,
      adeSubTheme:
        parsed.adeSubTheme && VALID_SUB_THEMES.has(parsed.adeSubTheme)
          ? parsed.adeSubTheme
          : DEFAULT_WORKSPACE_PREFERENCES.adeSubTheme,
      adeUiScale:
        parsed.adeUiScale && VALID_UI_SCALES.has(parsed.adeUiScale)
          ? parsed.adeUiScale
          : DEFAULT_WORKSPACE_PREFERENCES.adeUiScale,
      adeLanguage:
        parsed.adeLanguage && VALID_LANGUAGES.has(parsed.adeLanguage)
          ? parsed.adeLanguage
          : DEFAULT_WORKSPACE_PREFERENCES.adeLanguage,
      adeLoadingStyle:
        parsed.adeLoadingStyle === 'dither' || parsed.adeLoadingStyle === 'rounded'
          ? parsed.adeLoadingStyle
          : DEFAULT_WORKSPACE_PREFERENCES.adeLoadingStyle,
    };
  } catch {
    return DEFAULT_WORKSPACE_PREFERENCES;
  }
}

function samePreferences(a: WorkspacePreferences, b: WorkspacePreferences): boolean {
  return (
    a.workspaceView === b.workspaceView &&
    a.leftSidebarCardMark === b.leftSidebarCardMark &&
    a.leftSidebarLayout === b.leftSidebarLayout &&
    a.leftSidebarHideComputerLogo === b.leftSidebarHideComputerLogo &&
    a.leftSidebarSectionPreviewCap === b.leftSidebarSectionPreviewCap &&
    a.leftSidebarRailTwoLine === b.leftSidebarRailTwoLine &&
    a.leftSidebarGridTwoLine === b.leftSidebarGridTwoLine &&
    a.adeAllSpaces === b.adeAllSpaces &&
    a.adeShowHiddenFiles === b.adeShowHiddenFiles &&
    a.adeFilesView === b.adeFilesView &&
    a.adeSubTheme === b.adeSubTheme &&
    a.adeUiScale === b.adeUiScale &&
    a.adeLanguage === b.adeLanguage &&
    a.adeLoadingStyle === b.adeLoadingStyle
  );
}

function readFromStorage(): WorkspacePreferences {
  if (typeof window === 'undefined') return DEFAULT_WORKSPACE_PREFERENCES;
  try {
    return parsePreferences(window.localStorage.getItem(STORAGE_KEY));
  } catch {
    return DEFAULT_WORKSPACE_PREFERENCES;
  }
}

function ensureInitialized(): WorkspacePreferences {
  if (!initialized && typeof window !== 'undefined') {
    cachedSnapshot = readFromStorage();
    initialized = true;
  }
  return cachedSnapshot;
}

function bindStorageListener() {
  if (storageBound || typeof window === 'undefined') return;
  storageBound = true;
  window.addEventListener('storage', (event) => {
    if (event.key !== STORAGE_KEY) return;
    const next = parsePreferences(event.newValue);
    if (!samePreferences(cachedSnapshot, next)) {
      cachedSnapshot = next;
      for (const listener of listeners) listener();
    }
  });
}

export function getWorkspacePreferences(): WorkspacePreferences {
  return ensureInitialized();
}

export function updateWorkspacePreferences(
  patch: Partial<WorkspacePreferences> | ((prev: WorkspacePreferences) => WorkspacePreferences),
): WorkspacePreferences {
  const prev = ensureInitialized();
  const next = typeof patch === 'function' ? patch(prev) : { ...prev, ...patch };
  if (samePreferences(prev, next)) return prev;
  cachedSnapshot = next;
  initialized = true;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch {
      // In-memory state still updates when storage quota is unavailable.
    }
  }
  for (const listener of listeners) listener();
  return next;
}

/** Changing the shell can unmount the editor without changing its route. */
export const WorkspaceViewGuard = createContext<((target: string) => boolean) | null>(null);

export function useSelectWorkspaceView() {
  const confirmLeave = useContext(WorkspaceViewGuard);
  return useCallback((view: WorkspaceViewMode) => {
    if (getWorkspacePreferences().workspaceView === view) return;
    if (confirmLeave && !confirmLeave(window.location.pathname + window.location.search)) return;
    setWorkspaceViewMode(view);
  }, [confirmLeave]);
}

export function setWorkspaceViewMode(mode: WorkspaceViewMode): void {
  updateWorkspacePreferences({ workspaceView: mode });
}

export function setLeftSidebarCardMark(mark: AdeSidebarCardMark): void {
  updateWorkspacePreferences({ leftSidebarCardMark: mark });
}

export function setAdeFilesViewMode(view: AdeFilesViewMode): void {
  updateWorkspacePreferences({ adeFilesView: view });
}

export function setLeftSidebarLayout(layout: AdeSidebarLayoutMode): void {
  updateWorkspacePreferences({ leftSidebarLayout: layout });
}

export type SidebarLayoutOption =
  | 'leftSidebarHideComputerLogo'
  | 'leftSidebarSectionPreviewCap'
  | 'leftSidebarRailTwoLine'
  | 'leftSidebarGridTwoLine';

export function setSidebarLayoutOption(option: SidebarLayoutOption, value: boolean): void {
  updateWorkspacePreferences({ [option]: value });
}

export function setAdeSubTheme(subTheme: AdeSubTheme): void {
  updateWorkspacePreferences({ adeSubTheme: subTheme });
}

export function setAdeUiScale(scale: AdeUiScale): void {
  updateWorkspacePreferences({ adeUiScale: scale });
}

export function setAdeLanguage(language: AdeLanguage): void {
  updateWorkspacePreferences({ adeLanguage: language });
}

export function setAdeLoadingStyle(style: AdeLoadingStyle): void {
  updateWorkspacePreferences({ adeLoadingStyle: style });
}

export function resetWorkspacePreferencesForTests(): void {
  cachedSnapshot = DEFAULT_WORKSPACE_PREFERENCES;
  initialized = false;
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.removeItem(STORAGE_KEY);
    } catch {
      // ignore
    }
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  bindStorageListener();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useWorkspacePreferences(): WorkspacePreferences {
  return useSyncExternalStore(
    subscribe,
    getWorkspacePreferences,
    () => DEFAULT_WORKSPACE_PREFERENCES,
  );
}
