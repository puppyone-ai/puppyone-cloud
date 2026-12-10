/**
 * Cloud CLI conversation projections backed by the cloud computer's PuppyOne Host
 * (`/api/v1/projects/{project_id}/host/sessions`, step 17c).
 */
import { WebAgentClient } from '@/features/agent/runtime/client';
import type { AgentRun } from '@/features/agent/runtime/types';
import { parseCliAgentId, type CliAgentId } from './api';

export const BYO_SESSION_PREFIX = 'byo-session-';

export function isByoSessionId(id: string | null | undefined): boolean {
  return Boolean(id && id.startsWith(BYO_SESSION_PREFIX));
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

/** Lists this member's cloud-CLI sessions from the cloud computer's Host. */
export async function listByoSessions(projectId: string): Promise<ByoSessionSummary[]> {
  try {
    const client = new WebAgentClient(projectId);
    const sessions = await client.projectSessions();
    const out: ByoSessionSummary[] = [];
    for (const row of sessions) {
      const cli = parseCliAgentId(row.provider_id ?? row.agent_id);
      if (!cli) continue;
      const updatedMs = Date.parse(row.updated_at) || 0;
      out.push({
        sessionId: row.id,
        cli,
        title: row.title ?? '',
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        updatedAtMs: updatedMs,
        terminalState: null,
      });
    }
    return out.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
  } catch {
    return [];
  }
}

/** Loads runs for one cloud-CLI session from the cloud computer's Host. */
export async function getByoSession(projectId: string, sessionId: string): Promise<ByoSessionRecord | null> {
  try {
    const client = new WebAgentClient(projectId);
    const runs = await client.runs(sessionId);
    const first = runs[0];
    const last = runs.at(-1);
    const cli = parseCliAgentId(first?.provider_id ?? first?.agent_id) ?? 'codex';
    const createdAt = first?.created_at ?? new Date().toISOString();
    const updatedAt = last?.updated_at ?? createdAt;
    return {
      sessionId,
      projectId,
      cli,
      model: null,
      reasoningEffort: null,
      title: first?.prompt?.slice(0, 80) ?? '',
      createdAt,
      updatedAt,
      updatedAtMs: Date.parse(updatedAt) || 0,
      nextSeq: (last?.sequence ?? 0) + 1,
      providerSessions: {},
      runs,
    };
  } catch {
    return null;
  }
}
