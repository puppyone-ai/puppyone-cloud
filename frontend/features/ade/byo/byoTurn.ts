/**
 * Cloud computer wake helper for web ADE (step 17c).
 *
 * Turns themselves are submitted through `WebAgentClient` against the
 * owner-only Host HTTP/SSE proxy (`/api/v1/projects/{project_id}/host/turns`).
 */
import {
  getAgentComputeStatus,
  openAgentCompute,
  vmIsRunning,
  vmIsWaking,
  vmOperationError,
  type PersonalAgentWorkbench,
} from './api';
import { sleep } from './turnTypes';

export const WAKE_POLL_INTERVAL_MS = 2_000;
export const WAKE_TIMEOUT_MS = 180_000;

const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;
const isTransient = (error: unknown) => [502, 503, 504].includes(statusOf(error) ?? 0);

/** Opens the member's cloud computer and waits until it runs. */
export async function wakeAgentCompute(
  projectId: string,
  signal?: AbortSignal,
  deps: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<PersonalAgentWorkbench> {
  const wait = deps.sleep ?? sleep;
  const now = deps.now ?? Date.now;
  let vm: PersonalAgentWorkbench | null = null;
  for (let attempt = 0; ; attempt++) {
    try {
      vm = await openAgentCompute(projectId);
      break;
    } catch (error) {
      if (!isTransient(error) || attempt >= 3) throw error;
      await wait(WAKE_POLL_INTERVAL_MS);
    }
  }
  const deadline = now() + WAKE_TIMEOUT_MS;
  while (vm && !vmIsRunning(vm)) {
    const failed = vmOperationError(vm);
    if (failed) throw new Error(failed);
    if (!vmIsWaking(vm) || now() >= deadline || signal?.aborted) break;
    await wait(WAKE_POLL_INTERVAL_MS);
    try {
      vm = (await getAgentComputeStatus(projectId)) ?? vm;
    } catch (error) {
      if (!isTransient(error)) throw error;
    }
  }
  if (!vm || !vmIsRunning(vm)) throw new Error('start_timed_out');
  return vm;
}
