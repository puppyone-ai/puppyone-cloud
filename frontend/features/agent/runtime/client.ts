import { apiRawRequest, apiStreamRequest } from '@/lib/apiClient';
import { readAgentEvents } from './events';
import { AgentProtocolError } from './types';
import type { AgentRun, AgentSession, Submission } from './types';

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

export function projectHostEndpoint(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/host`;
}

export interface HostCapabilitiesResponse {
  online: boolean;
  machine_state: string;
  capabilities: {
    machineKind?: string;
    providers?: Array<Record<string, unknown>>;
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
      typeof run.id !== 'string' ||
      typeof run.session_id !== 'string' ||
      typeof run.request_id !== 'string' ||
      !Number.isSafeInteger(run.sequence) ||
      run.sequence < 0 ||
      !run.snapshot ||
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

  async capabilities(wake = false, signal?: AbortSignal): Promise<HostCapabilitiesResponse> {
    const query = wake ? '?wake=true' : '';
    const raw = await apiRawRequest<HostCapabilitiesResponse>(`${this.base}/capabilities${query}`, {
      signal,
      timeoutMs: wake ? 120_000 : 30_000,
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
    return run;
  }

  async runs(session: string, signal?: AbortSignal, before?: string) {
    const query = new URLSearchParams({ limit: '100', ...(before ? { before } : {}) });
    const raw = await apiRawRequest<AgentRun[]>(
      `${this.base}/sessions/${encodeURIComponent(session)}/runs?${query}`,
      { signal },
    );
    const runs = unwrapMaybeEnvelope<AgentRun[]>(raw);
    for (const run of runs) {
      this.owned(run);
      if (run.session_id !== session) throw new AgentProtocolError('Cloud Agent returned a different session.');
    }
    return runs;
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
    const raw = await apiRawRequest<AgentSession[]>(`${this.base}/sessions?limit=200`, { signal });
    const rows = unwrapMaybeEnvelope<AgentSession[]>(raw);
    if (!Array.isArray(rows)) return [];
    if (!targetAgent) return rows.filter(row => row.mode === 'cloud_pi');
    return rows.filter(
      row =>
        row.mode === 'cloud_pi' &&
        (row.agent_id === targetAgent || row.agent_id === 'puppyone-agent' || row.provider_id === 'puppyone-agent'),
    );
  }

  /** All sessions on the caller's cloud computer Host (built-in Agent + cloud CLIs). */
  async projectSessions(signal?: AbortSignal): Promise<AgentSession[]> {
    const raw = await apiRawRequest<AgentSession[]>(`${this.base}/sessions?limit=200`, { signal });
    const rows = unwrapMaybeEnvelope<AgentSession[]>(raw);
    return Array.isArray(rows) ? rows : [];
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
