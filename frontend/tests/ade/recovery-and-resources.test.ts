import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import { AdeMachinePool } from '@/features/ade/store/machinePool';
import { loadPersistedDrafts, loadPersistedSwrCache } from '@/features/ade/store/machinePoolHelpers';
import { makeRun, session } from '../agent/fixtures';

const api = vi.hoisted(() => ({ raw: vi.fn(), stream: vi.fn() }));
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: api.raw, apiStreamRequest: api.stream }));
const project = 'project-1';
const workspace = (state: string, project_id = project) => ({ workspace: { id: 'wb', generation: '1', project_id, state } });
const agent = (state: string, pid = project) => ({ personal_agent: workspace(state, pid).workspace });
let library: AdeLibraryStore;
let pool: AdeMachinePool;
const cards = () => library.getSnapshot().cards;
const calls = (suffix: string) => api.raw.mock.calls.filter(([url]) => url.endsWith(suffix));
const tick = () => vi.advanceTimersByTimeAsync(0);
const image = (id: string) => ({ id, name: id, previewUrl: `blob:${id}`, mimeType: 'image/png' as const, dataBase64: 'YQ==', sizeBytes: 1 });
function send() {
  const card = cards()[0]!;
  return pool.sendMessage({ cardId: card.id, localSessionId: card.focusedSessionId, projectId: project,
    remoteSessionId: card.sessions[0]!.remoteSessionId, agentId: null, prompt: 'important', isTeamProject: false });
}
beforeEach(() => {
  localStorage.clear(); sessionStorage.clear(); vi.useFakeTimers();
  api.raw.mockReset(); api.stream.mockReset();
  library = new AdeLibraryStore('recovery');
  pool = new AdeMachinePool(library);
  pool.setCurrentUserId('owner');
});
afterEach(() => { pool.dispose(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it.each(['retained', 'cleanup_pending', 'foreign', '401', '403', '503'])('preserves input and does not POST a turn after wake failure %s', async problem => {
  const id = library.createBlankCard(project).focusedSessionId;
  pool.setDraft(id, project, 'important');
  if (Number(problem)) api.raw.mockRejectedValueOnce(Object.assign(new Error('unavailable'), { status: Number(problem) }));
  else api.raw.mockResolvedValueOnce(problem === 'foreign' ? agent('running', 'other') : agent(problem));
  expect(await send()).toBe(false);
  expect(calls('/turns')).toEqual([]);
  expect(pool.getTranscript(id)).toMatchObject({ submitting: false, waking: false, pending: null, draft: 'important', error: expect.any(String) });
  expect(pool.getSnapshot().agentCompute?.[project]?.status).toBe('failed');
});

it.each(['allocating', 'checking_files', 'resuming', 'connecting', 'initializing'])('coalesces wake during %s without duplicate start', async phase => {
  api.raw.mockResolvedValueOnce(workspace(phase)).mockResolvedValueOnce(workspace('running'));
  const result = await Promise.all(Array.from({ length: 6 }, () => pool.ensureWorkbench(project)));
  expect(result).toEqual(Array(6).fill('wb'));
  expect(api.raw).toHaveBeenCalledTimes(2);
  expect(api.raw.mock.calls.some(([, opt]) => opt?.method === 'POST')).toBe(false);
});

it('times out at the polling budget, unlocks the session and allows a later explicit wake', async () => {
  library.createBlankCard(project);
  api.raw.mockResolvedValue(agent('connecting'));
  const pending = send();
  await vi.advanceTimersByTimeAsync(180000);
  expect(await pending).toBe(false);
  expect(pool.getSnapshot().agentCompute?.[project]).toMatchObject({ status: 'failed', message: expect.stringMatching(/Timed out/) });
  expect(calls('/turns')).toEqual([]);
  api.raw.mockResolvedValueOnce(workspace('running'));
  expect(await pool.ensureWorkbench(project)).toBe('wb');
});

it.each(['typing', 'poll', 'paused', 'sync', 'dispose'])('machine removal or sign-out invalidates a pending %s operation', async stage => {
  const card = library.createBlankCard(project);
  let finish!: (value: unknown) => void;
  const late = new Promise(resolve => { finish = resolve; });
  let pending: Promise<unknown> | undefined;
  if (stage === 'typing') pool.setDraft(card.focusedSessionId, project, 'start');
  else if (stage === 'sync' || stage === 'dispose') {
    api.raw.mockResolvedValueOnce([]).mockReturnValueOnce(late);
    pending = pool.syncMachineSessions(project);
  } else {
    api.raw.mockReturnValueOnce(late).mockResolvedValue(workspace('running'));
    pending = pool.ensureWorkbench(project);
  }
  if (stage === 'dispose') pool.dispose();
  else library.removeMachine(project);
  finish(stage === 'sync' || stage === 'dispose' ? [session] : workspace(stage === 'poll' ? 'connecting' : 'paused'));
  await tick();
  await vi.advanceTimersByTimeAsync(2000);
  await pending;
  expect(cards().flatMap(c => c.sessions).some(s => s.remoteSessionId)).toBe(false);
  const expected = { typing: 0, sync: 3, dispose: 3, poll: 1, paused: 1 };
  expect(api.raw).toHaveBeenCalledTimes(expected[stage as keyof typeof expected]);
  expect(pool.getComputeState(project).status).toBe('cold');
  expect(vi.getTimerCount()).toBe(0);
});

it('a failed refresh is not an authoritative empty page that removes shared chats', async () => {
  library.mergeRemoteSessions(project, [{ ...session, owner_user_id: 'other' }]);
  api.raw.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('offline'));
  await pool.syncMachineSessions(project, true);
  expect(cards()).toHaveLength(1);
  expect(await send()).toBe(false);
  expect(calls('/turns')).toEqual([]);
});

it.each(['text', 'attachment', 'failed submission'])('keeps a touched launcher’s %s on its computer when switching away and back', async kind => {
  const a = library.createBlankCard(project);
  const id = a.focusedSessionId;
  if (kind === 'attachment') pool.addAttachments(id, [{ ...image('private'), previewUrl: '' }]);
  else pool.setDraft(id, project, 'draft A');
  if (kind === 'failed submission') {
    api.raw.mockResolvedValueOnce(agent('running')).mockRejectedValueOnce(new Error('Not acknowledged'));
    expect(await send()).toBe(false);
  }
  library.mergeRemoteSessions('other', [session]);
  library.selectCard(cards().find(c => c.projectId === 'other')!.id);
  const b = library.createBlankCard('other');
  expect(b.focusedSessionId).not.toBe(id);
  expect(pool.getTranscript(b.focusedSessionId)).toMatchObject({ draft: '', attachments: [] });
  pool.setDraft(b.focusedSessionId, 'other', 'draft B');
  expect(library.createBlankCard(project).focusedSessionId).toBe(id);
  expect(pool.getTranscript(b.focusedSessionId).draft).toBe('draft B');
  if (kind === 'attachment') expect(pool.getTranscript(id).attachments[0]?.id).toBe('private');
  else expect(pool.getTranscript(id).draft).toBe('draft A');
  if (kind === 'failed submission') expect(pool.getTranscript(id).error).toBe('Not acknowledged');
});

it.each(['delete', 'dispose', 'discard', 'space', 'remove'])('releases every accepted and excess object URL exactly once on %s', op => {
  const revoke = vi.fn();
  vi.stubGlobal('URL', class extends URL { static revokeObjectURL = revoke; });
  const blank = library.createBlankCard(project);
  const id = blank.focusedSessionId;
  pool.addAttachments(id, ['a', 'b', 'c'].map(image));
  pool.addAttachments(id, ['d', 'e'].map(image));
  expect(pool.getTranscript(id).attachments.map(a => a.id)).toEqual(['a', 'b', 'c', 'd']);
  pool.removeAttachment(id, 'c');
  if (op === 'delete') library.deleteCard(blank.id);
  if (op === 'dispose') pool.dispose();
  if (op === 'space') library.deleteSessionGroup(library.createSessionGroup(project, 'space', blank.id).id);
  if (op === 'remove') library.removeMachine(project);
  if (op === 'discard') {
    for (const attachment of pool.getTranscript(id).attachments) pool.removeAttachment(id, attachment.id);
    library.mergeRemoteSessions(project, [session]);
    library.selectCard(cards().find(c => c.id !== blank.id)!.id);
  }
  pool.addAttachments(id, [image('late')]);
  if (op !== 'dispose') expect(pool.getSnapshot().transcripts[id]).toBeUndefined();
  pool.dispose();
  expect(revoke.mock.calls.flat().sort()).toEqual(['blob:a', 'blob:b', 'blob:c', 'blob:d', 'blob:e', 'blob:late']);
});

it('persists only bounded history and draft tails after repeated switching', async () => {
  for (let i = 0; i < 70; i++) {
    const sid = `session-${i}`;
    library.mergeRemoteSessions(project, [{ ...session, id: sid }]);
    const card = cards().at(-1)!;
    library.selectCard(card.id);
    pool.setDraft(card.focusedSessionId, project, `draft-${i}`);
    api.raw.mockResolvedValueOnce(Array.from({ length: 25 }, (_, j) => makeRun({
      id: `${i}-${j}`, session_id: sid, state: 'succeeded', snapshot: { text: `answer-${j}` },
    })));
    await pool.loadSession(card.focusedSessionId, project, sid);
  }
  const cache = loadPersistedSwrCache();
  expect(cache.size).toBe(16);
  for (const runs of cache.values()) {
    expect(runs).toHaveLength(20);
    expect(runs.at(-1)?.snapshot.text).toBe('answer-24');
  }
  expect(Object.values(loadPersistedDrafts())).toEqual(Array.from({ length: 32 }, (_, i) => `draft-${i + 38}`));
  await tick(); // jsdom also schedules a storage event for every persistence write
  expect(vi.getTimerCount()).toBe(0); // Drafts no longer schedule a speculative wake.
  pool.dispose();
  expect(vi.getTimerCount()).toBe(0);
});

it.each(['resolve', 'reject'])('pagination cannot overwrite refreshed history on late %s', async outcome => {
  library.mergeRemoteSessions(project, [session]);
  const id = cards()[0]!.focusedSessionId;
  const load = () => pool.loadSession(id, project, session.id);
  const earlier = makeRun({ state: 'succeeded', id: 'older', created_at: '2020-01-01' });
  const newest = makeRun({ state: 'succeeded', id: 'newest' });
  let finish!: () => void;
  api.raw.mockResolvedValueOnce(Array.from({ length: 100 }, (_, j) => ({ ...newest, id: `old-${j}` })))
    .mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'resolve' ? resolve([earlier]) : reject(new Error('old error'));
    })).mockResolvedValueOnce([newest]);
  await load();
  const page = pool.loadEarlierRuns(id, project, session.id);
  await load();
  finish(); await page;
  expect(pool.getTranscript(id)).toMatchObject({ error: null, loading: false, runs: [newest] });
});

it('retains the original receipt marker across a temporary loss of read permission', async () => {
  const ref = library.createBlankCard(project).sessions[0]!;
  api.raw.mockResolvedValueOnce(agent('running')).mockRejectedValueOnce(new Error('receipt lost'));
  expect(await send()).toBe(false);
  const requestId = library.recovery.pending(ref)!;
  expect(requestId).toBeTruthy();
  api.raw.mockRejectedValueOnce(Object.assign(new Error('permission revoked'), { status: 403 }));
  await pool.retry(ref);
  expect(pool.getTranscript(ref.id)).toMatchObject({ pending: null, submitting: false, waking: false });
  expect(library.recovery.pending(ref)).toBe(requestId);
  api.raw.mockResolvedValueOnce(makeRun({ state: 'succeeded', request_id: requestId }));
  await pool.retry(ref);
  expect(calls('/turns')).toHaveLength(1);
  expect(calls(`/requests/${requestId}`)).toHaveLength(2);
  expect(pool.getTranscript(ref.id).runs[0]?.state).toBe('succeeded');
});

it.each(['succeeded', 'outcome_unknown', 'conflict'] as const)('lost submission recovers %s once even under double retry', async state => {
  const blank = library.createBlankCard(project);
  let requestId = '';
  api.raw.mockResolvedValueOnce(agent('running')).mockImplementationOnce((_, opts) => {
    requestId = JSON.parse(opts.body).request_id;
    throw new Error('receipt lost');
  });
  expect(await send()).toBe(false);
  api.raw.mockResolvedValueOnce(makeRun({ state, request_id: requestId }));
  await Promise.all([pool.retry(blank.sessions[0]!), pool.retry(blank.sessions[0]!)]);
  expect(calls('/turns')).toHaveLength(1);
  expect(calls(`/requests/${requestId}`)).toHaveLength(1);
  expect(pool.getTranscript(blank.focusedSessionId).runs.at(-1)?.state).toBe(state);
});
