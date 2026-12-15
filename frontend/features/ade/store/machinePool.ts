'use client';

import { apiRawRequest } from '@/lib/apiClient';
import { adeT } from '../i18n';
import { chatAppsApi } from '../chatApps/api';
import { workspaceEndpoint, type LiveWorkspace } from '@/lib/workspaceFiles';
import { WebAgentClient } from '@/features/agent/runtime/client';
import {
  AgentProtocolError,
  runActive,
  runCanApprove,
  type AgentRun,
  type AgentSession,
  type SessionVisibility,
} from '@/features/agent/runtime/types';
import type {
  AdeSessionRef,
  ComputeState,
  MachinePresence,
  StagedImageAttachment,
  TranscriptSessionState,
  WorkbenchMemberPresence,
  WorkbenchSandboxInfo,
} from '../types';
import type { AdeLibraryStore } from './libraryStore';

import {
  TRANSCRIPT_LRU_MAX,
  TYPING_WAKE_DEBOUNCE_MS,
  createEmptyTranscript,
  formatError,
  getErrorStatus,
  isWorkbenchStaleError,
  loadByoPrefs,
  loadModelPrefs,
  loadPersistedSwrCache,
  mergeRun,
  remainingDraft,
  submissionAttempt,
  turnPayload,
  type SendMessage,
  type SubmissionAttempt, type SubmissionTarget, type SentDraft,
  saveByoPrefs,
  saveModelPrefs,
  savePersistedSwrCache,
  type MachinePoolSnapshot,
  type WorkbenchStatusPayload,
} from './machinePoolHelpers';
import { createWorkbenchReader, runSseObservationLoop, runWorkbenchWakeFlow } from './machinePoolNetwork';
import { controlFeedback, decisionKey, LiveApprovalQueue, readSessionRuns, sendRunControl } from './machinePoolRun';
import { parseCliAgentId, type CliAgentId } from '../byo/api';

export { byoSummaryToSession } from './byoChats';

export { createEmptyTranscript, type MachinePoolSnapshot } from './machinePoolHelpers';

/**
 * Dual-Plane Cloud MachinePool (mirroring Rust `machine_pool.rs`):
 * - Plane 1 (Control Plane): 0ms cached history, session sync, SSE observation,
 *   visibility toggle, takeover, approvals — never wakes a sandbox.
 * - Plane 2 (Compute Plane): single-flight `ensureWorkbench`, `IntentWakeRouter`,
 *   auto-retry on `workbench_stale`.
 */
export class AdeMachinePool {
  private listeners = new Set<() => void>();
  private snapshot: MachinePoolSnapshot = {
    compute: {},
    workspaces: {},
    sandbox: {},
    defaultAgentIds: {},
    presence: {},
    transcripts: {},
    sessionsLoading: {},
    sessionsLoaded: {},
    revision: 0,
  };
  private transcriptLru = loadPersistedSwrCache();
  private wakeInFlight = new Map<string, Promise<string | null>>();
  private readonly readWorkbench = createWorkbenchReader((projectId, payload) =>
    this.recordWorkbenchPayload(projectId, payload),
  );
  private typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private sseControllers = new Map<string, AbortController>();
  private readonly failedSubmissions = new Map<string, SubmissionAttempt>();
  private readonly approvals = new Map<string, LiveApprovalQueue>();
  private readonly historyLoads = new Map<string, AbortController>();
  private publishedRuns = new Set<string>();
  private readonly wakeControllers = new Map<string, AbortController>();
  private disposed = false;
  private unsubMachine: () => void;
  private presenceUnsupported = false;
  private currentUserId: string | null = null;
  private onCommittedCallbacks = new Set<(projectId: string) => void>();
  private unsubRemovedSessions: () => void;

  constructor(private readonly library: AdeLibraryStore) {
    this.unsubMachine = library.onMachineRemoved(project => {
      clearTimeout(this.typingTimers.get(project));
      this.typingTimers.delete(project);
      this.wakeControllers.get(project)?.abort();
      this.setCompute(project, { status: 'cold' });
    });
    this.unsubRemovedSessions = library.onSessionsRemoved(ids => {
      this.abortSessions(ids);
    });
  }

  setCurrentUserId(userId: string | null) {
    this.currentUserId = userId;
  }

  abortSessions(sessionLocalIds: readonly string[]) {
    if (sessionLocalIds.length === 0) return;
    let changed = false;
    const nextTranscripts = { ...this.snapshot.transcripts };
    for (const id of sessionLocalIds) {
      this.failedSubmissions.delete(id);
      this.library.recovery.remove(id);
      this.approvals.delete(id);
      this.historyLoads.get(id)?.abort();
      this.historyLoads.delete(id);
      const ctrl = this.sseControllers.get(id);
      if (ctrl) {
        ctrl.abort();
        this.sseControllers.delete(id);
      }
      if (id in nextTranscripts) {
        for (const att of nextTranscripts[id].attachments) {
          if (att.previewUrl.startsWith('blob:')) URL.revokeObjectURL(att.previewUrl);
        }
        delete nextTranscripts[id];
        changed = true;
      }
    }
    if (changed) {
      this.emit({ transcripts: nextTranscripts });
    }
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): MachinePoolSnapshot => this.snapshot;

  onPublicationCommitted(cb: (projectId: string) => void): () => void {
    this.onCommittedCallbacks.add(cb);
    return () => {
      this.onCommittedCallbacks.delete(cb);
    };
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.unsubRemovedSessions();
    this.unsubMachine();
    for (const ctrl of this.wakeControllers.values()) ctrl.abort();
    for (const tr of Object.values(this.snapshot.transcripts)) {
      for (const att of tr.attachments) {
        if (att.previewUrl.startsWith('blob:')) URL.revokeObjectURL(att.previewUrl);
      }
    }
    for (const timer of this.typingTimers.values()) clearTimeout(timer);
    this.typingTimers.clear();
    for (const ctrl of this.sseControllers.values()) ctrl.abort();
    this.sseControllers.clear();
    for (const ctrl of this.historyLoads.values()) ctrl.abort();
    this.historyLoads.clear();
    this.failedSubmissions.clear();
    this.approvals.clear();
  }

  private emit(patch: Partial<Omit<MachinePoolSnapshot, 'revision'>>) {
    if (this.disposed) return;
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      revision: this.snapshot.revision + 1,
    };
    for (const listener of this.listeners) listener();
  }

  private patchTranscript(localSessionId: string, patch: Partial<TranscriptSessionState>) {
    const prev = this.getTranscript(localSessionId);
    const next = { ...prev, ...patch };
    if ('draft' in patch || 'attachments' in patch) {
      this.library.setDraftPresent(localSessionId, Boolean(next.draft || next.attachments.length));
    }
    this.emit({
      transcripts: {
        ...this.snapshot.transcripts,
        [localSessionId]: next,
      },
    });
  }

  private setCompute(projectId: string, state: ComputeState) {
    this.emit({
      compute: { ...this.snapshot.compute, [projectId]: state },
    });
  }

  // sessionStorage survives sign-out. Session ids alone are not globally unique.
  private transcriptKey(projectId: string, remoteSessionId: string) {
    return JSON.stringify([this.currentUserId, projectId, remoteSessionId]);
  }

  private cacheRuns(projectId: string, remoteSessionId: string, runs: AgentRun[]) {
    const key = this.transcriptKey(projectId, remoteSessionId);
    this.transcriptLru.delete(key);
    this.transcriptLru.set(key, runs);
    if (this.transcriptLru.size > TRANSCRIPT_LRU_MAX) {
      const oldest = this.transcriptLru.keys().next().value;
      if (oldest) this.transcriptLru.delete(oldest);
    }
    savePersistedSwrCache(this.transcriptLru);
  }

  getTranscript(localSessionId: string): TranscriptSessionState {
    const existing = this.snapshot.transcripts[localSessionId];
    if (existing) return existing;
    const savedDraft = this.library.recovery.draft(localSessionId);
    const base = createEmptyTranscript();
    return savedDraft ? { ...base, draft: savedDraft } : base;
  }

  getComputeState(projectId: string): ComputeState {
    return this.snapshot.compute[projectId] ?? { status: 'cold' };
  }

  setDraft(localSessionId: string, projectId: string, draft: string) {
    const card = this.library.getSnapshot().cards.find(c => c.projectId === projectId && c.sessions.some(s => s.id === localSessionId));
    this.library.recovery.setDraft(localSessionId, draft, card?.sessions.find(s => s.id === localSessionId));
    this.patchTranscript(localSessionId, { draft });
    if (draft.trim().length > 0) {
      this.notifyTypingIntent(projectId);
    }
  }

  setSessionModel(localSessionId: string, model: string | null) {
    const state = this.getTranscript(localSessionId);
    if (state.providerKind === 'byo' && state.personalAgentId) {
      saveByoPrefs(state.personalAgentId, { model, effort: state.reasoningEffort ?? null });
    } else {
      saveModelPrefs({ ...loadModelPrefs(), model });
    }
    this.patchTranscript(localSessionId, { model });
  }

  setSessionReasoningEffort(localSessionId: string, effort: string) {
    const state = this.getTranscript(localSessionId);
    if (state.providerKind === 'byo' && state.personalAgentId) {
      saveByoPrefs(state.personalAgentId, { model: state.model ?? null, effort });
    } else if (['none', 'low', 'medium', 'high', 'max'].includes(effort)) {
      saveModelPrefs({ ...loadModelPrefs(), reasoningEffort: effort as 'none' | 'low' | 'medium' | 'high' | 'max' });
    }
    this.patchTranscript(localSessionId, { reasoningEffort: effort });
  }

  /** Picks the chat's Agent; each provider brings back its own last model + effort. */
  setSessionProvider(
    localSessionId: string,
    providerKind: 'hosted' | 'byo',
    personalAgentId: CliAgentId | null = null,
  ) {
    if (providerKind === 'byo' && personalAgentId) {
      const prefs = loadByoPrefs(personalAgentId);
      this.patchTranscript(localSessionId, {
        providerKind,
        personalAgentId,
        model: prefs.model,
        reasoningEffort: prefs.effort,
      });
      return;
    }
    const prefs = loadModelPrefs();
    this.patchTranscript(localSessionId, {
      providerKind: 'hosted',
      personalAgentId: null,
      model: prefs.model,
      reasoningEffort: prefs.reasoningEffort,
    });
  }

  /** True while a BYO turn of this chat is running in this tab. */
  hasLiveByoTurn(localSessionId: string): boolean {
    const tr = this.getTranscript(localSessionId);
    return tr.providerKind === 'byo' && runActive(tr.runs.at(-1));
  }

  setDraftVisibility(localSessionId: string, visibility: SessionVisibility) {
    this.patchTranscript(localSessionId, { draftVisibility: visibility });
  }

  addAttachments(localSessionId: string, incoming: StagedImageAttachment[]) {
    const current = this.getTranscript(localSessionId).attachments;
    const exists = !this.disposed && this.library.getSnapshot().cards.some(c => c.sessions.some(s => s.id === localSessionId));
    const accepted = exists ? incoming.slice(0, Math.max(0, 4 - current.length)) : [];
    for (const att of incoming.slice(accepted.length)) {
      if (att.previewUrl.startsWith('blob:')) URL.revokeObjectURL(att.previewUrl);
    }
    if (accepted.length) this.patchTranscript(localSessionId, { attachments: [...current, ...accepted] });
  }

  removeAttachment(localSessionId: string, attachmentId: string) {
    const current = this.getTranscript(localSessionId).attachments;
    const removed = current.find(a => a.id === attachmentId);
    if (removed?.previewUrl.startsWith('blob:')) {
      URL.revokeObjectURL(removed.previewUrl);
    }
    this.patchTranscript(localSessionId, {
      attachments: current.filter(a => a.id !== attachmentId),
    });
  }

  clearError(localSessionId: string) {
    this.failedSubmissions.delete(localSessionId);
    this.patchTranscript(localSessionId, { error: null });
  }

  /** Plane 1: Session sync via owner-only Host proxy — 0 sandbox wake, never loops on error. */
  async syncMachineSessions(projectId: string, force = false): Promise<AgentSession[]> {
    if (this.disposed || this.library.machineRemoved(projectId) || this.snapshot.sessionsLoading[projectId]) return [];
    if (!force && this.snapshot.sessionsLoaded[projectId]) return [];
    this.emit({
      sessionsLoading: { ...this.snapshot.sessionsLoading, [projectId]: true },
    });
    try {
      const client = new WebAgentClient(projectId);
      const [agentIds, hostSessions, origins] = await Promise.all([
        client.projectAgents().catch(() => [] as string[]),
        client.projectSessions(),
        chatAppsApi.origins(projectId).catch(() => null),
      ]);
      if (this.disposed || this.library.machineRemoved(projectId)) return [];
      const defaultAgentId = agentIds[0] ?? null;
      const deduped = new Map<string, AgentSession>();
      for (const item of hostSessions) deduped.set(item.id, item);
      const sessions = [...deduped.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      this.library.mergeRemoteSessions(projectId, sessions, this.currentUserId);
      this.emit({
        // Origin is immutable even after a channel is removed or its route
        // rotates. Keep exact historical lookups outside the recent index.
        ...(origins && { slackOrigins: { ...this.snapshot.slackOrigins, [projectId]:
          new Map([...this.snapshot.slackOrigins?.[projectId] ?? [], ...origins]) } }),
        defaultAgentIds: { ...this.snapshot.defaultAgentIds, [projectId]: defaultAgentId },
        sessionsLoading: { ...this.snapshot.sessionsLoading, [projectId]: false },
        sessionsLoaded: { ...this.snapshot.sessionsLoaded, [projectId]: true },
      });
      return sessions;
    } catch {
      this.emit({
        sessionsLoading: { ...this.snapshot.sessionsLoading, [projectId]: false },
        sessionsLoaded: { ...this.snapshot.sessionsLoaded, [projectId]: true },
      });
      return [];
    }
  }

  private sessionBusy(id: string) {
    const current = this.snapshot.transcripts[id];
    return this.disposed || this.sseControllers.has(id) || current?.submitting || current?.resolving;
  }

  /** Plane 1: 0ms SWR hydration + remote Host runs fetch + active SSE observation. */
  async loadSession(localSessionId: string, projectId: string, remoteSessionId: string) {
    // A pane remount is not a reconnect. A delayed history read must not replace live output.
    if (this.sessionBusy(localSessionId) || this.library.machineRemoved(projectId)) return;
    this.failedSubmissions.delete(localSessionId);
    this.historyLoads.get(localSessionId)?.abort();
    const load = new AbortController();
    this.historyLoads.set(localSessionId, load);
    const cached = this.transcriptLru.get(this.transcriptKey(projectId, remoteSessionId));
    this.patchTranscript(localSessionId, {
      sessionId: remoteSessionId, runs: cached ?? [], loading: !cached, reconnecting: false, error: null,
    });

    try {
      const finalRuns = await readSessionRuns(projectId, remoteSessionId, load.signal);
      if (load.signal.aborted) return;
      const detectedCli = parseCliAgentId(finalRuns[0]?.provider_id ?? finalRuns[0]?.agent_id);
      this.cacheRuns(projectId, remoteSessionId, finalRuns);
      this.patchTranscript(localSessionId, {
        sessionId: remoteSessionId,
        runs: finalRuns,
        loading: false,
        hasEarlier: finalRuns.length === 100,
        error: null,
        ...(detectedCli ? { providerKind: 'byo' as const, personalAgentId: detectedCli } : {}),
      });
      const tail = finalRuns.at(-1);
      if (tail && runActive(tail)) {
        this.observeRun(localSessionId, projectId, remoteSessionId, tail.id, tail.sequence);
      }
    } catch (error) {
      if (!load.signal.aborted) {
        const denied = [401, 403, 404].includes(getErrorStatus(error) ?? 0);
        if (denied) {
          this.transcriptLru.delete(this.transcriptKey(projectId, remoteSessionId));
          savePersistedSwrCache(this.transcriptLru);
        }
        this.patchTranscript(localSessionId, { loading: false, error: formatError(error), ...(denied ? { runs: [] } : {}) });
      }
    } finally {
      if (this.historyLoads.get(localSessionId) === load) this.historyLoads.delete(localSessionId);
    }
  }

  async loadEarlierRuns(localSessionId: string, projectId: string, remoteSessionId: string) {
    const current = this.getTranscript(localSessionId);
    if (this.disposed || current.sessionId !== remoteSessionId || current.runs[0]?.project_id !== projectId) return;
    const oldest = current.runs[0]?.created_at;
    if (!oldest || current.loading || !current.hasEarlier) return;
    const load = new AbortController();
    this.historyLoads.set(localSessionId, load);
    this.patchTranscript(localSessionId, { loading: true });
    try {
      const client = new WebAgentClient(projectId);
      const earlier = await client.runs(remoteSessionId, load.signal, oldest);
      if (load.signal.aborted) return;
      const latest = this.snapshot.transcripts[localSessionId];
      if (latest?.sessionId !== remoteSessionId) return;
      let merged = latest.runs;
      for (const run of earlier) merged = mergeRun(merged, run);
      this.cacheRuns(projectId, remoteSessionId, merged);
      this.patchTranscript(localSessionId, {
        runs: merged,
        loading: false,
        hasEarlier: earlier.length === 100,
      });
    } catch (error) {
      if (!load.signal.aborted && this.snapshot.transcripts[localSessionId]?.sessionId === remoteSessionId) {
        this.patchTranscript(localSessionId, { loading: false, error: formatError(error) });
      }
    } finally {
      if (this.historyLoads.get(localSessionId) === load) this.historyLoads.delete(localSessionId);
    }
  }

  /** Plane 2: Debounced 400ms typing intent wake (IntentWakeRouter). */
  notifyTypingIntent(projectId: string) {
    if (this.disposed || this.library.machineRemoved(projectId)) return;
    const state = this.getComputeState(projectId);
    if (state.status === 'live' || state.status === 'connecting') return;
    const prev = this.typingTimers.get(projectId);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      this.typingTimers.delete(projectId);
      void this.ensureWorkbench(projectId).catch(() => {});
    }, TYPING_WAKE_DEBOUNCE_MS);
    this.typingTimers.set(projectId, timer);
  }

  private recordWorkbenchPayload(
    projectId: string,
    payload: WorkbenchStatusPayload | WorkbenchStatusPayload['workspace'] | null | undefined,
  ) {
    if (this.disposed || this.library.machineRemoved(projectId)) return null;
    let ws: WorkbenchStatusPayload['workspace'] = null;
    if (payload && 'workspace' in payload) {
      ws = payload.workspace ?? null;
    } else if (payload && 'id' in payload && 'state' in payload) {
      ws = payload;
    }
    if (ws?.project_id && ws.project_id !== projectId) throw new AgentProtocolError('Cloud computer identity changed.');
    const sandbox = ws?.sandbox ?? payload?.sandbox ?? null;
    let nextCompute = this.getComputeState(projectId);
    if (ws?.state === 'running') nextCompute = { status: 'live', workbenchId: ws.id, generation: ws.generation };
    else if (nextCompute.status === 'live') nextCompute = { status: 'cold' };
    this.emit({
      workspaces: { ...this.snapshot.workspaces, [projectId]: ws },
      sandbox: sandbox !== null ? { ...this.snapshot.sandbox, [projectId]: sandbox } : this.snapshot.sandbox,
      compute: { ...this.snapshot.compute, [projectId]: nextCompute },
    });
    return ws;
  }

  /** A workspace row another owner saw (the project's file session), so compute state follows it. */
  observeWorkbench(
    projectId: string,
    row: (LiveWorkspace & { operation?: { pending: boolean; phase: string | null } | null }) | null,
  ) {
    if (!row || row.project_id !== projectId) return;
    const known = this.snapshot.workspaces[projectId];
    if (known && known.id === row.id && known.generation === row.generation && known.state === row.state) return;
    const { id, generation, project_id, state, target_ref } = row;
    const operation = row.operation ? { pending: row.operation.pending, phase: row.operation.phase ?? undefined } : null;
    this.recordWorkbenchPayload(projectId, { id, generation, project_id, state, target_ref, operation });
  }

  getWorkspaceMeta(projectId: string): LiveWorkspace | null {
    return this.snapshot.workspaces[projectId] ?? null;
  }

  getSandboxInfo(projectId: string): WorkbenchSandboxInfo | null {
    return this.snapshot.sandbox[projectId] ?? null;
  }

  /** Activate or toggle Cloud Computer desktop screen settings (`PUT /workbench/sandbox`). */
  async updateSandboxSettings(
    projectId: string,
    patch: {
      desktop?: boolean;
      screen_stream?: boolean;
      isolated_agent_sandboxes?: boolean;
      apply_now?: boolean;
    },
  ): Promise<WorkbenchSandboxInfo> {
    const sandbox = await apiRawRequest<WorkbenchSandboxInfo>(
      `${workspaceEndpoint(projectId)}/sandbox`,
      {
        method: 'PUT',
        body: JSON.stringify(patch),
        timeoutMs: patch.apply_now ? 90_000 : undefined,
      },
    );
    this.emit({
      sandbox: { ...this.snapshot.sandbox, [projectId]: sandbox },
    });
    return sandbox;
  }

  async peekWorkbench(projectId: string): Promise<string | null> {
    const ws = (await this.readWorkbench(projectId))?.workspace;
    return ws?.state === 'running' ? ws.id : null;
  }

  /** Re-read access without waking or changing the machine, even when a ticket was denied. */
  async checkScreenAccess(projectId: string): Promise<boolean | undefined> {
    const sandbox = (await this.readWorkbench(projectId))?.sandbox;
    return sandbox?.desktop_entitled;
  }

  /** Plane 2: Single-flight workbench wake matching Rust `ensure_workbench`. */
  ensureWorkbench(projectId: string): Promise<string | null> {
    if (this.disposed || this.library.machineRemoved(projectId)) return Promise.resolve(null);
    const existing = this.wakeInFlight.get(projectId);
    if (existing) return existing;

    const ctrl = new AbortController();
    this.wakeControllers.set(projectId, ctrl);
    const task = runWorkbenchWakeFlow({
      projectId, signal: ctrl.signal,
      prevCompute: this.getComputeState(projectId),
      recordPayload: payload => this.recordWorkbenchPayload(projectId, payload),
      setCompute: state => this.setCompute(projectId, state),
    }).finally(() => {
      this.wakeControllers.delete(projectId);
      this.wakeInFlight.delete(projectId);
    });
    this.wakeInFlight.set(projectId, task);
    return task;
  }

  private async resolveActiveWorkbench(projectId: string, localSessionId: string): Promise<string | null> {
    const compute = this.getComputeState(projectId);
    if (compute.status === 'live') return compute.workbenchId;
    this.patchTranscript(localSessionId, { waking: true });
    const workbenchId = await this.ensureWorkbench(projectId);
    if (this.snapshot.transcripts[localSessionId]) this.patchTranscript(localSessionId, { waking: false });
    return workbenchId;
  }

  private async submitRunWithStaleRetry(
    client: WebAgentClient,
    projectId: string,
    localSessionId: string,
    buildPayload: (wbId: string | null) => Parameters<WebAgentClient['submit']>[0],
  ): Promise<AgentRun> {
    const submit = async () => {
      const workbenchId = await this.resolveActiveWorkbench(projectId, localSessionId);
      if (this.disposed || !this.snapshot.transcripts[localSessionId]?.submitting) throw new Error('Submission cancelled.');
      if (!workbenchId) {
        const compute = this.getComputeState(projectId);
        throw new Error(compute.status === 'failed' ? compute.message : 'Cloud computer unavailable.');
      }
      return client.submit(buildPayload(workbenchId));
    };
    try {
      return await submit();
    } catch (firstErr) {
      if (!isWorkbenchStaleError(firstErr)) throw firstErr;
      this.setCompute(projectId, { status: 'cold' });
      return submit();
    }
  }

  private async submitTurn(params: SubmissionAttempt, prompt: string): Promise<AgentRun> {
    const { state } = params;
    const byo = state.providerKind === 'byo' && Boolean(state.personalAgentId);
    const client = new WebAgentClient(params.projectId, byo ? '' : params.agentId ?? '');
    const build = (wb: string | null) => {
      this.library.recovery.remember(params);
      return turnPayload(params, prompt, wb);
    };
    if (byo) return client.submit(build(null));
    return this.submitRunWithStaleRetry(client, params.projectId, params.localSessionId, build);
  }

  /** After a reload only reconcile the original receipt. Never replay a POST from storage. */
  async restoreSubmission(session: AdeSessionRef) {
    const { id, projectId, remoteSessionId } = session;
    const requestId = this.library.recovery.pending(session);
    if (!requestId || this.disposed || this.failedSubmissions.has(id)) return false;
    const current = this.getTranscript(id);
    if (current.submitting || current.loading || current.resolving) return true;
    const target = { localSessionId: id, projectId, remoteSessionId };
    if (!this.owningCard(target)) return false;
    this.library.setSubmitting(id, true);
    this.patchTranscript(id, { submitting: true });
    try {
      const run = await this.recoverReceipt({ projectId, remoteSessionId, requestId });
      if (!this.owningCard(target)) return true;
      if (!run) {
        this.library.recovery.missing(session);
        this.patchTranscript(id, { submitting: false, error: adeT('tr.outcomeUnknown') });
        return true;
      }
      const known = this.getTranscript(id).runs.find(r => r.id === run.id);
      const latest = known && !runActive(known) ? known : run;
      const state = { draft: run.prompt, draftVisibility: current.draftVisibility, attachments: [] };
      return this.acceptSubmission({ ...target, state }, latest, run.prompt);
    } catch (error) {
      if (this.owningCard(target)) this.patchTranscript(id, { submitting: false, error: formatError(error) });
      return true;
    } finally { this.library.setSubmitting(id, false); }
  }

  async retry(session: AdeSessionRef) {
    const current = this.getTranscript(session.id);
    if (this.disposed || current.loading || current.submitting || current.resolving) return;
    if (this.library.recovery.pending(session) && await this.restoreSubmission(session)) return;
    const attempt = this.failedSubmissions.get(session.id);
    if (attempt) {
      await this.sendAttempt(attempt, true);
    } else if (session.remoteSessionId) {
      // A history, control or stream error must never replay an old instruction.
      this.sseControllers.get(session.id)?.abort();
      this.sseControllers.delete(session.id);
      await this.loadSession(session.id, session.projectId, session.remoteSessionId);
    }
  }

  async sendMessage(params: SendMessage): Promise<boolean> {
    const state = this.getTranscript(params.localSessionId);
    if (!params.prompt.trim() && state.attachments.length === 0) return false;
    const last = this.failedSubmissions.get(params.localSessionId);
    const ref = this.owningCard(params)?.sessions.find(s => s.id === params.localSessionId);
    if (!last && ref && this.library.recovery.pending(ref)) {
      await this.restoreSubmission(ref);
      return false;
    }
    if (params.remoteSessionId && this.snapshot.slackOrigins?.[params.projectId]?.has(params.remoteSessionId)) {
      const card = this.owningCard(params);
      const owner = state.runs.at(-1)?.session_owner_user_id ?? ref?.ownerUserId;
      if (!card || !ref || (owner && owner !== this.currentUserId) ||
          state.loading || state.submitting || state.resolving || runActive(state.runs.at(-1))) return false;
      // Move, don't copy, the draft (including blob URLs). Never reuse another
      // launcher's unsent text, recovery receipt or shared visibility.
      const personal = this.library.createBlankCard(params.projectId, card.spaceId, true);
      const id = personal.focusedSessionId;
      const { draft, attachments, model, reasoningEffort, providerKind, personalAgentId } = state;
      this.library.recovery.setDraft(id, draft, personal.sessions[0]);
      this.patchTranscript(id, { draft, attachments, model, reasoningEffort, providerKind, personalAgentId, draftVisibility: 'private' });
      this.library.recovery.setDraft(ref.id, '');
      this.patchTranscript(ref.id, { draft: '', attachments: [] });
      return this.sendMessage({ ...params, cardId: personal.id, localSessionId: id, remoteSessionId: null });
    }
    const agentId = params.agentId ?? this.snapshot.defaultAgentIds[params.projectId] ?? null;
    const attempt = submissionAttempt({ ...params, agentId }, state, last);
    return this.sendAttempt(attempt, attempt === last);
  }

  private owningCard({ localSessionId, projectId, remoteSessionId }: SubmissionTarget) {
    if (this.disposed || this.library.machineRemoved(projectId)) return undefined;
    return this.library.getSnapshot().cards.find(card => card.sessions.some(s =>
      s.id === localSessionId && s.projectId === projectId && s.remoteSessionId === remoteSessionId,
    ));
  }

  private async recoverReceipt(attempt: Pick<SubmissionAttempt, 'projectId' | 'remoteSessionId' | 'requestId'>) {
    try {
      const run = await new WebAgentClient(attempt.projectId).receipt(attempt.requestId);
      if (attempt.remoteSessionId && run.session_id !== attempt.remoteSessionId) {
        throw new AgentProtocolError('Cloud Agent returned a different session.');
      }
      return run;
    } catch (error) {
      if (getErrorStatus(error) === 404) return null;
      throw error;
    }
  }

  private async sendAttempt(params: SubmissionAttempt, retry: boolean): Promise<boolean> {
    const { localSessionId } = params;
    const current = this.getTranscript(localSessionId);
    const tail = current.runs.at(-1);
    const owner = tail?.session_owner_user_id ?? this.owningCard(params)?.sessions.find(s => s.id === localSessionId)?.ownerUserId;
    if (current.submitting || current.loading || current.resolving || runActive(tail) || !this.owningCard(params) ||
        (owner && owner !== this.currentUserId)) return false;
    const effectivePrompt = params.prompt.trim() || 'Analyze the attached image(s).';

    this.historyLoads.get(localSessionId)?.abort();
    this.library.setSubmitting(localSessionId, true);
    this.failedSubmissions.delete(localSessionId);
    this.patchTranscript(localSessionId, { submitting: true, error: null });

    try {
      const receipt = retry ? await this.recoverReceipt(params) : null;
      if (retry && !this.owningCard(params)) return false;
      const run = receipt ?? await this.submitTurn(params, effectivePrompt);

      return this.acceptSubmission(params, run, effectivePrompt);
    } catch (error) {
      if (!this.owningCard(params)) return false;
      // An old or missing source index must not turn a privacy refusal into a retry loop.
      if (params.remoteSessionId && getErrorStatus(error) === 409 &&
          (error as { detail?: { code?: string } })?.detail?.code === 'slack_private_chat_required') {
        const origins = await chatAppsApi.origins(params.projectId, params.remoteSessionId).catch(() => null);
        if (!this.owningCard(params)) return false;
        const merged = new Map(this.snapshot.slackOrigins?.[params.projectId]);
        merged.set(params.remoteSessionId, origins?.get(params.remoteSessionId) ?? { channel: 'Slack', askers: new Map() });
        this.emit({ slackOrigins: { ...this.snapshot.slackOrigins, [params.projectId]: merged } });
        this.library.recovery.forget(localSessionId);
        this.patchTranscript(localSessionId, { submitting: false, waking: false, error: adeT('chat.privateSlack') });
        // The proxy explicitly refused admission. Only move an unchanged
        // draft, never a later edit or an uncertain submission on recovery.
        const latest = this.getTranscript(localSessionId);
        if (retry || latest.draft !== params.state.draft || latest.attachments !== params.state.attachments) return false;
        return this.sendMessage(params);
      }
      this.failedSubmissions.set(localSessionId, params);
      this.patchTranscript(localSessionId, { submitting: false, waking: false, error: formatError(error) });
      return false;
    } finally {
      this.library.setSubmitting(localSessionId, false);
    }
  }

  private acceptSubmission(attempt: SubmissionTarget & { state: SentDraft }, run: AgentRun, prompt: string) {
    // A pane may have moved to another card while waiting. Only its original session owns the receipt.
    const card = this.owningCard(attempt);
    if (!card) return false;
    const { localSessionId, projectId, state } = attempt;
    const latest = this.getTranscript(localSessionId);
    const runs = mergeRun(latest.runs, run);
    this.cacheRuns(projectId, run.session_id, runs);
    const { draft, attachments } = remainingDraft(latest, state);
    this.library.recovery.forget(localSessionId);
    if (!draft) this.library.recovery.setDraft(localSessionId, '');
    this.patchTranscript(localSessionId, {
      sessionId: run.session_id, runs, draft, attachments, submitting: false, waking: false, error: null,
    });
    this.library.bindRemoteSession(card.id, localSessionId, {
      remoteSessionId: run.session_id,
      agentId: run.agent_id,
      title: prompt.slice(0, 80),
      visibility: run.session_visibility ?? state.draftVisibility,
      ownerUserId: run.session_owner_user_id ?? run.user_id ?? null,
      ownerName: run.session_owner_name ?? run.sender_name ?? null,
    });
    if (runActive(run)) this.observeRun(localSessionId, projectId, run.session_id, run.id, run.sequence);
    return true;
  }

  async stopRun(localSessionId: string, projectId: string, runId: string) {
    const state = this.getTranscript(localSessionId);
    const latest = state.runs.at(-1);
    if (state.resolving || latest?.id !== runId || latest.project_id !== projectId ||
        !runActive(latest) || latest.stop_requested || !this.canControl(localSessionId, latest)) return;
    return this.controlRun(localSessionId, latest, 'stop', client => client.stop(runId));
  }

  private canControl(id: string, run: AgentRun) {
    const session = this.library.getSnapshot().cards.find(c => c.projectId === run.project_id &&
      c.sessions.some(s => s.id === id && s.remoteSessionId === run.session_id))?.sessions.find(s => s.id === id);
    const owner = run.session_owner_user_id ?? session?.ownerUserId;
    return !this.disposed && Boolean(session) && (!owner || owner === this.currentUserId);
  }

  async approveTool(
    localSessionId: string,
    projectId: string,
    runId: string,
    callId: string,
    allow: boolean,
  ) {
    const state = this.getTranscript(localSessionId);
    const latest = state.runs.at(-1);
    if (state.resolving || latest?.id !== runId || latest.project_id !== projectId || !runCanApprove(latest) ||
        !this.canControl(localSessionId, latest) || !latest.tools?.some(t => t.call_id === callId && t.state === 'waiting')) return;
    const token = this.library.recovery.decision(localSessionId, latest, callId, allow);
    return this.controlRun(localSessionId, latest, decisionKey(callId), client => client.approve(runId, callId, token, allow));
  }

  private async controlRun(
    id: string, target: AgentRun, resolving: string, send: (client: WebAgentClient) => Promise<AgentRun>,
  ) {
    this.historyLoads.get(id)?.abort();
    this.patchTranscript(id, { resolving, loading: false, error: null, controlError: null });
    const pending = () => !this.disposed && this.snapshot.transcripts[id]?.resolving === resolving &&
      this.snapshot.transcripts[id]?.runs.at(-1)?.id === target.id;
    try {
      await sendRunControl(target, resolving, send, pending, run => {
        this.acceptObservedRun(id, run);
        if (runActive(this.snapshot.transcripts[id]?.runs.at(-1))) return;
        this.sseControllers.get(id)?.abort();
        this.sseControllers.delete(id);
      });
    } catch (error) {
      if (!pending()) return;
      const message = formatError(error);
      this.patchTranscript(id, { error: message, resolving: null, controlError: { runId: target.id, key: resolving, message } });
    }
  }

  /** Cloud computer sessions are owner-only (ADR-025 Decision D). */
  async updateVisibility(
    _localSessionId: string,
    _projectId: string,
    _remoteSessionId: string,
    _visibility: SessionVisibility,
  ): Promise<boolean> {
    return false;
  }

  private acceptObservedRun(localSessionId: string, next: AgentRun) {
    const current = this.snapshot.transcripts[localSessionId];
    if (this.disposed || current?.sessionId !== next.session_id) return;
    const approvals = this.approvals.get(localSessionId) ?? new LiveApprovalQueue();
    const run = approvals.reconcile(current.runs.at(-1), next);
    if (!run) return;
    if (runActive(run)) this.approvals.set(localSessionId, approvals);
    else {
      this.approvals.delete(localSessionId);
      this.library.recovery.forget(localSessionId);
    }
    const merged = [...current.runs.slice(0, -1), run];
    this.cacheRuns(run.project_id, run.session_id, merged);
    this.patchTranscript(localSessionId, { runs: merged, reconnecting: false, ...controlFeedback(current, run) });
    if (run.publication?.status === 'committed' && !this.publishedRuns.has(run.id)) {
      this.publishedRuns.add(run.id);
      for (const cb of this.onCommittedCallbacks) cb(run.project_id);
    }
  }

  private observeRun(
    localSessionId: string,
    projectId: string,
    remoteSessionId: string,
    runId: string,
    initialSequence: number,
  ) {
    this.sseControllers.get(localSessionId)?.abort();
    const controller = new AbortController();
    this.sseControllers.set(localSessionId, controller);
    void runSseObservationLoop({
      projectId,
      remoteSessionId,
      runId,
      initialSequence,
      signal: controller.signal,
      getRun: () => this.getTranscript(localSessionId).runs.find(r => r.id === runId),
      acceptRun: run => this.acceptObservedRun(localSessionId, run),
      setReconnecting: reconnecting => this.patchTranscript(localSessionId, { reconnecting }),
      setError: error => this.patchTranscript(localSessionId, { error }),
      onFinished: () => {
        const card = this.library
          .getSnapshot()
          .cards.find(c => c.sessions.some(s => s.id === localSessionId));
        if (card) this.library.markCardUnread(card.id);
      },
    }).finally(() => {
      if (this.sseControllers.get(localSessionId) === controller) {
        this.sseControllers.delete(localSessionId);
      }
    });
  }

  /** Fail-soft presence heartbeat (silently disables if backend lacks /presence). */
  async heartbeatPresence(projectId: string, activePath: string | null = null, leaving = false) {
    if (this.presenceUnsupported) return;
    try {
      const payload = await apiRawRequest<{
        members?: WorkbenchMemberPresence[];
        activity_buckets?: number[];
        active_runs?: number;
      }>(`${workspaceEndpoint(projectId)}/presence`, {
        method: 'POST',
        body: JSON.stringify({ active_path: activePath, leaving }),
        keepalive: leaving,
      });
      const members = Array.isArray(payload?.members) ? payload.members : [];
      this.emit({
        presence: {
          ...this.snapshot.presence,
          [projectId]: {
            members,
            starMembers: members.map(m => ({ id: m.user_id, here: m.here, working: m.working })),
            activityBuckets: Array.isArray(payload?.activity_buckets) ? payload.activity_buckets : [],
            activeRuns: typeof payload?.active_runs === 'number' ? payload.active_runs : 0,
          },
        },
      });
    } catch (error) {
      const status = getErrorStatus(error);
      if (status === 404 || status === 405) {
        this.presenceUnsupported = true;
      }
    }
  }
}
