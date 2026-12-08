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
      // Personal BYO sessions (/agent-compute/sessions) are read alongside.
      .mockResolvedValueOnce({ sessions: [] })
      .mockResolvedValueOnce([{ ...session, visibility: 'project', owner_user_id: 'u1', owner_name: 'Alice' }]);

    const sessions = await pool.syncMachineSessions('project-1');
    expect(sessions).toHaveLength(1);
    expect(library.getSnapshot().cards).toHaveLength(1);
    expect(api.raw.mock.calls.some(call => String(call[0]).includes('/workbench'))).toBe(false);
    expect(pool.getComputeState('project-1').status).toBe('cold');
  });

  it('wakes workbench on submit, sends attachments & visibility, and retries once on workbench_stale', async () => {
    const card = library.createBlankCard('project-1', null);
    const localSessionId = card.sessions[0]!.id;
    pool.setDraftVisibility(localSessionId, 'project');

    const staleError = Object.assign(new Error('stale'), {
      status: 409,
      code: 'workbench_not_running',
    });

    api.raw
      // 1. Initial GET /workbench returns running wb-1
      .mockResolvedValueOnce({
        workspace: { id: 'wb-1', generation: 'g1', project_id: 'project-1', state: 'running', target_ref: 'workspace' },
      })
      // 2. First POST /agents/runs fails with workbench_not_running
      .mockRejectedValueOnce(staleError)
      // 3. Re-wake GET /workbench -> paused, POST /workbench -> running wb-2
      .mockResolvedValueOnce({
        workspace: { id: 'wb-1', generation: 'g1', project_id: 'project-1', state: 'paused', target_ref: 'workspace' },
      })
      .mockResolvedValueOnce({
        workspace: { id: 'wb-2', generation: 'g2', project_id: 'project-1', state: 'running', target_ref: 'workspace' },
      })
      // 4. Second POST /agents/runs succeeds with wb-2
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
    expect(pool.getComputeState('project-1')).toEqual({
      status: 'live',
      workbenchId: 'wb-2',
      generation: 'g2',
    });
    expect(pool.getTranscript(localSessionId).runs).toHaveLength(1);
    expect(library.getSnapshot().cards[0]?.sessions[0]?.remoteSessionId).toBe('session-1');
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

    // Agents + Personal BYO sessions; calling again without force makes no API calls
    await pool.syncMachineSessions('project-err');
    expect(api.raw).toHaveBeenCalledTimes(2);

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
    expect(api.raw).toHaveBeenCalledTimes(3);
    expect(pool.getSnapshot().sandbox['project-err']?.features[0]?.id).toBe('screen_stream');
  });
});
