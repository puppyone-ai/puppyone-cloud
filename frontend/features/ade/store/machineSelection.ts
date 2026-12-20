import type { CloudMachineCatalogItem } from '../types';
import type { AdeWorkspaceView } from './homeStore';

export interface ParsedAdeRoute {
  view: AdeWorkspaceView;
  projectId: string | null;
  sessionId: string | null;
}

/** Build the canonical single-computer URL, preserving an optional remote session ID. */
export function buildComputerRoute(projectId: string, remoteSessionId?: string | null): string {
  const base = `/projects/${encodeURIComponent(projectId)}/data`;
  if (!remoteSessionId) return base;
  return `${base}?session=${encodeURIComponent(remoteSessionId)}`;
}

/** Parse browser pathname + search into an ADE navigation target, or null for non-ADE routes. */
export function parseAdeLocation(pathname: string, search = ''): ParsedAdeRoute | null {
  const clean = pathname.replace(/\/+$/, '') || '/';
  if (clean === '/home' || clean === '/ade') {
    return { view: 'home', projectId: null, sessionId: null };
  }
  const match = /^\/projects\/([^/]+)(?:\/.*)?$/.exec(clean);
  if (!match?.[1]) return null;
  let projectId: string;
  try {
    projectId = decodeURIComponent(match[1]);
  } catch {
    projectId = match[1];
  }
  const params = new URLSearchParams(search);
  const sessionId = params.get('session') || null;
  return { view: 'computer', projectId, sessionId };
}

/**
 * The computer to show: the one the URL names, the active one, then the one
 * active on the last visit. Organizations load one by one, so the first
 * computer is only a fallback once every organization has loaded.
 */
export function resolveTargetMachineId(
  machines: readonly CloudMachineCatalogItem[],
  {
    initialProjectId,
    currentActiveId,
    restoredProjectId,
    catalogSettled,
  }: {
    initialProjectId?: string | null;
    currentActiveId?: string | null;
    restoredProjectId?: string | null;
    catalogSettled: boolean;
  },
): string | null {
  const known = (id: string | null | undefined): id is string => Boolean(id && machines.some(m => m.id === id));
  if (known(initialProjectId)) return initialProjectId;
  if (known(currentActiveId)) return currentActiveId;
  if (known(restoredProjectId)) return restoredProjectId;
  if ((initialProjectId || restoredProjectId) && !catalogSettled) return null;
  return machines[0]?.id ?? null;
}
