import type { AgentSession, SessionVisibility } from '@/features/agent/runtime/types';
import type { AdeCard, AdeSessionRef } from '../types';
import { leafNode } from './paneTree';
import {
  MAX_DISMISSED_CLOUD,
  deduplicateCardThreads,
  makeLibraryId as makeId,
} from './libraryPersistence';

export { deduplicateCardThreads } from './libraryPersistence';

export function dismissedKey(projectId: string, remoteSessionId: string): string {
  return `${projectId}:${remoteSessionId}`;
}

export function appendDismissed(existing: readonly string[], keys: readonly string[]): string[] {
  if (keys.length === 0) return [...existing];
  const next = [...existing];
  const seen = new Set(existing);
  for (const key of keys) {
    if (!seen.has(key)) {
      seen.add(key);
      next.push(key);
    }
  }
  return next.slice(-MAX_DISMISSED_CLOUD);
}

export function clearExplicitFoldIfTrue(
  foldedMachines: Record<string, boolean>,
  projectId: string,
): Record<string, boolean> {
  if (foldedMachines[projectId] !== true) return foldedMachines;
  const next = { ...foldedMachines };
  delete next[projectId];
  return next;
}

function hasSessionRemoteChanged(
  session: AdeSessionRef,
  remote: AgentSession,
  next: { title: string | null; visibility: SessionVisibility; lastState: string | null; lastSequence?: number; updatedAt: number },
): boolean {
  return (
    Boolean(remote.agent_id && remote.agent_id !== session.agentId) ||
    Boolean(remote.provider_id && remote.provider_id !== session.providerId) ||
    next.title !== session.title ||
    next.visibility !== session.visibility ||
    remote.owner_user_id !== session.ownerUserId ||
    remote.owner_name !== session.ownerName ||
    next.lastState !== (session.lastState ?? null) ||
    next.lastSequence !== session.lastSequence ||
    next.updatedAt !== session.updatedAt
  );
}

function syncSessionWithRemote(
  session: AdeSessionRef,
  remote: AgentSession,
): { next: AdeSessionRef; changed: boolean } {
  const updatedAt = Date.parse(remote.updated_at) || session.updatedAt;
  const title = remote.title ?? session.title;
  const visibility: SessionVisibility = remote.visibility === 'project' ? 'project' : 'private';
  const lastState = remote.last_state ?? session.lastState ?? null;
  const lastSequence = typeof remote.last_sequence === 'number' ? remote.last_sequence : session.lastSequence;
  if (!hasSessionRemoteChanged(session, remote, { title, visibility, lastState, lastSequence, updatedAt })) {
    return { next: session, changed: false };
  }
  return {
    changed: true,
    next: {
      ...session,
      agentId: remote.agent_id || session.agentId,
      providerId: remote.provider_id || session.providerId,
      title,
      visibility,
      ownerUserId: remote.owner_user_id ?? session.ownerUserId,
      ownerName: remote.owner_name ?? session.ownerName,
      lastState,
      lastSequence,
      updatedAt,
    },
  };
}

function buildRemoteCard(projectId: string, remote: AgentSession): AdeCard {
  const sessionLocalId = makeId('sess');
  const ts = Date.parse(remote.updated_at) || Date.now();
  const ref: AdeSessionRef = {
    id: sessionLocalId,
    projectId,
    remoteSessionId: remote.id,
    agentId: remote.agent_id || null,
    providerId: remote.provider_id || null,
    title: remote.title,
    visibility: remote.visibility === 'project' ? 'project' : 'private',
    ownerUserId: remote.owner_user_id ?? null,
    ownerName: remote.owner_name ?? null,
    lastState: remote.last_state ?? null,
    lastSequence: typeof remote.last_sequence === 'number' ? remote.last_sequence : undefined,
    createdAt: Date.parse(remote.created_at) || ts,
    updatedAt: ts,
  };
  return {
    id: makeId('card'),
    projectId,
    spaceId: null,
    title: null,
    sessions: [ref],
    layout: leafNode(sessionLocalId),
    focusedSessionId: sessionLocalId,
    unread: false,
    updatedAt: ts,
  };
}

function syncSingleCard(
  card: AdeCard,
  remoteById: ReadonlyMap<string, AgentSession>,
  activeCardId: string | null,
  currentUserId: string | null,
  knownRemote: Set<string>,
): { card: AdeCard | null; changed: boolean } {
  let changed = false;
  const nextSessions: AdeSessionRef[] = [];
  for (const session of card.sessions) {
    if (!session.remoteSessionId) {
      nextSessions.push(session);
      continue;
    }
    knownRemote.add(session.remoteSessionId);
    const remote = remoteById.get(session.remoteSessionId);
    if (!remote) {
      // Exact Rust `library.rs:767-794` rule: ONLY prune vanished teammate-owned sessions
      // (e.g., when a teammate flipped visibility back to "Only me"). Never prune the user's
      // own sessions on paginated or partial API responses.
      const isTeammateOwned = Boolean(
        currentUserId && session.ownerUserId && session.ownerUserId !== currentUserId,
      );
      if (!isTeammateOwned || activeCardId === card.id || card.sessions.length > 1) {
        nextSessions.push(session);
      } else {
        changed = true;
      }
      continue;
    }
    const synced = syncSessionWithRemote(session, remote);
    if (synced.changed) changed = true;
    nextSessions.push(synced.next);
  }
  if (nextSessions.length === 0) return { card: null, changed: true };
  if (!changed) return { card, changed: false };
  const latest = Math.max(...nextSessions.map(s => s.updatedAt), card.updatedAt);
  return { card: { ...card, sessions: nextSessions, updatedAt: latest }, changed: true };
}

/** Pure remote-session merge helper matching Rust `library.rs` (tombstones + stable user order). */
export function mergeRemoteSessionsIntoCards(params: {
  cards: readonly AdeCard[];
  projectId: string;
  sessions: readonly AgentSession[];
  dismissedCloud: readonly string[];
  activeCardId: string | null;
  currentUserId?: string | null;
}): AdeCard[] | null {
  const { cards, projectId, sessions, dismissedCloud, activeCardId, currentUserId = null } = params;
  const knownRemote = new Set<string>();
  const remoteById = new Map(sessions.map(s => [s.id, s]));
  const dismissedSet = new Set(dismissedCloud);

  let anyChanged = false;
  const updatedCards: AdeCard[] = [];
  for (const card of cards) {
    if (card.projectId !== projectId) {
      updatedCards.push(card);
      continue;
    }
    const synced = syncSingleCard(card, remoteById, activeCardId, currentUserId, knownRemote);
    if (synced.changed) anyChanged = true;
    if (synced.card) updatedCards.push(synced.card);
  }

  const newCards: AdeCard[] = [];
  for (const remote of sessions) {
    if (knownRemote.has(remote.id)) continue;
    if (dismissedSet.has(dismissedKey(projectId, remote.id))) continue;
    newCards.push(buildRemoteCard(projectId, remote));
  }

  if (!anyChanged && newCards.length === 0) return null;
  return deduplicateCardThreads([...updatedCards, ...newCards]);
}
