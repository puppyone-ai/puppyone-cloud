import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import { AdeMachinePool } from '@/features/ade/store/machinePool';
import type { AgentRun } from '@/features/agent/runtime/types';
import { makeRun, session } from '../agent/fixtures';

const api = vi.hoisted(() => ({ raw: vi.fn(), stream: vi.fn() }));
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: api.raw, apiStreamRequest: api.stream }));
const project = 'project-1';
const waiting = makeRun({ state: 'waiting_approval', sequence: 1,
  tools: [{ call_id: 'edit', name: 'write', state: 'waiting', input: {} }] });
const done = makeRun({ state: 'succeeded', sequence: 3, snapshot: { text: 'committed' } });
const terminal = ['succeeded', 'stopped', 'failed', 'conflict', 'outcome_unknown'] as const;
const failure = (status: number) => Object.assign(new Error(`status ${status}`), { status });
const tick = () => vi.advanceTimersByTimeAsync(0);
const posts = () => api.raw.mock.calls.filter(([, opts]) => opts?.method === 'POST');
let library: AdeLibraryStore;
let pool: AdeMachinePool;
let id: string;
const current = () => pool.getTranscript(id);
const tail = () => current().runs.at(-1);
const stop = () => pool.stopRun(id, project, waiting.id);
const approve = (allow = true) => pool.approveTool(id, project, waiting.id, 'edit', allow);
const selected = () => library.getSnapshot().cards.flatMap(c => c.sessions).find(s => s.id === id)!;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { resolve, reject, promise };
}

function stream() {
  let writer!: ReadableStreamDefaultController<Uint8Array>;
  api.stream.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start(c) { writer = c; } }), {
    headers: { 'Content-Type': 'text/event-stream' },
  }));
  return {
    close: () => writer.close(),
    fail: () => writer.error(new Error('offline')),
    async send(...frames: [number, string, unknown][]) {
      writer.enqueue(new TextEncoder().encode(frames.map(([n, type, data]) =>
        `id: ${n}\nevent: ${type}\ndata: ${JSON.stringify(data)}\n\n`).join('')));
      await tick();
    },
  };
}
async function open(run = waiting, local = id) {
  const feed = stream();
  api.raw.mockResolvedValueOnce([run]).mockResolvedValueOnce(run);
  await pool.loadSession(local, project, run.session_id);
  await tick();
  return feed;
}

beforeEach(() => {
  vi.useFakeTimers();
  sessionStorage.clear(); localStorage.clear();
  api.raw.mockReset(); api.stream.mockReset();
  library = new AdeLibraryStore('race');
  pool = new AdeMachinePool(library);
  pool.setCurrentUserId('me');
  library.mergeRemoteSessions(project, [session]);
  const card = library.getSnapshot().cards[0]!;
  id = card.focusedSessionId;
  library.selectCard(card.id);
});
afterEach(() => { pool.dispose(); vi.useRealTimers(); });

it.each(terminal)('a %s reset wins even when a later frame in the same chunk is running or waiting', async state => {
  const feed = await open();
  await feed.send([3, 'reset', { ...done, state }], [4, 'reset', { ...waiting, sequence: 4 }], [5, 'text', { delta: 'obsolete' }]);
  await approve(); await stop();
  expect(tail()).toEqual({ ...done, state });
  expect(posts()).toEqual([]);
});

it.each(terminal)('late Stop receipt cannot reactivate %s, fetch stale output, or replace its error', async state => {
  const feed = await open();
  const late = deferred<AgentRun>();
  api.raw.mockReturnValueOnce(late.promise);
  const request = stop();
  await feed.send([3, 'reset', { ...done, state }]);
  late.resolve({ ...waiting, sequence: 2, stop_requested: true });
  await request;
  expect(tail()).toEqual({ ...done, state });
  expect(current()).toMatchObject({ resolving: null, error: null });
  expect(api.raw).toHaveBeenCalledTimes(3);
});

it.each(['stop', 'allow', 'deny'])('a lost %s response after SSE completion is not a new failure', async action => {
  const feed = await open();
  const late = deferred<AgentRun>();
  api.raw.mockReturnValueOnce(late.promise);
  const request = action === 'stop' ? stop() : approve(action === 'allow');
  await feed.send([3, 'reset', done]);
  late.reject(failure(502));
  await request;
  expect(current()).toMatchObject({ runs: [done], error: null, resolving: null });
  expect(posts()).toHaveLength(1);
});

it.each([true, false])('reconciles a lost approval (%s) without POSTing the decision a second time', async allow => {
  await open();
  api.raw.mockRejectedValueOnce(failure(504)).mockResolvedValueOnce(done);
  await approve(allow);
  expect(tail()).toEqual(done);
  expect(current().error).toBeNull();
  await approve(!allow);
  expect(posts()).toHaveLength(1);
});

it.each([true, false])('restart does not authorize a tool; explicit retry keeps the %s decision token', async allow => {
  await open();
  api.raw.mockRejectedValueOnce(failure(502)).mockResolvedValueOnce(waiting);
  await approve(allow);
  pool.dispose();
  library = new AdeLibraryStore('race');
  pool = new AdeMachinePool(library);
  pool.setCurrentUserId('me');
  await open();
  expect(posts()).toHaveLength(1);
  api.raw.mockResolvedValueOnce(done);
  await approve(allow);
  expect(posts()).toHaveLength(2);
  expect(posts()[1]![1].body).toBe(posts()[0]![1].body);
});

it.each([true, false])('explicit retry of an unconfirmed decision (%s) reuses its decision id', async allow => {
  await open();
  api.raw.mockRejectedValueOnce(failure(502)).mockResolvedValueOnce(waiting);
  await approve(allow);
  expect(current().error).toBeTruthy();
  expect(posts()).toHaveLength(1);
  api.raw.mockResolvedValueOnce(done);
  await approve(allow);
  const decisions = posts().map(([, opts]) => JSON.parse(opts.body));
  expect(decisions).toEqual([{ decision_id: expect.any(String), allow }, decisions[0]]);
  expect(tail()).toEqual(done);
});

it.each(['stopping', 'queued', 'publishing', 'wrong-call', 'wrong-project', 'wrong-run', 'teammate'])('rejects non-actionable approval: %s', async reason => {
  await open({ ...waiting, stop_requested: reason === 'stopping',
    state: reason === 'queued' || reason === 'publishing' ? reason : 'waiting_approval',
    session_owner_user_id: reason === 'teammate' ? 'someone' : 'me' });
  await pool.approveTool(id, reason === 'wrong-project' ? 'elsewhere' : project,
    reason === 'wrong-run' ? 'old' : waiting.id, reason === 'wrong-call' ? 'old' : 'edit', true);
  if (reason === 'teammate') await stop();
  expect(posts()).toEqual([]);
});

it.each(['remove', 'delete', 'dispose'])('ignores an approval receipt after %s and never restarts observation', async op => {
  await open();
  const late = deferred<AgentRun>();
  api.raw.mockReturnValueOnce(late.promise);
  const request = approve();
  if (op === 'remove') library.removeMachine(project);
  if (op === 'delete') library.deleteCard(library.getSnapshot().active.cardId!);
  if (op === 'dispose') pool.dispose();
  const before = pool.getSnapshot().revision;
  late.resolve({ ...waiting, sequence: 2 });
  await request;
  expect(pool.getSnapshot().revision).toBe(before);
  expect(api.raw).toHaveBeenCalledTimes(3);
  expect(api.stream.mock.calls[0]![1].signal.aborted).toBe(true);
});

it('retains Stop intent when the following snapshot still reports the old waiting tool', async () => {
  await open();
  api.raw.mockResolvedValueOnce({ ...waiting, stop_requested: true }).mockResolvedValueOnce(waiting);
  await stop(); await approve(); await stop();
  expect(posts()).toHaveLength(1);
  expect(tail()?.stop_requested).toBe(true);
});

it('does not re-grant from a repeated waiting snapshot after a successful decision', async () => {
  await open();
  const accepted = makeRun({ sequence: 2, state: 'running', tools: [{ ...waiting.tools![0]!, state: 'approved' }] });
  api.raw.mockResolvedValueOnce(accepted).mockResolvedValueOnce({ ...waiting, sequence: 2 });
  await approve(); await approve();
  expect(posts()).toHaveLength(1);
  expect(tail()).toEqual(accepted);
});

it('retry cancels automatic backoff; only the replacement stream writes the draft’s session', async () => {
  const first = await open();
  first.fail(); await tick();
  expect(current().reconnecting).toBe(true);
  const next = stream();
  api.raw.mockResolvedValueOnce([waiting]).mockResolvedValueOnce(waiting);
  await pool.retry(selected());
  await vi.advanceTimersByTimeAsync(32000);
  expect(api.stream).toHaveBeenCalledTimes(2);
  expect(api.stream.mock.calls[0]![1].signal.aborted).toBe(true);
  await next.send([3, 'reset', done]);
  expect(current()).toMatchObject({ runs: [done], reconnecting: false, error: null });
  expect(posts()).toEqual([]);
});

it.each([401, 403, 404])('stops on stream status %i without an automatic retry storm', async status => {
  api.raw.mockResolvedValueOnce([waiting]).mockResolvedValueOnce(waiting);
  api.stream.mockRejectedValueOnce(failure(status));
  await pool.loadSession(id, project, session.id);
  await vi.advanceTimersByTimeAsync(60000);
  expect(api.stream).toHaveBeenCalledTimes(1);
  expect(current()).toMatchObject({ reconnecting: false, error: `status ${status}` });
});

it.each([401, 403, 404])('does not fall through from a rejected snapshot (%i) to stale session-cursor SSE', async status => {
  api.raw.mockResolvedValueOnce([waiting]).mockRejectedValueOnce(failure(status));
  await pool.loadSession(id, project, session.id);
  expect(api.stream).not.toHaveBeenCalled();
  expect(current().error).toBe(`status ${status}`);
});

it.each([401, 403, 404])('drops cached private text after history status %i, including on remount', async status => {
  api.raw.mockResolvedValueOnce([done]).mockRejectedValue(failure(status));
  await pool.loadSession(id, project, session.id);
  await pool.loadSession(id, project, session.id);
  expect(current().runs).toEqual([]);
  const pending = pool.loadSession(id, project, session.id);
  expect(current().runs).toEqual([]);
  await pending;
});

it('sends the last confirmed cursor through exponential backoff and releases all timers on deletion', async () => {
  api.raw.mockResolvedValueOnce([waiting]).mockResolvedValueOnce(waiting);
  api.stream.mockRejectedValue(failure(503));
  await pool.loadSession(id, project, session.id);
  for (const [index, ms] of [1000, 2000, 4000, 8000, 16000, 30000, 30000].entries()) {
    await vi.advanceTimersByTimeAsync(ms - 1);
    expect(api.stream).toHaveBeenCalledTimes(index + 1);
    await vi.advanceTimersByTimeAsync(1);
    expect(api.stream.mock.calls[index + 1]![0]).toContain('after=1&session_id=session-1');
  }
  library.removeMachine(project);
  await tick();
  expect(vi.getTimerCount()).toBe(0);
  expect(pool.getSnapshot().transcripts).toEqual({});
});

it('handles a gap whose snapshot is behind without silently dropping the missing fragment', async () => {
  const feed = await open(makeRun({ state: 'running', sequence: 1, snapshot: { text: 'a' } }));
  api.raw.mockResolvedValueOnce(makeRun({ state: 'running', sequence: 2, snapshot: { text: 'ab' } }));
  await feed.send([3, 'text', { delta: 'c' }], [4, 'text', { delta: 'd' }]);
  expect(tail()?.snapshot.text).toBe('abcd');
});

it('applies duplicate and out-of-order Unicode deltas once across arbitrary stream chunk boundaries', async () => {
  const feed = await open(makeRun({ state: 'running', sequence: 1 }));
  let text = '';
  for (let seq = 2; seq <= 81; seq++) {
    const delta = ['组', '🌏', 'e\u0301', '```', '\n'][seq % 5]!;
    text = seq % 19 === 0 ? 'reset' : text + delta;
    await feed.send([seq - 1, 'text', { delta: 'stale' }],
      seq % 19 === 0 ? [seq, 'text_reset', { text }] : [seq, 'text', { delta }], [seq, 'text', { delta: 'dup' }]);
    expect(tail()?.snapshot.text, `seq=${seq}`).toBe(text);
  }
  expect(api.raw).toHaveBeenCalledTimes(2);
});

it('keeps six streams and drafts independent through reparent, detach, pane close and completion', async () => {
  library.mergeRemoteSessions(project, Array.from({ length: 6 }, (_, i) => ({ ...session, id: `s${i}` })));
  const cards = library.getSnapshot().cards.filter(c => c.focusedSessionId !== id);
  const feeds = [];
  for (const [i, card] of cards.entries()) {
    const local = card.focusedSessionId;
    const run = { ...waiting, id: `r${i}`, session_id: `s${i}` };
    const feed = await open(run, local);
    pool.setDraft(local, project, `draft-${i}`);
    feeds.push({ feed, local, run });
    if (i) expect(library.combineCards(cards[0]!.id, card.id)).toBe(true);
  }
  const card = cards[0]!;
  library.extractPaneToCard(card.id, feeds[3]!.local);
  library.closeSessionPane(card.id, feeds[1]!.local);
  for (const i of [5, 2, 1, 4, 0, 3]) {
    const { local, feed, run } = feeds[i]!;
    await feed.send([2, 'text', { delta: `reply-${i}` }]);
    expect(pool.getTranscript(local).runs[0]?.snapshot.text).toBe(`reply-${i}`);
    await feed.send([3, 'reset', { ...done, id: run.id, session_id: run.session_id, snapshot: { text: `done-${i}` } }]);
  }
  for (const [i, { local }] of feeds.entries()) {
    expect(pool.getTranscript(local)).toMatchObject({ draft: `draft-${i}`, runs: [{ id: `r${i}`, snapshot: { text: `done-${i}` } }] });
  }
  expect(api.stream).toHaveBeenCalledTimes(6);
  expect(posts()).toEqual([]);
});
