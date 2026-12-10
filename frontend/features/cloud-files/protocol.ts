/**
 * Wire contracts of the live Cloud workbench file API (`/projects/{id}/workbench`).
 * Ported from Desktop `src/features/cloud/files/{contracts,cloudWorkspaceProtocol}.ts`
 * so both apps speak the same revision and byte-limit rules.
 */

/** One workspace-relative entry as the file layer reports it. */
export type CloudEntry = {
  path: string;
  name: string;
  type: string;
  mime_type?: string | null;
  size_bytes?: number | null;
  children_count?: number | null;
  /** Nanoseconds since the epoch, as the workspace reports modification time. */
  modified_ns?: string;
  exists?: boolean;
};

/** A Cloud workspace row as the workbench API reports it. */
export type CloudWorkbench = {
  id: string;
  project_id: string;
  generation: string;
  state: string;
  target_ref: string;
  operation?: {
    pending: boolean;
    phase: string | null;
    deadline: string | null;
    error: string | null;
    retryable: boolean;
  };
};

export type WorkspaceEntry = { name: string; kind: string; size: number; modified_ns: string };
export type WorkspaceFileReply = WorkspaceEntry & { content_base64: string; revision: string };
export type WorkspaceVersion = { workspace: string; generation: string; revision: string };
export type WorkspaceStatusReply = { workspace: CloudWorkbench | null; entries?: WorkspaceEntry[] };

export const WORKSPACE_FILE_LIMIT = 8 * 1024 * 1024;

export function statusOf(error: unknown): number {
  return error && typeof error === 'object' && 'status' in error ? Number(error.status) : 0;
}

export const workspaceFailure = (message: string, status = 409, code?: string, retryable = true) =>
  Object.assign(new Error(message), { status, code, retryable });

export function parseWorkspaceVersion(value: string): WorkspaceVersion {
  if (!value.startsWith('cloud-workspace:')) {
    throw workspaceFailure('Reload this file before saving: its workspace revision is unavailable.');
  }
  const result = JSON.parse(value.slice(16)) as WorkspaceVersion;
  if (
    typeof result.workspace !== 'string' ||
    !result.workspace ||
    typeof result.generation !== 'string' ||
    !result.generation ||
    !/^[a-f0-9]{64}$/.test(result.revision)
  ) {
    throw workspaceFailure('Invalid workspace revision.');
  }
  return result;
}

export function formatWorkspaceVersion(workspace: Pick<CloudWorkbench, 'id' | 'generation'>, revision: string): string {
  const value = `cloud-workspace:${JSON.stringify({ workspace: workspace.id, generation: workspace.generation, revision })}`;
  parseWorkspaceVersion(value);
  return value;
}

export function decodeWorkspaceBytes(value: string): Uint8Array {
  if (typeof value !== 'string' || value.length > Math.ceil(WORKSPACE_FILE_LIMIT / 3) * 4) {
    throw workspaceFailure('File exceeds the 8 MiB workspace preview limit.', 413);
  }
  const bytes = Uint8Array.from(atob(value), character => character.charCodeAt(0));
  if (bytes.length > WORKSPACE_FILE_LIMIT) throw workspaceFailure('File exceeds the 8 MiB workspace preview limit.', 413);
  return bytes;
}

export function encodeWorkspaceBytes(bytes: Uint8Array): string {
  if (bytes.length > WORKSPACE_FILE_LIMIT) throw workspaceFailure('File exceeds the 8 MiB workspace editor limit.', 413);
  let value = '';
  for (let offset = 0; offset < bytes.length; offset += 8192) {
    value += String.fromCharCode(...bytes.subarray(offset, offset + 8192));
  }
  return btoa(value);
}

/** Parent directory of a workspace-relative path; the root is "". */
export function workspaceParentPath(path: string): string {
  return path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '';
}

/** Cancelling one editor must not cancel another consumer's shared request. */
export function waitForCloudRead<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    };
    const cleanup = () => signal.removeEventListener('abort', abort);
    signal.addEventListener('abort', abort, { once: true });
    promise.then(
      value => {
        cleanup();
        if (!signal.aborted) resolve(value);
      },
      error => {
        cleanup();
        reject(error);
      },
    );
    if (signal.aborted) abort();
  });
}
