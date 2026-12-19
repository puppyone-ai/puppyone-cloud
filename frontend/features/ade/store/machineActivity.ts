import { pendingQuestion, runActive } from '@/features/agent/runtime/types';
import type {
  AdeCard,
  AdeSessionRef,
  MachineSummary,
  SidebarStatusPriority,
  TranscriptSessionState,
} from '../types';
import { isCardListed } from './libraryPersistence';

export interface MachineActivityItem {
  cardId: string;
  sessionId: string;
  agentKey: string;
  title: string;
  mark: SidebarStatusPriority | null;
  updatedAt: number;
}

export function statusWeight(status: SidebarStatusPriority | null): number {
  switch (status) {
    case 'waiting':
      return 4;
    case 'running':
      return 3;
    case 'failed':
      return 2;
    case 'unread':
      return 1;
    default:
      return 0;
  }
}

function mapPersistedLastState(lastState: string | null | undefined): SidebarStatusPriority | null {
  if (!lastState) return null;
  const normalized = lastState.trim().toLowerCase().replaceAll('-', '_');
  if (normalized === 'waiting_approval' || normalized === 'waiting_question' || normalized === 'waiting_input') {
    return 'waiting';
  }
  if (normalized === 'queued' || normalized === 'running' || normalized === 'publishing') {
    return 'running';
  }
  if (normalized === 'failed' || normalized === 'conflict' || normalized === 'outcome_unknown') {
    return 'failed';
  }
  return null;
}

function deriveLiveTranscriptStatus(tr: TranscriptSessionState): SidebarStatusPriority | null {
  const tail = tr.runs.at(-1);
  if (tail?.state === 'waiting_approval' || Boolean(pendingQuestion(tail))) return 'waiting';
  if (tr.submitting || tr.waking || Boolean(tr.pending) || runActive(tail)) return 'running';
  const failedRun =
    tail?.state === 'failed' || tail?.state === 'conflict' || tail?.state === 'outcome_unknown';
  if (failedRun || Boolean(tr.error)) return 'failed';
  return null;
}

/**
 * Derive a session's sidebar/Home status priority (M05 / L04 / L06).
 * Live or loaded transcript ALWAYS beats persisted `lastState`.
 */
export function deriveSessionStatus(
  tr: TranscriptSessionState | undefined,
  sessionRef?: Pick<AdeSessionRef, 'lastState'> | null,
): SidebarStatusPriority | null {
  const hasLive = Boolean(
    tr && (tr.runs.length > 0 || tr.submitting || tr.waking || Boolean(tr.error) || tr.pending),
  );
  if (hasLive && tr) return deriveLiveTranscriptStatus(tr);
  return mapPersistedLastState(sessionRef?.lastState);
}

/** Resolve canonical agent badge key for activity deduplication and icons. */
export function resolveSessionAgentKey(session: Pick<AdeSessionRef, 'providerId' | 'agentId'>): string {
  const raw = (session.providerId || session.agentId || 'puppyone').trim().toLowerCase();
  if (!raw || raw === 'puppyone' || raw === 'puppyone-agent' || raw === 'puppyone_agent' || raw === 'default') {
    return 'puppyone';
  }
  if (raw.includes('claude')) return 'claude';
  if (raw.includes('codex') || raw.includes('openai')) return 'codex';
  if (raw.includes('copilot')) return 'github-copilot';
  return raw;
}

export function deriveCardMark(
  card: AdeCard,
  transcripts: Readonly<Record<string, TranscriptSessionState>>,
): SidebarStatusPriority | null {
  let cardMark: SidebarStatusPriority | null = card.unread ? 'unread' : null;
  for (const s of card.sessions) {
    const st = deriveSessionStatus(transcripts[s.id], s);
    if (statusWeight(st) > statusWeight(cardMark)) cardMark = st;
  }
  return cardMark;
}

/** Unified machine status summary shared by left sidebar and Home cards. */
export function computeMachineSummary(
  cards: readonly AdeCard[],
  projectId: string,
  transcripts: Readonly<Record<string, TranscriptSessionState>>,
): MachineSummary {
  const projectCards = cards.filter(c => c.projectId === projectId && isCardListed(c));
  let running = 0;
  let waiting = 0;
  let failed = 0;
  let unread = 0;
  let topMark: SidebarStatusPriority | null = null;

  for (const card of projectCards) {
    const cardMark = deriveCardMark(card, transcripts);
    if (cardMark === 'waiting') waiting += 1;
    else if (cardMark === 'running') running += 1;
    else if (cardMark === 'failed') failed += 1;
    else if (cardMark === 'unread') unread += 1;
    if (statusWeight(cardMark) > statusWeight(topMark)) topMark = cardMark;
  }

  return { count: projectCards.length, mark: topMark, running, waiting, failed, unread };
}

/**
 * Project a computer's visible agent activities for Home cards.
 *
 * Rules (Rust `agent_sidebar/overview.rs` + `overview/grid.rs` + §4.1):
 * - Deduplicate by agent key: keep highest priority mark; on ties keep most recently updated card.
 * - Sort by mark weight descending, then `updatedAt` descending.
 * - If any activity is waiting, show ONLY waiting activities (max 2, or max 1 when narrow).
 * - Otherwise show up to 3 activities (max 2 when narrow).
 */
export function projectMachineActivities(
  cards: readonly AdeCard[],
  projectId: string,
  transcripts: Readonly<Record<string, TranscriptSessionState>>,
  options: { narrow?: boolean } = {},
): {
  activities: MachineActivityItem[];
  allActivities: MachineActivityItem[];
  latestActivityAt: number | null;
  hasWaiting: boolean;
} {
  const projectCards = cards.filter(c => c.projectId === projectId && isCardListed(c));
  const byAgent = new Map<string, MachineActivityItem>();
  let latestActivityAt: number | null = null;
  let hasWaiting = false;

  for (const card of projectCards) {
    if (card.updatedAt && (latestActivityAt === null || card.updatedAt > latestActivityAt)) {
      latestActivityAt = card.updatedAt;
    }
    const primary =
      card.sessions.find(s => s.id === card.focusedSessionId) ?? card.sessions[0];
    if (!primary) continue;

    const mark = deriveCardMark(card, transcripts);
    if (mark === 'waiting') hasWaiting = true;

    const agentKey = resolveSessionAgentKey(primary);
    const title = (card.title || primary.title || '').trim();
    const candidate: MachineActivityItem = {
      cardId: card.id,
      sessionId: primary.id,
      agentKey,
      title,
      mark,
      updatedAt: card.updatedAt || primary.updatedAt,
    };

    const existing = byAgent.get(agentKey);
    if (!existing) {
      byAgent.set(agentKey, candidate);
    } else {
      const candW = statusWeight(candidate.mark);
      const prevW = statusWeight(existing.mark);
      if (candW > prevW || (candW === prevW && candidate.updatedAt > existing.updatedAt)) {
        byAgent.set(agentKey, candidate);
      }
    }
  }

  const sorted = [...byAgent.values()].sort(
    (a, b) => statusWeight(b.mark) - statusWeight(a.mark) || b.updatedAt - a.updatedAt,
  );
  const narrow = Boolean(options.narrow);
  const activities = hasWaiting
    ? sorted.filter(a => a.mark === 'waiting').slice(0, narrow ? 1 : 2)
    : sorted.slice(0, narrow ? 2 : 3);

  return { activities, allActivities: sorted, latestActivityAt, hasWaiting };
}
