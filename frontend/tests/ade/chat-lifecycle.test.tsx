// Exercises the actual ADE pane, place picker, composer, transcript, stores and client.
// The surrounding account/catalog context and the HTTP boundary are fake; no live service.
import React, { useSyncExternalStore } from 'react';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AgentBench } from '@/features/ade/bench/AgentBench';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import { AdeMachinePool } from '@/features/ade/store/machinePool';
import { makeRun, session } from '../agent/fixtures';

const mocks = vi.hoisted(() => ({ raw: vi.fn(), stream: vi.fn(), runtime: {} as Record<string, unknown> }));
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: mocks.raw, apiStreamRequest: mocks.stream }));
vi.mock('@/features/ade/store/adeRuntime', () => ({ useAdeRuntime: () => mocks.runtime }));

let ready = false;
const mockCatalog = { refresh: vi.fn() };
vi.mock('@/features/ade/byo/byoStore', () => ({
  useByoStore: () => mockCatalog,
  useByoProject: () => ({ loading: !ready, clis: ready ? {
    codex: { id: 'codex', installed: true, authState: 'logged_in', models: [{ id: 'default' }] },
  } : {} }),
}));

let pool: AdeMachinePool;
let library: AdeLibraryStore;
const live = { personal_agent: { id: 'w1', state: 'running', generation: '1', project_id: 'project-1' } };
const textBox = () => screen.getByRole('textbox') as HTMLTextAreaElement;

function ActivePane() {
  const state = useSyncExternalStore(library.subscribe, library.getSnapshot);
  mocks.runtime.poolState = useSyncExternalStore(pool.subscribe, pool.getSnapshot);
  mocks.runtime.libraryState = state;
  mocks.runtime.machineRows = (mocks.runtime.machines as { id: string }[]).map(machine => ({
    kind: 'machine', key: machine.id, machine,
  }));
  mocks.runtime.activeCard = state.cards.find(c => c.id === state.active.cardId);
  return <AgentBench />;
}

const oldScrollTo = Element.prototype.scrollTo;
const oldScrollIntoView = Element.prototype.scrollIntoView;
beforeEach(() => {
  window.localStorage.clear();
  window.sessionStorage.clear();
  Element.prototype.scrollTo = vi.fn();
  Element.prototype.scrollIntoView = vi.fn();
  library = new AdeLibraryStore('ade-chat-probe');
  pool = new AdeMachinePool(library);
  mocks.runtime = {
    library, pool, userId: 'u1', dark: false,
    moveDraft: (card: string, session: string, project: string) => {
      library.retargetBlankSession(card, session, project);
      return true;
    },
    openNewChat: (projectId: string, spaceId: string | null) => library.createBlankCard(projectId, spaceId),
    machines: [{ id: 'project-1', name: 'Alpha', canRun: true }, { id: 'project-2', name: 'Bravo', canRun: true }],
    getPresence: () => null,
    getIdentity: () => ({ shape: 'lisa', color: 0x618f78, banner: { kind: 'neutral' } }),
  };
  mocks.raw.mockReset();
  mocks.stream.mockReset();
});
afterEach(() => {
  pool.dispose();
  Element.prototype.scrollTo = oldScrollTo;
  Element.prototype.scrollIntoView = oldScrollIntoView;
});

function enter(prompt: string) {
  fireEvent.change(textBox(), { target: { value: prompt } });
  fireEvent.keyDown(textBox(), { key: 'Enter' });
}

it.each(['unchanged', 'cancel', 'draft', 'attachment', 'provider', 'machine', 'visibility', 'permission', 'unmount', 'model'])(
  'sends only the confirmed BYO message on readiness: %s', async change => {
    ready = false;
    const card = library.createBlankCard('project-1');
    const id = card.focusedSessionId;
    pool.setSessionProvider(id, 'byo', 'codex');
    mocks.raw.mockImplementation(async (url: string, opts: RequestInit) => {
      if (url.endsWith('/agent-compute')) return live;
      if (!url.endsWith('/turns')) return [];
      const { request_id, prompt } = JSON.parse(String(opts.body));
      return makeRun({ request_id, prompt, state: 'succeeded' });
    });
    const view = render(<ActivePane />);
    enter('review only');
    const posts = () => mocks.raw.mock.calls.filter(([url]) => url.endsWith('/turns'));
    expect(posts()).toHaveLength(0);
    if (change === 'cancel') fireEvent.click(view.container.querySelector('button.ade-byo-strip-close')!);
    if (change === 'draft') fireEvent.change(textBox(), { target: { value: 'unconfirmed' } });
    act(() => {
      if (change === 'provider') pool.setSessionProvider(id, 'hosted');
      if (change === 'machine') library.retargetBlankSession(card.id, id, 'project-2');
      if (change === 'visibility') pool.setDraftVisibility(id, 'project');
      if (change === 'model') pool.setSessionModel(id, 'new-model');
      if (change === 'attachment') pool.addAttachments(id, [{ id: 'a', name: 'a', mimeType: 'image/png', dataBase64: 'YQ==', previewUrl: '', sizeBytes: 1 }]);
    });
    if (change === 'permission') mocks.runtime.machines = [];
    if (change === 'unmount') view.unmount();
    ready = true;
    await act(async () => { if (change !== 'unmount') view.rerender(<ActivePane />); });
    if (change === 'unchanged') {
      expect(posts()).toHaveLength(1);
      expect(JSON.parse(posts()[0]![1].body)).toMatchObject({ prompt: 'review only', provider_id: 'codex' });
    } else {
      expect(posts()).toHaveLength(0);
      expect(pool.getTranscript(id).draft).toBe(change === 'draft' ? 'unconfirmed' : 'review only');
    }
  },
);

async function submitAndPause() {
  library.createBlankCard('project-1');
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let receipt: ReturnType<typeof makeRun>;
  mocks.raw.mockImplementation(async (url: string, opts: RequestInit) => {
    if (url.endsWith('/agent-compute')) return live;
    if (url.endsWith('/project-1/host/turns')) {
      const { request_id, prompt } = JSON.parse(String(opts.body));
      receipt = makeRun({ request_id, prompt, state: 'succeeded', snapshot: { text: 'Alpha reply' } });
      await gate;
      return receipt;
    }
    if (url.includes('project-1/host/sessions/')) return [receipt];
    throw new Error(`Unexpected path: ${url}`);
  });
  render(<ActivePane />);
  enter('hello alpha');
  await waitFor(() => {
    expect(mocks.raw.mock.calls.filter(([url]) => url.endsWith('/project-1/host/turns'))).toHaveLength(1);
  });
  return async () => { await act(async () => { release(); await gate; }); };
}

async function openHistory(run: ReturnType<typeof makeRun>) {
  library.mergeRemoteSessions('project-1', [session]);
  library.selectCard(library.getSnapshot().cards[0]!.id);
  mocks.raw.mockResolvedValueOnce([run]);
  render(<ActivePane />);
  await screen.findByText(run.prompt);
}

it('attributes Slack history by Host submission ID, then opens a private ADE conversation on Enter', async () => {
  const source = { platform: 'slack', chat_name: '#launch', session_id: session.id };
  pool.setCurrentUserId('u1');
  mocks.raw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...session, owner_user_id: 'u1' }])
    .mockResolvedValueOnce({ sessions: [source], runs: [{ ...source, run_id: 'host-run-42', asker_label: 'Mia' }] })
    .mockResolvedValueOnce([makeRun({ id: 'recorded-turn', request_id: 'host-run-42', state: 'succeeded',
      prompt: '[Slack · #launch · Mia]\nWhat changed?', snapshot: { text: 'Public answer' } })]);
  await pool.syncMachineSessions('project-1');
  library.selectCard(library.getSnapshot().cards[0].id);
  render(<ActivePane />);
  expect(await screen.findByText('What changed?')).toBeTruthy();
  expect(screen.getByText('Mia')).toBeTruthy();
  expect(screen.getByText('#launch').closest('button')).toBeNull();
  expect(screen.getByText(/Nothing is sent to Slack/)).toBeTruthy();
  mocks.raw.mockResolvedValueOnce(live).mockImplementationOnce(async (_url, opts) => {
    const body = JSON.parse(opts.body);
    return makeRun({ session_id: 'my-session', request_id: body.request_id, state: 'succeeded',
      prompt: body.prompt, snapshot: { text: 'Private answer' } });
  });
  enter('Just for me');
  expect(await screen.findByText('Private answer')).toBeTruthy();
  const writes = mocks.raw.mock.calls.filter(([, init]) => init?.method === 'POST');
  expect(writes).toHaveLength(1);
  expect(writes[0][0]).toContain('/project-1/host/turns');
  expect(JSON.parse(writes[0][1].body)).not.toHaveProperty('session_id');
  expect(screen.queryByText('Public answer')).toBeNull();
  expect(screen.queryByText('#launch')).toBeNull();
});

it('typing does not re-read completed history or disable its file links', async () => {
  const old = makeRun({ state: 'succeeded', snapshot: { text: '[read](src/old.ts)' } });
  const read = vi.fn(() => 'past prompt');
  Object.defineProperty(old, 'prompt', { get: read, enumerable: true });
  await openHistory(old);
  read.mockClear();
  fireEvent.change(textBox(), { target: { value: 'new draft' } });
  expect(textBox().value).toBe('new draft');
  expect(read).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText('read'));
  expect(library.getSnapshot().drawer.preview).toMatchObject({ projectId: 'project-1', path: 'src/old.ts' });
});

it('Enter in the ADE pane sends once and the reply body appears', async () => {
  const finish = await submitAndPause();
  await finish();
  expect(screen.getByText('Alpha reply')).toBeTruthy();
  expect(mocks.raw.mock.calls.filter(([url]) => url.endsWith('/host/turns'))).toHaveLength(1);
});

it('does not bind Alpha’s delayed receipt to Bravo after switching machines', async () => {
  const finish = await submitAndPause();
  expect(screen.getByText('hello alpha')).toBeTruthy();
  expect(textBox().value).toBe('');
  fireEvent.click(screen.getByText('Alpha'));
  fireEvent.click(screen.getByRole('menuitem', { name: /Bravo/ }));
  expect(library.getSnapshot().active.projectId).toBe('project-2');
  expect(textBox().value).toBe('');
  await finish();
  const state = library.getSnapshot();
  const bound = state.cards.flatMap(c => c.sessions).find(s => s.remoteSessionId === 'session-1');
  expect.soft(bound?.projectId).toBe('project-1');
  expect.soft(mocks.raw.mock.calls.map(([url]) => url)).not.toContainEqual(
    expect.stringContaining('/project-2/host/sessions/session-1/'),
  );
  expect(state.active.projectId).toBe('project-2');
  expect(screen.queryByText('Alpha reply')).toBeNull();
  act(() => library.selectCard(state.cards.find(c => c.projectId === 'project-1')!.id));
  expect(await screen.findByText('Alpha reply')).toBeTruthy();
});

it('keeps the next draft typed before the first receipt arrives', async () => {
  const finish = await submitAndPause();
  fireEvent.change(textBox(), { target: { value: 'next question' } });
  expect(textBox().value).toBe('next question');
  await finish();
  expect(textBox().value).toBe('next question');
});

it('retries the new submission, not a failed turn from history', async () => {
  await openHistory(makeRun({ state: 'failed', prompt: 'old prompt' }));
  const prompts: string[] = [];
  mocks.raw.mockImplementation(async (url: string, opts: RequestInit) => {
    if (url.endsWith('/agent-compute')) return live;
    if (url.includes('/host/requests/')) throw Object.assign(new Error('missing'), { status: 404, detail: { code: 'host_receipt_not_found' } });
    if (url.endsWith('/host/turns')) prompts.push(JSON.parse(String(opts.body)).prompt);
    throw new Error('transport down');
  });
  enter('new prompt');
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  await waitFor(() => expect(prompts).toHaveLength(2));
  expect(prompts).toEqual(['new prompt', 'new prompt']);
  const ids = mocks.raw.mock.calls.filter(([url]) => url.endsWith('/host/turns'))
    .map(([, opts]) => JSON.parse(opts.body).request_id);
  expect(ids[1]).toBe(ids[0]);
  expect(mocks.raw.mock.calls.map(([url]) => url)).toContain(`/api/v1/projects/project-1/host/requests/${ids[0]}`);
});

it.each(['stopped', 'failed', 'succeeded', 'conflict', 'outcome_unknown'] as const)(
  'does not offer approval for a %s run with a stale waiting tool', async state => {
    await openHistory(makeRun({
      state,
      tools: [{ call_id: 'call1', name: 'write', state: 'waiting', input: {} }],
    }));
    expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
  },
);

it('scrolling up without new text does not create an unread indicator', async () => {
  await openHistory(makeRun({ state: 'succeeded', snapshot: { text: 'old answer' } }));
  const scroller = document.querySelector('.ade-transcript-scroll')!;
  Object.defineProperties(scroller, {
    scrollHeight: { value: 920 }, clientHeight: { value: 400 }, scrollTop: { value: 100 },
  });
  fireEvent.scroll(scroller);
  expect(document.querySelector('.ade-jump-unread-dot')).toBeNull();
});

it('recovers a lost POST receipt without submitting twice or clearing a newer draft', async () => {
  await openHistory(makeRun({ id: 'earlier', state: 'succeeded' }));
  let requestId = '';
  mocks.raw.mockImplementation(async (url: string, opts: RequestInit) => {
    if (url.endsWith('/agent-compute')) return live;
    if (url.endsWith('/host/turns')) {
      requestId = JSON.parse(String(opts.body)).request_id;
      throw new Error('lost receipt');
    }
    if (url.endsWith(`/requests/${requestId}`)) return makeRun({
      request_id: requestId, prompt: 'first', state: 'succeeded', snapshot: { text: 'already accepted' },
    });
    throw new Error(url);
  });
  enter('first');
  await screen.findByRole('button', { name: 'Retry' });
  fireEvent.change(textBox(), { target: { value: 'do not send yet' } });
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('already accepted')).toBeTruthy();
  expect(mocks.raw.mock.calls.filter(([url]) => url.endsWith('/host/turns'))).toHaveLength(1);
  expect(textBox().value).toBe('do not send yet');
});

it('does not blindly resubmit when receipt recovery itself is unavailable', async () => {
  await openHistory(makeRun({ state: 'succeeded' }));
  mocks.raw.mockResolvedValueOnce(live).mockRejectedValueOnce(new Error('connection dropped'))
    .mockRejectedValueOnce(Object.assign(new Error('receipt unavailable'), { status: 503 }));
  enter('run exactly once');
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('receipt unavailable')).toBeTruthy();
  expect(mocks.raw.mock.calls.filter(([url]) => url.endsWith('/host/turns'))).toHaveLength(1);
  expect(textBox().value).toBe('run exactly once');
});

it('retries a history read with another read, never a POST', async () => {
  library.mergeRemoteSessions('project-1', [session]);
  library.selectCard(library.getSnapshot().cards[0]!.id);
  mocks.raw.mockRejectedValueOnce(new Error('try later')).mockResolvedValueOnce([
    makeRun({ state: 'succeeded', snapshot: { text: 'restored' } }),
  ]);
  render(<ActivePane />);
  fireEvent.click(await screen.findByRole('button', { name: 'Retry' }));
  expect(await screen.findByText('restored')).toBeTruthy();
  expect(mocks.raw.mock.calls.map(([url]) => url)).toEqual(Array(2).fill(
    '/api/v1/projects/project-1/host/sessions/session-1/events?after=0',
  ));
});

it('does not send during IME composition, on Shift+Enter, or with only whitespace', () => {
  library.createBlankCard('project-1');
  render(<ActivePane />);
  enter('    ');
  fireEvent.change(textBox(), { target: { value: '你好' } });
  fireEvent.keyDown(textBox(), { key: 'Enter', isComposing: true });
  fireEvent.keyDown(textBox(), { key: 'Enter', shiftKey: true });
  expect(mocks.raw).not.toHaveBeenCalled();
  expect(textBox().value).toBe('你好');
});

function liveStream() {
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start(controller) { writer = controller; } });
  mocks.stream.mockResolvedValueOnce(new Response(body, { headers: { 'Content-Type': 'text/event-stream' } }));
  return async (id: number, event: string, data: unknown) => {
    await act(async () => {
      writer.enqueue(new TextEncoder().encode(`id: ${id}\nevent: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    });
  };
}

const waiting = makeRun({
  state: 'waiting_approval', sequence: 3,
  tools: [{ call_id: 'call/1', name: 'write', state: 'waiting', input: { command: 'update notes' } }],
});

async function watch(run = waiting) {
  const push = liveStream();
  mocks.raw.mockResolvedValueOnce([run]).mockResolvedValueOnce(run);
  library.mergeRemoteSessions('project-1', [session]);
  library.selectCard(library.getSnapshot().cards.find(c => c.sessions.some(s => s.remoteSessionId === session.id))!.id);
  render(<ActivePane />);
  await screen.findByText(run.prompt);
  await waitFor(() => expect(mocks.stream).toHaveBeenCalledTimes(1));
  return push;
}

it.each([['Allow once', true], ['Deny', false]] as const)('sends a single %s decision for this run and call, locking both buttons', async (name, allow) => {
  await watch();
  let resolve!: (run: ReturnType<typeof makeRun>) => void;
  mocks.raw.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  fireEvent.click(screen.getByRole('button', { name }));
  for (const label of ['Allow once', 'Deny']) {
    const button = screen.getByRole('button', { name: label }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
  }
  const posts = mocks.raw.mock.calls.filter(([, opts]) => opts?.method === 'POST');
  expect(posts).toHaveLength(1);
  expect(posts[0]![0]).toBe('/api/v1/projects/project-1/host/runs/run-1/approvals/call%2F1');
  expect(JSON.parse(posts[0]![1].body)).toEqual({ allow, decision_id: expect.stringMatching(/.+/) });
  await act(async () => resolve(makeRun({ state: 'succeeded', sequence: 4, snapshot: { text: 'decision received' } })));
  expect(screen.getByText('decision received')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
});

const nextTool = { ...waiting.tools![0]!, call_id: 'call-2', input: { command: 'send report' } };
const queuedApprovals = { ...waiting, tools: [...waiting.tools!, nextTool] };
const activeDecision = (allow: boolean, pending = false) => makeRun({
  state: pending ? 'waiting_approval' : 'running', sequence: 4,
  tools: [{ ...waiting.tools![0]!, state: allow ? 'approved' : 'rejected' }, ...(pending ? [nextTool] : [])],
});
const button = (name: string) => screen.getByRole('button', { name }) as HTMLButtonElement;
const dock = () => document.querySelector('.ade-approval-dock');
const controlPosts = () => mocks.raw.mock.calls.filter(([, opts]) => opts?.method === 'POST');

it.each([false, true])('answers the current Host question once, rejected=%s', async rejected => {
  const questions = [{ requestId: 'q/1', questions: [
    { header: 'Colour', question: 'Which colours?', multiple: true, custom: true,
      options: [{ label: 'Red', description: '' }, { label: 'Blue', description: '' }] },
    { header: 'City', question: 'Where?', multiple: false, custom: false, options: [] },
  ] }];
  const run = makeRun({ state: 'running', sequence: 3, questions });
  const push = await watch(run);
  expect((screen.getByRole('button', { name: 'Send answers' }) as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(screen.getByLabelText('Red'));
  fireEvent.click(screen.getByLabelText('Blue'));
  fireEvent.change(screen.getByLabelText('City'), { target: { value: 'Sydney' } });
  mocks.raw.mockReturnValueOnce(new Promise(() => {}));
  const button = screen.getByRole('button', { name: rejected ? 'Decline' : 'Send answers' });
  fireEvent.click(button); fireEvent.click(button);
  expect(controlPosts()).toHaveLength(1);
  expect(controlPosts()[0][0]).toBe('/api/v1/projects/project-1/host/runs/run-1/questions/q%2F1');
  expect(JSON.parse(controlPosts()[0][1].body)).toEqual({ rejected, answers: rejected ? [] : [
    { questionId: '0', answers: ['Red', 'Blue'] }, { questionId: '1', answers: ['Sydney'] },
  ] });
  await push(4, 'reset', { ...run, state: 'succeeded', sequence: 4 });
  expect(screen.queryByText('Which colours?')).toBeNull();
});

it('renders authoritative artifacts, rejects path traversal and shows the Host failure reason as text', async () => {
  await openHistory(makeRun({ state: 'failed', snapshot: { error_message: 'Reconnect your account' }, artifacts: [
    { id: 'report', kind: 'html', source: { type: 'workspace_path', relative_path: 'results/report.html' } },
    { id: 'unsafe', kind: 'html', source: { type: 'workspace_path', relative_path: '../private.html' } },
    { id: 'link', title: 'bad link', kind: 'web_url', source: { type: 'external_url', url: 'javascript:alert(1)' } },
  ] }));
  expect(screen.getByText('Reconnect your account')).toBeTruthy();
  expect(screen.getByText('report.html')).toBeTruthy();
  expect(screen.queryByText('private.html')).toBeNull();
  expect(screen.queryByText('bad link')).toBeNull();
});

it.each(['Allow once', 'Deny'])('%s retires just this card before the turn ends, even across a stale reset', async name => {
  const push = await watch();
  fireEvent.change(textBox(), { target: { value: 'draft after decision' } });
  const receipt = activeDecision(name === 'Allow once');
  mocks.raw.mockResolvedValueOnce(receipt).mockRejectedValueOnce(new Error('stale refresh'));
  await act(async () => fireEvent.click(button(name)));
  expect(dock()).toBeNull();
  expect(screen.queryByText('stale refresh')).toBeNull();
  await push(5, 'reset', { ...waiting, sequence: 5, snapshot: { text: 'new text' } });
  expect(dock()).toBeNull();
  expect(screen.getByText('new text')).toBeTruthy();
  expect(textBox().value).toBe('draft after decision');
  expect(button('Stop').disabled).toBe(false);
  expect(controlPosts()).toHaveLength(1);
});

it.each(['receipt', 'stream'])('advances two approvals on the first proof (%s) and never unlocks the wrong decision', async proof => {
  const push = await watch(queuedApprovals);
  expect(within(dock() as HTMLElement).getByText('2 pending')).toBeTruthy();
  let late!: (run: typeof waiting) => void;
  const unresolved = new Promise<typeof waiting>(r => { late = r; });
  const advanced = activeDecision(true, true);
  if (proof === 'receipt') mocks.raw.mockResolvedValueOnce(advanced);
  mocks.raw.mockImplementation((_url, opts) => opts?.method === 'POST' && controlPosts().length === 2
    ? new Promise<typeof waiting>(() => {}) : unresolved);
  await act(async () => fireEvent.click(button('Allow once')));
  if (proof === 'stream') await push(4, 'reset', advanced);
  expect(dock()?.querySelector('pre')?.textContent).toBe('send report');
  expect(dock()?.textContent).not.toContain('2 pending');
  expect(button('Deny').disabled).toBe(false);
  fireEvent.click(button('Deny'));
  await act(async () => late(queuedApprovals));
  expect(button('Allow once').disabled).toBe(true);
  expect(controlPosts().map(([url]) => url.split('/').pop())).toEqual(['call%2F1', 'call-2']);
  await push(5, 'reset', { ...advanced, sequence: 5, state: 'running', tools: [] });
  expect(dock()).toBeNull();
  expect(button('Stop').disabled).toBe(false);
});

it('an unconfirmed decision stays actionable with a warning, which clears on late confirmation', async () => {
  const push = await watch();
  mocks.raw.mockResolvedValueOnce(waiting).mockResolvedValueOnce(waiting);
  await act(async () => fireEvent.click(button('Allow once')));
  expect(button('Allow once').disabled).toBe(false);
  expect(screen.getByText(/Decision not confirmed/)).toBeTruthy();
  expect(controlPosts()).toHaveLength(1);
  await push(4, 'reset', activeDecision(true));
  expect(dock()).toBeNull();
  expect(screen.queryByText(/Decision not confirmed/)).toBeNull();
});

it('failed decisions keep the original preview and never expand the next error’s details', async () => {
  await watch();
  for (const reason of ['first failure', 'next failure']) {
    mocks.raw.mockRejectedValueOnce(Object.assign(new Error(reason), { status: 403 }));
    await act(async () => fireEvent.click(button('Deny')));
    expect(dock()?.querySelector('pre')?.textContent).toBe('update notes');
    expect(button('Deny').disabled).toBe(false);
    expect(screen.getByText(reason)).toBeTruthy();
    fireEvent.click(button('Details'));
    fireEvent.click(button('Dismiss'));
    expect(screen.queryByText(reason)).toBeNull();
  }
  expect(controlPosts()).toHaveLength(2);
});

it.each(['approved', 'executing'] as const)('a stopped run never leaves a spinning %s tool in the history', async state => {
  const push = await watch(makeRun({ state: 'running', sequence: 3, tools: [{ ...nextTool, state }] }));
  expect(document.querySelector('[aria-label="Running write"]')).not.toBeNull();
  await push(4, 'reset', makeRun({ state: 'stopped', sequence: 4, tools: [{ ...nextTool, state }] }));
  expect(document.querySelector('[aria-label="Running write"]')).toBeNull();
  expect(screen.getByRole('button', { name: /write/ })).toBeTruthy();
});

it('a terminal event unlocks the composer even if the approval POST never returns', async () => {
  const push = await watch();
  mocks.raw.mockReturnValueOnce(new Promise(() => {}));
  fireEvent.click(button('Allow once'));
  expect(button('Stop').disabled).toBe(true);
  await push(4, 'reset', makeRun({ state: 'succeeded', sequence: 4 }));
  expect(dock()).toBeNull();
  mocks.raw.mockResolvedValueOnce(live).mockResolvedValueOnce(makeRun({ id: 'new', state: 'succeeded', prompt: 'continue' }));
  await act(async () => enter('continue'));
  expect(controlPosts().some(([url]) => url.endsWith('/turns'))).toBe(true);
});

it.each(['escape', 'completed'])('withdraws an obsolete close confirmation (%s) without closing the pane', async reason => {
  const push = await watch();
  const id = library.getSnapshot().active.cardId;
  fireEvent.click(button('Close pane'));
  fireEvent.keyDown(window, { key: 'Escape', isComposing: true });
  expect(screen.getByRole('alertdialog')).toBeTruthy();
  if (reason === 'escape') fireEvent.keyDown(window, { key: 'Escape' });
  else await push(4, 'reset', makeRun({ state: 'succeeded', sequence: 4 }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(library.getSnapshot().active.cardId).toBe(id);
  expect(controlPosts()).toHaveLength(0);
});

it.each([false, undefined])('blocks sending and all controls without agent.run (%s)', async canRun => {
  mocks.runtime.machines = [{ id: 'project-1', name: 'Alpha', canWrite: true, canRun }];
  await watch();
  for (const name of ['Allow once', 'Deny', 'Stop']) expect(screen.queryByRole('button', { name })).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
  act(() => library.createBlankCard('project-1'));
  expect(textBox().disabled).toBe(true);
  fireEvent.keyDown(textBox(), { key: 'Enter' });
  expect(mocks.raw.mock.calls.filter(([, opts]) => opts?.method === 'POST')).toEqual([]);
});

it.each([['conflict', 'Conflict'], ['outcome_unknown', 'Outcome unknown — check before resending']] as const)(
  'surfaces %s even on personal computers without enabling blind replay', async (state, label) => {
    await openHistory(makeRun({ state }));
    expect(screen.getByText(label)).toBeTruthy();
    expect(screen.queryByText('Done')).toBeNull();
    expect(screen.queryByRole('button', { name: 'Retry' })).toBeNull();
    expect(mocks.raw.mock.calls.filter(([, opts]) => opts?.method === 'POST')).toEqual([]);
  },
);

it('a read-only teammate cannot create a personal task or approve the shared one', async () => {
  mocks.runtime.machines = [{ id: 'project-1', name: 'Alpha', canRun: false }];
  await watch({ ...waiting, session_owner_user_id: 'someone-else' });
  expect(screen.queryByRole('button', { name: 'Start my own task' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
});

it('a teammate cannot authorize a tool or send into the owner’s chat', async () => {
  await watch({ ...waiting, session_owner_user_id: 'someone-else' });
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Deny' })).toBeNull();
});

it('only offers a working action on a teammate chat and preserves an existing personal draft', async () => {
  const personal = library.createBlankCard('project-1');
  pool.setDraft(personal.focusedSessionId, 'project-1', 'my original question');
  await watch({ ...waiting, session_owner_user_id: 'someone-else' });
  expect(screen.queryByRole('button', { name: 'Take over' })).toBeNull();
  fireEvent.click(button('Start my own task'));
  expect(textBox().value).toBe('my original question');
  expect(controlPosts()).toHaveLength(0);
});

it.each(['Copy message', 'Copy response', 'Copy command'])('only acknowledges %s after the clipboard confirms', async name => {
  const run = makeRun({ state: 'succeeded', snapshot: { text: 'all done' },
    tools: [{ name: 'bash', call_id: 'logs', state: 'completed', input: { command: 'status' } }] });
  await openHistory(run);
  if (name === 'Copy command') fireEvent.click(screen.getByRole('button', { name: /bash/ }));
  let finish!: () => void;
  const writeText = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  try {
    const copy = button(name);
    fireEvent.click(copy);
    expect(copy.disabled).toBe(true);
    expect(copy.querySelector('.lucide-check')).toBeNull();
    await act(async () => finish());
    const expected = { 'Copy message': run.prompt, 'Copy response': 'all done', 'Copy command': 'status' };
    expect(writeText).toHaveBeenCalledWith(expected[name as keyof typeof expected]);
    expect(button('Copied')).toBe(copy);
  } finally { vi.unstubAllGlobals(); }
});

it('Stop targets the live run once, keeps the partial reply and retires stale approvals', async () => {
  await watch();
  mocks.raw.mockResolvedValueOnce({ ...waiting, state: 'stopped', sequence: 4, snapshot: { text: 'partial' } });
  const stop = screen.getByRole('button', { name: 'Stop' });
  fireEvent.click(stop);
  fireEvent.click(stop);
  expect(await screen.findByText('partial')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Allow once' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
  expect(mocks.raw.mock.calls.filter(([, opts]) => opts?.method === 'POST')).toEqual([
    ['/api/v1/projects/project-1/host/runs/run-1/stop', { method: 'POST' }],
  ]);
});

it('streams Markdown once, ignores duplicate events, and marks only new output unread until jumping back', async () => {
  const push = await watch(makeRun({ state: 'running', sequence: 1 }));
  expect(mocks.stream.mock.calls[0]![0]).toBe('/api/v1/projects/project-1/host/runs/run-1/events?after=1&session_id=session-1');
  await push(2, 'text', { delta: '**你好**' });
  expect(screen.getByText('你好').tagName).toBe('STRONG');
  const scroller = document.querySelector('.ade-transcript-scroll')!;
  Object.defineProperties(scroller, {
    scrollHeight: { value: 920 }, clientHeight: { value: 400 }, scrollTop: { value: 100 },
  });
  fireEvent.scroll(scroller);
  await push(2, 'text', { delta: 'duplicate' });
  expect(document.querySelector('.ade-jump-unread-dot')).toBeNull();
  await push(3, 'text', { delta: '\n\n```ts\nconst n = 1;' });
  expect(document.querySelector('.ade-code-pre')?.textContent).toContain('const n = 1;');
  expect(document.querySelector('.ade-jump-unread-dot')).not.toBeNull();
  fireEvent.click(document.querySelector('.ade-jump-latest')!);
  expect(document.querySelector('.ade-jump-unread-dot')).toBeNull();
  await push(4, 'text', { delta: '\n```\n\nEnd.' });
  expect(screen.getByText('End.')).toBeTruthy();
  expect(document.querySelector('.ade-assistant-prose')?.textContent).not.toContain('duplicate');
  await push(5, 'reset', makeRun({ state: 'succeeded', sequence: 5, snapshot: { text: 'final answer' } }));
  expect(screen.getAllByText('final answer')).toHaveLength(1);
  expect(screen.queryByText('你好')).toBeNull();
  expect(screen.queryByRole('button', { name: 'Stop' })).toBeNull();
});

it('keeps a background stream on Alpha, marks completion unread and restores its draft independently', async () => {
  const push = await watch(makeRun({ state: 'running', sequence: 1 }));
  const alpha = library.getSnapshot().active.cardId!;
  fireEvent.change(textBox(), { target: { value: 'alpha draft' } });
  act(() => library.createBlankCard('project-2'));
  fireEvent.change(textBox(), { target: { value: 'bravo draft' } });
  await push(2, 'text', { delta: 'private to alpha' });
  expect(screen.queryByText('private to alpha')).toBeNull();
  act(() => library.selectCard(alpha));
  expect(screen.getByText('private to alpha')).toBeTruthy();
  expect(textBox().value).toBe('alpha draft');
  expect(mocks.stream).toHaveBeenCalledTimes(1);
  act(() => library.createBlankCard('project-2'));
  const finished = makeRun({ state: 'succeeded', sequence: 3, snapshot: { text: 'finished in background' } });
  await push(3, 'reset', finished);
  expect(library.getSnapshot().cards.find(c => c.id === alpha)?.unread).toBe(true);
  expect(screen.queryByText('finished in background')).toBeNull();
  mocks.raw.mockResolvedValueOnce([finished]);
  act(() => library.selectCard(alpha));
  expect(await screen.findByText('finished in background')).toBeTruthy();
  expect(library.getSnapshot().cards.find(c => c.id === alpha)?.unread).toBe(false);
});

it('closing a running pane requires confirmation and does not delete or stop the chat', async () => {
  await watch(makeRun({ state: 'running', sequence: 1 }));
  const old = library.getSnapshot().active.cardId!;
  fireEvent.click(screen.getByRole('button', { name: 'Close pane' }));
  fireEvent.click(screen.getByRole('button', { name: 'Keep open' }));
  expect(screen.queryByRole('alertdialog')).toBeNull();
  expect(library.getSnapshot().active.cardId).toBe(old);
  fireEvent.click(screen.getByRole('button', { name: 'Close pane' }));
  fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Close pane' }));
  expect(library.getSnapshot().active.cardId).not.toBe(old);
  expect(library.getSnapshot().cards.find(c => c.id === old)?.sessions[0]?.remoteSessionId).toBe('session-1');
  expect(mocks.raw.mock.calls.filter(([, opts]) => opts?.method === 'POST')).toEqual([]);
  expect(mocks.stream.mock.calls[0]![1].signal.aborted).toBe(false);
});

it('reopens persisted Host events as a single turn, including the tool result and final Markdown', async () => {
  library.mergeRemoteSessions('project-1', [session]);
  library.selectCard(library.getSnapshot().cards[0]!.id);
  const event = (sequence: number, kind: string, item_id: string | null, payload: object) => ({
    sequence, kind, item_id, turn_id: 'turn-1', emitted_at: session.created_at,
    schema_version: 1, envelope: { type: kind, payload },
  });
  mocks.raw.mockResolvedValueOnce({
    session: { ...session, provider_id: 'puppyone-agent', last_state: 'completed' },
    last_sequence: 6,
    events: [
      event(1, 'turn.started', null, { prompt: 'Run the checks' }),
      event(2, 'assistant.delta', 'answer', { delta: 'unfinished' }),
      event(3, 'tool.started', 'tool-1', { name: 'bash', input: { command: 'npm test' } }),
      event(4, 'tool.completed', 'tool-1', { name: 'bash', output: 'checks passed' }),
      event(5, 'assistant.completed', 'answer', { text: '**Finished** — [Report](./docs/report.md#results)' }),
      event(6, 'turn.completed', null, { status: 'completed' }),
    ],
  });
  render(<ActivePane />);
  expect((await screen.findByText('Finished')).tagName).toBe('STRONG');
  expect(screen.getAllByText('Run the checks')).toHaveLength(1);
  expect(screen.queryByText('unfinished')).toBeNull();
  const tool = screen.getByRole('button', { name: /bash/ });
  fireEvent.click(tool);
  expect(tool.getAttribute('data-expanded')).toBe('true');
  expect(screen.getByText('checks passed')).toBeTruthy();
  fireEvent.click(screen.getByRole('button', { name: 'Report' }));
  expect(library.getSnapshot().drawer.preview).toMatchObject({ projectId: 'project-1', path: 'docs/report.md' });
  expect(mocks.raw).toHaveBeenCalledTimes(1);
  expect(mocks.stream).not.toHaveBeenCalled();
});

it('renders an incomplete HTML fence as code and creates a sandboxed preview only on completion', async () => {
  const push = await watch(makeRun({ state: 'running', sequence: 1 }));
  const text = '```html\n<title>Report</title><p>Summary</p>';
  await push(2, 'text', { delta: text });
  expect(document.querySelector('.ade-code-pre')?.textContent).toContain('Summary');
  expect(document.querySelector('iframe')).toBeNull();
  await push(3, 'reset', makeRun({ state: 'succeeded', sequence: 3, snapshot: { text: text + '\n```' } }));
  const preview = screen.getByTitle('Report');
  expect(preview.getAttribute('sandbox')).toBe('allow-scripts');
  expect(preview.getAttribute('srcdoc')).toContain('<p>Summary</p>');
  fireEvent.click(screen.getByText('Preview'));
  expect(library.getSnapshot().drawer.preview).toMatchObject({
    projectId: 'project-1', path: 'Report.html', inlineHtml: preview.getAttribute('srcdoc'),
  });
});

it('shows eight lines of output initially and preserves the reply when expanding the rest', async () => {
  const lines = Array.from({ length: 12 }, (_, i) => `line ${i + 1}`);
  await openHistory(makeRun({
    state: 'succeeded', snapshot: { text: 'all done' },
    tools: [{ name: 'bash', call_id: 'logs', state: 'completed', input: { command: 'status' },
      result: { content: [{ type: 'text', text: lines.join('\n') }] } }],
  }));
  fireEvent.click(screen.getByRole('button', { name: /bash/ }));
  const output = () => document.querySelector('.ade-tool-output')?.textContent;
  expect(output()).toBe(lines.slice(0, 8).join('\n'));
  fireEvent.click(screen.getByRole('button', { name: 'Show all 12 lines' }));
  expect(output()).toBe(lines.join('\n'));
  expect(screen.getByText('all done')).toBeTruthy();
});

it('fills a cursor gap from the session snapshot and resumes from that sequence', async () => {
  const push = await watch(makeRun({ state: 'running', sequence: 1 }));
  mocks.raw.mockResolvedValueOnce(makeRun({ state: 'running', sequence: 4, snapshot: { text: 'recovered' } }));
  await push(4, 'text', { delta: 'bad suffix' });
  expect(screen.getByText('recovered')).toBeTruthy();
  expect(mocks.raw.mock.calls.at(-1)?.[0]).toBe('/api/v1/projects/project-1/host/runs/run-1?session_id=session-1');
  await push(5, 'text', { delta: '!' });
  expect(screen.getByText('recovered!')).toBeTruthy();
});

it.each([{ id: 'other' }, { session_id: 'other' }, { sequence: 99 }])('rejects a reset with a mismatched identity or cursor: %j', async patch => {
  const push = await watch(makeRun({ state: 'running', sequence: 1, snapshot: { text: 'visible' } }));
  await push(2, 'reset', makeRun({ state: 'succeeded', sequence: 2, snapshot: { text: 'wrong answer' }, ...patch }));
  expect(screen.queryByText('wrong answer')).toBeNull();
  expect(screen.getByText('visible')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Retry' })).toBeTruthy();
});
