import { apiRawRequest, apiStreamRequest } from '@/lib/apiClient';
import { projectChatHistoryToRuns } from './chatHistory';
import { readAgentEvents } from './events';
import { AgentProtocolError } from './types';
import type {
  AgentRun,
  AgentSession,
  HostChatHistoryEventsResponse,
  Submission,
} from './types';

function unwrapMaybeEnvelope<T>(value: unknown): T {
  if (
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    'code' in value &&
    'data' in value &&
    (value as { code?: unknown }).code === 0
  ) {
    return (value as { data: T }).data;
  }
  return value as T;
}

function unwrapSessions(value: unknown): AgentSession[] {
  const unwrapped = unwrapMaybeEnvelope<unknown>(value);
  if (Array.isArray(unwrapped)) return unwrapped as AgentSession[];
  if (
    unwrapped &&
    typeof unwrapped === 'object' &&
    Array.isArray((unwrapped as { sessions?: unknown }).sessions)
  ) {
    return (unwrapped as { sessions: AgentSession[] }).sessions;
  }
  return [];
}

export function projectHostEndpoint(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/host`;
}

function validRunContent(run: AgentRun) {
  if (!run.snapshot || typeof run.snapshot !== 'object') return false;
  if ([run.snapshot.text, run.snapshot.reasoning, run.snapshot.thinking, run.snapshot.error_message]
    .some(v => v != null && typeof v !== 'string')) return false;
  if (run.questions != null && (!Array.isArray(run.questions) || !run.questions.every(q => q &&
      typeof q.requestId === 'string' && q.requestId && Array.isArray(q.questions) && q.questions.every(p =>
        p && typeof p.question === 'string' && typeof p.header === 'string' && Array.isArray(p.options) &&
        p.options.every(o => o && typeof o.label === 'string' && typeof o.description === 'string'))))) return false;
  if (run.artifacts != null && (!Array.isArray(run.artifacts) || !run.artifacts.every(a => a &&
      typeof a.id === 'string' && typeof a.kind === 'string' && (a.title == null || typeof a.title === 'string') && a.source))) return false;
  return run.tools == null || (Array.isArray(run.tools) && run.tools.every(t =>
    t && typeof t.call_id === 'string' && typeof t.name === 'string' && t.input && typeof t.input === 'object'));
}

export interface HostCapabilitiesResponse {
  online: boolean;
  machine_state: string;
  stage?: string;
  capabilities: {
    machineKind?: string;
    providers?: Array<Record<string, unknown>>;
    agentList?: Array<{ id: string; displayName?: string; availability: string; canSignIn?: boolean }>;
    runtimeReadiness?: { provider: string; status: string; code: string };
    [key: string]: unknown;
  } | null;
}

/**
 * Browser client for the owner-only cloud-computer Host HTTP/SSE proxy
 * (`/api/v1/projects/{project_id}/host/*`, step 17c).
 *
 * Both the built-in PuppyOne Agent and cloud computer CLIs (Codex, Claude Code,
 * GitHub Copilot) run on the caller's cloud computer Host over Channel 1.
 */
export class WebAgentClient {
  constructor(readonly projectId: string, readonly agentId: string = '') {}

  private get base(): string {
    return projectHostEndpoint(this.projectId);
  }

  owned(run: AgentRun): AgentRun {
    if (
      !run ||
      typeof run.id !== 'string' || !run.id ||
      typeof run.session_id !== 'string' || !run.session_id ||
      typeof run.created_at !== 'string' || typeof run.prompt !== 'string' ||
      typeof run.request_id !== 'string' ||
      !Number.isSafeInteger(run.sequence) ||
      run.sequence < 0 ||
      !validRunContent(run) ||
      ![
        'queued',
        'running',
        'waiting_approval',
        'publishing',
        'succeeded',
        'stopped',
        'failed',
        'conflict',
        'outcome_unknown',
      ].includes(run.state)
    ) {
      throw new AgentProtocolError('Cloud Agent returned an invalid run snapshot.');
    }
    if (run.project_id !== this.projectId || (this.agentId && run.agent_id !== this.agentId)) {
      throw new AgentProtocolError('Cloud Agent returned a different project or agent.');
    }
    return run;
  }

  async capabilities(wake = false, signal?: AbortSignal, catalog?: 'summary' | 'detailed', refresh = false,
    runtimeId?: string): Promise<HostCapabilitiesResponse> {
    const params = new URLSearchParams();
    if (wake) params.set('wake', 'true');
    if (catalog) params.set('catalog', catalog);
    if (refresh) params.set('refresh', 'true');
    if (runtimeId) params.set('runtime_id', runtimeId);
    const query = params.size ? `?${params}` : '';
    const raw = await apiRawRequest<HostCapabilitiesResponse>(`${this.base}/capabilities${query}`, {
      signal,
      timeoutMs: wake ? 150_000 : 30_000,
    });
    return unwrapMaybeEnvelope<HostCapabilitiesResponse>(raw);
  }

  async submit(input: Submission) {
    const payload: Record<string, unknown> = {
      ...input,
      provider_id: input.provider_id || 'puppyone-agent',
    };
    if (!payload.agent_id && this.agentId) {
      payload.agent_id = this.agentId;
    }
    const raw = await apiRawRequest<AgentRun>(`${this.base}/turns`, {
      method: 'POST',
      body: JSON.stringify(payload),
      // Host enrollment and engine admission can consume 120 seconds before the receipt.
      timeoutMs: 150_000,
    });
    const run = this.owned(unwrapMaybeEnvelope<AgentRun>(raw));
    if (run.request_id !== input.request_id || (input.session_id && run.session_id !== input.session_id)) {
      throw new AgentProtocolError('Cloud Agent returned a different submission receipt.');
    }
    return run;
  }

  async receipt(request: string) {
    const raw = await apiRawRequest<AgentRun>(`${this.base}/requests/${encodeURIComponent(request)}`);
    const run = this.owned(unwrapMaybeEnvelope<AgentRun>(raw));
    if (run.request_id !== request) throw new AgentProtocolError('Cloud Agent returned a different request.');
    return run;
  }

  async snapshot(id: string, signal?: AbortSignal, sessionId?: string) {
    const query = sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : '';
    const raw = await apiRawRequest<AgentRun>(`${this.base}/runs/${encodeURIComponent(id)}${query}`, { signal });
    const run = this.owned(unwrapMaybeEnvelope<AgentRun>(raw));
    if (run.id !== id) throw new AgentProtocolError('Cloud Agent returned a different run.');
    if (sessionId && run.session_id !== sessionId) throw new AgentProtocolError('Cloud Agent returned a different session.');
    return run;
  }

  /** Read persisted session chat history events without waking the cloud computer (step 17g). */
  async sessionEvents(
    session: string,
    after = 0,
    signal?: AbortSignal,
  ): Promise<HostChatHistoryEventsResponse> {
    const query = new URLSearchParams({ after: String(Math.max(0, after)) });
    const raw = await apiRawRequest<HostChatHistoryEventsResponse>(
      `${this.base}/sessions/${encodeURIComponent(session)}/events?${query}`,
      { signal },
    );
    const payload = unwrapMaybeEnvelope<HostChatHistoryEventsResponse>(raw);
    if (
      !payload ||
      typeof payload !== 'object' ||
      !payload.session ||
      typeof payload.session.id !== 'string' ||
      !Array.isArray(payload.events) ||
      typeof payload.last_sequence !== 'number'
    ) {
      throw new AgentProtocolError('Cloud Agent returned an invalid chat history payload.');
    }
    if (payload.session.id !== session) {
      throw new AgentProtocolError('Cloud Agent returned a different session.');
    }
    return payload;
  }

  async runs(session: string, signal?: AbortSignal, before?: string) {
    const { runs } = await this.history(session, signal);
    return before ? runs.filter(run => run.created_at < before) : runs;
  }

  async history(session: string, signal?: AbortSignal) {
    const query = new URLSearchParams({ after: '0' });
    const raw = await apiRawRequest<HostChatHistoryEventsResponse | AgentRun[]>(
      `${this.base}/sessions/${encodeURIComponent(session)}/events?${query}`,
      { signal },
    );
    const unwrapped = unwrapMaybeEnvelope<HostChatHistoryEventsResponse | AgentRun[]>(raw);
    if (Array.isArray(unwrapped)) {
      for (const run of unwrapped) {
        this.owned(run);
        if (run.session_id !== session) throw new AgentProtocolError('Cloud Agent returned a different session.');
      }
      return { runs: unwrapped, session: null };
    }
    if (
      !unwrapped ||
      typeof unwrapped !== 'object' ||
      !unwrapped.session ||
      typeof unwrapped.session.id !== 'string' ||
      !Array.isArray(unwrapped.events)
    ) {
      throw new AgentProtocolError('Cloud Agent returned an invalid chat history payload.');
    }
    if (unwrapped.session.id !== session) {
      throw new AgentProtocolError('Cloud Agent returned a different session.');
    }
    const runs = projectChatHistoryToRuns(this.projectId, this.agentId, unwrapped);
    for (const run of runs) {
      this.owned(run);
      if (run.session_id !== session) throw new AgentProtocolError('Cloud Agent returned a different session.');
    }
    return { runs, session: unwrapped.session };
  }

  /** Missing persisted metadata can be repaired only by a currently reachable Host. */
  async liveProvider(session: string, signal: AbortSignal): Promise<string> {
    try {
      const result = unwrapMaybeEnvelope<{ session?: AgentSession; runs: AgentRun[] } | AgentRun[]>(
        await apiRawRequest(`${this.base}/sessions/${encodeURIComponent(session)}/runs?include_session=true`, { signal }),
      );
      const row = Array.isArray(result) ? undefined : result.session;
      if (row && row.id !== session) throw new AgentProtocolError('Cloud Agent returned a different session.');
      const runs = Array.isArray(result) ? result : result.runs;
      const identity = row?.provider_id?.trim() ?? '';
      if (!identity) return '';
      for (const run of runs) {
        if (this.owned(run).session_id !== session || (run.provider_id && run.provider_id !== identity)) {
          throw new AgentProtocolError('Cloud Agent returned an inconsistent session.');
        }
      }
      return identity;
    } catch (error) {
      if (signal.aborted || error instanceof AgentProtocolError || [401, 403].includes((error as {status?: number})?.status ?? 0)) throw error;
      return '';
    }
  }

  async projectAgents(signal?: AbortSignal): Promise<string[]> {
    const raw = await apiRawRequest<unknown>(
      `/api/v1/agent-config/?project_id=${encodeURIComponent(this.projectId)}`,
      { signal },
    );
    const items = unwrapMaybeEnvelope<unknown>(raw);
    if (!Array.isArray(items)) return [];
    const sorted = [...items].sort((a, b) => {
      const ad = a && typeof a === 'object' && (a as { is_default?: unknown }).is_default === true ? 0 : 1;
      const bd = b && typeof b === 'object' && (b as { is_default?: unknown }).is_default === true ? 0 : 1;
      return ad - bd;
    });
    return sorted
      .map(item => (item && typeof item === 'object' ? (item as { id?: unknown }).id : null))
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
  }

  async sessions(signal?: AbortSignal, explicitAgentId?: string) {
    const targetAgent = explicitAgentId ?? this.agentId;
    const raw = await apiRawRequest<AgentSession[] | { sessions: AgentSession[] }>(
      `${this.base}/sessions?limit=200`,
      { signal },
    );
    const rows = unwrapSessions(raw);
    if (!targetAgent) return rows.filter(row => row.mode === 'cloud_pi');
    return rows.filter(
      row =>
        row.mode === 'cloud_pi' &&
        (row.agent_id === targetAgent || row.agent_id === 'puppyone-agent' || row.provider_id === 'puppyone-agent'),
    );
  }

  /** All sessions on the caller's cloud computer (read-only, never wakes; step 17g). */
  async projectSessions(signal?: AbortSignal): Promise<AgentSession[]> {
    const raw = await apiRawRequest<AgentSession[] | { sessions: AgentSession[] }>(
      `${this.base}/sessions?limit=200`,
      { signal },
    );
    return unwrapSessions(raw);
  }

  async allProjectSessions(signal?: AbortSignal): Promise<AgentSession[]> {
    const rows = await this.projectSessions(signal);
    const deduped = new Map<string, AgentSession>();
    for (const item of rows) deduped.set(item.id, item);
    return [...deduped.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  async *events(run: string, after: number, signal: AbortSignal, sessionId?: string) {
    const query = new URLSearchParams({ after: String(after) });
    if (sessionId) query.set('session_id', sessionId);
    const response = await apiStreamRequest(
      `${this.base}/runs/${encodeURIComponent(run)}/events?${query}`,
      { signal, headers: { Accept: 'text/event-stream' }, cache: 'no-store' },
    );
    yield* readAgentEvents(response);
  }

  async stop(id: string) {
    const raw = await apiRawRequest<AgentRun>(`${this.base}/runs/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    });
    const run = this.owned(unwrapMaybeEnvelope<AgentRun>(raw));
    if (run.id !== id) throw new AgentProtocolError('Cloud Agent returned a different run.');
    return run;
  }

  async approve(id: string, call: string, decision: string, allow: boolean) {
    const raw = await apiRawRequest<AgentRun>(
      `${this.base}/runs/${encodeURIComponent(id)}/approvals/${encodeURIComponent(call)}`,
      { method: 'POST', body: JSON.stringify({ decision_id: decision, allow }) },
    );
    const run = this.owned(unwrapMaybeEnvelope<AgentRun>(raw));
    if (run.id !== id) throw new AgentProtocolError('Cloud Agent returned a different run.');
    return run;
  }

  async resolveQuestion(
    id: string,
    questionId: string,
    body: { answers?: Array<Record<string, unknown>>; answer?: string; rejected?: boolean },
  ) {
    const raw = await apiRawRequest<AgentRun>(
      `${this.base}/runs/${encodeURIComponent(id)}/questions/${encodeURIComponent(questionId)}`,
      { method: 'POST', body: JSON.stringify(body) },
    );
    const run = this.owned(unwrapMaybeEnvelope<AgentRun>(raw));
    if (run.id !== id) throw new AgentProtocolError('Cloud Agent returned a different run.');
    return run;
  }
}
