import { apiRawRequest } from '@/lib/apiClient';
import { workspaceEndpoint } from '@/lib/workspaceFiles';
import { WebAgentClient } from '@/features/agent/runtime/client';
import { AgentProtocolError, runActive, type AgentEvent, type AgentRun, type AgentSession } from '@/features/agent/runtime/types';
import { chatAppsApi, type SlackOrigin } from '../chatApps/api';
import type { ComputeState, MachinePresence, WorkbenchMemberPresence } from '../types';
import {
  delay,
  formatError,
  getErrorCode,
  type WorkbenchStatusPayload,
} from './machinePoolHelpers';
import { startFailure, waitForCompute } from '../byo/byoTurn';
import { providerMatches } from './agentAdmission';
import { canFollowPersistedHistory } from './machinePoolRun';

export interface PresencePayload {
  members?: WorkbenchMemberPresence[];
  activity_buckets?: number[];
  active_runs?: number;
}

export function projectPresence(payload: PresencePayload): MachinePresence {
  const members = Array.isArray(payload?.members) ? payload.members : [];
  return {
    members,
    starMembers: members.map(m => ({ id: m.user_id, here: m.here, working: m.working })),
    activityBuckets: Array.isArray(payload?.activity_buckets) ? payload.activity_buckets : [],
    activeRuns: typeof payload?.active_runs === 'number' ? payload.active_runs : 0,
  };
}

export function workspaceFromPayload(project: string,
  payload: WorkbenchStatusPayload | WorkbenchStatusPayload['workspace'] | null | undefined) {
  if (!payload) return null;
  const ws = 'workspace' in payload ? payload.workspace : payload;
  if (!ws || !('id' in ws) || !('state' in ws)) return null;
  if (ws.project_id && ws.project_id !== project) throw new AgentProtocolError('Cloud computer identity changed.');
  return ws;
}

// Coalesce status and Screen access checks within one pool. A read never wakes a computer.
export function createWorkbenchReader(
  record: (projectId: string, payload: WorkbenchStatusPayload) => WorkbenchStatusPayload['workspace'],
) {
  const pending = new Map<string, Promise<WorkbenchStatusPayload | null>>();
  return (projectId: string): Promise<WorkbenchStatusPayload | null> => {
    const existing = pending.get(projectId);
    if (existing) return existing;
    const task = apiRawRequest<WorkbenchStatusPayload>(workspaceEndpoint(projectId))
      .then(payload => {
        const workspace = record(projectId, payload);
        return { workspace, sandbox: workspace?.sandbox ?? payload?.sandbox };
      })
      .catch(() => null)
      .finally(() => pending.delete(projectId));
    pending.set(projectId, task);
    return task;
  };
}

export async function runWorkbenchWakeFlow(params: {
  projectId: string;
  prevCompute: ComputeState;
  signal: AbortSignal;
  recordPayload: (payload: WorkbenchStatusPayload) => WorkbenchStatusPayload['workspace'];
  setCompute: (state: ComputeState) => void;
}): Promise<string | null> {
  const { projectId, prevCompute, recordPayload, setCompute, signal } = params;
  const endpoint = workspaceEndpoint(projectId);
  const read = async (url: string, method?: 'POST') => {
    const payload = await apiRawRequest<WorkbenchStatusPayload>(url, { signal, method });
    signal.throwIfAborted();
    return recordPayload(payload);
  };
  const gen = prevCompute.status === 'connecting' ? prevCompute.generation + 1 : 1;
  setCompute({ status: 'connecting', generation: gen, detail: 'Checking machine…' });

  try {
    const ws = await waitForCompute(projectId, signal, step => {
      if (step === 'open') return read(endpoint, 'POST');
      return read(step === 'poll' ? `${endpoint}?wait_seconds=10` : endpoint);
    }, 500);
    return ws.id;
  } catch (error) {
    const { code, message, retryable } = startFailure(error);
    if (!signal.aborted) setCompute({ status: 'failed', message, code, retryable });
    return null;
  }
}

function nextTextFrame(run: AgentRun, event: AgentEvent) {
  return event.id === run.sequence + 1 && (event.event === 'text' || event.event === 'text_reset');
}

function applyText(run: AgentRun, event: AgentEvent): AgentRun {
  const payload = event.data as { delta?: string; text?: string };
  const reset = event.event === 'text_reset';
  const value = reset ? payload?.text : payload?.delta;
  if (typeof value !== 'string') throw new AgentProtocolError('Cloud Agent returned invalid text.');
  const text = reset ? value : ((run.snapshot.text ?? '') + value).slice(-200_000);
  return { ...run, sequence: event.id, snapshot: { ...run.snapshot, text, reply_phase: 'streaming' } };
}

async function applyEventBatch(params: {
  client: WebAgentClient;
  runId: string;
  batch: AgentEvent[];
  cursor: number;
  signal: AbortSignal;
  getRun: () => AgentRun | undefined;
  acceptRun: (run: AgentRun) => void;
}): Promise<number> {
  const { client, runId, batch, cursor, signal, getRun, acceptRun } = params;
  let run = getRun();
  if (!run) return cursor;
  for (const event of batch) {
    // The parser can yield several frames from a single network chunk.
    if (!runActive(run)) break;
    if (event.id <= run.sequence) continue;
    if (event.event === 'reset') {
      const next = client.owned(event.data as AgentRun);
      if (next.id !== runId || next.session_id !== run.session_id || next.sequence !== event.id) {
        throw new AgentProtocolError('Cloud Agent reset identity changed.');
      }
      run = next;
      continue;
    }
    if (!nextTextFrame(run, event)) {
      const snap = await client.snapshot(runId, signal, run.session_id);
      if (signal.aborted) return cursor;
      if (snap.sequence < run.sequence) throw new Error('Cloud Agent snapshot is behind the live stream.');
      run = snap;
      if (!runActive(run) || event.id <= run.sequence) continue;
      // The read may cover exactly the missing prefix. Apply the current frame once.
      if (!nextTextFrame(run, event)) {
        throw new Error('Cloud Agent snapshot has not caught up yet.');
      }
    }
    run = applyText(run, event);
  }
  acceptRun(run);
  return getRun()?.sequence ?? cursor;
}

/** After a disconnect the VM can sleep before the terminal frame arrives. Only
 * a matching, closed history turn can finish this observer. Never adopt its cursor. */
async function persistedEnd(client: WebAgentClient, current: AgentRun | undefined, signal: AbortSignal) {
  if (!current) return null;
  const { runs } = await client.history(current.session_id, signal);
  const end = runs.find(r => r.request_id === current.id || r.id === current.id);
  if (!end || runActive(end) || signal.aborted) return null;
  if (current.provider_id && end.provider_id && !providerMatches(current.provider_id, end.provider_id)) {
    throw new AgentProtocolError('Cloud Agent returned a different provider.');
  }
  return { ...current, state: end.state, updated_at: end.updated_at, stop_requested: end.stop_requested,
    snapshot: { ...current.snapshot, ...end.snapshot, text: end.snapshot.text || current.snapshot.text },
    tools: end.tools?.length ? end.tools : current.tools };
}

function hostAsleep(error: unknown) {
  return ['cloud_computer_no_host', 'device_unavailable', 'host_run_not_found'].includes(getErrorCode(error) ?? '');
}

export async function runSseObservationLoop(params: {
  projectId: string;
  remoteSessionId: string;
  runId: string;
  initialSequence: number;
  signal: AbortSignal;
  getRun: () => AgentRun | undefined;
  acceptRun: (run: AgentRun) => void;
  setReconnecting: (reconnecting: boolean) => void;
  setError: (error: string) => void;
  onFinished: () => void;
}): Promise<void> {
  const {
    projectId,
    remoteSessionId,
    runId,
    initialSequence,
    signal,
    getRun,
    acceptRun,
    setReconnecting,
    setError,
    onFinished,
  } = params;
  const client = new WebAgentClient(projectId);
  let cursor = initialSequence;
  let failures = 0;
  let checkHistory = false;

  while (!signal.aborted) {
    try {
      if (checkHistory) {
        checkHistory = false;
        const end = await persistedEnd(client, getRun(), signal);
        if (signal.aborted) return;
        if (end) { acceptRun(end); onFinished(); return; }
      }
      for await (const batch of client.events(runId, cursor, signal, remoteSessionId)) {
        if (signal.aborted) break;
        cursor = await applyEventBatch({ client, runId, batch, cursor, signal, getRun, acceptRun });
        if (signal.aborted) return;
        setReconnecting(false);
        if (!runActive(getRun())) {
          onFinished();
          return;
        }
        failures = 0;
      }
      if (signal.aborted) break;
      const snap = await client.snapshot(runId, signal, remoteSessionId);
      if (signal.aborted) return;
      acceptRun(snap);
      cursor = getRun()?.sequence ?? cursor;
      setReconnecting(false);
      if (!runActive(getRun())) {
        onFinished();
        break;
      }
      await delay(250, signal);
    } catch (error) {
      if (signal.aborted) break;
      checkHistory = hostAsleep(error);
      if (!canFollowPersistedHistory(error)) {
        setError(formatError(error));
        setReconnecting(false);
        break;
      }
      setReconnecting(true);
      await delay(Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5)), signal);
    }
  }
}

export async function fetchProjectSessionBundle(projectId: string): Promise<{
  defaultAgentId: string | null;
  sessions: AgentSession[];
  origins: Map<string, SlackOrigin> | null;
}> {
  const client = new WebAgentClient(projectId);
  const [agentIds, hostSessions, origins] = await Promise.all([
    client.projectAgents().catch(() => [] as string[]),
    client.projectSessions(),
    chatAppsApi.origins(projectId).catch(() => null),
  ]);
  const deduped = new Map<string, AgentSession>();
  for (const item of hostSessions) deduped.set(item.id, item);
  const sessions = [...deduped.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  return { defaultAgentId: agentIds[0] ?? null, sessions, origins };
}
