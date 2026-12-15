import { apiRawRequest } from '@/lib/apiClient';
import { workspaceEndpoint } from '@/lib/workspaceFiles';
import { WebAgentClient } from '@/features/agent/runtime/client';
import { AgentProtocolError, runActive, type AgentEvent, type AgentRun } from '@/features/agent/runtime/types';
import type { ComputeState } from '../types';
import {
  delay,
  formatError,
  getErrorStatus,
  type WorkbenchStatusPayload,
} from './machinePoolHelpers';
import { adeT } from '../i18n';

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

const STARTING_STATES = new Set([
  'allocating',
  'connecting',
  'initializing',
  'checking_files',
  'resuming',
]);

export function isWorkbenchTransitioning(ws: WorkbenchStatusPayload['workspace']): boolean {
  if (!ws) return false;
  return STARTING_STATES.has(ws.state) || Boolean(ws.operation?.pending);
}

export function isWorkbenchUnrecoverable(ws: WorkbenchStatusPayload['workspace']): boolean {
  return ws?.state === 'retained' || ws?.state === 'cleanup_pending';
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
    const ws = recordPayload(payload);
    if (isWorkbenchUnrecoverable(ws)) throw new Error(adeT('run.needsRecovery'));
    return ws;
  };
  const gen = prevCompute.status === 'connecting' ? prevCompute.generation + 1 : 1;
  setCompute({ status: 'connecting', generation: gen, detail: 'Checking machine…' });

  try {
    const ws = await read(endpoint);
    if (ws?.state === 'running') return ws.id;
    if (!isWorkbenchTransitioning(ws)) {
      setCompute({ status: 'connecting', generation: gen, detail: 'Starting Cloud Computer…' });
      const startedWs = await read(endpoint, 'POST');
      if (startedWs?.state === 'running') return startedWs.id;
    }

    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const cur = await read(`${endpoint}?wait_seconds=10`);
      if (cur?.state === 'running') return cur.id;
      const phase = cur?.operation?.phase || cur?.state || 'starting';
      setCompute({ status: 'connecting', generation: gen, detail: `Waking (${phase})…` });
      await delay(500, signal);
      if (signal.aborted) return null;
    }
    setCompute({ status: 'failed', message: adeT('run.wakeTimeout') });
    return null;
  } catch (error) {
    if (!signal.aborted) setCompute({ status: 'failed', message: formatError(error) });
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
  return { ...run, sequence: event.id, snapshot: { ...run.snapshot, text } };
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

  while (!signal.aborted) {
    try {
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
      const status = getErrorStatus(error);
      if (error instanceof AgentProtocolError || status === 401 || status === 403 || status === 404) {
        setError(formatError(error));
        setReconnecting(false);
        break;
      }
      setReconnecting(true);
      await delay(Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5)), signal);
    }
  }
}
