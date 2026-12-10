import { apiRawRequest, apiStreamRequest } from '@/lib/apiClient';
import { readAgentEvents } from './events';
import { AgentProtocolError } from './types';
import type { AgentRun, AgentSession, SessionVisibility, Submission } from './types';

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

/** Browser authentication and proxy only. Never creates or controls a sandbox. */
export class WebAgentClient {
  constructor(readonly projectId: string, readonly agentId: string = '') {}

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

  async submit(input: Submission) {
    const payload: Record<string, unknown> = {
      ...input,
      project_id: this.projectId,
    };
    if (!payload.agent_id && this.agentId) {
      payload.agent_id = this.agentId;
    }
    const raw = await apiRawRequest<AgentRun>('/api/v1/agents/runs', {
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
    const raw = await apiRawRequest<AgentRun>(
      `/api/v1/agents/requests/${encodeURIComponent(this.projectId)}/${encodeURIComponent(request)}`,
    );
    const run = this.owned(unwrapMaybeEnvelope<AgentRun>(raw));
    if (run.request_id !== request) throw new AgentProtocolError('Cloud Agent returned a different request.');
    return run;
  }

  async snapshot(id: string, signal?: AbortSignal) {
    const raw = await apiRawRequest<AgentRun>(`/api/v1/agents/runs/${encodeURIComponent(id)}`, { signal });
    const run = this.owned(unwrapMaybeEnvelope<AgentRun>(raw));
    if (run.id !== id) throw new AgentProtocolError('Cloud Agent returned a different run.');
    return run;
  }

  async runs(session: string, signal?: AbortSignal, before?: string) {
    const query = new URLSearchParams({ limit: '100', ...(before ? { before } : {}) });
    const raw = await apiRawRequest<AgentRun[]>(
      `/api/v1/agents/sessions/${encodeURIComponent(session)}/runs?${query}`,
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
    if (!targetAgent) return [];
    const query = new URLSearchParams({
      project_id: this.projectId,
      agent_id: targetAgent,
      limit: '200',
    });
    const raw = await apiRawRequest<AgentSession[]>(`/api/v1/agents/sessions?${query}`, { signal });
    const rows = unwrapMaybeEnvelope<AgentSession[]>(raw);
    return rows.filter(row => row.mode === 'cloud_pi' && row.agent_id === targetAgent);
  }

  /**
   * The Project's hosted sessions without pinning an Agent (cloud #1575) —
   * the desktop's fresh-device fallback when no Agent id is known yet.
   */
  async projectSessions(signal?: AbortSignal): Promise<AgentSession[]> {
    const query = new URLSearchParams({ project_id: this.projectId, limit: '200' });
    const raw = await apiRawRequest<AgentSession[]>(`/api/v1/agents/sessions?${query}`, { signal });
    const rows = unwrapMaybeEnvelope<AgentSession[]>(raw);
    return Array.isArray(rows) ? rows.filter(row => row.mode === 'cloud_pi') : [];
  }

  async allProjectSessions(signal?: AbortSignal): Promise<AgentSession[]> {
    const agentIds = this.agentId ? [this.agentId] : await this.projectAgents(signal);
    if (agentIds.length === 0) return [];
    const settled = await Promise.all(
      agentIds.map(id => this.sessions(signal, id).catch(() => [] as AgentSession[])),
    );
    const deduped = new Map<string, AgentSession>();
    for (const list of settled) {
      for (const item of list) deduped.set(item.id, item);
    }
    return [...deduped.values()].sort((a, b) => b.updated_at.localeCompare(a.updated_at));
  }

  async setSessionVisibility(sessionId: string, visibility: SessionVisibility): Promise<AgentSession> {
    const raw = await apiRawRequest<AgentSession>(
      `/api/v1/agents/sessions/${encodeURIComponent(sessionId)}/visibility`,
      { method: 'PATCH', body: JSON.stringify({ visibility }) },
    );
    return unwrapMaybeEnvelope<AgentSession>(raw);
  }

  async takeoverSession(sessionId: string): Promise<AgentSession> {
    const raw = await apiRawRequest<AgentSession>(
      `/api/v1/agents/sessions/${encodeURIComponent(sessionId)}/takeover`,
      { method: 'POST' },
    );
    return unwrapMaybeEnvelope<AgentSession>(raw);
  }

  async *events(run: string, after: number, signal: AbortSignal) {
    const response = await apiStreamRequest(
      `/api/v1/agents/runs/${encodeURIComponent(run)}/events?after=${after}`,
      { signal, headers: { Accept: 'text/event-stream' }, cache: 'no-store' },
    );
    yield* readAgentEvents(response);
  }

  async stop(id: string) {
    const raw = await apiRawRequest<AgentRun>(`/api/v1/agents/runs/${encodeURIComponent(id)}/stop`, {
      method: 'POST',
    });
    const run = this.owned(unwrapMaybeEnvelope<AgentRun>(raw));
    if (run.id !== id) throw new AgentProtocolError('Cloud Agent returned a different run.');
    return run;
  }

  async approve(id: string, call: string, decision: string, allow: boolean) {
    const raw = await apiRawRequest<AgentRun>(
      `/api/v1/agents/runs/${encodeURIComponent(id)}/approvals/${encodeURIComponent(call)}`,
      { method: 'POST', body: JSON.stringify({ decision_id: decision, allow }) },
    );
    const run = this.owned(unwrapMaybeEnvelope<AgentRun>(raw));
    if (run.id !== id) throw new AgentProtocolError('Cloud Agent returned a different run.');
    return run;
  }
}
