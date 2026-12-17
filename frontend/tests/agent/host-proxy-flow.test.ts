import { beforeEach, describe, expect, it, vi } from 'vitest';
import { WebAgentClient } from '@/features/agent/runtime/client';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import { AdeMachinePool } from '@/features/ade/store/machinePool';
import { eventResponse, makeRun } from './fixtures';

const api = vi.hoisted(() => ({ raw: vi.fn(), stream: vi.fn() }));
vi.mock('@/lib/apiClient', () => ({
  apiRawRequest: api.raw,
  apiStreamRequest: api.stream,
}));

describe('Web Host proxy end-to-end flow (step 17c)', () => {
  let library: AdeLibraryStore;
  let pool: AdeMachinePool;

  beforeEach(() => {
    window.localStorage.clear();
    api.raw.mockReset();
    api.stream.mockReset();
    library = new AdeLibraryStore('host-proxy-flow');
    pool = new AdeMachinePool(library);
  });

  it('submits a turn, receives streamed SSE reply, approves a tool call, and stops a turn via /projects/{id}/host/*', async () => {
    const client = new WebAgentClient('project-1', 'puppyone-agent');
    const waitingRun = makeRun({
      id: 'run-host-1',
      project_id: 'project-1',
      agent_id: 'puppyone-agent',
      session_id: 'sess-host-1',
      request_id: 'req-host-1',
      state: 'waiting_approval',
      sequence: 1,
      snapshot: { text: '' },
      tools: [{ call_id: 'call-write-1', name: 'write_file', input: { path: 'a.md' }, state: 'waiting' }],
    });
    const approvedRun = makeRun({
      ...waitingRun,
      state: 'succeeded',
      sequence: 3,
      snapshot: { text: 'Hello from Host' },
      tools: [{ call_id: 'call-write-1', name: 'write_file', input: { path: 'a.md' }, state: 'completed' }],
    });
    const stoppedRun = makeRun({
      id: 'run-host-2',
      project_id: 'project-1',
      agent_id: 'puppyone-agent',
      session_id: 'sess-host-1',
      request_id: 'req-host-2',
      state: 'stopped',
      stop_requested: true,
      sequence: 2,
      snapshot: { text: 'Partial' },
    });

    api.raw
      .mockResolvedValueOnce(waitingRun)
      .mockResolvedValueOnce(approvedRun)
      .mockResolvedValueOnce(stoppedRun);
    api.stream.mockResolvedValueOnce(
      eventResponse([
        'id: 2\nevent: text\ndata: {"delta":"Hello from Host"}\n\n',
        `id: 3\nevent: reset\ndata: ${JSON.stringify(approvedRun)}\n\n`,
      ]),
    );

    // 1. Submit turn
    const submitted = await client.submit({
      request_id: 'req-host-1',
      prompt: 'Update a.md',
      provider_id: 'puppyone-agent',
    });
    expect(submitted.id).toBe('run-host-1');
    expect(api.raw).toHaveBeenNthCalledWith(
      1,
      '/api/v1/projects/project-1/host/turns',
      expect.objectContaining({ method: 'POST' }),
    );

    // 2. Receive streamed SSE reply
    const controller = new AbortController();
    const batches = [];
    for await (const batch of client.events('run-host-1', 1, controller.signal)) {
      batches.push(...batch);
    }
    expect(api.stream).toHaveBeenCalledWith(
      '/api/v1/projects/project-1/host/runs/run-host-1/events?after=1',
      expect.objectContaining({ headers: { Accept: 'text/event-stream' } }),
    );
    expect(batches).toHaveLength(2);
    expect(batches[0]).toEqual({ id: 2, event: 'text', data: { delta: 'Hello from Host' } });
    expect(batches[1]?.event).toBe('reset');

    // 3. Approve waiting tool call
    const approved = await client.approve('run-host-1', 'call-write-1', 'dec-1', true);
    expect(approved.state).toBe('succeeded');
    expect(api.raw).toHaveBeenNthCalledWith(
      2,
      '/api/v1/projects/project-1/host/runs/run-host-1/approvals/call-write-1',
      { method: 'POST', body: JSON.stringify({ decision_id: 'dec-1', allow: true }) },
    );

    // 4. Stop an active run
    const stopped = await client.stop('run-host-2');
    expect(stopped.state).toBe('stopped');
    expect(api.raw).toHaveBeenNthCalledWith(
      3,
      '/api/v1/projects/project-1/host/runs/run-host-2/stop',
      { method: 'POST' },
    );

    // Never calls any retired Cloud Pi or execd route
    const allPaths = [
      ...api.raw.mock.calls.map(([p]) => String(p)),
      ...api.stream.mock.calls.map(([p]) => String(p)),
    ];
    expect(allPaths.some(p => p.includes('/agents/runs') || p.includes('/agent-compute/exec'))).toBe(false);
  });

  it('routes ADE cloud CLI (BYO) turns through /projects/{id}/host/turns instead of execd WebSocket', async () => {
    const card = library.createBlankCard('project-1', null);
    const localSessionId = card.sessions[0]!.id;
    pool.setSessionProvider(localSessionId, 'byo', 'codex');

    api.raw.mockImplementation(async (path: string, init?: RequestInit) => {
      if (path === '/api/v1/projects/project-1/agent-compute') return { personal_agent: { id: 'a', state: 'running' } };
      if (path === '/api/v1/projects/project-1/host/turns' && init?.method === 'POST') {
        const body = JSON.parse(String(init.body ?? '{}'));
        expect(body.provider_id).toBe('codex');
        return makeRun({
          id: 'run-codex-1',
          project_id: 'project-1',
          agent_id: 'codex',
          session_id: 'sess-codex-1',
          request_id: body.request_id,
          state: 'succeeded',
          sequence: 2,
          snapshot: { text: 'Refactored by Codex on Host' },
        });
      }
      throw new Error(`unexpected path: ${path}`);
    });

    const ok = await pool.sendMessage({
      cardId: card.id,
      localSessionId,
      projectId: 'project-1',
      remoteSessionId: null,
      agentId: null,
      prompt: 'Refactor utils.ts',
      isTeamProject: false,
    });
    expect(ok).toBe(true);
    const runs = pool.getTranscript(localSessionId).runs;
    expect(runs).toHaveLength(1);
    expect(runs[0]?.snapshot.text).toBe('Refactored by Codex on Host');
    expect(api.raw.mock.calls.some(([p]) => String(p).includes('/agent-compute/'))).toBe(false);
  });

  it('lists and opens historical sessions from a sleeping cloud computer via read-only events without waking', async () => {
    api.raw.mockImplementation(async (path: string) => {
      if (path.startsWith('/api/v1/agent-config/')) {
        return { code: 0, data: [{ id: 'agent-1', is_default: true }] };
      }
      if (path === '/api/v1/projects/project-1/host/sessions?limit=200') {
        return {
          sessions: [
            {
              id: 'sess-history-1',
              agent_id: 'puppyone-agent',
              provider_id: 'puppyone-agent',
              title: 'Past work',
              mode: 'cloud_pi',
              visibility: 'private',
              owner_user_id: 'u1',
              archived: false,
              created_at: '2026-12-10T01:00:00Z',
              updated_at: '2026-12-10T01:05:00Z',
            },
          ],
        };
      }
      if (path === '/api/v1/projects/project-1/host/sessions/sess-history-1/events?after=0') {
        return {
          session: {
            id: 'sess-history-1',
            workspace_root: '/workspace',
            provider_id: 'puppyone-agent',
            provider_session_id: null,
            title: 'Past work',
            title_source: 'auto',
            model: null,
            selection: {},
            sandboxed: false,
            source_scope_id: null,
            last_state: 'completed',
            last_sequence: 3,
            created_at: '2026-12-10T01:00:00Z',
            updated_at: '2026-12-10T01:05:00Z',
            archived_at: null,
            deleted_at: null,
          },
          events: [
            {
              sequence: 1,
              schema_version: 1,
              kind: 'turn.started',
              turn_id: 'turn-hist-1',
              item_id: null,
              emitted_at: '2026-12-10T01:00:01Z',
              envelope: { type: 'turn.started', payload: { prompt: 'Check status' } },
            },
            {
              sequence: 2,
              schema_version: 1,
              kind: 'assistant.completed',
              turn_id: 'turn-hist-1',
              item_id: 'msg-hist-1',
              emitted_at: '2026-12-10T01:00:05Z',
              envelope: { type: 'assistant.completed', payload: { text: 'All green.' } },
            },
            {
              sequence: 3,
              schema_version: 1,
              kind: 'turn.completed',
              turn_id: 'turn-hist-1',
              item_id: null,
              emitted_at: '2026-12-10T01:00:06Z',
              envelope: { type: 'turn.completed', payload: { status: 'completed' } },
            },
          ],
          last_sequence: 3,
        };
      }
      throw new Error(`unexpected wake or live call: ${path}`);
    });

    const listed = await pool.syncMachineSessions('project-1');
    expect(listed.map(s => s.id)).toEqual(['sess-history-1']);
    const localSessionId = library.getSnapshot().cards[0]!.sessions[0]!.id;

    await pool.loadSession(localSessionId, 'project-1', 'sess-history-1');
    const transcript = pool.getTranscript(localSessionId);
    expect(transcript.error).toBeNull();
    expect(transcript.runs).toHaveLength(1);
    expect(transcript.runs[0]?.prompt).toBe('Check status');
    expect(transcript.runs[0]?.snapshot.text).toBe('All green.');
    expect(transcript.runs[0]?.state).toBe('succeeded');

    // Zero wake calls: never touched /workbench, /host/sessions/.../runs, /host/runs/..., or /host/turns
    const calledPaths = api.raw.mock.calls.map(([p]) => String(p));
    expect(calledPaths.some(p => p.includes('/workbench'))).toBe(false);
    expect(calledPaths.some(p => p.includes('/host/runs/'))).toBe(false);
    expect(calledPaths.some(p => p.includes('/sessions/sess-history-1/runs'))).toBe(false);
    expect(calledPaths.some(p => p.includes('/host/turns'))).toBe(false);
    expect(pool.getComputeState('project-1').status).toBe('cold');
  });
});
