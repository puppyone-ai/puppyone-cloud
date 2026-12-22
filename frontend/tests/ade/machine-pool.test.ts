import { beforeEach, describe, expect, it, vi } from 'vitest';
import { AdeLibraryStore } from '@/features/ade/store/libraryStore';
import { AdeMachinePool } from '@/features/ade/store/machinePool';
import { makeRun, session } from '../agent/fixtures';

const api = vi.hoisted(() => ({ raw: vi.fn(), stream: vi.fn() }));
vi.mock('@/lib/apiClient', () => ({
  apiRawRequest: api.raw,
  apiStreamRequest: api.stream,
}));

describe('AdeMachinePool (Dual-Plane Cloud Architecture)', () => {
  let library: AdeLibraryStore;
  let pool: AdeMachinePool;

  beforeEach(() => {
    window.localStorage.clear();
    api.raw.mockReset();
    api.stream.mockReset();
    library = new AdeLibraryStore('pool-test');
    pool = new AdeMachinePool(library);
  });

  it('reads sessions and history on Plane 1 Control Plane with zero sandbox wake', async () => {
    api.raw
      .mockResolvedValueOnce({ code: 0, data: [{ id: 'agent-1' }] })
      .mockResolvedValueOnce([{ ...session, visibility: 'private', owner_user_id: 'u1', owner_name: 'Alice' }]);

    const sessions = await pool.syncMachineSessions('project-1');
    expect(sessions).toHaveLength(1);
    expect(library.getSnapshot().cards).toHaveLength(1);
    expect(api.raw.mock.calls.some(call => String(call[0]).includes('/workbench'))).toBe(false);
    expect(pool.getComputeState('project-1').status).toBe('cold');
  });

  it('opens personal compute on submit and retries once on workbench_stale without assuming workspace readiness', async () => {
    const card = library.createBlankCard('project-1', null);
    const localSessionId = card.sessions[0]!.id;
    pool.setDraftVisibility(localSessionId, 'project');

    const staleError = Object.assign(new Error('stale'), {
      status: 409,
      code: 'workbench_not_running',
    });

    api.raw
      // 1. Initial GET /agent-compute returns running wb-1
      .mockResolvedValueOnce({
        personal_agent: { id: 'wb-1', generation: 'g1', project_id: 'project-1', state: 'running', target_ref: 'workspace' },
      })
      // 2. First POST /host/turns fails with workbench_not_running
      .mockRejectedValueOnce(staleError)
      // 3. GET /agent-compute -> paused, POST /agent-compute/open -> running wb-2
      .mockResolvedValueOnce({
        personal_agent: { id: 'wb-1', generation: 'g1', project_id: 'project-1', state: 'paused', target_ref: 'workspace' },
      })
      .mockResolvedValueOnce({
        personal_agent: { id: 'wb-2', generation: 'g2', project_id: 'project-1', state: 'running', target_ref: 'workspace' },
      })
      // 4. Second POST /host/turns succeeds with wb-2
      .mockImplementationOnce(async (_url: string, opts?: RequestInit) => {
        const body = JSON.parse(String(opts?.body ?? '{}'));
        return makeRun({
          project_id: 'project-1',
          request_id: body.request_id,
          workbench_id: body.workbench_id,
          session_visibility: body.session_visibility,
          state: 'succeeded',
        });
      });

    const ok = await pool.sendMessage({
      cardId: card.id,
      localSessionId,
      projectId: 'project-1',
      remoteSessionId: null,
      agentId: null,
      prompt: 'Summarize the docs',
      isTeamProject: true,
    });

    expect(ok).toBe(true);
    expect(pool.getComputeState('project-1').status).toBe('cold');
    expect(pool.getSnapshot().agentCompute?.['project-1']).toEqual({
      status: 'live',
      workbenchId: 'wb-2',
      generation: 'g2',
    });
    expect(pool.getTranscript(localSessionId).runs).toHaveLength(1);
    expect(library.getSnapshot().cards[0]?.sessions[0]?.remoteSessionId).toBe('session-1');
  });

  it('sends a Slack follow-up only on a fresh personal session on the same computer', async () => {
    pool.setCurrentUserId('owner');
    const pid = 'project-1';
    const source = { session_id: 'slack-source', chat_name: '#sales', platform: 'slack' };
    api.raw.mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ ...session, id: source.session_id, owner_user_id: 'owner' }])
      .mockResolvedValueOnce({ sessions: [source, { ...source, session_id: 'not-owned' }],
        runs: [{ ...source, run_id: 'host-run-1', asker_label: 'Mia' }] });
    await pool.syncMachineSessions(pid);
    const [card] = library.getSnapshot().cards;
    expect(library.getSnapshot().cards).toHaveLength(1);
    expect(pool.getSnapshot().slackOrigins?.[pid].get('slack-source')?.askers.get('host-run-1')).toBe('Mia');
    const blank = library.createBlankCard(pid);
    pool.setDraft(blank.focusedSessionId, pid, 'unrelated draft');
    const id = card.focusedSessionId;
    pool.setDraft(id, pid, 'private question');
    api.raw.mockResolvedValueOnce({ personal_agent: { id: 'wb', project_id: pid, state: 'running' } })
      .mockImplementationOnce(async (url: string, opts: RequestInit) => {
        const body = JSON.parse(String(opts.body));
        expect(url).toContain(`/projects/${pid}/host/turns`);
        expect(body).not.toHaveProperty('session_id');
        expect(body.prompt).toBe('private question');
        return makeRun({ project_id: pid, session_id: 'private', request_id: body.request_id, state: 'succeeded' });
      });
    expect(await pool.sendMessage({ cardId: card.id, localSessionId: id, projectId: pid,
      remoteSessionId: source.session_id, agentId: null, prompt: 'private question', isTeamProject: true })).toBe(true);
    expect(pool.getTranscript(id)).toMatchObject({ draft: '', runs: [] });
    expect(pool.getTranscript(blank.focusedSessionId).draft).toBe('unrelated draft');
    expect(library.getSnapshot().cards.find(c => c.id === card.id)?.sessions[0].remoteSessionId).toBe('slack-source');
    expect(library.getSnapshot().cards[0].sessions[0]).toMatchObject({ remoteSessionId: 'private', visibility: 'private' });
    pool.dispose();
  });

  it('recovers an older Slack source after an explicit pre-admission refusal, never resubmitting to Slack', async () => {
    const pid = 'project-1';
    pool.setCurrentUserId('owner');
    const source = { session_id: session.id, chat_name: '#sales', platform: 'slack' };
    api.raw.mockResolvedValueOnce([]).mockResolvedValueOnce([{ ...session, owner_user_id: 'owner' }])
      .mockResolvedValueOnce({ sessions: [], runs: [] });
    await pool.syncMachineSessions(pid);
    const [card] = library.getSnapshot().cards;
    const id = card.focusedSessionId;
    api.raw.mockResolvedValueOnce([makeRun({ state: 'succeeded' })]);
    await pool.loadSession(id, pid, session.id);
    pool.setDraft(id, pid, 'private');
    const targets: (string | undefined)[] = [];
    api.raw.mockImplementation(async (url: string, opts?: RequestInit) => {
      if (url.includes('chat-apps/sessions?session_id=')) return { sessions: [source], runs: [] };
      if (!url.endsWith('/host/turns')) return { personal_agent: { id: 'wb', project_id: pid, state: 'running' } };
      const body = JSON.parse(String(opts?.body));
      targets.push(body.session_id);
      if (body.session_id) throw Object.assign(new Error('refused'), {
        status: 409, detail: { code: 'slack_private_chat_required' },
      });
      return makeRun({ project_id: pid, session_id: 'personal', request_id: body.request_id, state: 'succeeded' });
    });
    expect(await pool.sendMessage({ cardId: card.id, localSessionId: id, projectId: pid, remoteSessionId: session.id,
      prompt: 'private', agentId: null, isTeamProject: false })).toBe(true);
    expect(targets).toEqual([session.id, undefined]);
    expect(pool.getSnapshot().slackOrigins?.[pid].get(session.id)?.channel).toBe('#sales');
    expect(library.getSnapshot().cards[0].sessions[0].remoteSessionId).toBe('personal');
    pool.dispose();
  });

  it('disables presence heartbeats silently on 404 without throwing', async () => {
    api.raw.mockRejectedValueOnce(Object.assign(new Error('Not Found'), { status: 404 }));
    await pool.heartbeatPresence('project-1', 'README.md', false);
    await pool.heartbeatPresence('project-1', 'README.md', false);
    expect(api.raw).toHaveBeenCalledTimes(1);
  });

  it('marks sessionsLoaded even on error to prevent retry storms and deduplicates peekWorkbench', async () => {
    api.raw.mockRejectedValueOnce(Object.assign(new Error('Unprocessable'), { status: 422 }));
    const res = await pool.syncMachineSessions('project-err');
    expect(res).toEqual([]);
    expect(pool.getSnapshot().sessionsLoaded['project-err']).toBe(true);

    // Agent catalog + Host sessions + chat origins; no automatic retry storm.
    await pool.syncMachineSessions('project-err');
    expect(api.raw).toHaveBeenCalledTimes(3);

    // Concurrent peekWorkbench calls coalesce into one GET /workbench
    api.raw.mockResolvedValueOnce({
      workspace: {
        id: 'wb-peek',
        generation: 'g1',
        project_id: 'project-err',
        state: 'running',
        target_ref: 'workspace',
        sandbox: {
          mode: 'desktop',
          profile: 'desktop',
          features: [{ id: 'screen_stream', enabled: true, installed: true, reason: null }],
        },
      },
    });
    await Promise.all([pool.peekWorkbench('project-err'), pool.peekWorkbench('project-err')]);
    expect(api.raw).toHaveBeenCalledTimes(4);
    expect(pool.getSnapshot().sandbox['project-err']?.features[0]?.id).toBe('screen_stream');
  });
});
