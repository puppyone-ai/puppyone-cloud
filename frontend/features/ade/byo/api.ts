/**
 * Agent Compute API client — the web twin of the desktop's
 * `workspace/cloud/agent_compute_api.rs`.
 *
 * Each member owns a Personal Agent VM per Project, mounted on the Project's
 * `/workspace/repo`. The member's own CLI sign-ins (`~/.claude`, `~/.codex`,
 * `~/.copilot`) live only inside that VM; this client never sees a token.
 */
import { apiRawRequest } from '@/lib/apiClient';

/** The three CLIs the cloud offers (backend `AgentId`). */
export type CliAgentId = 'claude' | 'codex' | 'copilot';

/**
 * Reasoning effort a CLI model lists (desktop `ReasoningEffort`). A streaming
 * turn hands it to the CLI as-is; the blocking `POST /runs` fallback accepts
 * only {@link LEGACY_RUN_EFFORTS}.
 */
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

export const LEGACY_RUN_EFFORTS: readonly CliReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

export interface CliCatalogEntry {
  id: CliAgentId;
  /** Product name: "Claude Code". */
  label: string;
  /** The account the person signs in to: "ChatGPT" for Codex. */
  account: string;
  /** Installation id shared with the desktop (`cloud_byo_installation_id`). */
  runtimeId: string;
  /** Binary name inside the VM's allowed bin roots. */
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
  error?: string | null;
  retryable?: boolean;
}

/** Lifecycle metadata of the caller's Personal Agent VM in one Project. */
export interface PersonalAgentWorkbench {
  id: string;
  state: string;
  operation?: PersonalAgentOperation | null;
}

const WAKING_STATES = new Set([
  'allocating',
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
  return Boolean(vm && vm.state === 'running' && !vm.operation?.pending);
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

/** Installed / sign-in status of one CLI inside the caller's VM. */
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

export interface CliAuthStart {
  sessionId: string;
  authUrl: string | null;
  callbackPort: number | null;
  userCode: string | null;
  /** `loopback | device_code | manual`. */
  mode: string;
}

export interface CliAuthStatus {
  /** `pending | logged_in | failed | expired`. */
  status: string;
  authState: string;
  authUrl: string | null;
  userCode: string | null;
  account: CloudCliAccount | null;
  error: string | null;
}

export interface ExecTicket {
  ticket: string;
  protocol: string;
  ticketProtocolPrefix: string;
  expiresAt: number;
}

export interface LegacyRunResult {
  status: string;
  exitCode: number | null;
  text: string;
  stderr: string | null;
}

/** Envelope-tolerant: the agent-compute routes answer bare JSON today. */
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
    state: typeof vm.state === 'string' ? vm.state : '',
    operation: op
      ? {
          id: text(op.id),
          pending: op.pending === true,
          phase: text(op.phase),
          error: text(op.error),
          retryable: op.retryable === true,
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
  const reasoning = Array.isArray(rec.reasoning)
    ? rec.reasoning.map(parseReasoningEffort).filter((e): e is CliReasoningEffort => e !== null)
    : [];
  return {
    id,
    label: text(rec.label) ?? text(rec.display_name) ?? id,
    reasoning,
    defaultReasoning: parseReasoningEffort(rec.default_reasoning),
    isDefault: rec.is_default === true,
  };
}

export function parseDiscoveredCli(raw: unknown): DiscoveredCli | null {
  if (!raw || typeof raw !== 'object') return null;
  const rec = raw as Record<string, unknown>;
  const id = parseCliAgentId(rec.id);
  if (!id) return null;
  const installed = rec.installed === true;
  const fallbackState = installed ? 'unknown' : 'not_installed';
  const state = typeof rec.auth_state === 'string' ? rec.auth_state : fallbackState;
  const authState: CliAuthState = (
    ['logged_in', 'needs_auth', 'expired', 'not_installed', 'unknown'] as const
  ).includes(state as CliAuthState)
    ? (state as CliAuthState)
    : 'unknown';
  const methods = Array.isArray(rec.auth_methods)
    ? rec.auth_methods.filter((m): m is 'loopback' | 'device_code' => m === 'loopback' || m === 'device_code')
    : [];
  return {
    id,
    installed,
    installable: rec.installable !== false,
    version: text(rec.installed_version) ?? text(rec.version),
    authState,
    authMethods: methods,
    account: parseAccount(rec.account),
    models: Array.isArray(rec.models)
      ? rec.models.map(parseModel).filter((m): m is CloudCliModel => m !== null)
      : [],
  };
}

function parseAuthStart(raw: unknown): CliAuthStart {
  const rec = unwrap<Record<string, unknown>>(raw) ?? {};
  return {
    sessionId: text(rec.session_id) ?? '',
    authUrl: text(rec.auth_url) ?? text(rec.verification_uri),
    callbackPort: typeof rec.callback_port === 'number' ? rec.callback_port : null,
    userCode: text(rec.user_code),
    mode: text(rec.mode) ?? (rec.user_code ? 'device_code' : 'loopback'),
  };
}

function parseAuthStatus(raw: unknown): CliAuthStatus {
  const rec = unwrap<Record<string, unknown>>(raw) ?? {};
  return {
    status: text(rec.status) ?? '',
    authState: text(rec.auth_state) ?? '',
    authUrl: text(rec.auth_url),
    userCode: text(rec.user_code),
    account: parseAccount(rec.account),
    error: text(rec.error),
  };
}

export function authFinished(status: { status: string; authState: string }): boolean {
  return status.status === 'logged_in' || status.authState === 'logged_in';
}

export async function getAgentComputeStatus(projectId: string): Promise<PersonalAgentWorkbench | null> {
  return parseWorkbench(await apiRawRequest<unknown>(agentComputeEndpoint(projectId)));
}

export async function openAgentCompute(projectId: string): Promise<PersonalAgentWorkbench | null> {
  return parseWorkbench(
    await apiRawRequest<unknown>(`${agentComputeEndpoint(projectId)}/open`, {
      method: 'POST',
      timeoutMs: 90_000,
    }),
  );
}

export async function discoverClis(projectId: string): Promise<DiscoveredCli[]> {
  const raw = unwrap<Record<string, unknown>>(
    await apiRawRequest<unknown>(`${agentComputeEndpoint(projectId)}/agents`, { timeoutMs: 90_000 }),
  );
  const list = Array.isArray(raw?.agents) ? raw.agents : [];
  return list.map(parseDiscoveredCli).filter((cli): cli is DiscoveredCli => cli !== null);
}

export async function inspectCli(projectId: string, cli: CliAgentId): Promise<DiscoveredCli | null> {
  return parseDiscoveredCli(
    unwrap(
      await apiRawRequest<unknown>(`${agentComputeEndpoint(projectId)}/agents/${cli}`, {
        timeoutMs: 90_000,
      }),
    ),
  );
}

export async function installCli(projectId: string, cli: CliAgentId): Promise<void> {
  await apiRawRequest(`${agentComputeEndpoint(projectId)}/agents/${cli}/install`, {
    method: 'POST',
    timeoutMs: 360_000,
  });
}

export async function startCliAuth(
  projectId: string,
  cli: CliAgentId,
  method?: 'loopback' | 'device_code',
): Promise<CliAuthStart> {
  return parseAuthStart(
    await apiRawRequest<unknown>(`${agentComputeEndpoint(projectId)}/agents/${cli}/auth/start`, {
      method: 'POST',
      body: JSON.stringify(method ? { method } : {}),
      timeoutMs: 60_000,
    }),
  );
}

export async function pollCliAuth(projectId: string, cli: CliAgentId, sessionId: string): Promise<CliAuthStatus> {
  return parseAuthStatus(
    await apiRawRequest<unknown>(
      `${agentComputeEndpoint(projectId)}/agents/${cli}/auth/status?session_id=${encodeURIComponent(sessionId)}`,
      { timeoutMs: 30_000 },
    ),
  );
}

/** Finishes a loopback sign-in with the redirect the person copied back. */
export async function completeCliAuth(
  projectId: string,
  cli: CliAgentId,
  sessionId: string,
  callbackUrl: string,
): Promise<CliAuthStatus> {
  return parseAuthStatus(
    await apiRawRequest<unknown>(`${agentComputeEndpoint(projectId)}/agents/${cli}/auth/callback`, {
      method: 'POST',
      body: JSON.stringify({ session_id: sessionId, callback_url: callbackUrl }),
      timeoutMs: 60_000,
    }),
  );
}

export async function logoutCli(projectId: string, cli: CliAgentId): Promise<void> {
  await apiRawRequest(`${agentComputeEndpoint(projectId)}/agents/${cli}/auth/logout`, {
    method: 'POST',
    timeoutMs: 60_000,
  });
}

export async function issueExecTicket(projectId: string): Promise<ExecTicket> {
  const rec = unwrap<Record<string, unknown>>(
    await apiRawRequest<unknown>(`${agentComputeEndpoint(projectId)}/exec/ticket`, {
      method: 'POST',
      timeoutMs: 60_000,
    }),
  );
  return {
    ticket: text(rec?.ticket) ?? '',
    protocol: text(rec?.protocol) ?? 'puppyone.agent-exec.v1',
    ticketProtocolPrefix: text(rec?.ticket_protocol_prefix) ?? 'puppyone.agent-exec.ticket.',
    expiresAt: typeof rec?.expires_at === 'number' ? rec.expires_at : 0,
  };
}

/** Blocking one-shot turn: used only when the VM cannot stream (`thin_executor`). */
export async function runLegacyTurn(
  projectId: string,
  body: {
    agent_id: CliAgentId;
    prompt: string;
    model?: string | null;
    reasoning_effort?: CliReasoningEffort | null;
    session_id?: string | null;
    run_id?: string | null;
  },
  signal?: AbortSignal,
): Promise<LegacyRunResult> {
  const effort =
    body.reasoning_effort && LEGACY_RUN_EFFORTS.includes(body.reasoning_effort) ? body.reasoning_effort : null;
  const rec = unwrap<Record<string, unknown>>(
    await apiRawRequest<unknown>(`${agentComputeEndpoint(projectId)}/runs`, {
      method: 'POST',
      body: JSON.stringify({ ...body, reasoning_effort: effort }),
      timeoutMs: 1_800_000,
      signal,
    }),
  );
  return {
    status: text(rec?.status) ?? '',
    exitCode: typeof rec?.exit_code === 'number' ? rec.exit_code : null,
    text: typeof rec?.text === 'string' ? rec.text : '',
    stderr: text(rec?.stderr),
  };
}

export async function stopLegacyRun(projectId: string, runId: string): Promise<void> {
  await apiRawRequest(`${agentComputeEndpoint(projectId)}/runs/${encodeURIComponent(runId)}/stop`, {
    method: 'POST',
  });
}
