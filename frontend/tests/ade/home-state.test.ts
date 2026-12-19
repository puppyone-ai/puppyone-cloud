import { describe, expect, it } from 'vitest';
import { AdeHomeStore } from '@/features/ade/store/homeStore';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import {
  computeMachineSummary,
  deriveSessionStatus,
  projectMachineActivities,
} from '@/features/ade/store/machineActivity';
import type { AdeCard, CloudMachineCatalogItem, TranscriptSessionState } from '@/features/ade/types';
import type { AgentRun } from '@/features/agent/runtime/types';
import { leafNode } from '@/features/ade/store/paneTree';

function makeMachine(id: string): CloudMachineCatalogItem {
  return {
    id,
    orgId: 'org-1',
    name: id,
    canDelete: true,
    canManage: true,
    canWrite: true,
    canRun: true,
    isTeamSpace: false,
    sessions: [],
    sessionsLoaded: true,
    sessionsLoading: false,
  };
}

function makeCard(
  id: string,
  projectId: string,
  opts: {
    remoteId?: string | null;
    providerId?: string;
    title?: string;
    unread?: boolean;
    updatedAt?: number;
    lastState?: string | null;
  } = {},
): AdeCard {
  const sessId = `sess-${id}`;
  const updatedAt = opts.updatedAt ?? 1000;
  return {
    id,
    projectId,
    spaceId: null,
    title: opts.title ?? id,
    sessions: [
      {
        id: sessId,
        projectId,
        remoteSessionId: opts.remoteId === undefined ? `remote-${id}` : opts.remoteId,
        agentId: null,
        providerId: opts.providerId ?? 'puppyone-agent',
        title: opts.title ?? id,
        visibility: 'private',
        ownerUserId: 'u1',
        ownerName: 'U1',
        createdAt: updatedAt,
        updatedAt,
        lastState: opts.lastState ?? null,
      },
    ],
    layout: leafNode(sessId),
    focusedSessionId: sessId,
    unread: Boolean(opts.unread),
    updatedAt,
  };
}

function makeRun(state: AgentRun['state'], extra: Partial<AgentRun> = {}): AgentRun {
  return {
    id: 'run-1',
    project_id: 'A',
    session_id: 'remote-1',
    request_id: 'req-1',
    agent_id: 'agent-1',
    prompt: 'hi',
    state,
    sequence: 1,
    stop_requested: false,
    snapshot: {},
    publication: null,
    created_at: '2026-12-20T00:00:00Z',
    updated_at: '2026-12-20T00:00:00Z',
    ...extra,
  };
}

function makeTranscript(runs: AgentRun[], extra: Partial<TranscriptSessionState> = {}): TranscriptSessionState {
  return {
    sessionId: 'remote-1',
    runs,
    loading: false,
    submitting: false,
    waking: false,
    resolving: null,
    reconnecting: false,
    hasEarlier: false,
    error: null,
    draft: '',
    draftVisibility: 'private',
    attachments: [],
    ...extra,
  };
}

describe('AdeHomeStore independent bookmarks and transitions (M02 / R01)', () => {
  it('keeps chat, focused screen, temporary detail and split ratio strictly decoupled', () => {
    const store = new AdeHomeStore('home');
    expect(store.getSnapshot().view).toBe('home');
    expect(store.getSnapshot().chat).toBeNull();
    expect(store.getSnapshot().focusedProjectId).toBeNull();

    // Open chat A1, focus screen B, adjust ratio, open A file detail
    store.openChat({ projectId: 'A', cardId: 'card-a1', sessionId: 'sess-a1' });
    store.focusScreen('B');
    store.setSplitRatio(0.42);
    store.openDetail({
      kind: 'preview',
      projectId: 'A',
      cardId: 'card-a1',
      target: { projectId: 'A', path: 'report.md', name: 'report.md' },
    });

    expect(store.getSnapshot().chat?.cardId).toBe('card-a1');
    expect(store.getSnapshot().focusedProjectId).toBe('B');
    expect(store.getSnapshot().splitRatio).toBe(0.42);
    expect(store.getSnapshot().detail?.projectId).toBe('A');

    // Closing detail returns to focused screen B without touching A1
    store.closeDetail();
    expect(store.getSnapshot().detail).toBeNull();
    expect(store.getSnapshot().focusedProjectId).toBe('B');
    expect(store.getSnapshot().chat?.cardId).toBe('card-a1');

    // Clicking Home again while already in Home is a no-op
    const before = store.getSnapshot();
    store.enterHome('C');
    expect(store.getSnapshot()).toBe(before);

    // Leaving for single computer preserves bookmarks; returning restores both
    store.enterComputer();
    expect(store.getSnapshot().view).toBe('computer');
    store.enterHome('C');
    expect(store.getSnapshot().view).toBe('home');
    expect(store.getSnapshot().chat?.cardId).toBe('card-a1');
    expect(store.getSnapshot().focusedProjectId).toBe('B');
    expect(store.getSnapshot().splitRatio).toBe(0.42);
  });

  it('reconciles invalid chat and invalid screen independently without substitution (R01)', () => {
    const store = new AdeHomeStore('home');
    store.openChat({ projectId: 'A', cardId: 'card-a1' });
    store.focusScreen('B');

    // Delete card-a1 while B stays valid -> collapses chat only, keeps B focused
    store.reconcile([makeMachine('A'), makeMachine('B')], [], true, { A: true, B: true });
    expect(store.getSnapshot().chat).toBeNull();
    expect(store.getSnapshot().focusedProjectId).toBe('B');

    // Reopen A2, then revoke machine B -> returns screen to grid only, keeps A2 open
    const a2 = makeCard('card-a2', 'A');
    store.openChat({ projectId: 'A', cardId: 'card-a2' });
    store.reconcile([makeMachine('A')], [a2], true, { A: true });
    expect(store.getSnapshot().chat?.cardId).toBe('card-a2');
    expect(store.getSnapshot().focusedProjectId).toBeNull();
  });

  it('steps focus cyclically and moves keyboard cursor by grid column count', () => {
    const store = new AdeHomeStore('home');
    store.focusScreen('A');
    expect(store.stepFocus(1, ['A', 'B', 'C'])).toBe('B');
    expect(store.stepFocus(1, ['A', 'B', 'C'])).toBe('C');
    expect(store.stepFocus(1, ['A', 'B', 'C'])).toBe('A');
    expect(store.stepFocus(-1, ['A', 'B', 'C'])).toBe('C');

    store.backToGrid();
    store.setCursor('A');
    expect(store.moveCursor('down', ['A', 'B', 'C', 'D', 'E'], 2)).toBe('C');
    expect(store.moveCursor('right', ['A', 'B', 'C', 'D', 'E'], 2)).toBe('D');
    expect(store.moveCursor('up', ['A', 'B', 'C', 'D', 'E'], 2)).toBe('B');
  });
});

describe('Unified machine activity projection (M05 / L04 / L05 / L06)', () => {
  it('treats active pendingQuestion on a running turn as waiting, excluding already-accepted questions', () => {
    const waitingRun = makeRun('running', {
      questions: [
        {
          requestId: 'q-1',
          questions: [
            { header: 'Choice', question: 'Pick one', multiple: false, custom: false, options: [{ label: 'A', description: '' }] },
          ],
        },
      ],
    });
    expect(deriveSessionStatus(makeTranscript([waitingRun]))).toBe('waiting');

    const acceptedRun = makeRun('running', {
      questions: [
        {
          requestId: 'q-1',
          replyStatus: 'accepted',
          questions: [
            { header: 'Choice', question: 'Pick one', multiple: false, custom: false, options: [{ label: 'A', description: '' }] },
          ],
        },
      ],
    });
    expect(deriveSessionStatus(makeTranscript([acceptedRun]))).toBe('running');
  });

  it('uses persisted lastState for unopened chats without letting stale lastState revive terminal runs', () => {
    expect(deriveSessionStatus(undefined, { lastState: 'waiting_approval' })).toBe('waiting');
    expect(deriveSessionStatus(undefined, { lastState: 'running' })).toBe('running');
    expect(deriveSessionStatus(undefined, { lastState: 'succeeded' })).toBeNull();
    expect(deriveSessionStatus(undefined, { lastState: 'unknown_future' })).toBeNull();

    // Terminal live run beats stale persisted running lastState
    const done = makeTranscript([makeRun('succeeded')]);
    expect(deriveSessionStatus(done, { lastState: 'running' })).toBeNull();
  });

  it('deduplicates by agent, prioritizes waiting-only display and applies narrow caps', () => {
    const c1 = makeCard('c1', 'A', { providerId: 'claude', updatedAt: 100 });
    const c2 = makeCard('c2', 'A', { providerId: 'claude', updatedAt: 300 });
    const c3 = makeCard('c3', 'A', { providerId: 'codex', updatedAt: 200 });
    const c4 = makeCard('c4', 'A', { providerId: 'puppyone-agent', updatedAt: 250, unread: true });

    const transcripts: Record<string, TranscriptSessionState> = {
      'sess-c1': makeTranscript([makeRun('waiting_approval')]),
      'sess-c2': makeTranscript([makeRun('running')]),
      'sess-c3': makeTranscript([makeRun('running')]),
    };

    const summary = computeMachineSummary([c1, c2, c3, c4], 'A', transcripts);
    expect(summary).toEqual({ count: 4, mark: 'waiting', running: 2, waiting: 1, failed: 0, unread: 1 });

    // Waiting wins over newer running card for same agent 'claude', and hides non-waiting items
    const wide = projectMachineActivities([c1, c2, c3, c4], 'A', transcripts, { narrow: false });
    expect(wide.hasWaiting).toBe(true);
    expect(wide.activities).toHaveLength(1);
    expect(wide.activities[0]?.cardId).toBe('c1');
    expect(wide.activities[0]?.agentKey).toBe('claude');

    // Without waiting, shows up to 3 (or 2 when narrow) sorted by priority then recency
    const noWait = projectMachineActivities([c2, c3, c4], 'A', {
      'sess-c2': makeTranscript([makeRun('running')]),
      'sess-c3': makeTranscript([makeRun('running')]),
    });
    expect(noWait.activities.map(a => a.cardId)).toEqual(['c2', 'c3', 'c4']);
    const narrow = projectMachineActivities(
      [c2, c3, c4],
      'A',
      { 'sess-c2': makeTranscript([makeRun('running')]), 'sess-c3': makeTranscript([makeRun('running')]) },
      { narrow: true },
    );
    expect(narrow.activities.map(a => a.cardId)).toEqual(['c2', 'c3']);
  });

  it('C03: marks active card unread while collapsed in Home and clears unread only when visibly read', () => {
    const library = new AdeLibraryStore('c03-test');
    const card = library.createBlankCard('A', null);
    library.bindRemoteSession(card.id, card.focusedSessionId, {
      remoteSessionId: 'remote-a1',
      agentId: 'puppyone-agent',
      title: 'A1',
    });

    // Collapse chat in Home -> active.cardId is still card.id, but readingCard is null.
    library.setReadingCard(null);
    library.markCardUnread(card.id);
    expect(library.getSnapshot().cards.find(c => c.id === card.id)?.unread).toBe(true);

    // Reopening chat sets readingCard = card.id -> clears unread.
    library.setReadingCard(card.id);
    expect(library.getSnapshot().cards.find(c => c.id === card.id)?.unread).toBe(false);
  });
});
