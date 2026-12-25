import { adeT } from '@/features/ade/i18n';

export function billingKey(code?: string | null) {
  if (code === 'workbench_hours_exhausted' || code === 'runtime_credit_insufficient') return 'run.hours';
  if (code === 'workbench_plan_required') return 'run.plan';
}

export function billingMessage(code?: string | null) {
  const key = billingKey(code);
  return key && adeT(key);
}

/** Retired and paused machines can be started explicitly after a reset. */
export function openingBlock(state: string, error?: string | null, pending?: boolean) {
  const protectedState = state === 'retained' || state === 'cleanup_pending';
  const reconciling = !pending && (state === 'allocating' || state === 'resuming');
  if ((protectedState || reconciling) && error && billingKey(error)) return error;
  if (protectedState) return 'workbench_requires_recovery';
}
