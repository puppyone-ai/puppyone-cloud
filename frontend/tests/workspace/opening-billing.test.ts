import { describe, expect, it, vi } from 'vitest';
import { waitForCompute } from '@/features/ade/byo/byoTurn';
import { createCloudWorkspaceSession } from '@/features/cloud-files/workspaceSession';

const api = vi.hoisted(() => vi.fn());
vi.mock('@/lib/apiClient', () => ({ apiRawRequest: api }));

const projectId = 'project-billing';
const ready = { id: 'w', project_id: projectId, generation: 'g', state: 'running' };
function session() {
  api.mockReset();
  return createCloudWorkspaceSession({ userId: 'u', projectId, assertCurrent: vi.fn(), onRequestFailed: vi.fn() });
}

describe.each([
  ['workbench_hours_exhausted', /hours are used up/i],
  ['workbench_plan_required', /plan with cloud/i],
] as const)('Cloud opening reports %s', (code, words) => {
  const operation = { id: 'op', phase: 'failed', pending: false, error: code, retryable: false };
  const refused = { ...ready, state: 'retained', operation };

  it.each(['allocating', 'resuming', 'retained', 'cleanup_pending'])('preserves the reason during %s without waking', async state => {
    const client = session();
    api.mockResolvedValueOnce({ workspace: { ...refused, state } });
    await expect(client.ensure()).rejects.toMatchObject({ code, message: expect.stringMatching(words), status: 402, retryable: false });
    expect(api).toHaveBeenCalledTimes(1);
    const read = vi.fn().mockResolvedValueOnce({ ...refused, state });
    await expect(waitForCompute(projectId, new AbortController().signal, read, 1))
      .rejects.toMatchObject({ code, message: expect.stringMatching(words), retryable: false });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('keeps the reason when a new wake fails during polling', async () => {
    const client = session();
    api.mockResolvedValueOnce({ workspace: null })
      .mockResolvedValueOnce({ ...ready, state: 'allocating', operation: { pending: true } })
      .mockResolvedValueOnce({ workspace: refused });
    await expect(client.ensure()).rejects.toMatchObject({ code, status: 402, retryable: false });
    expect(api).toHaveBeenCalledTimes(3);
  });

  it('translates a direct HTTP refusal during wake', async () => {
    const client = session();
    api.mockResolvedValueOnce({ workspace: null }).mockRejectedValueOnce({ status: 402, detail: { data: { code } } });
    await expect(client.ensure()).rejects.toMatchObject({ code, message: expect.stringMatching(words), retryable: false });
  });

  it.each(['retired', 'paused'])('allows a fresh explicit wake after reconciliation into %s', async state => {
    const read = vi.fn().mockResolvedValueOnce({ ...refused, state }).mockResolvedValueOnce(ready);
    await expect(waitForCompute(projectId, new AbortController().signal, read, 1)).resolves.toEqual(ready);
    expect(read.mock.calls.map(([step]) => step)).toEqual(['check', 'open']);
    const client = session();
    api.mockResolvedValueOnce({ workspace: { ...refused, state } }).mockResolvedValueOnce(ready);
    await expect(client.ensure()).resolves.toEqual(ready);
    expect(api).toHaveBeenCalledTimes(2);
  });
});

it('never replaces a protected machine without an admission refusal', async () => {
  const client = session();
  api.mockResolvedValueOnce({ workspace: { ...ready, state: 'retained' } });
  await expect(client.ensure()).rejects.toMatchObject({ code: 'workbench_requires_recovery', status: 409, retryable: false });
  expect(api).toHaveBeenCalledTimes(1);
});
