/**
 * BYO conversations as runs + their cloud-synced record — the web twin of the
 * desktop's `session_ports/cloud_byo` (`apply_byo_stream_update`,
 * `ByoSessionRecord::to_wire`). Records live in
 * `/projects/{id}/agent-compute/sessions/{session_id}`, private to the member,
 * so a chat started on the desktop continues here and the other way round.
 */
import { apiRawRequest } from '@/lib/apiClient';
import type { AgentRun, AgentTool } from '@/features/agent/runtime/types';
import { agentComputeEndpoint, cliEntry, parseCliAgentId, type CliAgentId } from './api';
import type { ByoTurnOutcome, ByoUpdate } from './turnTypes';

/** Desktop `BYO_SESSION_PREFIX`. */
export const BYO_SESSION_PREFIX = 'byo-session-';

export function isByoSessionId(id: string | null | undefined): boolean {
  return Boolean(id && id.startsWith(BYO_SESSION_PREFIX));
}

export function newByoSessionId(): string {
  return `${BYO_SESSION_PREFIX}${crypto.randomUUID()}`;
}

export function newByoRunId(): string {
  return `byo-${crypto.randomUUID()}`;
}

export function pendingByoRun(opts: {
  runId: string;
  sessionId: string;
  projectId: string;
  cli: CliAgentId;
  prompt: string;
  sequence: number;
  userId: string | null;
}): AgentRun {
  const now = new Date().toISOString();
  return {
    id: opts.runId,
    project_id: opts.projectId,
    agent_id: opts.cli,
    session_id: opts.sessionId,
    request_id: crypto.randomUUID(),
    user_id: opts.userId,
    prompt: opts.prompt,
    state: 'running',
    sequence: opts.sequence,
    stop_requested: false,
    snapshot: { text: '' },
    publication: null,
    tools: [],
    created_at: now,
    updated_at: now,
  };
}

/** Folds one streamed update into the run (pure). */
export function applyByoUpdate(run: AgentRun, update: ByoUpdate): AgentRun {
  switch (update.kind) {
    case 'session_ready':
      return run;
    case 'assistant_delta':
      return { ...run, snapshot: { ...run.snapshot, text: `${run.snapshot.text ?? ''}${update.text}` } };
    case 'assistant_completed': {
      // A single message's final text replaces the stream only when it covers it.
      const current = run.snapshot.text ?? '';
      return update.text.length >= current.length
        ? { ...run, snapshot: { ...run.snapshot, text: update.text } }
        : run;
    }
    case 'tool_started': {
      const tools = [...(run.tools ?? [])];
      const index = tools.findIndex(t => t.call_id === update.callId);
      if (index >= 0) {
        const existing = tools[index];
        tools[index] = {
          ...existing,
          name: update.name || existing.name,
          input: Object.keys(update.input).length > 0 ? update.input : existing.input,
          state: existing.state === 'completed' ? 'completed' : 'executing',
        };
      } else {
        tools.push({ call_id: update.callId, name: update.name, input: update.input, state: 'executing', result: null });
      }
      return { ...run, tools };
    }
    case 'tool_completed': {
      const tools = [...(run.tools ?? [])];
      const result: AgentTool['result'] = {
        content: update.output ? [{ type: 'text', text: update.output }] : [],
        isError: update.isError,
      };
      const index = tools.findIndex(t => t.call_id === update.callId);
      if (index >= 0) tools[index] = { ...tools[index], state: 'completed', result };
      else tools.push({ call_id: update.callId, name: update.name, input: {}, state: 'completed', result });
      return { ...run, tools };
    }
    default:
      return run;
  }
}

/** Settles the run with the turn's outcome. */
export function finishByoRun(run: AgentRun, outcome: ByoTurnOutcome): AgentRun {
  const updated_at = new Date().toISOString();
  const tools = (run.tools ?? []).map(t =>
    t.state === 'executing' ? { ...t, state: 'completed' as const, result: t.result ?? { content: [], isError: outcome.kind === 'failed' } } : t,
  );
  if (outcome.kind === 'completed') return { ...run, tools, state: 'succeeded', updated_at };
  if (outcome.kind === 'stopped') return { ...run, tools, state: 'stopped', stop_requested: true, updated_at };
  const text = run.snapshot.text?.trim() ? run.snapshot.text : outcome.message;
  return { ...run, tools, state: 'failed', snapshot: { ...run.snapshot, text }, updated_at };
}

export interface ByoSessionSummary {
  sessionId: string;
  cli: CliAgentId;
  title: string;
  createdAt: string;
  updatedAt: string;
  updatedAtMs: number;
  terminalState: string | null;
}

export interface ByoSessionRecord {
  sessionId: string;
  projectId: string;
  cli: CliAgentId;
  model: string | null;
  reasoningEffort: string | null;
  title: string;
  createdAt: string;
  updatedAt: string;
  updatedAtMs: number;
  nextSeq: number;
  providerSessions: Partial<Record<CliAgentId, string>>;
  runs: AgentRun[];
}

/** Desktop `ByoSessionRecord::summary().terminal_state`. */
export function terminalStateOf(runs: readonly AgentRun[]): string {
  switch (runs.at(-1)?.state) {
    case 'succeeded':
      return 'completed';
    case 'stopped':
      return 'interrupted';
    case 'failed':
      return 'failed';
    case 'running':
      return 'running';
    default:
      return 'idle';
  }
}

export function recordToWire(record: ByoSessionRecord): Record<string, unknown> {
  return {
    version: 1,
    session_id: record.sessionId,
    project_id: record.projectId,
    cli: record.cli,
    runtime_id: cliEntry(record.cli).runtimeId,
    model: record.model,
    reasoning_effort: record.reasoningEffort,
    title: record.title,
    created_at: record.createdAt,
    updated_at: record.updatedAt,
    updated_at_ms: record.updatedAtMs,
    next_seq: Math.max(1, record.nextSeq, record.runs.length + 1),
    provider_sessions: record.providerSessions,
    runs: record.runs,
    terminal_state: terminalStateOf(record.runs),
    metadata: {},
  };
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

export function recordFromWire(raw: unknown, projectId: string): ByoSessionRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const cli = parseCliAgentId(rec.cli) ?? parseCliAgentId(rec.runtime_id);
  const sessionId = str(rec.session_id);
  if (!cli || !sessionId) return null;
  const providerSessions: Partial<Record<CliAgentId, string>> = {};
  if (rec.provider_sessions && typeof rec.provider_sessions === 'object') {
    for (const [key, value] of Object.entries(rec.provider_sessions as Record<string, unknown>)) {
      const id = parseCliAgentId(key);
      if (id && typeof value === 'string' && value) providerSessions[id] = value;
    }
  }
  const runs = Array.isArray(rec.runs)
    ? (rec.runs.filter(r => r && typeof r === 'object' && typeof (r as AgentRun).id === 'string') as AgentRun[])
    : [];
  return {
    sessionId,
    projectId: str(rec.project_id) || projectId,
    cli,
    model: str(rec.model) || null,
    reasoningEffort: str(rec.reasoning_effort) || null,
    title: str(rec.title),
    createdAt: str(rec.created_at),
    updatedAt: str(rec.updated_at),
    updatedAtMs: typeof rec.updated_at_ms === 'number' ? rec.updated_at_ms : 0,
    nextSeq: typeof rec.next_seq === 'number' ? rec.next_seq : runs.length + 1,
    providerSessions,
    runs,
  };
}

function summaryFromWire(raw: unknown): ByoSessionSummary | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const cli = parseCliAgentId(rec.cli) ?? parseCliAgentId(rec.runtime_id);
  const sessionId = str(rec.session_id);
  if (!cli || !sessionId) return null;
  return {
    sessionId,
    cli,
    title: str(rec.title),
    createdAt: str(rec.created_at),
    updatedAt: str(rec.updated_at),
    updatedAtMs: typeof rec.updated_at_ms === 'number' ? rec.updated_at_ms : 0,
    terminalState: typeof rec.terminal_state === 'string' ? rec.terminal_state : null,
  };
}

const routeMissing = (error: unknown) => [404, 405, 410].includes((error as { status?: number })?.status ?? 0);

/** This member's BYO chats on one cloud computer (newest first). */
export async function listByoSessions(projectId: string): Promise<ByoSessionSummary[]> {
  try {
    const raw = await apiRawRequest<unknown>(`${agentComputeEndpoint(projectId)}/sessions?limit=200`);
    const wrapped = (raw as { sessions?: unknown } | null)?.sessions;
    let list: unknown[] = [];
    if (Array.isArray(raw)) list = raw;
    else if (Array.isArray(wrapped)) list = wrapped;
    return list
      .map(summaryFromWire)
      .filter((s): s is ByoSessionSummary => s !== null)
      .sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  } catch (error) {
    if (routeMissing(error)) return [];
    throw error;
  }
}

export async function getByoSession(projectId: string, sessionId: string): Promise<ByoSessionRecord | null> {
  try {
    const raw = await apiRawRequest<unknown>(
      `${agentComputeEndpoint(projectId)}/sessions/${encodeURIComponent(sessionId)}`,
    );
    return recordFromWire(raw, projectId);
  } catch (error) {
    if (routeMissing(error)) return null;
    throw error;
  }
}

export async function putByoSession(record: ByoSessionRecord): Promise<void> {
  try {
    await apiRawRequest(
      `${agentComputeEndpoint(record.projectId)}/sessions/${encodeURIComponent(record.sessionId)}`,
      { method: 'PUT', body: JSON.stringify(recordToWire(record)) },
    );
  } catch (error) {
    if (!routeMissing(error)) throw error;
  }
}

export async function deleteByoSession(projectId: string, sessionId: string): Promise<void> {
  try {
    await apiRawRequest(`${agentComputeEndpoint(projectId)}/sessions/${encodeURIComponent(sessionId)}`, {
      method: 'DELETE',
    });
  } catch (error) {
    if (!routeMissing(error)) throw error;
  }
}
