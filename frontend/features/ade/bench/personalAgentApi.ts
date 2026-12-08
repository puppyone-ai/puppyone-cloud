import { apiRawRequest } from '@/lib/apiClient';
import { workspaceEndpoint } from '@/lib/workspaceFiles';

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'max';
export type PersonalAgentId = 'claude' | 'codex' | 'opencode' | 'pi';

export const REASONING_EFFORT_OPTIONS: readonly { value: ReasoningEffort; label: string }[] = [
  { value: 'none', label: 'Off' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Med' },
  { value: 'high', label: 'High' },
  { value: 'max', label: 'Max' },
];

export const BYO_AGENT_CATALOG: readonly {
  id: PersonalAgentId;
  label: string;
  subtitle: string;
}[] = [
  { id: 'claude', label: 'Claude Code', subtitle: 'Anthropic CLI · Personal VM' },
  { id: 'codex', label: 'Codex CLI', subtitle: 'OpenAI CLI · Personal VM' },
  { id: 'opencode', label: 'OpenCode', subtitle: 'Multi-provider CLI · Personal VM' },
];

export interface ProjectAgentConfig {
  id: string;
  name: string;
  model: string | null;
  isDefault: boolean;
  description: string | null;
}

export interface PersonalAgentDiscoveryItem {
  id: PersonalAgentId;
  label: string;
  installed: boolean;
  authenticated: boolean;
  version?: string | null;
  models: string[];
  defaultModel?: string | null;
}

export interface PersonalAgentAuthStart {
  auth_url?: string | null;
  verification_uri?: string | null;
  user_code?: string | null;
  instructions?: string | null;
  already_authenticated?: boolean;
}

function unwrapEnvelope<T>(raw: unknown): T {
  if (
    raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    'code' in raw &&
    'data' in raw &&
    (raw as { code?: unknown }).code === 0
  ) {
    return (raw as { data: T }).data;
  }
  return raw as T;
}

function extractAgentModel(item: Record<string, unknown>): string | null {
  if (typeof item.model === 'string' && item.model.trim()) return item.model.trim();
  if (typeof item.default_model === 'string' && item.default_model.trim()) return item.default_model.trim();
  return null;
}

export async function listProjectAgentConfigs(projectId: string): Promise<ProjectAgentConfig[]> {
  const raw = await apiRawRequest<unknown>(
    `/api/v1/agent-config/?project_id=${encodeURIComponent(projectId)}`,
  );
  const items = unwrapEnvelope<unknown>(raw);
  if (!Array.isArray(items)) return [];
  return items
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map(item => ({
      id: typeof item.id === 'string' ? item.id : '',
      name:
        (typeof item.name === 'string' && item.name.trim()) ||
        (typeof item.agent_name === 'string' && item.agent_name.trim()) ||
        'PuppyOne Agent',
      model: extractAgentModel(item),
      isDefault: item.is_default === true,
      description: typeof item.description === 'string' ? item.description : null,
    }))
    .filter(item => item.id.length > 0)
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
}

export async function openPersonalAgentVm(projectId: string): Promise<void> {
  await apiRawRequest(`${workspaceEndpoint(projectId)}/personal-agent/open`, {
    method: 'POST',
    timeoutMs: 90_000,
  });
}

function parseDiscoveredAgent(id: PersonalAgentId, raw: unknown): PersonalAgentDiscoveryItem {
  const meta = BYO_AGENT_CATALOG.find(c => c.id === id);
  const rec = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const models = Array.isArray(rec.models)
    ? rec.models.filter((m): m is string => typeof m === 'string' && m.length > 0)
    : [];
  return {
    id,
    label: meta?.label ?? id,
    installed: rec.installed === true || rec.available === true,
    authenticated: rec.authenticated === true || rec.logged_in === true || rec.authed === true,
    version: typeof rec.version === 'string' ? rec.version : null,
    models,
    defaultModel: typeof rec.default_model === 'string' ? rec.default_model : models[0] ?? null,
  };
}

export async function discoverPersonalAgents(
  projectId: string,
): Promise<PersonalAgentDiscoveryItem[]> {
  const raw = await apiRawRequest<Record<string, unknown>>(
    `${workspaceEndpoint(projectId)}/personal-agent/agents`,
  );
  const listRaw = Array.isArray(raw?.agents) ? raw.agents : null;
  const mapRaw =
    !listRaw && raw?.agents && typeof raw.agents === 'object'
      ? (raw.agents as Record<string, unknown>)
      : raw;

  return BYO_AGENT_CATALOG.map(entry => {
    if (listRaw) {
      const found = listRaw.find(
        item => item && typeof item === 'object' && (item as { id?: unknown }).id === entry.id,
      );
      return parseDiscoveredAgent(entry.id, found);
    }
    return parseDiscoveredAgent(entry.id, mapRaw?.[entry.id]);
  });
}

export async function installPersonalAgent(
  projectId: string,
  agentId: PersonalAgentId,
): Promise<void> {
  await openPersonalAgentVm(projectId);
  await apiRawRequest(`${workspaceEndpoint(projectId)}/personal-agent/agents/${agentId}/install`, {
    method: 'POST',
    timeoutMs: 360_000,
  });
}

export async function startPersonalAgentAuth(
  projectId: string,
  agentId: PersonalAgentId,
): Promise<PersonalAgentAuthStart> {
  await openPersonalAgentVm(projectId);
  return apiRawRequest<PersonalAgentAuthStart>(
    `${workspaceEndpoint(projectId)}/personal-agent/agents/${agentId}/auth/start`,
    { method: 'POST', timeoutMs: 30_000 },
  );
}

export async function completePersonalAgentAuth(
  projectId: string,
  agentId: PersonalAgentId,
  codeOrUrl: string,
): Promise<void> {
  const trimmed = codeOrUrl.trim();
  const body = trimmed.startsWith('http://') || trimmed.startsWith('https://')
    ? { callback_url: trimmed }
    : { code: trimmed };
  await apiRawRequest(
    `${workspaceEndpoint(projectId)}/personal-agent/agents/${agentId}/auth/callback`,
    { method: 'POST', body: JSON.stringify(body), timeoutMs: 30_000 },
  );
}

export async function runPersonalAgentTurn(
  projectId: string,
  payload: {
    agent_id: PersonalAgentId;
    prompt: string;
    model?: string | null;
    reasoning_effort?: ReasoningEffort | null;
    session_id?: string | null;
    run_id?: string | null;
  },
): Promise<{ text?: string; output?: string; error?: string; run_id?: string }> {
  await openPersonalAgentVm(projectId);
  return apiRawRequest(`${workspaceEndpoint(projectId)}/personal-agent/runs`, {
    method: 'POST',
    body: JSON.stringify(payload),
    timeoutMs: 300_000,
  });
}

export async function stopPersonalAgentRun(projectId: string, runId: string): Promise<void> {
  await apiRawRequest(
    `${workspaceEndpoint(projectId)}/personal-agent/runs/${encodeURIComponent(runId)}/stop`,
    { method: 'POST' },
  );
}
