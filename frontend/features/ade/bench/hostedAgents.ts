/**
 * PuppyOne's own hosted Agents for a Project (`/api/v1/agent-config`). The
 * member's own CLIs (Codex, Claude Code, GitHub Copilot) live in
 * `features/ade/byo`.
 */
import { apiRawRequest } from '@/lib/apiClient';

export type HostedReasoningEffort = 'none' | 'low' | 'medium' | 'high' | 'max';

export const HOSTED_REASONING_EFFORTS: readonly HostedReasoningEffort[] = ['none', 'low', 'medium', 'high', 'max'];

/** `null` = the workspace default. */
export const HOSTED_MODELS: readonly string[] = ['claude-sonnet-4-5', 'claude-opus-4-1', 'gpt-5', 'gemini-2.5-pro'];

export interface ProjectAgentConfig {
  id: string;
  name: string;
  model: string | null;
  isDefault: boolean;
  description: string | null;
}

function unwrapEnvelope(raw: unknown): unknown {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const env = raw as { code?: unknown; data?: unknown };
    if (env.code === 0 && 'data' in env) return env.data;
  }
  return raw;
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

export async function listProjectAgentConfigs(projectId: string): Promise<ProjectAgentConfig[]> {
  const items = unwrapEnvelope(
    await apiRawRequest<unknown>(`/api/v1/agent-config/?project_id=${encodeURIComponent(projectId)}`),
  );
  if (!Array.isArray(items)) return [];
  return items
    .filter((item): item is Record<string, unknown> => Boolean(item && typeof item === 'object'))
    .map(item => ({
      id: typeof item.id === 'string' ? item.id : '',
      name: text(item.name) ?? text(item.agent_name) ?? 'PuppyOne Agent',
      model: text(item.model) ?? text(item.default_model),
      isDefault: item.is_default === true,
      description: typeof item.description === 'string' ? item.description : null,
    }))
    .filter(item => item.id.length > 0)
    .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
}
