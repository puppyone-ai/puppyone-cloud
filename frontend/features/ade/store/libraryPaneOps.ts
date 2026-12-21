import type { AdeCard, SessionGroup, SplitAxis } from '../types';
import {
  MAX_CARD_PANES,
  attachTreeAtEdge,
  countLeaves,
  leafNode,
  listLeafSessionIds,
  removePane,
  type DropEdge,
} from './paneTree';
import { makeLibraryId as makeId } from './libraryPersistence';

export function buildCombineCardsResult(params: {
  cards: readonly AdeCard[];
  targetCardId: string;
  sourceCardId: string;
  targetSessionId?: string | null;
  edge?: DropEdge;
  axis?: SplitAxis;
}): { cards: AdeCard[]; projectId: string; cardId: string; focusedSessionId: string } | null {
  const { cards, targetCardId, sourceCardId, targetSessionId = null, edge, axis } = params;
  if (targetCardId === sourceCardId) return null;
  const target = cards.find(c => c.id === targetCardId);
  const source = cards.find(c => c.id === sourceCardId);
  if (!target || !source || target.projectId !== source.projectId) return null;

  const effectiveEdge: DropEdge = edge ?? (axis === 'vertical' ? 'bottom' : 'right');
  const combined = attachTreeAtEdge(target.layout, targetSessionId, source.layout, effectiveEdge);
  if (!combined) return null;

  const keepIds = new Set(listLeafSessionIds(combined));
  const mergedSessions = [...target.sessions, ...source.sessions].filter(s => keepIds.has(s.id));
  const nextCards = cards
    .filter(c => c.id !== sourceCardId)
    .map(c =>
      c.id === targetCardId
        ? { ...c, sessions: mergedSessions, layout: combined, focusedSessionId: source.focusedSessionId, updatedAt: Date.now() }
        : c,
    );

  return {
    cards: nextCards,
    projectId: target.projectId,
    cardId: target.id,
    focusedSessionId: source.focusedSessionId,
  };
}

export function buildCombinePaneIntoCardResult(params: {
  cards: readonly AdeCard[];
  sourceCardId: string;
  sessionId: string;
  targetCardId: string;
}): { cards: AdeCard[]; projectId: string; cardId: string; focusedSessionId: string } | null {
  const { cards, sourceCardId, sessionId, targetCardId } = params;
  if (sourceCardId === targetCardId) return null;
  const source = cards.find(c => c.id === sourceCardId);
  const target = cards.find(c => c.id === targetCardId);
  if (!source || !target || source.projectId !== target.projectId) return null;
  if (countLeaves(target.layout) + 1 > MAX_CARD_PANES) return null;
  const session = source.sessions.find(s => s.id === sessionId);
  if (!session) return null;

  const combined = attachTreeAtEdge(target.layout, null, leafNode(session.id), 'right');
  if (!combined) return null;

  const remainingSourceLayout = removePane(source.layout, sessionId);
  const nextCards: AdeCard[] = [];
  for (const card of cards) {
    if (card.id === sourceCardId) {
      if (!remainingSourceLayout) continue;
      const remainingSessions = card.sessions.filter(s => s.id !== sessionId);
      const nextFocused =
        card.focusedSessionId === sessionId
          ? listLeafSessionIds(remainingSourceLayout)[0] ?? remainingSessions[0]?.id ?? ''
          : card.focusedSessionId;
      nextCards.push({
        ...card,
        sessions: remainingSessions,
        layout: remainingSourceLayout,
        focusedSessionId: nextFocused,
      });
    } else if (card.id === targetCardId) {
      nextCards.push({
        ...card,
        sessions: [...card.sessions, session],
        layout: combined,
        focusedSessionId: session.id,
        updatedAt: Date.now(),
      });
    } else {
      nextCards.push(card);
    }
  }

  return {
    cards: nextCards,
    projectId: target.projectId,
    cardId: target.id,
    focusedSessionId: session.id,
  };
}

export function buildExtractPaneResult(params: {
  cards: readonly AdeCard[];
  spaces: readonly SessionGroup[];
  sourceCardId: string;
  sessionId: string;
  spaceId: string | null;
  targetCardId?: string | null;
  placeAfter?: boolean;
}): { cards: AdeCard[]; projectId: string; cardId: string; focusedSessionId: string } | null {
  const { cards, spaces, sourceCardId, sessionId, spaceId, targetCardId = null, placeAfter = false } =
    params;
  const source = cards.find(c => c.id === sourceCardId);
  if (!source || source.sessions.length <= 1) return null;
  if (spaceId) {
    const space = spaces.find(s => s.id === spaceId);
    if (!space || space.projectId !== source.projectId) return null;
  }
  if (targetCardId) {
    const targetCard = cards.find(c => c.id === targetCardId);
    if (!targetCard || targetCard.projectId !== source.projectId) return null;
  }
  const session = source.sessions.find(s => s.id === sessionId);
  if (!session) return null;
  const nextLayout = removePane(source.layout, sessionId);
  if (!nextLayout) return null;

  const extracted: AdeCard = {
    id: makeId('card'),
    projectId: source.projectId,
    spaceId,
    title: session.title,
    sessions: [session],
    layout: leafNode(session.id),
    focusedSessionId: session.id,
    unread: false,
    updatedAt: Date.now(),
  };
  const nextSourceFocused =
    source.focusedSessionId === sessionId
      ? listLeafSessionIds(nextLayout)[0] ?? source.sessions[0]?.id ?? ''
      : source.focusedSessionId;
  const mapped = cards.map(c =>
    c.id === sourceCardId
      ? {
          ...c,
          sessions: c.sessions.filter(s => s.id !== sessionId),
          layout: nextLayout,
          focusedSessionId: nextSourceFocused,
        }
      : c,
  );
  if (targetCardId) {
    const idx = mapped.findIndex(c => c.id === targetCardId);
    if (idx >= 0) {
      mapped.splice(placeAfter ? idx + 1 : idx, 0, extracted);
      return { cards: mapped, projectId: extracted.projectId, cardId: extracted.id, focusedSessionId: session.id };
    }
  }
  return {
    cards: [extracted, ...mapped],
    projectId: extracted.projectId,
    cardId: extracted.id,
    focusedSessionId: session.id,
  };
}
