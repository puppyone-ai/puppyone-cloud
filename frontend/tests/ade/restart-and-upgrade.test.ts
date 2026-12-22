import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import { AdeMachinePool } from '@/features/ade/store/machinePool';
import { LIBRARY_STORAGE_KEY } from '@/features/ade/store/libraryPersistence';
import { listLeafSessionIds } from '@/features/ade/store/paneTree';
import { makeRun, session } from '../agent/fixtures';

const api = vi.hoisted(() => ({ raw: vi.fn(), stream: vi.fn() }));
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: api.raw, apiStreamRequest: api.stream }));
const project = 'project-1';
let library: AdeLibraryStore;
let pool: AdeMachinePool;
function boot(account = 'a') {
  pool?.dispose();
  library = new AdeLibraryStore(account);
  pool = new AdeMachinePool(library);
  pool.setCurrentUserId(account);
}
function launcher() { return library.createBlankCard(project).sessions[0]!; }
const posts = () => api.raw.mock.calls.filter(([url]) => url.endsWith('/turns'));
beforeEach(() => {
  vi.useFakeTimers(); sessionStorage.clear(); localStorage.clear(); api.raw.mockReset(); api.stream.mockReset(); boot();
});
afterEach(() => { pool.dispose(); vi.restoreAllMocks(); vi.useRealTimers(); });

async function interrupt(continued = false) {
  if (continued) library.mergeRemoteSessions(project, [session]);
  const ref = continued ? library.getSnapshot().cards[0]!.sessions[0]! : launcher();
  if (continued) {
    api.raw.mockResolvedValueOnce([makeRun({ provider_id: 'codex', state: 'succeeded', id: 'previous' })]);
    await pool.loadSession(ref.id, project, session.id);
  } else pool.setSessionProvider(ref.id, 'byo', 'codex');
  pool.setDraft(ref.id, project, 'first');
  let respond!: (run: ReturnType<typeof makeRun>) => void;
  api.raw.mockResolvedValueOnce({ personal_agent: { id: 'vm', state: 'running' } })
    .mockReturnValueOnce(new Promise(resolve => { respond = resolve; }));
  const message = { localSessionId: ref.id, projectId: project, remoteSessionId: ref.remoteSessionId,
    cardId: library.getSnapshot().cards[0]!.id, agentId: null, prompt: 'first', isTeamProject: false };
  const sending = pool.sendMessage(message);
  await vi.advanceTimersByTimeAsync(0);
  const { request_id } = JSON.parse(posts()[0]![1].body);
  const run = makeRun({ request_id, state: 'succeeded', prompt: 'first', snapshot: { text: 'accepted' } });
  pool.setDraft(ref.id, project, 'second');
  boot();
  respond(run);
  expect(await sending).toBe(false);
  const recovered = continued ? library.getSnapshot().cards[0]!.sessions[0]! : launcher();
  return { ref, recovered, run, message };
}

it.each([true, false])('GET-only crash recovery, newer text retained, continued=%s', async continued => {
  const { ref, recovered, run } = await interrupt(continued);
  expect(recovered.id).toBe(ref.id);
  api.raw.mockResolvedValueOnce(run);
  await Promise.all([pool.restoreSubmission(recovered), pool.restoreSubmission(recovered)]);
  expect(posts()).toHaveLength(1);
  expect(api.raw.mock.calls.filter(([url]) => url.endsWith(`/requests/${run.request_id}`))).toHaveLength(1);
  expect(pool.getTranscript(ref.id)).toMatchObject({ draft: 'second', sessionId: run.session_id, runs: [run] });
  expect(library.getSnapshot().cards[0]!.sessions[0]!.remoteSessionId).toBe(run.session_id);
  boot();
  expect(await pool.restoreSubmission(library.getSnapshot().cards[0]!.sessions[0]!)).toBe(false);
});

it.each([401, 403, 404, 503, 'offline', 'wrong receipt', 'wrong session'])('reload never auto-POSTs on %s', async status => {
  const { recovered, run } = await interrupt(true);
  if (status === 'wrong session') api.raw.mockResolvedValueOnce({ ...run, session_id: 'elsewhere' });
  else if (status === 'wrong receipt') api.raw.mockResolvedValueOnce({ ...run, request_id: 'different' });
  else api.raw.mockRejectedValueOnce(Object.assign(new Error('lost'), { status }));
  await pool.restoreSubmission(recovered);
  expect(posts()).toHaveLength(1);
  expect(pool.getTranscript(recovered.id)).toMatchObject({ submitting: false, draft: 'second', runs: [] });
  api.raw.mockResolvedValueOnce(run);
  await pool.retry(recovered);
  expect(pool.getTranscript(recovered.id).runs).toEqual([run]);
  expect(posts()).toHaveLength(1);
});

it('a missing Host receipt warns before resending and does not orphan the launcher draft', async () => {
  const { recovered } = await interrupt();
  api.raw.mockRejectedValueOnce(Object.assign(new Error('missing'), { status: 404, detail: { data: { code: 'host_receipt_not_found' } } }));
  await pool.restoreSubmission(recovered);
  expect(pool.getTranscript(recovered.id).error).toMatch(/check before resending/i);
  boot();
  expect(pool.getTranscript(launcher().id).draft).toBe('second');
  expect(posts()).toHaveLength(1);
});

it('a late active receipt cannot rewind a run already completed in history after restart', async () => {
  const { recovered, run } = await interrupt(true);
  api.raw.mockResolvedValueOnce([run]).mockResolvedValueOnce({ ...run, state: 'running', sequence: 50 });
  await pool.loadSession(recovered.id, project, run.session_id);
  await pool.restoreSubmission(recovered);
  expect(pool.getTranscript(recovered.id).runs).toEqual([run]);
  expect(api.stream).not.toHaveBeenCalled();
});

it('moving an unsent draft through Place before restart updates only that computer', () => {
  const ref = launcher();
  pool.setDraft(ref.id, project, 'on target only');
  library.retargetBlankSession(library.getSnapshot().cards[0]!.id, ref.id, 'other');
  boot();
  expect(pool.getTranscript(launcher().id).draft).toBe('');
  expect(pool.getTranscript(library.createBlankCard('other').focusedSessionId).draft).toBe('on target only');
});

it('a fresh Submit cannot bypass an unresolved receipt after reload', async () => {
  const { run, message } = await interrupt();
  api.raw.mockResolvedValueOnce(run);
  await pool.sendMessage({ ...message, prompt: 'second' });
  expect(posts()).toHaveLength(1);
  expect(pool.getTranscript(message.localSessionId)).toMatchObject({ draft: 'second', runs: [run] });
});

it('restores only the same account and machine and never puts pending text in localStorage', async () => {
  const { ref, run } = await interrupt();
  expect(JSON.stringify(localStorage)).not.toContain('second');
  boot('b');
  expect(pool.getTranscript(ref.id).draft).toBe('');
  expect(launcher().id).not.toBe(ref.id);
  boot();
  expect(library.createBlankCard('other').focusedSessionId).not.toBe(ref.id);
  expect(launcher().id).toBe(ref.id);
  api.raw.mockResolvedValueOnce(run);
  await pool.restoreSubmission(ref);
  expect(pool.getTranscript(ref.id).runs).toEqual([run]);
});

it.each(['quota', 'disabled'])('storage %s does not break a healthy turn', async failure => {
  vi.spyOn(Storage.prototype, failure === 'quota' ? 'setItem' : 'getItem').mockImplementation(() => { throw new Error('blocked'); });
  boot();
  const ref = launcher();
  pool.setDraft(ref.id, project, 'work');
  pool.setSessionProvider(ref.id, 'byo', 'codex');
  api.raw.mockResolvedValueOnce({ personal_agent: { id: 'vm', state: 'running' } })
    .mockImplementationOnce(async (_, opts) => makeRun({ ...JSON.parse(opts.body), state: 'succeeded' }));
  expect(await pool.sendMessage({ localSessionId: ref.id, projectId: project, remoteSessionId: null,
    cardId: library.getSnapshot().cards[0]!.id, agentId: null, prompt: 'work', isTeamProject: false })).toBe(true);
});

it('history refresh after restart must not clear the draft when creating the first loading frame', async () => {
  library.mergeRemoteSessions(project, [session]);
  const id = library.getSnapshot().cards[0]!.focusedSessionId;
  pool.setDraft(id, project, 'next line');
  boot();
  api.raw.mockResolvedValueOnce([makeRun({ state: 'succeeded' })]);
  await pool.loadSession(id, project, session.id);
  expect(pool.getTranscript(id).draft).toBe('next line');
});

const key = `${LIBRARY_STORAGE_KEY}:a`;
it.each(['null', 'undefined', '[]', '{}', '{bad', '{"cards":[null,{},7]}'])('opens on invalid older library: %s', raw => {
  localStorage.setItem(key, raw);
  boot();
  expect(library.getSnapshot().cards).toEqual([]);
  expect(launcher().id).toBeTruthy();
});

it.each(['missing layout', 'wrong leaf', 'duplicate leaf', 'missing focus', 'missing session', 'cross-machine', 'duplicate local', 'deep tree', 'unknown kind', 'invalid ratio', 'missing title'])('salvages valid neighboring cards and repairs %s', damage => {
  library.mergeRemoteSessions(project, [session, { ...session, id: 'other' }]);
  const data = JSON.parse(localStorage.getItem(key)!);
  const [card, other] = data.cards;
  const original = card.focusedSessionId;
  if (damage === 'missing layout') delete card.layout;
  if (damage === 'missing focus') delete card.focusedSessionId;
  if (damage === 'wrong leaf') card.layout.sessionId = 'gone';
  if (damage === 'unknown kind') card.layout.kind = 'future';
  if (damage === 'missing title') delete card.title;
  if (damage === 'missing session') card.sessions.push(null);
  if (damage === 'duplicate local') other.sessions[0].id = original;
  if (damage === 'cross-machine') card.sessions.push({ ...other.sessions[0], projectId: 'elsewhere' });
  if (damage === 'duplicate leaf' || damage === 'invalid ratio' || damage === 'deep tree') {
    for (let i = 0; i < (damage === 'deep tree' ? 90 : 1); i++) {
      card.layout = { kind: 'split', axis: 'horizontal', ratio: damage === 'invalid ratio' ? 'oops' : 0.5,
        first: card.layout, second: { kind: 'leaf', sessionId: original } };
    }
  }
  localStorage.setItem(key, JSON.stringify(data));
  boot();
  const cards = library.getSnapshot().cards;
  expect(cards).toHaveLength(2);
  expect(new Set(cards.flatMap(c => c.sessions.map(s => s.id))).size).toBe(2);
  for (const c of cards) {
    expect(c.sessions).toHaveLength(1);
    expect(c.focusedSessionId).toBe(c.sessions[0]!.id);
    expect(c.layout.kind).toBe('leaf');
    expect(listLeafSessionIds(c.layout)).toEqual([c.focusedSessionId]);
    expect(c.title === null || typeof c.title === 'string').toBe(true);
  }
});
