/**
 * One pinned Cloud workbench for one project: opening, readiness and
 * authenticated requests. File bytes and their caches live in `workspaceFiles`.
 * Ported from Desktop `cloudWorkspaceSession.ts`; the web authenticates through
 * `apiRawRequest` (Supabase session + `/api/backend` proxy) instead of Main.
 */
import { getErrorCode } from '@/features/agent/runtime/errors';
import { billingMessage, openingBlock } from './openingFailure';
import { apiRawRequest } from '@/lib/apiClient';
import {
  workspaceFailure as failure,
  type CloudWorkbench,
  type WorkspaceEntry,
  type WorkspaceStatusReply,
} from './protocol';

/** Observable request stages; progress never triggers network traffic. */
export type CloudWorkspaceOpeningPhase = 'checking' | 'connecting' | 'files';

type Opening = { result: Promise<WorkspaceStatusReply & { workspace: CloudWorkbench }> };
const openings = new Map<string, Opening>();

/** Server-side long poll per status request, and the client budget around it. */
const STATUS_WAIT_SECONDS = 20;
const STATUS_TIMEOUT_MS = (STATUS_WAIT_SECONDS + 15) * 1000;
/** The wake request waits through startup and connection on the server. */
const WAKE_TIMEOUT_MS = 180_000;
const OPENING_DEADLINE_MS = 620_000;

export type CloudWorkspaceSessionInput = {
  userId: string;
  projectId: string;
  /** Revoked on project or account change, including queued saves. */
  assertCurrent: () => void;
  /** Any failed request may mean stale bytes; the file layer drops its caches. */
  onRequestFailed: () => void;
};

export type CloudWorkspaceSession = ReturnType<typeof createCloudWorkspaceSession>;

async function paceStatusObservation(row: CloudWorkbench, started: number) {
  // Older servers may ignore wait_seconds. Rate-limit only fast, pending replies.
  if ((row.state === 'running' && !row.operation?.pending) || row.operation?.error) return;
  if (['retained', 'cleanup_pending'].includes(row.state)) return;
  const pause = Math.max(0, 1_000 - (Date.now() - started));
  if (pause) await new Promise(resolve => setTimeout(resolve, pause));
}

/** Whether an opening workspace is ready; a failed or foreign one throws. */
function isReady(row: CloudWorkbench, projectId: string): boolean {
  if (!row || row.project_id !== projectId || !row.id || !row.generation) {
    throw failure('Cloud returned a different workspace.');
  }
  const code = openingBlock(row.state, row.operation?.error, row.operation?.pending) ?? row.operation?.error;
  const message = billingMessage(code);
  if (message && code) throw failure(message, 402, code, false);
  if (code === 'workbench_requires_recovery') {
    throw failure('This workspace needs recovery.', 409, code, false);
  }
  if (row.operation?.error) {
    throw failure('This workspace could not be opened.', 503, row.operation.error, row.operation.retryable);
  }
  if (row.state === 'running' && !row.operation?.pending) return true;
  return false;
}

export function createCloudWorkspaceSession({ userId, projectId, assertCurrent, onRequestFailed }: CloudWorkspaceSessionInput) {
  const endpoint = `/api/v1/projects/${encodeURIComponent(projectId)}/workbench`;
  const identity = JSON.stringify([userId, projectId]);
  let workspace: CloudWorkbench | null = null;
  let preparing: Promise<CloudWorkbench> | null = null;
  let openingRoot: { entries: WorkspaceEntry[]; expiresAt: number } | undefined;
  let phase: CloudWorkspaceOpeningPhase = 'checking';
  const phaseListeners = new Set<() => void>();
  const setPhase = (next: CloudWorkspaceOpeningPhase) => {
    if (phase === next) return;
    phase = next;
    for (const listener of phaseListeners) listener();
  };
  /** Every workspace row this session learns of, so other views can follow its state. */
  let observed: CloudWorkbench | null = null;
  const workspaceListeners = new Set<() => void>();
  const observe = (row: CloudWorkbench) => {
    observed = row;
    for (const listener of workspaceListeners) listener();
  };

  const request = async <T>(suffix: string, init: RequestInit & { timeoutMs?: number } = {}): Promise<T> => {
    assertCurrent();
    try {
      const value = await apiRawRequest<T>(endpoint + suffix, init);
      assertCurrent();
      return value;
    } catch (error) {
      onRequestFailed();
      const code = getErrorCode(error);
      const message = billingMessage(code);
      if (!suffix && message) throw failure(message, 402, code, false);
      throw error;
    }
  };

  const accept = (row: CloudWorkbench | null | undefined): CloudWorkbench => {
    if (!row || row.project_id !== projectId || !row.id || !row.generation || typeof row.state !== 'string') {
      throw failure('Cloud returned a different workspace.');
    }
    if (workspace && (workspace.id !== row.id || workspace.generation !== row.generation)) {
      // Views that follow this session move to the new generation with a new service.
      observe(row);
      throw failure(
        'This Cloud workspace was replaced. Close and reopen this file; your unsaved draft is preserved.',
        409,
        'workbench_generation_changed',
      );
    }
    if (row.state !== 'running') {
      throw failure('This Cloud workspace is unavailable. Retry to resume it.', 409, 'workbench_not_running');
    }
    workspace = { ...row };
    observe(workspace);
    return workspace;
  };

  async function waitForReady(initial: CloudWorkbench) {
    let row = initial;
    let entries: WorkspaceEntry[] | undefined;
    const deadline = Math.min(
      Date.now() + OPENING_DEADLINE_MS,
      row.operation?.pending && row.operation.deadline ? Date.parse(row.operation.deadline) : Infinity,
    );
    for (;;) {
      assertCurrent();
      if (isReady(row, projectId)) return { workspace: row, entries };
      const serverPhase = row.operation?.phase;
      setPhase(serverPhase === 'initializing' || serverPhase === 'checking_files' ? 'files' : 'connecting');
      if (!Number.isFinite(deadline) || Date.now() >= deadline) {
        throw failure('This workspace did not become ready in time.', 504, 'workbench_start_timeout');
      }
      const started = Date.now();
      const next = await request<WorkspaceStatusReply>(`?wait_seconds=${STATUS_WAIT_SECONDS}`, {
        timeoutMs: STATUS_TIMEOUT_MS,
      });
      if (!next.workspace) throw failure('This workspace is unavailable.', 404);
      if (next.workspace.id !== row.id || next.workspace.generation !== row.generation) {
        observe(next.workspace);
        throw failure('This workspace was replaced. Close and reopen the file.', 409, 'workbench_generation_changed');
      }
      row = next.workspace;
      entries = next.entries;
      observe(row);
      await paceStatusObservation(row, started);
    }
  }

  async function prepare(force = false): Promise<CloudWorkbench> {
    setPhase('checking');
    let pending = openings.get(identity);
    if (!pending) {
      const result = (async () => {
        const status = await request<WorkspaceStatusReply>('');
        assertCurrent();
        const current = status.workspace;
        if (current && openingBlock(current.state, current.operation?.error, current.operation?.pending)) {
          isReady(current, projectId);
        }
        // Opening a file is a user request, so it may wake the computer.
        // Status polling alone never creates or resumes compute.
        if (
          !force &&
          status.workspace?.state === 'running' &&
          !status.workspace.operation?.pending &&
          !status.workspace.operation?.error
        ) {
          return { ...status, workspace: status.workspace };
        }
        setPhase('connecting');
        const woken = await request<CloudWorkbench>('', { method: 'POST', timeoutMs: WAKE_TIMEOUT_MS });
        observe(woken);
        return waitForReady(woken);
      })();
      pending = { result };
      openings.set(identity, pending);
      void result
        .finally(() => {
          if (openings.get(identity) === pending) openings.delete(identity);
        })
        .catch(() => {});
    }
    const result = await pending.result;
    assertCurrent();
    const row = accept(result.workspace);
    if (result.entries) openingRoot = { entries: result.entries, expiresAt: Date.now() + 5_000 };
    return row;
  }

  async function ensure(): Promise<CloudWorkbench> {
    assertCurrent();
    if (workspace) return workspace;
    if (!preparing) {
      preparing = prepare().finally(() => {
        preparing = null;
      });
    }
    return preparing;
  }

  return {
    identity,
    request,
    ensure,
    current: () => workspace,
    openingPhase: {
      getSnapshot: () => phase,
      subscribe: (listener: () => void) => {
        phaseListeners.add(listener);
        return () => {
          phaseListeners.delete(listener);
        };
      },
    },
    workspaceState: {
      getSnapshot: () => observed,
      subscribe: (listener: () => void) => {
        workspaceListeners.add(listener);
        return () => {
          workspaceListeners.delete(listener);
        };
      },
    },
    setFilesPhase: () => setPhase('files'),
    /** Root entries returned by the opening request, valid for a few seconds. */
    takeOpeningRoot: (): WorkspaceEntry[] | null => {
      const root = openingRoot;
      openingRoot = undefined;
      return root && Date.now() < root.expiresAt ? root.entries : null;
    },
    forgetOpening: () => {
      openingRoot = undefined;
    },
    /**
     * Wake the pinned workspace again. A different generation is rejected, so a
     * rebuilt computer never receives a draft written against the old one.
     */
    resume: () => prepare(true),
  };
}
