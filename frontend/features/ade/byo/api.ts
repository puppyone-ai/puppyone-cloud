/**
 * Cloud computer & Host capability client for web ADE (step 17c).
 *
 * Each member owns a cloud computer per Project running a headless PuppyOne Host.
 * Cloud CLIs (Codex, Claude Code, GitHub Copilot) live inside that computer and
 * are discovered and run exclusively through the owner-only Host HTTP/SSE proxy
 * (`/api/v1/projects/{project_id}/host/*`).
 */
import { apiRawRequest } from '@/lib/apiClient';
import { WebAgentClient, type HostCapabilitiesResponse } from '@/features/agent/runtime/client';

/** The three cloud CLIs offered on cloud computers. */
export type CliAgentId = 'claude' | 'codex' | 'copilot';

export type CliReasoningEffort = 'none' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export const CLI_REASONING_EFFORTS: readonly CliReasoningEffort[] = [
  'none',
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
];

export interface CliCatalogEntry {
  id: CliAgentId;
  /** Product name: "Claude Code". */
  label: string;
  /** The account the person signs in to: "ChatGPT" for Codex. */
  account: string;
  /** Installation id shared with the desktop. */
  runtimeId: string;
  /** Binary name inside the cloud computer. */
  binary: string;
}

export const CLI_CATALOG: readonly CliCatalogEntry[] = [
  { id: 'codex', label: 'Codex', account: 'ChatGPT', runtimeId: 'cloud-byo-codex', binary: 'codex' },
  { id: 'claude', label: 'Claude Code', account: 'Claude', runtimeId: 'cloud-byo-claude', binary: 'claude' },
  {
    id: 'copilot',
    label: 'GitHub Copilot',
    account: 'GitHub',
    runtimeId: 'cloud-byo-copilot',
    binary: 'copilot',
  },
];

export function cliEntry(id: CliAgentId): CliCatalogEntry {
  return CLI_CATALOG.find(entry => entry.id === id) ?? CLI_CATALOG[0];
}

export function parseCliAgentId(raw: unknown): CliAgentId | null {
  if (typeof raw !== 'string') return null;
  const value = raw.trim().toLowerCase().replace(/^cloud-byo-/, '').replace(/^byo:/, '');
  if (value === 'github-copilot') return 'copilot';
  return value === 'claude' || value === 'codex' || value === 'copilot' ? value : null;
}

export function parseReasoningEffort(raw: unknown): CliReasoningEffort | null {
  return typeof raw === 'string' && (CLI_REASONING_EFFORTS as readonly string[]).includes(raw)
    ? (raw as CliReasoningEffort)
    : null;
}

export interface PersonalAgentOperation {
  id?: string | null;
  pending?: boolean;
  phase?: string | null;
  deadline?: string | null;
  error?: string | null;
  retryable?: boolean;
}

/** Lifecycle metadata of the caller's cloud computer in one Project. */
export interface PersonalAgentWorkbench {
  id: string;
  state: string;
  project_id?: string;
  generation?: string;
  operation?: PersonalAgentOperation | null;
}

const WAKING_STATES = new Set([
  'allocating', 'initializing', 'connecting', 'checking_files',
  'resuming',
  'pausing',
  'starting',
  'waking',
  'creating',
  'provisioning',
  'pending',
  'booting',
]);

export function vmIsRunning(vm: PersonalAgentWorkbench | null | undefined): boolean {
  return Boolean(vm && vm.state === 'running' && !vm.operation?.pending && vm.operation?.phase !== 'failed' && !vmOperationError(vm));
}

export function vmOperationError(vm: PersonalAgentWorkbench | null | undefined): string | null {
  const error = vm?.operation?.error;
  return typeof error === 'string' && error.trim() ? error : null;
}

export function vmIsWaking(vm: PersonalAgentWorkbench | null | undefined): boolean {
  if (!vm || vmIsRunning(vm) || vmOperationError(vm)) return false;
  return Boolean(vm.operation?.pending) || WAKING_STATES.has(vm.state);
}

export interface CloudCliModel {
  id: string;
  label: string;
  reasoning: CliReasoningEffort[];
  defaultReasoning: CliReasoningEffort | null;
  isDefault: boolean;
}

export interface CloudCliAccount {
  label: string;
  email?: string | null;
  plan?: string | null;
}

/** `logged_in | needs_auth | expired | not_installed | unknown`. */
export type CliAuthState = 'logged_in' | 'needs_auth' | 'expired' | 'not_installed' | 'unknown';

/** Installed / sign-in status of one CLI reported by the cloud computer's Host. */
export interface DiscoveredCli {
  id: CliAgentId;
  installed: boolean;
  installable: boolean;
  version: string | null;
  authState: CliAuthState;
  authMethods: Array<'loopback' | 'device_code'>;
  account: CloudCliAccount | null;
  models: CloudCliModel[];
}

export function cliIsSignedIn(cli: DiscoveredCli | null | undefined): boolean {
  return Boolean(cli?.installed && cli.authState === 'logged_in');
}

function unwrap<T>(raw: unknown): T {
  if (
    raw &&
    typeof raw === 'object' &&
    !Array.isArray(raw) &&
    'data' in raw &&
    (raw as { code?: unknown }).code === 0
  ) {
    return (raw as { data: T }).data;
  }
  return raw as T;
}

const text = (value: unknown): string | null =>
  typeof value === 'string' && value.trim() ? value : null;

export function agentComputeEndpoint(projectId: string): string {
  return `/api/v1/projects/${encodeURIComponent(projectId)}/agent-compute`;
}

function parseWorkbench(raw: unknown): PersonalAgentWorkbench | null {
  const env = unwrap<Record<string, unknown> | null>(raw);
  const vm = env && typeof env === 'object' ? (env.personal_agent as Record<string, unknown>) : null;
  if (!vm || typeof vm !== 'object' || typeof vm.id !== 'string') return null;
  const op = vm.operation && typeof vm.operation === 'object' ? (vm.operation as Record<string, unknown>) : null;
  return {
    id: vm.id,
    project_id: text(vm.project_id) ?? undefined,
    generation: typeof vm.generation === 'number' ? String(vm.generation) : text(vm.generation) ?? undefined,
    state: typeof vm.state === 'string' ? vm.state : '',
    operation: op
      ? {
          id: text(op.id),
          pending: op.pending === true,
          phase: text(op.phase),
          deadline: text(op.deadline),
          error: text(op.error),
          retryable: typeof op.retryable === 'boolean' ? op.retryable : undefined,
        }
      : null,
  };
}

function parseAccount(raw: unknown): CloudCliAccount | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const label = text(rec.label) ?? text(rec.email);
  if (!label) return null;
  return { label, email: text(rec.email), plan: text(rec.plan) };
}

function parseModel(raw: unknown): CloudCliModel | null {
  if (typeof raw === 'string' && raw.trim()) {
    return { id: raw, label: raw, reasoning: [], defaultReasoning: null, isDefault: false };
  }
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const id = text(rec.id) ?? text(rec.model);
  if (!id) return null;
  const rawReasoning = rec.reasoningEfforts ?? rec.reasoning_efforts ?? rec.reasoning
    ?? rec.reasoningLevels ?? rec.reasoning_levels;
  const reasoning = Array.isArray(rawReasoning)
    ? rawReasoning.map(parseReasoningEffort).filter((e): e is CliReasoningEffort => e !== null)
    : [];
  const rawDefaultReasoning = rec.defaultReasoningEffort ?? rec.default_reasoning_effort
    ?? rec.default_reasoning ?? rec.defaultReasoning;
  return {
    id,
    label: text(rec.label) ?? text(rec.display_name) ?? text(rec.displayName) ?? id,
    reasoning,
    defaultReasoning: parseReasoningEffort(rawDefaultReasoning),
    isDefault: rec.is_default === true || rec.isDefault === true,
  };
}

export function parseDiscoveredCli(raw: unknown): DiscoveredCli | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const id = parseCliAgentId(rec.id);
  if (!id) return null;
  // Channel 1 lists runnable providers. Only older discovery records carry
  // explicit install/auth fields. Never override a negative signal from one.
  const offeredByHost = !['installed', 'available', 'installable', 'authenticated', 'authState', 'auth_state']
    .some(field => field in rec);
  const installed = offeredByHost || (rec.installed ?? rec.available) === true;
  const rawAuthState = rec.auth_state ?? rec.authState;
  let state: string;
  if (typeof rawAuthState === 'string') {
    state = rawAuthState;
  } else if (offeredByHost || rec.authenticated === true) {
    state = 'logged_in';
  } else if (rec.authenticated === false) {
    state = installed ? 'needs_auth' : 'not_installed';
  } else {
    state = installed ? 'unknown' : 'not_installed';
  }
  const authState: CliAuthState = (
    ['logged_in', 'needs_auth', 'expired', 'not_installed', 'unknown'] as const
  ).includes(state as CliAuthState)
    ? (state as CliAuthState)
    : 'unknown';
  const rawMethods = rec.auth_methods ?? rec.authMethods;
  const methods = Array.isArray(rawMethods)
    ? rawMethods.filter((m): m is 'loopback' | 'device_code' => m === 'loopback' || m === 'device_code')
    : [];
  const models = providerModels(rec);
  return {
    id,
    installed,
    installable: rec.installable !== false,
    version: text(rec.installed_version) ?? text(rec.version),
    authState,
    authMethods: methods,
    account: parseAccount(rec.account),
    models,
  };
}

export async function getAgentComputeStatus(projectId: string, signal?: AbortSignal): Promise<PersonalAgentWorkbench | null> {
  return parseWorkbench(await apiRawRequest<unknown>(agentComputeEndpoint(projectId), { signal }));
}

export async function openAgentCompute(projectId: string, signal?: AbortSignal): Promise<PersonalAgentWorkbench | null> {
  return parseWorkbench(
    await apiRawRequest<unknown>(`${agentComputeEndpoint(projectId)}/open`, {
      method: 'POST',
      timeoutMs: 90_000, signal,
    }),
  );
}

function providerModels(rec: Record<string, unknown>) {
  const parse = (items: unknown) => Array.isArray(items)
    ? items.map(parseModel).filter((m): m is CloudCliModel => m !== null) : [];
  const details = parse(rec.modelInfos ?? rec.model_infos);
  return details.length ? details : parse(rec.models);
}

type Caps = NonNullable<HostCapabilitiesResponse['capabilities']>;
function listedCli(provider: Record<string, unknown> | undefined, listing: NonNullable<Caps['agentList']>[number] | undefined,
  runtime: Caps['runtimeReadiness']) {
  const cli = parseDiscoveredCli(provider ?? (listing && { id: listing.id, installed: false }));
  if (!cli) return null;
  if (listing && listing.availability !== 'ready') {
    if (listing.availability === 'sign_in_required' && listing.canSignIn) {
      cli.installed = true;
      cli.authState = 'needs_auth';
    } else {
      cli.installed = false;
      cli.installable = false;
      cli.authState = 'not_installed';
    }
  }
  if (runtime && parseCliAgentId(runtime.provider) === cli.id && runtime.status !== 'ready') {
    cli.authState = runtime.code === 'sign_in_required' ? 'needs_auth' : 'unknown';
  }
  return cli;
}

/** A listing describes availability, not permission to install or evidence of an authenticated runtime. */
export async function discoverAgents(projectId: string, wake = false, refresh = false) {
  const raw = await new WebAgentClient(projectId).capabilities(wake, undefined, 'detailed', refresh);
  if (!raw?.online) throw new Error('host_unreachable');
  const caps = raw.capabilities;
  const providers = caps?.providers;
  const listings = Array.isArray(caps?.agentList) ? caps.agentList : null;
  if (raw.stage === 'engine' || !Array.isArray(providers) || (!providers.length && !listings)) {
    throw new Error('host_engine_not_ready');
  }
  const found: DiscoveredCli[] = [];
  const runtime = caps?.runtimeReadiness;
  for (const entry of CLI_CATALOG) {
    const provider = providers.find(p => parseCliAgentId(p?.id) === entry.id);
    const listing = listings?.find(p => parseCliAgentId(p?.id) === entry.id);
    if (listings && (!listing || listing.availability === 'not_installed')) continue;
    const cli = listedCli(provider, listing, runtime);
    if (cli) found.push(cli);
  }
  const hosted = providers.find(p => p?.id === 'puppyone-agent' || p?.id === 'cloud-pi');
  return { found, hostedModels: hosted ? providerModels(hosted) : [], listed: listings !== null };
}

export async function discoverClis(projectId: string): Promise<DiscoveredCli[]> {
  return (await discoverAgents(projectId)).found;
}

export async function inspectCli(projectId: string, cli: CliAgentId): Promise<DiscoveredCli | null> {
  const runtime = cli === 'copilot' ? 'github-copilot' : cli;
  const raw = await new WebAgentClient(projectId).capabilities(false, undefined, undefined, true, runtime);
  if (!raw.online || !raw.capabilities) throw new Error('host_unreachable');
  const provider = raw.capabilities.providers?.find(entry => parseCliAgentId(entry.id) === cli);
  const readiness = raw.capabilities.runtimeReadiness;
  if (readiness && parseCliAgentId(readiness.provider) !== cli) throw new Error('host_runtime_mismatch');
  return listedCli(provider ?? (readiness && { id: runtime, installed: readiness.code !== 'not_installed' }), undefined, readiness);
}

/** The install manifest lists supported CLIs, including those awaiting sign-in.
 * A missing catalog must never grant readiness or hide a runnable provider. */
export async function cloudCliCatalog(projectId: string): Promise<CliAgentId[]> {
  try {
    const raw = unwrap<{ agents?: { id?: string }[] }>(
      await apiRawRequest(`${agentComputeEndpoint(projectId)}/catalog`, { timeoutMs: 5_000 }),
    );
    if (Array.isArray(raw?.agents)) {
      return raw.agents.map(agent => parseCliAgentId(agent?.id)).filter((id): id is CliAgentId => id !== null);
    }
  } catch {
    // Older servers may only have the Host proxy. Keep the setup instructions available.
  }
  return CLI_CATALOG.map(entry => entry.id);
}
