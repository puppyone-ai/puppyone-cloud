import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import { AdeMachinePool } from '@/features/ade/store/machinePool';
import { recordAdeTrace, type TraceStep } from '@/features/ade/store/diagnosticTrace';
import { makeRun, session } from '../agent/fixtures';

const api = vi.hoisted(() => ({ raw: vi.fn(), stream: vi.fn() }));
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: api.raw, apiStreamRequest: api.stream }));
const project = 'project-1';
const pools: AdeMachinePool[] = [];
beforeEach(() => { localStorage.clear(); sessionStorage.clear(); vi.useFakeTimers(); });
afterEach(() => { for (const pool of pools.splice(0)) pool.dispose(); vi.useRealTimers(); });

async function open() {
  const library = new AdeLibraryStore();
  library.mergeRemoteSessions(project, [session]);
  const card = library.getSnapshot().cards[0]!;
  library.selectCard(card.id);
  const pool = new AdeMachinePool(library);
  pools.push(pool);
  const id = card.focusedSessionId;
  const base = makeRun({ state: 'running', prompt: 'private@example.test', snapshot: { text: 'private-token' } });
  let feed!: ReadableStreamDefaultController<Uint8Array>;
  api.raw.mockResolvedValueOnce([base]).mockResolvedValueOnce(base);
  api.stream.mockResolvedValueOnce(new Response(new ReadableStream<Uint8Array>({ start(c) { feed = c; } }), {
    headers: { 'Content-Type': 'text/event-stream' },
  }));
  await pool.loadSession(id, project, session.id);
  await vi.advanceTimersByTimeAsync(0);
  const trace = recordAdeTrace(library, pool);
  const reset = async (sequence: number, phase: TraceStep['phase']) => {
    const data = JSON.stringify({ ...base, state: phase, sequence });
    feed.enqueue(new TextEncoder().encode(`id: ${sequence}\nevent: reset\ndata: ${data}\n\n`));
    await vi.advanceTimersByTimeAsync(0);
  };
  return { id, pool, trace, reset };
}

// No raw user content is necessary to reproduce ordering. Drive the real SSE
// reader with synthetic resets for the selected lane and report the source step.
async function replay(rows: TraceStep[]) {
  const copy = await open();
  for (const row of rows) {
    if (!row.cursor || row.phase === 'removed' || row.phase === 'idle') continue;
    await copy.reset(row.cursor, row.phase);
    expect(copy.pool.getTranscript(copy.id).runs.at(-1), `step ${row.step}`).toMatchObject({ sequence: row.cursor, state: row.phase });
  }
  copy.trace.stop();
  return copy.trace.snapshot();
}

it.each(['succeeded', 'failed', 'conflict', 'outcome_unknown', 'stopped'] as const)('replays a redacted approval → %s trace without ambient data', async final => {
  const a = await open();
  a.pool.setDraft(a.id, project, 'private draft');
  a.pool.addAttachments(a.id, [{ id: 'image', name: 'secret/path', mimeType: 'image/png', previewUrl: '', sizeBytes: 1, dataBase64: 'YWJjZA==' }]);
  await a.reset(1, 'waiting_approval'); await a.reset(2, 'running'); await a.reset(3, final);
  a.trace.stop();
  const rows = a.trace.snapshot();
  expect(rows.map(r => r.phase)).toEqual(['running', 'waiting_approval', 'running', final]);
  for (const raw of [a.id, session.id, 'run-1', project, 'private', 'secret', 'YWJjZA==']) expect(JSON.stringify(rows)).not.toContain(raw);
  expect(await replay(JSON.parse(JSON.stringify(rows)))).toEqual(rows);
});

it('bounds the recorder and detaches both subscriptions', async () => {
  const { trace, reset, id, pool } = await open();
  for (let i = 1; i <= 550; i++) await reset(i, 'running');
  trace.stop();
  pool.abortSessions([id]);
  const rows = trace.snapshot();
  expect(rows).toHaveLength(512);
  expect(rows.at(-1)).toMatchObject({ step: 551, cursor: 550, phase: 'running' });
});
