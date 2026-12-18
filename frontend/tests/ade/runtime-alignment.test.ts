import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import { AdeMachinePool } from '@/features/ade/store/machinePool';
import { ByoStore, byoStore } from '@/features/ade/byo/byoStore';
import { inspectCli } from '@/features/ade/byo/api';
import { cliReadiness } from '@/features/ade/byo/readiness';
import { projectChatHistoryToRuns } from '@/features/agent/runtime/chatHistory';
import { replyParts } from '@/features/agent/runtime/replyParts';
import { replyStreaming, type AgentTool } from '@/features/agent/runtime/types';
import { makeRun, session } from '../agent/fixtures';

const api = vi.hoisted(() => ({ raw: vi.fn(), stream: vi.fn() }));
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: api.raw, apiStreamRequest: api.stream }));
const project = 'project-1';
const base = `/api/v1/projects/${project}`;
let library: AdeLibraryStore;
let pool: AdeMachinePool;
beforeEach(() => {
  vi.useFakeTimers(); localStorage.clear(); sessionStorage.clear(); api.raw.mockReset(); api.stream.mockReset();
  library = new AdeLibraryStore('runtime'); pool = new AdeMachinePool(library); pool.setCurrentUserId('owner');
});
afterEach(() => { pool.dispose(); byoStore.resetForTests(); vi.useRealTimers(); });
function saved(provider: string) {
  library.mergeRemoteSessions(project, [{ ...session, agent_id: provider, provider_id: provider }]);
  return library.getSnapshot().cards[0]!.focusedSessionId;
}
function send(id: string, remoteSessionId: string | null = null) {
  return pool.sendMessage({ localSessionId: id, projectId: project, remoteSessionId, agentId: null,
    cardId: library.getSnapshot().cards[0]!.id, prompt: 'draft', isTeamProject: false });
}
const event = (sequence: number, kind: string, payload = {}) => ({ turn_id: 'turn', sequence, emitted_at: session.updated_at, kind, envelope: { payload } });
const history = (provider_id: string, events: ReturnType<typeof event>[] = [], last_state = '') => ({
  session: { ...session, provider_id, title: 'saved', workspace_root: '.', last_sequence: events.length, last_state },
  events, last_sequence: events.length,
});
const agent = { personal_agent: { id: 'personal', generation: '1', state: 'running', project_id: project } };

it.each([
  ['workbench_hours_exhausted', /hours are used up/i, false], ['workbench_plan_required', /plan with cloud/i, false],
  ['workbench_access_denied', /permission/i, false], ['workbench_billing_pending', /being billed/i, true],
  ['workbench_billing_conflict', /billing could not/i, false], ['workbench_billing_unavailable', /billing is unavailable/i, true],
  ['workbench_requires_recovery', /requires recovery/i, false], ['workbench_start_timeout', /timed out/i, true],
  ['workbench_busy', /busy/i, true],
] as const)('stops immediately on terminal %s from a poll and keeps the draft', async (code, words, retryable) => {
  const id = library.createBlankCard(project).focusedSessionId;
  pool.setDraft(id, project, 'draft');
  await vi.advanceTimersByTimeAsync(5000);
  expect(api.raw).not.toHaveBeenCalled();
  const operation = { id: 'op', phase: 'failed', pending: false, error: code, retryable };
  api.raw.mockResolvedValueOnce({ personal_agent: null })
    .mockResolvedValueOnce({ personal_agent: { id: 'vm', state: 'paused', operation: { pending: true } } })
    .mockResolvedValueOnce({ personal_agent: { id: 'vm', state: 'paused', operation } });
  expect(await send(id)).toBe(false);
  expect(pool.getTranscript(id)).toMatchObject({ draft: 'draft', error: expect.stringMatching(words), retryable });
  expect(api.raw.mock.calls.map(([url]) => url)).toEqual([`${base}/agent-compute`, `${base}/agent-compute/open`, `${base}/agent-compute`]);
  expect(pool.getSnapshot().agentCompute?.[project]).toMatchObject({ status: 'failed', code, retryable });
});

it('preserves workspace operation metadata, stops on refusal and never treats pending running as ready', async () => {
  const operation = { id: 'op', phase: 'failed', error: 'workbench_hours_exhausted', pending: false, retryable: false };
  const workspace = { id: 'ws', state: 'running', project_id: project };
  api.raw.mockResolvedValueOnce({ workspace: { ...workspace, operation: { pending: true } } })
    .mockResolvedValueOnce({ workspace: { ...workspace, operation } });
  expect(await pool.ensureWorkbench(project)).toBeNull();
  expect(pool.getComputeState(project)).toMatchObject({ status: 'failed', code: operation.error });
  expect(pool.getSnapshot().workspaces[project]?.operation).toEqual(operation);
  expect(api.raw).toHaveBeenCalledTimes(2);
});

it('coalesces Agent starts but never takes the workspace ID for the member’s VM', async () => {
  api.raw.mockResolvedValueOnce({ workspace: { ...agent.personal_agent, id: 'workspace' } })
    .mockResolvedValueOnce({ personal_agent: null }).mockResolvedValueOnce(agent);
  expect(await pool.peekWorkbench(project)).toBe('workspace');
  expect(await Promise.all([pool.wakeForScreen(project), pool.wakeForScreen(project)])).toEqual(['personal', 'personal']);
  expect(pool.getWorkspaceMeta(project)?.id).toBe('workspace');
  expect(api.raw.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
});

it('does not let a passive Screen read replace a newer admission and never allocates on peek', async () => {
  let finish!: (payload: unknown) => void;
  api.raw.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(agent);
  const peek = pool.peekAgentCompute(project, new AbortController().signal);
  await pool.ensureAgentCompute(project);
  finish({ personal_agent: null });
  await peek;
  expect(pool.getSnapshot().agentCompute?.[project]).toMatchObject({ status: 'live', workbenchId: 'personal' });
  expect(api.raw.mock.calls.every(([url, opts]) => url === `${base}/agent-compute` && !opts.method)).toBe(true);
});

it('does not extend an operation deadline when the next poll omits it', async () => {
  const deadline = new Date(Date.now() + 1250).toISOString();
  const vm = { id: 'vm', state: 'starting' };
  api.raw.mockResolvedValueOnce({ personal_agent: { ...vm, operation: { pending: true, deadline } } })
    .mockResolvedValueOnce({ personal_agent: vm });
  const waking = pool.wakeForScreen(project);
  await vi.advanceTimersByTimeAsync(1250);
  expect(await waking).toBeNull();
  expect(api.raw).toHaveBeenCalledTimes(2);
  expect(pool.getSnapshot().agentCompute?.[project]).toMatchObject({ status: 'failed', code: 'workbench_start_timeout' });
});

it('restores a saved empty CLI chat, accepts draft edits during restore and cannot rebind', async () => {
  const id = saved('codex');
  api.raw.mockResolvedValueOnce(history('codex'));
  const loading = pool.loadSession(id, project, session.id);
  pool.setDraft(id, project, 'draft');
  expect(await send(id, session.id)).toBe(false);
  await loading;
  pool.setSessionProvider(id, 'hosted');
  expect(pool.getTranscript(id)).toMatchObject({ binding: 'verified', draft: 'draft', providerKind: 'byo', personalAgentId: 'codex' });
  api.raw.mockResolvedValueOnce(agent).mockImplementationOnce(async (_, init) => makeRun({ ...JSON.parse(init.body), state: 'succeeded' }));
  expect(await send(id, session.id)).toBe(true);
  expect(JSON.parse(api.raw.mock.calls.at(-1)![1].body)).toMatchObject({ session_id: session.id, provider_id: 'codex' });
});

it.each(['', 'claude', 'unrecognized'])('fails closed on missing or conflicting provider %j', async provider => {
  const id = saved('codex');
  api.raw.mockResolvedValueOnce(history(provider)).mockRejectedValueOnce(Object.assign(new Error('asleep'), { status: 409 }));
  await pool.loadSession(id, project, session.id);
  expect(pool.getTranscript(id).binding).toBe('unverified');
  expect(await send(id, session.id)).toBe(false);
  expect(api.raw.mock.calls.some(([, opts]) => opts.method === 'POST')).toBe(false);
});

it('never binds a saved chat from a possibly mislabeled live run without a session header', async () => {
  const id = saved('codex');
  api.raw.mockResolvedValueOnce(history('')).mockResolvedValueOnce({ runs: [makeRun({ provider_id: 'codex' })] });
  await pool.loadSession(id, project, session.id);
  expect(pool.getTranscript(id).binding).toBe('unverified');
});

it('uses live GetRuns identity only when persisted identity is absent', async () => {
  const id = saved('github-copilot');
  api.raw.mockResolvedValueOnce(history('')).mockResolvedValueOnce({ session: { ...session, provider_id: 'github-copilot' }, runs: [] });
  await pool.loadSession(id, project, session.id);
  expect(pool.getTranscript(id)).toMatchObject({ binding: 'verified', personalAgentId: 'copilot' });
  expect(api.raw.mock.calls[1]![0]).toContain('/runs?include_session=true');
});

it('does not lose identity-only index changes', () => {
  saved('');
  library.mergeRemoteSessions(project, [{ ...session, agent_id: 'codex', provider_id: 'codex' }]);
  expect(library.getSnapshot().cards[0]?.sessions[0]).toMatchObject({ agentId: 'codex', providerId: 'codex' });
});

it('retains sleeping active history and follows persisted completion without SSE or a wake', async () => {
  const id = saved('codex');
  const events = [event(1, 'turn.started', { submissionId: 'host-run-2' }), event(2, 'assistant.delta', { delta: 'partial' })];
  api.raw.mockResolvedValueOnce(history('codex', events, 'running')).mockRejectedValueOnce(Object.assign(new Error('offline'), { status: 409 }))
    .mockResolvedValueOnce(history('codex', [...events, event(3, 'turn.completed'), event(4, 'assistant.completed', { text: 'done' })]));
  const load = pool.loadSession(id, project, session.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(pool.getTranscript(id)).toMatchObject({ reconnecting: true, runs: [{ snapshot: { text: 'partial' } }] });
  await vi.advanceTimersByTimeAsync(2000); await load;
  expect(pool.getTranscript(id)).toMatchObject({ reconnecting: false, runs: [{ state: 'succeeded', snapshot: { text: 'done' } }] });
  expect(api.stream).not.toHaveBeenCalled();
  expect(api.raw.mock.calls.every(([, init]) => !init.method)).toBe(true);
});

it('closes a dropped live stream from the matching persisted turn without mixing cursors or waking', async () => {
  const id = saved('codex');
  const events = [event(1, 'turn.started', { submissionId: 'host-run-2' })];
  const live = makeRun({ id: 'host-run-2', provider_id: 'codex', state: 'running', sequence: 2 });
  api.raw.mockResolvedValueOnce(history('codex', events)).mockResolvedValueOnce(live)
    .mockResolvedValueOnce(history('codex', [...events, event(90, 'assistant.completed', { text: 'finished' }), event(91, 'turn.completed')]));
  api.stream.mockRejectedValueOnce(Object.assign(new Error('sleeping'), { status: 409, detail: { code: 'cloud_computer_no_host' } }));
  await pool.loadSession(id, project, session.id);
  await vi.advanceTimersByTimeAsync(1100);
  expect(pool.getTranscript(id)).toMatchObject({ reconnecting: false, runs: [{ id: live.id, sequence: 2,
    state: 'succeeded', snapshot: { text: 'finished' } }] });
  expect(api.stream).toHaveBeenCalledOnce();
  expect(api.raw.mock.calls.every(([, opts]) => !opts.method)).toBe(true);
});

it('projects outcome-unknown, final words, and late content without reviving a terminal turn', () => {
  const projectRuns = (events: ReturnType<typeof event>[], state = '') => projectChatHistoryToRuns(project, '', history('', events, state))[0]!;
  const start = event(1, 'turn.started');
  expect(projectRuns([start], 'outcome-unknown')).toMatchObject({ state: 'outcome_unknown', provider_id: '' });
  expect(projectRuns([start, event(2, 'provider.error', { error: { message: 'Sign in again' } }), event(3, 'turn.failed'),
    event(4, 'approval.requested'), event(5, 'assistant.completed', { text: 'final' })])).toMatchObject({
    state: 'failed', snapshot: { text: 'final', error_message: 'Sign in again', reply_phase: 'completed' },
  });
});

it('splits UTF-8 at tool boundaries without breaking emoji or confusing a completed reply with a terminal run', () => {
  const tool: AgentTool = { call_id: 'x', name: 'read', state: 'completed', input: {}, text_offset: 7 };
  const legacy = { ...tool, text_offset: undefined };
  expect(replyParts('你😄done', '你😄done', [tool, legacy])).toEqual([{ tools: [legacy] }, { text: '你😄' }, { tools: [tool] }, { text: 'done' }]);
  expect(replyStreaming(makeRun({ state: 'running', snapshot: { reply_phase: 'completed' } }))).toBe(false);
});

it('scopes an in-flight catalog to the account and supports a passive per-runtime refresh', async () => {
  const next = new ByoStore();
  let finish!: (value: unknown) => void;
  api.raw.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce({ agents: [{ id: 'codex' }] });
  const old = byoStore.refresh(project);
  api.raw.mockResolvedValueOnce({ online: true, capabilities: { providers: [], agentList: [] } })
    .mockResolvedValueOnce({ agents: [{ id: 'codex' }] });
  await next.refresh(project);
  finish({ online: true, capabilities: { providers: [{ id: 'codex', models: ['old-account'] }] } });
  await old;
  expect(next.get(project).clis).toEqual({});
  expect(next.get(project).catalog).toEqual([]);
  api.raw.mockResolvedValueOnce({ online: true, capabilities: { providers: [],
    runtimeReadiness: { provider: 'github-copilot', status: 'unavailable', code: 'sign_in_required' } } });
  expect(await inspectCli(project, 'copilot')).toMatchObject({ authState: 'needs_auth' });
  expect(api.raw.mock.calls.at(-1)?.[0]).toBe(`${base}/host/capabilities?refresh=true&runtime_id=github-copilot`);
});

it.each([undefined, [], [{ id: 'codex', availability: 'sign_in_required', canSignIn: true }],
  [{ id: 'codex', availability: 'ready' }]])('distinguishes legacy, empty and explicit catalogs: %j', async agentList => {
  api.raw.mockResolvedValueOnce({ online: true, capabilities: { agentList, providers: [
    { id: 'codex', models: ['m'] }, { id: 'puppyone-agent', modelInfos: [{ id: 'new', reasoningEfforts: ['high'] }] },
  ] } }).mockResolvedValueOnce({ agents: [{ id: 'codex' }] });
  await byoStore.refresh(project);
  const state = byoStore.get(project);
  const expected = !agentList ? 'ready' : ({ ready: 'ready', sign_in_required: 'needs_sign_in' } as Record<string, string>)[agentList[0]?.availability ?? ''] ?? 'not_offered';
  expect(cliReadiness(state, 'codex').kind).toBe(expected);
  expect(state.hostedModels?.[0]).toMatchObject({ id: 'new', reasoning: ['high'] });
  expect(api.raw.mock.calls[0]![0]).toBe(`${base}/host/capabilities?catalog=detailed`);
});
