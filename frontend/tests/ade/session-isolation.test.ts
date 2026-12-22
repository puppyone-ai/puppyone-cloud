import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import { AdeMachinePool } from '@/features/ade/store/machinePool';
import type { AgentRun } from '@/features/agent/runtime/types';
import { eventResponse, makeRun, session } from '../agent/fixtures';

const api = vi.hoisted(() => ({ raw: vi.fn(), stream: vi.fn() }));
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: api.raw, apiStreamRequest: api.stream }));

let library: AdeLibraryStore;
let pool: AdeMachinePool;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { resolve, promise };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  api.raw.mockReset();
  api.stream.mockReset();
  library = new AdeLibraryStore('isolation');
  pool = new AdeMachinePool(library);
});
afterEach(() => {
  pool.dispose();
  vi.useRealTimers();
});

function importChat(project = 'project-1', remoteId = session.id) {
  library.mergeRemoteSessions(project, [{ ...session, id: remoteId }]);
  return library.getSnapshot().cards.find(c => c.projectId === project && c.sessions[0]?.remoteSessionId === remoteId)!;
}

it('does not flash the cached transcript of machine A while B loads an identically named session', async () => {
  const a = importChat();
  const b = importChat('project-2');
  const pending = deferred<AgentRun[]>();
  api.raw.mockResolvedValueOnce([makeRun({ state: 'succeeded', snapshot: { text: 'A only' } })])
    .mockReturnValueOnce(pending.promise);
  await pool.loadSession(a.focusedSessionId, a.projectId, session.id);
  const opened = pool.loadSession(b.focusedSessionId, b.projectId, session.id);
  expect(pool.getTranscript(b.focusedSessionId).runs).toEqual([]);
  pending.resolve([makeRun({ project_id: 'project-2', state: 'succeeded', snapshot: { text: 'B only' } })]);
  await opened;
  expect(pool.getTranscript(b.focusedSessionId).runs[0]?.snapshot.text).toBe('B only');
  expect(pool.getTranscript(a.focusedSessionId).runs[0]?.snapshot.text).toBe('A only');
});

it('never paints a previous account’s cached history while the same project is authorizing', async () => {
  pool.setCurrentUserId('first');
  const original = importChat();
  api.raw.mockResolvedValueOnce([makeRun({ state: 'succeeded', snapshot: { text: 'first user only' } })]);
  await pool.loadSession(original.focusedSessionId, original.projectId, session.id);
  pool.dispose();
  library = new AdeLibraryStore('another-account');
  pool = new AdeMachinePool(library);
  pool.setCurrentUserId('second');
  const next = importChat();
  api.raw.mockRejectedValueOnce(Object.assign(new Error('not allowed'), { status: 403 }));
  const read = pool.loadSession(next.focusedSessionId, next.projectId, session.id);
  expect(pool.getTranscript(next.focusedSessionId).runs).toEqual([]);
  await read;
  expect(pool.getTranscript(next.focusedSessionId).runs).toEqual([]);
  expect(pool.getTranscript(next.focusedSessionId).error).toBe('not allowed');
});

it('a late history response cannot undo a newer refresh', async () => {
  const card = importChat();
  const slow = deferred<AgentRun[]>();
  api.raw.mockReturnValueOnce(slow.promise).mockResolvedValueOnce([makeRun({ state: 'succeeded', sequence: 7 })]);
  const load = () => pool.loadSession(card.focusedSessionId, card.projectId, session.id);
  const old = load();
  await load();
  slow.resolve([makeRun({ state: 'running', sequence: 1 })]);
  await old;
  expect(pool.getTranscript(card.focusedSessionId).runs[0]?.sequence).toBe(7);
  expect(api.stream).not.toHaveBeenCalled();
});

it('a removed card cannot be restored by a pending read, including after reopening the library', async () => {
  const card = importChat();
  const id = card.focusedSessionId;
  const slow = deferred<AgentRun[]>();
  api.raw.mockReturnValueOnce(slow.promise);
  pool.setDraft(id, card.projectId, 'private draft');
  const opened = pool.loadSession(id, card.projectId, session.id);
  library.deleteCard(card.id);
  expect(api.raw.mock.calls[0]![1].signal.aborted).toBe(true);
  slow.resolve([makeRun({ state: 'running' })]);
  await opened;
  expect(api.stream).not.toHaveBeenCalled();
  expect(pool.getSnapshot().transcripts[id]).toBeUndefined();
  pool.dispose();
  pool = new AdeMachinePool(new AdeLibraryStore('isolation'));
  expect(pool.getTranscript(id).draft).toBe('');
});

it('uses the Host submission ID rather than history turn ID for a live Slack snapshot', async () => {
  const card = importChat();
  api.raw.mockResolvedValueOnce([makeRun({ id: 'agent-turn', request_id: 'host-run-42', state: 'running' })])
    .mockResolvedValueOnce(makeRun({ id: 'host-run-42', state: 'succeeded' }));
  await pool.loadSession(card.focusedSessionId, card.projectId, session.id);
  expect(api.raw.mock.calls[1][0]).toContain('/runs/host-run-42?session_id=session-1');
  expect(pool.getTranscript(card.focusedSessionId).runs[0]?.state).toBe('succeeded');
});

it('uses the run cursor rather than the much larger persisted session cursor on reconnect', async () => {
  const card = importChat();
  api.raw.mockResolvedValueOnce([makeRun({ state: 'running', sequence: 200 })])
    .mockResolvedValueOnce(makeRun({ state: 'running', sequence: 2 }));
  api.stream.mockResolvedValueOnce(eventResponse(['id: 3\nevent: text\ndata: {"delta":"replayed"}\n\n']));
  api.raw.mockResolvedValueOnce(makeRun({ state: 'succeeded', sequence: 4, snapshot: { text: 'replayed' } }));
  await pool.loadSession(card.focusedSessionId, card.projectId, session.id);
  expect(api.stream.mock.calls[0]![0]).toMatch(/events\?after=2&session_id=session-1$/);
  await vi.waitFor(() => expect(pool.getTranscript(card.focusedSessionId).runs[0]?.state).toBe('succeeded'));
  expect(pool.getTranscript(card.focusedSessionId).runs[0]?.snapshot.text).toBe('replayed');
});

it('resumes after a partial UTF-8 stream disconnect without dropping or duplicating text', async () => {
  vi.useFakeTimers();
  const card = importChat();
  const running = makeRun({ state: 'running', sequence: 1 });
  const afterFirst = { ...running, sequence: 2, snapshot: { text: '你' } };
  api.raw.mockResolvedValueOnce([running]).mockResolvedValueOnce(running).mockResolvedValueOnce(afterFirst);
  api.stream.mockResolvedValueOnce(eventResponse([
    'id: 2\nevent: text\ndata: {"delta":"你"}\n\n', 'id: 3\nevent: text\ndata: {"delta":"好',
  ], true)).mockResolvedValueOnce(eventResponse([
    'id: 2\nevent: text\ndata: {"delta":"你"}\n\n', 'id: 3\nevent: text\ndata: {"delta":"好"}\n\n',
  ], true));
  const snapshot = deferred<AgentRun>();
  api.raw.mockReturnValueOnce(snapshot.promise);
  await pool.loadSession(card.focusedSessionId, card.projectId, session.id);
  await vi.advanceTimersByTimeAsync(0);
  expect(pool.getTranscript(card.focusedSessionId).runs[0]?.snapshot.text).toBe('你');
  await vi.advanceTimersByTimeAsync(250);
  expect(api.stream.mock.calls[1]![0]).toMatch(/events\?after=2&session_id=session-1$/);
  expect(pool.getTranscript(card.focusedSessionId).runs[0]?.snapshot.text).toBe('你好');
  library.removeMachine(card.projectId);
  expect(api.stream.mock.calls[1]![1].signal.aborted).toBe(true);
  snapshot.resolve(makeRun({ sequence: 4, state: 'succeeded' }));
  await vi.advanceTimersByTimeAsync(1000);
  expect(pool.getSnapshot().transcripts[card.focusedSessionId]).toBeUndefined();
  expect(api.stream).toHaveBeenCalledTimes(2);
});

it('does not send a fresh turn twice while the workbench is waking or bind it after machine removal', async () => {
  const card = library.createBlankCard('project-1');
  const id = card.focusedSessionId;
  const wake = deferred<unknown>();
  api.raw.mockReturnValueOnce(wake.promise);
  const send = () => pool.sendMessage({ cardId: card.id, projectId: card.projectId, localSessionId: id,
    prompt: 'one', agentId: null, remoteSessionId: null, isTeamProject: false });
  const first = send();
  expect(await send()).toBe(false);
  library.removeMachine(card.projectId);
  wake.resolve({ personal_agent: { id: 'w', state: 'running', generation: '1' } });
  expect(await first).toBe(false);
  expect(api.raw.mock.calls.map(([url]) => url)).toEqual(['/api/v1/projects/project-1/agent-compute']);
  expect(pool.getSnapshot().transcripts[id]).toBeUndefined();
});

it('consumes only submitted attachments and persists the following draft', async () => {
  const card = library.createBlankCard('project-1');
  const id = card.focusedSessionId;
  const image = { id: 'a', name: 'first.png', mimeType: 'image/png' as const, dataBase64: 'YQ==', previewUrl: '', sizeBytes: 1 };
  pool.addAttachments(id, [image]);
  pool.setDraft(id, card.projectId, 'first');
  const receipt = deferred<AgentRun>();
  api.raw.mockResolvedValueOnce({ personal_agent: { id: 'w', state: 'running', generation: '1' } })
    .mockReturnValueOnce(receipt.promise);
  const send = pool.sendMessage({ cardId: card.id, projectId: card.projectId, localSessionId: id,
    prompt: 'first', agentId: null, remoteSessionId: null, isTeamProject: false });
  await vi.waitFor(() => expect(api.raw).toHaveBeenCalledTimes(2));
  const body = JSON.parse(api.raw.mock.calls[1]![1].body);
  expect(body.attachments).toEqual([{ kind: 'image', mime_type: 'image/png', data_base64: 'YQ==', name: 'first.png' }]);
  pool.addAttachments(id, [{ ...image, id: 'b', name: 'second.png' }]);
  pool.setDraft(id, card.projectId, 'second');
  receipt.resolve(makeRun({ request_id: body.request_id, state: 'succeeded' }));
  expect(await send).toBe(true);
  expect(pool.getTranscript(id).attachments.map(a => a.name)).toEqual(['second.png']);
  pool.dispose();
  pool = new AdeMachinePool(new AdeLibraryStore('isolation'));
  expect(pool.getTranscript(id).draft).toBe('second');
});
