/**
 * The member's own CLI chats (Codex, Claude Code, GitHub Copilot) on a cloud
 * computer: streaming turns in this tab and the cloud-synced record the
 * desktop reads too (`/agent-compute/sessions`, desktop `ByoSessionRecord`).
 * Owned by {@link AdeMachinePool}, which routes BYO chats here.
 */
import type { AgentRun, AgentSession } from '@/features/agent/runtime/types';
import { getWorkspacePreferences } from '@/lib/workspacePreferences';
import type { TranscriptSessionState } from '../types';
import type { AdeLibraryStore } from './libraryStore';
import { formatError, loadByoPrefs, mergeRun, sortRuns } from './machinePoolHelpers';
import { parseCliAgentId } from '../byo/api';
import {
  applyByoUpdate,
  finishByoRun,
  getByoSession,
  isByoSessionId,
  newByoRunId,
  newByoSessionId,
  pendingByoRun,
  putByoSession,
  type ByoSessionRecord,
  type ByoSessionSummary,
} from '../byo/byoRecord';
import { byoStore } from '../byo/byoStore';
import { byoErrorText } from '../byo/errors';
import { startByoTurn, type ByoTurnHandle } from '../byo/byoTurn';
import { adeT, currentAdeLanguage } from '../i18n';

const BYO_FLUSH_MS = 50;

/** A BYO chat in the sidebar reads like any other remote session. */
export function byoSummaryToSession(summary: ByoSessionSummary, ownerUserId: string | null): AgentSession {
  return {
    id: summary.sessionId,
    agent_id: summary.cli,
    title: summary.title || null,
    mode: 'byo',
    visibility: 'private',
    owner_user_id: ownerUserId,
    created_at: summary.createdAt || new Date(summary.updatedAtMs || Date.now()).toISOString(),
    updated_at: summary.updatedAt || new Date(summary.updatedAtMs || Date.now()).toISOString(),
  };
}

/** What the pool lends the BYO chats. */
export interface ByoChatHost {
  readonly library: AdeLibraryStore;
  currentUserId(): string | null;
  getTranscript(localSessionId: string): TranscriptSessionState;
  patchTranscript(localSessionId: string, patch: Partial<TranscriptSessionState>): void;
  cacheRuns(remoteSessionId: string, runs: AgentRun[]): void;
  cachedRuns(remoteSessionId: string): AgentRun[] | undefined;
  clearDraft(localSessionId: string): void;
}

export class ByoChats {
  /** Live turns by local session id. */
  private turns = new Map<string, ByoTurnHandle>();
  /** Records by remote session id (cloud-synced, desktop wire format). */
  private records = new Map<string, ByoSessionRecord>();

  constructor(private readonly host: ByoChatHost) {}

  /** True while a turn of this chat is running in this tab. */
  hasLiveTurn(localSessionId: string): boolean {
    return this.turns.has(localSessionId);
  }

  /** Stops this chat's live turn; false when there is none. */
  stop(localSessionId: string): boolean {
    const turn = this.turns.get(localSessionId);
    turn?.stop();
    return Boolean(turn);
  }

  abort(localSessionIds: readonly string[]) {
    for (const id of localSessionIds) {
      this.turns.get(id)?.stop();
      this.turns.delete(id);
    }
  }

  dispose() {
    for (const turn of this.turns.values()) turn.stop();
    this.turns.clear();
  }

  async send(
    params: {
      cardId: string;
      localSessionId: string;
      projectId: string;
      remoteSessionId: string | null;
    },
    prompt: string,
    state: TranscriptSessionState,
  ): Promise<boolean> {
    const cli = parseCliAgentId(state.personalAgentId);
    if (!cli) {
      this.host.patchTranscript(params.localSessionId, { submitting: false, error: adeT('run.pickAgent') });
      return false;
    }
    const sessionId =
      params.remoteSessionId && isByoSessionId(params.remoteSessionId) ? params.remoteSessionId : newByoSessionId();
    const now = new Date();
    const record: ByoSessionRecord = this.records.get(sessionId) ?? {
      sessionId,
      projectId: params.projectId,
      cli,
      model: null,
      reasoningEffort: null,
      title: prompt.slice(0, 80),
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      updatedAtMs: now.getTime(),
      nextSeq: 1,
      providerSessions: {},
      runs: [],
    };
    record.cli = cli;
    record.model = state.model ?? null;
    record.reasoningEffort = state.reasoningEffort ?? null;
    if (!record.title) record.title = prompt.slice(0, 80);
    this.records.set(sessionId, record);

    const runId = newByoRunId();
    let run = pendingByoRun({
      runId,
      sessionId,
      projectId: params.projectId,
      cli,
      prompt,
      sequence: record.nextSeq,
      userId: this.host.currentUserId(),
    });
    record.nextSeq += 1;
    record.runs = [...record.runs, run];

    this.host.clearDraft(params.localSessionId);
    this.host.patchTranscript(params.localSessionId, {
      sessionId,
      runs: mergeRun(state.runs, run),
      draft: '',
      attachments: [],
      submitting: false,
      waking: false,
      error: null,
    });
    this.host.library.bindRemoteSession(params.cardId, params.localSessionId, {
      remoteSessionId: sessionId,
      agentId: cli,
      title: record.title,
      visibility: 'private',
      ownerUserId: this.host.currentUserId(),
    });
    void this.persist(record);

    let flushTimer: ReturnType<typeof setTimeout> | null = null;
    const flush = () => {
      flushTimer = null;
      this.acceptRun(params.localSessionId, record, run);
    };
    const handle = startByoTurn({
      projectId: params.projectId,
      runId,
      vmKnownRunning: byoStore.get(params.projectId).vmRunning,
      request: {
        cli,
        prompt,
        model: record.model,
        effort: record.reasoningEffort,
        providerSessionId: record.providerSessions[cli] ?? null,
      },
      onPhase: phase => {
        this.host.patchTranscript(params.localSessionId, { waking: phase === 'waking' });
      },
      onUpdate: update => {
        if (update.kind === 'session_ready') {
          record.providerSessions = { ...record.providerSessions, [cli]: update.providerSessionId };
          void this.persist(record);
          return;
        }
        run = applyByoUpdate(run, update);
        if (!flushTimer) flushTimer = setTimeout(flush, BYO_FLUSH_MS);
      },
    });
    this.turns.set(params.localSessionId, handle);

    void handle.done.then(outcome => {
      if (flushTimer) clearTimeout(flushTimer);
      const lang = currentAdeLanguage(getWorkspacePreferences().adeLanguage);
      run = finishByoRun(
        run,
        outcome.kind === 'failed' ? { ...outcome, message: byoErrorText(outcome.message, lang) } : outcome,
      );
      this.acceptRun(params.localSessionId, record, run);
      if (this.turns.get(params.localSessionId) === handle) this.turns.delete(params.localSessionId);
      this.host.patchTranscript(params.localSessionId, { waking: false });
      void this.persist(record);
      const card = this.host.library.getSnapshot().cards.find(c => c.sessions.some(s => s.id === params.localSessionId));
      if (card) this.host.library.markCardUnread(card.id);
    });
    return true;
  }

  private acceptRun(localSessionId: string, record: ByoSessionRecord, run: AgentRun) {
    record.runs = record.runs.some(r => r.id === run.id)
      ? record.runs.map(r => (r.id === run.id ? run : r))
      : [...record.runs, run];
    const current = this.host.getTranscript(localSessionId);
    const merged = mergeRun(current.runs, run);
    this.host.cacheRuns(record.sessionId, merged);
    this.host.patchTranscript(localSessionId, { runs: merged });
  }

  /** Writes the record to the cloud so the desktop and other tabs see it. */
  private async persist(record: ByoSessionRecord) {
    const now = new Date();
    record.updatedAt = now.toISOString();
    record.updatedAtMs = Math.max(now.getTime(), record.updatedAtMs + 1);
    try {
      await putByoSession({ ...record, runs: [...record.runs] });
    } catch {
      // The next turn writes again; the transcript stays in this tab.
    }
  }

  /** Opens a BYO chat from its cloud record (started here or on the desktop). */
  async load(localSessionId: string, projectId: string, sessionId: string) {
    const cached = this.host.cachedRuns(sessionId);
    this.host.patchTranscript(localSessionId, {
      sessionId,
      providerKind: 'byo',
      ...(cached ? { runs: cached, loading: false } : { loading: true }),
      error: null,
    });
    if (this.turns.has(localSessionId)) {
      this.host.patchTranscript(localSessionId, { loading: false });
      return;
    }
    try {
      const record = await getByoSession(projectId, sessionId);
      if (!record) {
        this.host.patchTranscript(localSessionId, { loading: false });
        return;
      }
      this.records.set(sessionId, record);
      const runs = sortRuns(record.runs);
      this.host.cacheRuns(sessionId, runs);
      const prefs = loadByoPrefs(record.cli);
      this.host.patchTranscript(localSessionId, {
        sessionId,
        runs,
        loading: false,
        hasEarlier: false,
        providerKind: 'byo',
        personalAgentId: record.cli,
        model: record.model ?? prefs.model,
        reasoningEffort: record.reasoningEffort ?? prefs.effort,
      });
    } catch (error) {
      this.host.patchTranscript(localSessionId, { loading: false, error: formatError(error) });
    }
  }

}

