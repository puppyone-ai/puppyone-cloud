import { numberToHex } from '../computer/computerShapes';
import type { AdeCard, AdeSpace, SidebarStatusPriority } from '../types';

export type ContextMenuState =
  | { kind: 'machine'; projectId: string; x: number; y: number }
  | { kind: 'card'; cardId: string; x: number; y: number }
  | { kind: 'space'; spaceId: string; x: number; y: number }
  | null;

export type GuideCap = 'first' | 'middle' | 'last' | 'only';

export type CardDropPosition = 'before' | 'into' | 'after';

export interface PaneDragPayload {
  cardId: string;
  sessionId: string;
}

export function hasPaneDragType(event: React.DragEvent): boolean {
  return Array.from(event.dataTransfer.types).includes('application/x-puppyone-ade-pane');
}

export function parsePaneDragPayload(event: React.DragEvent): PaneDragPayload | null {
  const raw = event.dataTransfer.getData('application/x-puppyone-ade-pane');
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<PaneDragPayload>;
    if (typeof parsed.cardId === 'string' && typeof parsed.sessionId === 'string') {
      return { cardId: parsed.cardId, sessionId: parsed.sessionId };
    }
  } catch {
    // Ignore malformed payload.
  }
  return null;
}

export function guideCapFor(index: number, total: number): GuideCap {
  if (total <= 1) return 'only';
  if (index === 0) return 'first';
  if (index === total - 1) return 'last';
  return 'middle';
}

/** Exact port of Rust `theme::sidebar_machine_name(color, dark)` (62% tint in dark). */
export function machineNameColor(color: number, dark: boolean): string {
  const rawHex = numberToHex(color);
  if (!dark) return rawHex;
  return `color-mix(in srgb, ${rawHex} 62%, var(--po-text) 38%)`;
}

/** Stable across split focus changes: explicit title > first non-empty session title > "New chat". */
export function cardDisplayTitle(card: AdeCard): string {
  if (card.title) return card.title;
  const titled = card.sessions.find(s => Boolean(s.title?.trim()));
  return titled?.title || 'New chat';
}

export function cardMatchesQuery(
  card: AdeCard,
  spaces: readonly AdeSpace[],
  normalizedQuery: string,
): boolean {
  if (!normalizedQuery) return true;
  if (card.title && card.title.toLowerCase().includes(normalizedQuery)) return true;
  if (card.sessions.some(s => s.title && s.title.toLowerCase().includes(normalizedQuery))) {
    return true;
  }
  if (card.spaceId) {
    const space = spaces.find(sp => sp.id === card.spaceId);
    if (space && space.name.toLowerCase().includes(normalizedQuery)) return true;
  }
  return false;
}

const STATUS_WEIGHTS: Record<SidebarStatusPriority, number> = {
  waiting: 4,
  running: 3,
  failed: 2,
  unread: 1,
};

export function resolveCardStatus(
  card: AdeCard,
  getSessionStatus: (sessionId: string) => SidebarStatusPriority | null,
): SidebarStatusPriority | null {
  const isBlank = card.sessions.length === 1 && card.sessions[0]?.remoteSessionId === null;
  if (isBlank) return null;
  let best: SidebarStatusPriority | null = card.unread ? 'unread' : null;
  for (const s of card.sessions) {
    const st = getSessionStatus(s.id);
    if (st && (!best || STATUS_WEIGHTS[st] > STATUS_WEIGHTS[best])) best = st;
  }
  return best;
}

export function isCardBusy(
  card: AdeCard,
  getSessionStatus: (sessionId: string) => SidebarStatusPriority | null,
): boolean {
  const st = resolveCardStatus(card, getSessionStatus);
  return st === 'running' || st === 'waiting';
}

export interface SpaceStatusCounts {
  running: number;
  waiting: number;
  failed: number;
  unread: number;
}

export function computeSpaceStatusCounts(
  cards: readonly AdeCard[],
  getSessionStatus: (sessionId: string) => SidebarStatusPriority | null,
): SpaceStatusCounts {
  const counts: SpaceStatusCounts = { running: 0, waiting: 0, failed: 0, unread: 0 };
  for (const card of cards) {
    const st = resolveCardStatus(card, getSessionStatus);
    if (st) counts[st] += 1;
  }
  return counts;
}
