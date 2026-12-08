import { apiRawRequest } from '@/lib/apiClient';
import { workspaceEndpoint } from '@/lib/workspaceFiles';
import { WebAgentClient } from '@/features/agent/runtime/client';
import { runActive, type AgentEvent, type AgentRun } from '@/features/agent/runtime/types';
import type { ComputeState } from '../types';
import {
  delay,
  formatError,
  getErrorStatus,
  type WorkbenchStatusPayload,
} from './machinePoolHelpers';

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
  recordPayload: (payload: WorkbenchStatusPayload) => WorkbenchStatusPayload['workspace'];
  setCompute: (state: ComputeState) => void;
}): Promise<string | null> {
  const { projectId, prevCompute, recordPayload, setCompute } = params;
  const endpoint = workspaceEndpoint(projectId);
  const gen = prevCompute.status === 'connecting' ? prevCompute.generation + 1 : 1;
  setCompute({ status: 'connecting', generation: gen, detail: 'Checking machine…' });

  try {
    const initial = await apiRawRequest<WorkbenchStatusPayload>(endpoint);
    const ws = recordPayload(initial);
    if (ws?.state === 'running') return ws.id;
    if (isWorkbenchUnrecoverable(ws)) {
      setCompute({ status: 'failed', message: 'Cloud machine requires recovery before starting.' });
      return null;
    }
    if (!isWorkbenchTransitioning(ws)) {
      setCompute({ status: 'connecting', generation: gen, detail: 'Starting Cloud Computer…' });
      const started = await apiRawRequest<WorkbenchStatusPayload>(endpoint, { method: 'POST' });
      const startedWs = recordPayload(started);
      if (startedWs?.state === 'running') return startedWs.id;
    }

    const deadline = Date.now() + 90_000;
    while (Date.now() < deadline) {
      const next = await apiRawRequest<WorkbenchStatusPayload>(`${endpoint}?wait_seconds=10`);
      const cur = recordPayload(next);
      if (cur?.state === 'running') return cur.id;
      if (isWorkbenchUnrecoverable(cur)) {
        setCompute({ status: 'failed', message: 'Cloud machine requires recovery.' });
        return null;
      }
      const phase = cur?.operation?.phase || cur?.state || 'starting';
      setCompute({ status: 'connecting', generation: gen, detail: `Waking (${phase})…` });
      await delay(500);
    }
    setCompute({ status: 'failed', message: 'Timed out waiting for Cloud Computer to wake.' });
    return null;
  } catch (error) {
    setCompute({ status: 'failed', message: formatError(error) });
    return null;
  }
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
  let nextCursor = cursor;
  for (const event of batch) {
    if (event.event === 'reset') {
      run = client.owned(event.data as AgentRun);
      nextCursor = run.sequence;
      continue;
    }
    if (event.id <= run.sequence) continue;
    if (event.id !== run.sequence + 1 || (event.event !== 'text' && event.event !== 'text_reset')) {
      run = await client.snapshot(runId, signal);
      nextCursor = run.sequence;
      continue;
    }
    const payload = event.data as { delta?: string; text?: string };
    const nextText: string =
      event.event === 'text_reset'
        ? (payload?.text ?? '')
        : ((run.snapshot.text ?? '') + (payload?.delta ?? '')).slice(-200_000);
    run = { ...run, sequence: event.id, snapshot: { ...run.snapshot, text: nextText } };
    nextCursor = event.id;
  }
  acceptRun(run);
  return nextCursor;
}

export async function runSseObservationLoop(params: {
  projectId: string;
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
      for await (const batch of client.events(runId, cursor, signal)) {
        if (signal.aborted) break;
        cursor = await applyEventBatch({ client, runId, batch, cursor, signal, getRun, acceptRun });
        setReconnecting(false);
        failures = 0;
      }
      if (signal.aborted) break;
      const snap = await client.snapshot(runId, signal);
      acceptRun(snap);
      cursor = snap.sequence;
      setReconnecting(false);
      if (!runActive(snap)) {
        onFinished();
        break;
      }
      await delay(250, signal);
    } catch (error) {
      if (signal.aborted) break;
      const status = getErrorStatus(error);
      if (status === 401 || status === 403 || status === 404) {
        setError(formatError(error));
        setReconnecting(false);
        break;
      }
      setReconnecting(true);
      await delay(Math.min(30_000, 1000 * 2 ** Math.min(failures++, 5)), signal);
    }
  }
}
