/** Both the Cloud error envelope and direct FastAPI errors carry operation-specific codes. */
export function getErrorStatus(error: unknown): number | undefined {
  return (error as { status?: number } | null)?.status;
}

export function getErrorCode(error: unknown): string | undefined {
  type Detail = { code?: unknown };
  const err = error as (Detail & { detail?: Detail & { data?: Detail }; data?: Detail & { detail?: Detail } }) | null;
  if (typeof err?.detail?.data?.code === 'string') return err.detail.data.code;
  if (typeof err?.detail?.code === 'string') return err.detail.code;
  if (typeof err?.code === 'string') return err.code;
  if (typeof err?.data?.code === 'string') return err.data.code;
  if (typeof err?.data?.detail?.code === 'string') return err.data.detail.code;
  return undefined;
}

/** A missing route, device, or project does not prove that a command was never received. */
export function isMissingReceipt(error: unknown) {
  return getErrorStatus(error) === 404 && getErrorCode(error) === 'host_receipt_not_found';
}
