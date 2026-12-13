import type {
  AdeDrawerState,
  PreviewTarget,
  RightDrawerSurface,
  SettingsSubview,
} from '../types';

export function resetDrawerForProject(drawer: AdeDrawerState): AdeDrawerState {
  return {
    ...drawer,
    currentDir: '',
    dirHistory: [''],
    dirHistoryIndex: 0,
    forwardFile: null,
    preview: null,
    surface: drawer.surface === 'preview' ? 'files' : drawer.surface,
  };
}

export function drawerOpenSurface(
  drawer: AdeDrawerState,
  surface: RightDrawerSurface,
  settingsSubview: SettingsSubview,
): AdeDrawerState {
  return {
    ...drawer,
    open: true,
    surface,
    settingsSubview: surface === 'settings' ? settingsSubview : 'overview',
  };
}

export function drawerNavigateDir(drawer: AdeDrawerState, dirPath: string): AdeDrawerState | null {
  const clean = dirPath.replace(/^\/+|\/+$/g, '');
  if (drawer.currentDir === clean && drawer.surface === 'files') return null;
  const history = [...drawer.dirHistory.slice(0, drawer.dirHistoryIndex + 1), clean].slice(-64);
  return {
    ...drawer,
    open: true,
    surface: 'files',
    currentDir: clean,
    dirHistory: history,
    dirHistoryIndex: history.length - 1,
    forwardFile: null,
  };
}

export function drawerGoBack(drawer: AdeDrawerState): AdeDrawerState | null {
  if (drawer.surface === 'preview') {
    return { ...drawer, surface: 'files', forwardFile: drawer.preview };
  }
  if (drawer.dirHistoryIndex <= 0) return null;
  const nextIdx = drawer.dirHistoryIndex - 1;
  return {
    ...drawer,
    surface: 'files',
    dirHistoryIndex: nextIdx,
    currentDir: drawer.dirHistory[nextIdx] ?? '',
    forwardFile: null,
  };
}

export function drawerGoForward(drawer: AdeDrawerState): AdeDrawerState | null {
  if (drawer.surface === 'files' && drawer.forwardFile) {
    return { ...drawer, surface: 'preview', preview: drawer.forwardFile, forwardFile: null };
  }
  if (drawer.dirHistoryIndex >= drawer.dirHistory.length - 1) return null;
  const nextIdx = drawer.dirHistoryIndex + 1;
  return {
    ...drawer,
    surface: 'files',
    dirHistoryIndex: nextIdx,
    currentDir: drawer.dirHistory[nextIdx] ?? '',
  };
}

export function drawerOpenPreview(drawer: AdeDrawerState, target: PreviewTarget): AdeDrawerState {
  const parent = target.path.includes('/') ? target.path.slice(0, target.path.lastIndexOf('/')) : '';
  return {
    ...drawer,
    open: true,
    surface: 'preview',
    currentDir: parent,
    preview: target,
    forwardFile: null,
  };
}

export function drawerOpenBrowser(drawer: AdeDrawerState, url: string): AdeDrawerState | null {
  const trimmed = url.trim();
  if (!trimmed) return null;
  return { ...drawer, open: true, surface: 'browser', browserUrl: trimmed };
}
