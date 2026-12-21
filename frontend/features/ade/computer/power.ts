import type { ComputeState } from '../types';

/** A cloud computer as its owner thinks of it: asleep, waking up or awake. */
export type ComputerPower = 'asleep' | 'waking' | 'awake';

export function computerPower(compute: ComputeState): ComputerPower {
  if (compute.status === 'live') return 'awake';
  if (compute.status === 'connecting') return 'waking';
  return 'asleep';
}

/** The wake flow's step (`machinePoolNetwork`) as a rough fraction of the way to awake. */
const WAKE_STEPS: Array<[RegExp, number]> = [
  [/^Checking machine/, 0.08],
  [/^Starting Cloud Computer/, 0.18],
  [/\(allocating\)/, 0.34],
  [/\(initializing\)/, 0.56],
  [/\(checking_files\)/, 0.76],
  [/\(resuming\)/, 0.88],
];

export function wakeProgress(compute: ComputeState): number {
  if (compute.status === 'live') return 1;
  if (compute.status !== 'connecting') return 0;
  return WAKE_STEPS.find(([pattern]) => pattern.test(compute.detail))?.[1] ?? 0.5;
}
