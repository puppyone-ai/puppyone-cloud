'use client';

import { apiRawRequest } from '@/lib/apiClient';
import { workspaceEndpoint, type LiveWorkspace } from '@/lib/workspaceFiles';
import { WebAgentClient } from '@/features/agent/runtime/client';
import {
  runActive,
  type AgentRun,
  type AgentSession,
  type CloudImageAttachment,
  type SessionVisibility,
} from '@/features/agent/runtime/types';
import type {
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
  loadPersistedDrafts,
  loadPersistedSwrCache,
  mergeRun,
  saveByoPrefs,
  saveModelPrefs,
  savePersistedDraft,
  savePersistedSwrCache,
  sortRuns,
  type MachinePoolSnapshot,
  type WorkbenchStatusPayload,
} from './machinePoolHelpers';
import { runSseObservationLoop, runWorkbenchWakeFlow } from './machinePoolNetwork';
import type { CliAgentId } from '../byo/api';
import { isByoSessionId, listByoSessions, type ByoSessionSummary } from '../byo/byoRecord';
import { ByoChats, byoSummaryToSession } from './byoChats';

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
  private persistedDrafts = loadPersistedDrafts();
  private wakeInFlight = new Map<string, Promise<string | null>>();
  private peekInFlight = new Map<string, Promise<string | null>>();
  private typingTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private sseControllers = new Map<string, AbortController>();
  private publishedRuns = new Set<string>();
  private presenceUnsupported = false;
  private currentUserId: string | null = null;
  private onCommittedCallbacks = new Set<(projectId: string) => void>();
  private unsubRemovedSessions: () => void;
  /** The member's own CLI chats (Codex, Claude Code, GitHub Copilot). */
  private readonly byo: ByoChats;

  constructor(private readonly library: AdeLibraryStore) {
    this.byo = new ByoChats({
      library: this.library,
      currentUserId: () => this.currentUserId,
      getTranscript: id => this.getTranscript(id),
      patchTranscript: (id, patch) => this.patchTranscript(id, patch),
      cacheRuns: (sessionId, runs) => this.cacheRuns(sessionId, runs),
      cachedRuns: sessionId => this.transcriptLru.get(sessionId),
      clearDraft: id => {
        delete this.persistedDrafts[id];
        savePersistedDraft(id, '');
      },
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
    this.byo.abort(sessionLocalIds);
    for (const id of sessionLocalIds) {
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
    this.unsubRemovedSessions();
    for (const timer of this.typingTimers.values()) clearTimeout(timer);
    this.typingTimers.clear();
    for (const ctrl of this.sseControllers.values()) ctrl.abort();
    this.sseControllers.clear();
    this.byo.dispose();
  }

  private emit(patch: Partial<Omit<MachinePoolSnapshot, 'revision'>>) {
    this.snapshot = {
      ...this.snapshot,
      ...patch,
      revision: this.snapshot.revision + 1,
    };
    for (const listener of this.listeners) listener();
  }

  private patchTranscript(localSessionId: string, patch: Partial<TranscriptSessionState>) {
    const prev = this.snapshot.transcripts[localSessionId] ?? createEmptyTranscript();
    this.emit({
      transcripts: {
        ...this.snapshot.transcripts,
        [localSessionId]: { ...prev, ...patch },
      },
    });
  }

  private setCompute(projectId: string, state: ComputeState) {
    this.emit({
      compute: { ...this.snapshot.compute, [projectId]: state },
    });
  }

  private cacheRuns(remoteSessionId: string, runs: AgentRun[]) {
    if (this.transcriptLru.has(remoteSessionId)) {
      this.transcriptLru.delete(remoteSessionId);
    }
    this.transcriptLru.set(remoteSessionId, runs);
    if (this.transcriptLru.size > TRANSCRIPT_LRU_MAX) {
      const oldest = this.transcriptLru.keys().next().value;
      if (oldest) this.transcriptLru.delete(oldest);
    }
    savePersistedSwrCache(this.transcriptLru);
  }

  getTranscript(localSessionId: string): TranscriptSessionState {
    const existing = this.snapshot.transcripts[localSessionId];
    if (existing) return existing;
    const savedDraft = this.persistedDrafts[localSessionId];
    const base = createEmptyTranscript();
    return savedDraft ? { ...base, draft: savedDraft } : base;
  }

  getComputeState(projectId: string): ComputeState {
    return this.snapshot.compute[projectId] ?? { status: 'cold' };
  }

  setDraft(localSessionId: string, projectId: string, draft: string) {
    this.persistedDrafts[localSessionId] = draft;
    savePersistedDraft(localSessionId, draft);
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
    return this.byo.hasLiveTurn(localSessionId);
  }

  setDraftVisibility(localSessionId: string, visibility: SessionVisibility) {
    this.patchTranscript(localSessionId, { draftVisibility: visibility });
  }

  addAttachments(localSessionId: string, incoming: StagedImageAttachment[]) {
    const current = this.getTranscript(localSessionId).attachments;
    const merged = [...current, ...incoming].slice(0, 4);
    this.patchTranscript(localSessionId, { attachments: merged });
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
    this.patchTranscript(localSessionId, { error: null });
  }

  /** Plane 1: Control Plane session sync — 0 sandbox wake, never loops on error. */
  async syncMachineSessions(projectId: string, force = false): Promise<AgentSession[]> {
    if (this.snapshot.sessionsLoading[projectId]) return [];
    if (!force && this.snapshot.sessionsLoaded[projectId]) return [];
    this.emit({
      sessionsLoading: { ...this.snapshot.sessionsLoading, [projectId]: true },
    });
    try {
      const client = new WebAgentClient(projectId);
      const [agentIds, byoSummaries] = await Promise.all([
        client.projectAgents(),
        listByoSessions(projectId).catch(() => [] as ByoSessionSummary[]),
      ]);
      const defaultAgentId = agentIds[0] ?? null;
      const settled = await Promise.all(
        agentIds.length > 0
          ? agentIds.map(id => client.sessions(undefined, id).catch(() => [] as AgentSession[]))
          : [client.projectSessions().catch(() => [] as AgentSession[])],
      );
      const deduped = new Map<string, AgentSession>();
      for (const list of settled) {
        for (const item of list) deduped.set(item.id, item);
      }
      for (const summary of byoSummaries) {
        deduped.set(summary.sessionId, byoSummaryToSession(summary, this.currentUserId));
      }
      const sessions = [...deduped.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
      this.library.mergeRemoteSessions(projectId, sessions, this.currentUserId);
      this.emit({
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

  /** Plane 1: 0ms SWR hydration + remote runs fetch + active SSE observation. */
  async loadSession(localSessionId: string, projectId: string, remoteSessionId: string) {
    if (isByoSessionId(remoteSessionId)) {
      await this.byo.load(localSessionId, projectId, remoteSessionId);
      return;
    }
    const cached = this.transcriptLru.get(remoteSessionId);
    if (cached) {
      this.patchTranscript(localSessionId, {
        sessionId: remoteSessionId,
        runs: cached,
        loading: false,
        error: null,
      });
    } else {
      this.patchTranscript(localSessionId, {
        sessionId: remoteSessionId,
        loading: true,
        error: null,
      });
    }

    try {
      const client = new WebAgentClient(projectId);
      const runs = sortRuns(await client.runs(remoteSessionId));
      const latest = runs.at(-1);
      let finalRuns = runs;
      if (latest) {
        try {
          const snap = await client.snapshot(latest.id);
          finalRuns = mergeRun(runs, snap);
        } catch {
          // Keep list runs if snapshot fails transiently.
        }
      }
      this.cacheRuns(remoteSessionId, finalRuns);
      this.patchTranscript(localSessionId, {
        sessionId: remoteSessionId,
        runs: finalRuns,
        loading: false,
        hasEarlier: runs.length === 100,
        error: null,
      });
      const tail = finalRuns.at(-1);
      if (tail && runActive(tail)) {
        this.observeRun(localSessionId, projectId, remoteSessionId, tail.id, tail.sequence);
      }
    } catch (error) {
      this.patchTranscript(localSessionId, {
        loading: false,
        error: formatError(error),
      });
    }
  }

  async loadEarlierRuns(localSessionId: string, projectId: string, remoteSessionId: string) {
    const current = this.getTranscript(localSessionId);
    const oldest = current.runs[0]?.created_at;
    if (!oldest || current.loading || !current.hasEarlier) return;
    this.patchTranscript(localSessionId, { loading: true });
    try {
      const client = new WebAgentClient(projectId);
      const earlier = await client.runs(remoteSessionId, undefined, oldest);
      let merged = current.runs;
      for (const run of earlier) merged = mergeRun(merged, run);
      this.cacheRuns(remoteSessionId, merged);
      this.patchTranscript(localSessionId, {
        runs: merged,
        loading: false,
        hasEarlier: earlier.length === 100,
      });
    } catch (error) {
      this.patchTranscript(localSessionId, { loading: false, error: formatError(error) });
    }
  }

  /** Plane 2: Debounced 400ms typing intent wake (IntentWakeRouter). */
  notifyTypingIntent(projectId: string) {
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
    let ws: WorkbenchStatusPayload['workspace'] = null;
    if (payload && 'workspace' in payload) {
      ws = payload.workspace ?? null;
    } else if (payload && 'id' in payload && 'state' in payload) {
      ws = payload;
    }
    const sandbox =
      ws?.sandbox ?? (payload && 'sandbox' in payload ? payload.sandbox ?? null : null);
    const nextCompute: ComputeState =
      ws?.state === 'running'
        ? { status: 'live', workbenchId: ws.id, generation: ws.generation }
        : this.getComputeState(projectId);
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

  /** Plane 2: Single-flight silent status peek (never POSTs). */
  peekWorkbench(projectId: string): Promise<string | null> {
    const existing = this.peekInFlight.get(projectId);
    if (existing) return existing;
    const task = (async () => {
      try {
        const payload = await apiRawRequest<WorkbenchStatusPayload>(workspaceEndpoint(projectId));
        const ws = this.recordWorkbenchPayload(projectId, payload);
        return ws?.state === 'running' ? ws.id : null;
      } catch {
        return null;
      }
    })().finally(() => {
      this.peekInFlight.delete(projectId);
    });
    this.peekInFlight.set(projectId, task);
    return task;
  }

  /** Plane 2: Single-flight workbench wake matching Rust `ensure_workbench`. */
  ensureWorkbench(projectId: string): Promise<string | null> {
    const existing = this.wakeInFlight.get(projectId);
    if (existing) return existing;

    const task = runWorkbenchWakeFlow({
      projectId,
      prevCompute: this.getComputeState(projectId),
      recordPayload: payload => this.recordWorkbenchPayload(projectId, payload),
      setCompute: state => this.setCompute(projectId, state),
    }).finally(() => {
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
    this.patchTranscript(localSessionId, { waking: false });
    return workbenchId;
  }

  private async submitRunWithStaleRetry(
    client: WebAgentClient,
    projectId: string,
    localSessionId: string,
    buildPayload: (wbId: string | null) => Parameters<WebAgentClient['submit']>[0],
  ): Promise<AgentRun> {
    const workbenchId = await this.resolveActiveWorkbench(projectId, localSessionId);
    try {
      return await client.submit(buildPayload(workbenchId));
    } catch (firstErr) {
      if (!isWorkbenchStaleError(firstErr)) throw firstErr;
      this.setCompute(projectId, { status: 'cold' });
      const refreshed = await this.resolveActiveWorkbench(projectId, localSessionId);
      return await client.submit(buildPayload(refreshed));
    }
  }

  /** Submits a prompt with automatic workbench wake + single retry on stale workbench. */
  async sendMessage(params: {
    cardId: string;
    localSessionId: string;
    projectId: string;
    remoteSessionId: string | null;
    agentId: string | null;
    prompt: string;
    isTeamProject: boolean;
  }): Promise<boolean> {
    const trimmed = params.prompt.trim();
    const state = this.getTranscript(params.localSessionId);
    if (state.submitting || runActive(state.runs.at(-1))) return false;
    if (!trimmed && state.attachments.length === 0) return false;

    const effectivePrompt = trimmed || 'Analyze the attached image(s).';
    const requestId = crypto.randomUUID();
    const wireAttachments: CloudImageAttachment[] = state.attachments.map(a => ({
      kind: 'image',
      name: a.name,
      mime_type: a.mimeType,
      data_base64: a.dataBase64,
    }));

    this.patchTranscript(params.localSessionId, { submitting: true, error: null });

    if (state.providerKind === 'byo' && state.personalAgentId) {
      return this.byo.send(params, effectivePrompt, state);
    }

    try {
      const resolvedAgentId = params.agentId ?? this.snapshot.defaultAgentIds[params.projectId] ?? null;
      const client = new WebAgentClient(params.projectId, resolvedAgentId ?? '');
      const run = await this.submitRunWithStaleRetry(
        client,
        params.projectId,
        params.localSessionId,
        wbId => ({
          request_id: requestId,
          prompt: effectivePrompt,
          ...(params.remoteSessionId ? { session_id: params.remoteSessionId } : {}),
          ...(resolvedAgentId ? { agent_id: resolvedAgentId } : {}),
          ...(wbId ? { workbench_id: wbId } : {}),
          ...(state.model ? { model: state.model } : {}),
          ...(state.reasoningEffort ? { reasoning_effort: state.reasoningEffort } : {}),
          ...(!params.remoteSessionId && params.isTeamProject
            ? { session_visibility: state.draftVisibility }
            : {}),
          ...(wireAttachments.length > 0 ? { attachments: wireAttachments } : {}),
        }),
      );

      for (const att of state.attachments) {
        if (att.previewUrl.startsWith('blob:')) URL.revokeObjectURL(att.previewUrl);
      }

      const nextRuns = mergeRun(this.getTranscript(params.localSessionId).runs, run);
      this.cacheRuns(run.session_id, nextRuns);
      delete this.persistedDrafts[params.localSessionId];
      savePersistedDraft(params.localSessionId, '');
      this.patchTranscript(params.localSessionId, {
        sessionId: run.session_id,
        runs: nextRuns,
        draft: '',
        attachments: [],
        submitting: false,
        waking: false,
        error: null,
      });

      this.library.bindRemoteSession(params.cardId, params.localSessionId, {
        remoteSessionId: run.session_id,
        agentId: run.agent_id,
        title: effectivePrompt.slice(0, 80),
        visibility: run.session_visibility ?? state.draftVisibility,
        ownerUserId: run.session_owner_user_id ?? run.user_id ?? null,
        ownerName: run.session_owner_name ?? run.sender_name ?? null,
      });

      if (runActive(run)) {
        this.observeRun(params.localSessionId, params.projectId, run.session_id, run.id, run.sequence);
      }
      return true;
    } catch (error) {
      this.patchTranscript(params.localSessionId, {
        submitting: false,
        waking: false,
        error: formatError(error),
      });
      return false;
    }
  }

  async stopRun(localSessionId: string, projectId: string, runId: string) {
    this.patchTranscript(localSessionId, { resolving: 'stop', error: null });
    try {
      if (this.byo.stop(localSessionId) || runId.startsWith('byo-')) {
        const cur = this.getTranscript(localSessionId);
        this.patchTranscript(localSessionId, {
          runs: cur.runs.map(r => (r.id === runId ? { ...r, stop_requested: true } : r)),
        });
        return;
      }
      const client = new WebAgentClient(projectId);
      const run = await client.stop(runId);
      const snap = await client.snapshot(run.id);
      this.acceptObservedRun(localSessionId, snap);
    } catch (error) {
      this.patchTranscript(localSessionId, { error: formatError(error) });
    } finally {
      this.patchTranscript(localSessionId, { resolving: null });
    }
  }

  async approveTool(
    localSessionId: string,
    projectId: string,
    runId: string,
    callId: string,
    allow: boolean,
  ) {
    this.patchTranscript(localSessionId, { resolving: callId, error: null });
    try {
      const client = new WebAgentClient(projectId);
      const run = await client.approve(runId, callId, crypto.randomUUID(), allow);
      const snap = await client.snapshot(run.id);
      this.acceptObservedRun(localSessionId, snap);
    } catch (error) {
      this.patchTranscript(localSessionId, { error: formatError(error) });
    } finally {
      this.patchTranscript(localSessionId, { resolving: null });
    }
  }

  async updateVisibility(
    localSessionId: string,
    projectId: string,
    remoteSessionId: string,
    visibility: SessionVisibility,
  ): Promise<boolean> {
    try {
      const client = new WebAgentClient(projectId);
      const updated = await client.setSessionVisibility(remoteSessionId, visibility);
      const nextVis: SessionVisibility = updated.visibility === 'project' ? 'project' : 'private';
      this.library.updateSessionMeta(localSessionId, { visibility: nextVis });
      const current = this.getTranscript(localSessionId);
      this.patchTranscript(localSessionId, {
        runs: current.runs.map(r => ({ ...r, session_visibility: nextVis })),
      });
      return true;
    } catch (error) {
      this.patchTranscript(localSessionId, { error: formatError(error) });
      return false;
    }
  }

  async takeoverSession(
    localSessionId: string,
    projectId: string,
    remoteSessionId: string,
    currentUserId: string | null,
    currentUserName: string | null,
  ): Promise<boolean> {
    try {
      const client = new WebAgentClient(projectId);
      const updated = await client.takeoverSession(remoteSessionId);
      const ownerId = updated.owner_user_id ?? currentUserId;
      const ownerName = updated.owner_name ?? currentUserName;
      this.library.updateSessionMeta(localSessionId, {
        ownerUserId: ownerId,
        ownerName,
      });
      const current = this.getTranscript(localSessionId);
      this.patchTranscript(localSessionId, {
        runs: current.runs.map(r => ({
          ...r,
          session_owner_user_id: ownerId,
          session_owner_name: ownerName,
        })),
      });
      return true;
    } catch (error) {
      this.patchTranscript(localSessionId, { error: formatError(error) });
      return false;
    }
  }

  private acceptObservedRun(localSessionId: string, run: AgentRun) {
    const current = this.getTranscript(localSessionId);
    const merged = mergeRun(current.runs, run);
    this.cacheRuns(run.session_id, merged);
    this.patchTranscript(localSessionId, { runs: merged });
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
      void remoteSessionId;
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
