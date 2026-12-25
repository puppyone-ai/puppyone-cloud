import { AgentProtocolError } from '@/features/agent/runtime/types';
import { billingKey, openingBlock } from '@/features/cloud-files/openingFailure';
import { adeT } from '../i18n';
import { delay, formatError, getErrorCode, getErrorStatus } from '../store/machinePoolHelpers';
import { getAgentComputeStatus, openAgentCompute, vmIsRunning, vmIsWaking, type PersonalAgentWorkbench } from './api';

export const WAKE_TIMEOUT_MS = 180_000;
const guidance = {
  outcome_unknown: 'tr.outcomeUnknown', runtime_credit_unavailable: 'run.hours',
  workbench_billing_pending: 'run.billingPending',
  workbench_billing_conflict: 'run.billingConflict', workbench_billing_unavailable: 'run.billingUnavailable',
  workbench_access_denied: 'run.denied', personal_agent_ownership_mismatch: 'run.denied',
  workbench_busy: 'run.busy', workbench_requires_recovery: 'run.needsRecovery',
  workbench_start_timeout: 'run.wakeTimeout', cloud_computer_host_timeout: 'run.hostTimeout',
  workbench_start_failed: 'run.wakeFailed',
} as const;

export class StartFailure extends Error {
  constructor(readonly code: string, readonly retryable?: boolean, fallback?: string) {
    const key = billingKey(code) ?? (Object.hasOwn(guidance, code) ? guidance[code as keyof typeof guidance] : null);
    super(key ? adeT(key) : fallback || adeT('run.wakeFailed'));
  }
}

export function startFailure(error: unknown) {
  if (error instanceof StartFailure) return error;
  const detail = (error as { detail?: { retryable?: boolean; data?: { retryable?: boolean } } })?.detail;
  const code = getErrorCode(error) ?? (getErrorStatus(error) === 403 ? 'workbench_access_denied' : '');
  const permanent = billingKey(code) || ['personal_agent_ownership_mismatch', 'runtime_credit_unavailable',
    'workbench_access_denied', 'workbench_requires_recovery', 'workbench_billing_conflict'].includes(code);
  return new StartFailure(code, detail?.data?.retryable ?? detail?.retryable ?? (permanent ? false : undefined), formatError(error));
}

function checkOperation(project: string, vm: PersonalAgentWorkbench | null | undefined, initial: boolean) {
  if (!vm) return;
  if (vm.project_id && vm.project_id !== project) throw new AgentProtocolError('Cloud computer identity changed.');
  const { state, operation: op } = vm;
  const blocked = openingBlock(state, op?.error, op?.pending);
  if (blocked) throw new StartFailure(blocked, false);
  if (!op) return;
  const failed = op.error || (op.phase === 'failed' ? 'workbench_start_failed' : null);
  if (!failed) return;
  // Only an explicit open can recheck a previous denial after the allowance resets.
  const mayRecheck = (state === 'retired' || state === 'paused') && billingKey(failed);
  if (initial && !op.pending && (op.retryable === true || mayRecheck)) return 'retry';
  throw new StartFailure(failed, op.retryable);
}

/** Shared admission loop. Only the caller selects the resource; there is no topology inference. */
export async function waitForCompute<T extends PersonalAgentWorkbench>(
  project: string, signal: AbortSignal, read: (step: 'check' | 'open' | 'poll') => Promise<T | null | undefined>,
  interval: number,
): Promise<T> {
  let end = Date.now() + WAKE_TIMEOUT_MS;
  let step: 'check' | 'open' | 'poll' = 'check';
  for (;;) {
    signal.throwIfAborted();
    const vm = await read(step);
    signal.throwIfAborted();
    const retry = checkOperation(project, vm, step === 'check');
    if (Date.now() >= end) throw new StartFailure('workbench_start_timeout', true);
    if (vm && !retry && vmIsRunning(vm)) return vm;
    if (step === 'check' && (retry || !vmIsWaking(vm))) { step = 'open'; continue; }
    const deadline = Date.parse(vm?.operation?.deadline ?? '');
    if (Number.isFinite(deadline)) end = Math.min(end, deadline);
    const remaining = end - Date.now();
    if (remaining <= 0) throw new StartFailure('workbench_start_timeout', true);
    if (step === 'poll') await delay(Math.min(remaining, interval), signal);
    if (Date.now() >= end) throw new StartFailure('workbench_start_timeout', true);
    step = 'poll';
  }
}

/** One in-flight start per member/project. A workspace row is never an Agent receipt. */
export class AgentComputeGate {
  private starts = new Map<string, { controller: AbortController; result: Promise<PersonalAgentWorkbench> }>();

  open(project: string) {
    const active = this.starts.get(project);
    if (active) return active.result;
    const controller = new AbortController();
    const { signal } = controller;
    const result = waitForCompute(project, signal, step => step === 'open'
      ? openAgentCompute(project, signal) : getAgentComputeStatus(project, signal), 2000)
      .finally(() => { if (this.starts.get(project)?.controller === controller) this.starts.delete(project); });
    this.starts.set(project, { controller, result });
    return result;
  }

  cancel(project: string) {
    this.starts.get(project)?.controller.abort();
    this.starts.delete(project);
  }
  dispose() { for (const project of this.starts.keys()) this.cancel(project); }
}
