/** Helpers for cloud-computer CLI wake and readiness (step 17c). */

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
