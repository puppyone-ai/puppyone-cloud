'use client';

import React, { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { apiStreamRequest } from '@/lib/apiClient';
import {
  createWorkspaceFiles,
  publishedFiles,
  workspaceEndpoint,
  type FileClient,
  type LiveWorkspace,
} from '@/lib/workspaceFiles';
import { WorkspaceFilesContext } from '@/lib/hooks/useWorkspaceFiles';
import { useAdeRuntime } from '../store/adeRuntime';
import { useAdeI18n, adeT } from '../i18n';

export type AdeFileSourceMode = 'published' | 'live' | 'published-fallback';

interface AdeFilesStatus {
  mode: AdeFileSourceMode;
  fallbackReason: string | null;
  retryLive: () => void;
}

const AdeFilesStatusContext = createContext<AdeFilesStatus>({
  mode: 'published',
  fallbackReason: null,
  retryLive: () => {},
});

export function useAdeFilesStatus(): AdeFilesStatus {
  return useContext(AdeFilesStatusContext);
}

async function readWorkspaceEventFrames(
  response: Response,
  signal: AbortSignal,
  onFrame: (frame: string) => boolean,
): Promise<void> {
  if (!response.ok || !response.body) throw new Error('Workspace event stream unavailable');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = '';
  try {
    while (!signal.aborted) {
      const { done, value } = await reader.read();
      if (done) return;
      buffered += decoder.decode(value, { stream: true });
      if (buffered.length > 32_768) throw new Error('Workspace event frame overflow');
      let boundary = buffered.indexOf('\n\n');
      while (boundary >= 0) {
        const frame = buffered.slice(0, boundary);
        buffered = buffered.slice(boundary + 2);
        if (!onFrame(frame)) return;
        boundary = buffered.indexOf('\n\n');
      }
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

/**
 * Wraps a live workbench FileClient so reads gracefully fall back to Git-backed
 * `publishedFiles` when the sandbox is transiently unreachable, while surfacing
 * an explicit status notice instead of silently diverting writes.
 */
export function createResilientFileClient(
  workspace: LiveWorkspace,
  isLiveDisabled: () => boolean,
  markLiveFailed: (reason?: string) => void,
): FileClient {
  const live = createWorkspaceFiles(workspace);

  async function readWithFallback<T>(
    liveOp: () => Promise<T>,
    publishedOp: () => Promise<T>,
  ): Promise<T> {
    if (isLiveDisabled()) return publishedOp();
    try {
      return await liveOp();
    } catch (error) {
      if ((error as { name?: string } | null)?.name === 'AbortError') throw error;
      const reason = error instanceof Error ? error.message : adeT('dr.liveDown');
      markLiveFailed(reason);
      return publishedOp();
    }
  }

  async function writeStrict<T>(liveOp: () => Promise<T>, publishedOp: () => Promise<T>): Promise<T> {
    if (isLiveDisabled()) {
      return publishedOp();
    }
    try {
      return await liveOp();
    } catch (error) {
      if ((error as { name?: string } | null)?.name === 'AbortError') throw error;
      const reason = error instanceof Error ? error.message : adeT('dr.liveDown');
      markLiveFailed(reason);
      throw new Error(adeT('dr.liveDownSave', { reason }));
    }
  }

  return {
    listDir: (project, path, options) =>
      readWithFallback(
        () => live.listDir(project, path, options),
        () => publishedFiles.listDir(project, path, options),
      ),
    readFile: (project, path, signal) =>
      readWithFallback(
        () => live.readFile(project, path, signal),
        () => publishedFiles.readFile(project, path, signal),
      ),
    stat: (project, path, signal) =>
      readWithFallback(
        () => live.stat(project, path, signal),
        () => publishedFiles.stat(project, path, signal),
      ),
    fetchRawBlob: (project, path, options) =>
      readWithFallback(
        () => live.fetchRawBlob(project, path, options),
        () => publishedFiles.fetchRawBlob(project, path, options),
      ),
    writeFile: (...args) =>
      writeStrict(
        () => live.writeFile(...args),
        () => publishedFiles.writeFile(...args),
      ),
    writeBinaryFile: (project, path, bytes, mimeType) =>
      writeStrict(
        () => live.writeBinaryFile(project, path, bytes, mimeType),
        () => publishedFiles.writeBinaryFile(project, path, bytes, mimeType),
      ),
    mkdir: (project, path) =>
      writeStrict(
        () => live.mkdir(project, path),
        () => publishedFiles.mkdir(project, path),
      ),
    moveFile: (project, path, dest) =>
      writeStrict(
        () => live.moveFile(project, path, dest),
        () => publishedFiles.moveFile(project, path, dest),
      ),
    removeFile: (project, path) =>
      writeStrict(
        () => live.removeFile(project, path),
        () => publishedFiles.removeFile(project, path),
      ),
    bulkRemoveFiles: (project, paths) =>
      writeStrict(
        () => live.bulkRemoveFiles(project, paths),
        () => publishedFiles.bulkRemoveFiles(project, paths),
      ),
    downloadNode: (project, path) =>
      readWithFallback(
        () => live.downloadNode(project, path),
        () => publishedFiles.downloadNode(project, path),
      ),
  };
}

/**
 * ADE-native WorkspaceFilesContext provider:
 * - Reuses `AdeMachinePool` workbench metadata (no 3s poll thrash)
 * - Subscribes to `/workbench/events?generation=...` SSE for real-time agent file updates
 * - Uses per-instance transient fallback with visible "Retry live" affordance
 */
export function AdeFilesProvider({
  projectId,
  children,
}: {
  projectId: string;
  children: ReactNode;
}) {
  const { t } = useAdeI18n();
  const { userId, pool, poolState } = useAdeRuntime();
  const workspace = poolState.workspaces[projectId] ?? null;
  const isRunning = Boolean(
    userId && workspace && workspace.project_id === projectId && workspace.state === 'running',
  );
  const generation = workspace?.generation ?? '';
  const workspaceKey = isRunning && workspace ? `${userId}:${workspace.id}:${generation}` : 'published';

  const [fallbackState, setFallbackState] = useState<{ key: string; reason: string } | null>(null);
  const [revision, setRevision] = useState(0);

  const liveDisabled = isRunning && fallbackState?.key === workspaceKey;
  const fallbackReason = liveDisabled ? fallbackState?.reason ?? null : null;

  // Live SSE file watcher: refreshes DrawerFilesBrowser & DrawerPreviewPane whenever the agent edits files.
  useEffect(() => {
    if (!isRunning || !generation || liveDisabled) return;
    const controller = new AbortController();
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let attempt = 0;

    const connect = async () => {
      try {
        const query = new URLSearchParams({ generation });
        const response = await apiStreamRequest(`${workspaceEndpoint(projectId)}/events?${query}`, {
          signal: controller.signal,
        });
        attempt = 0;
        await readWorkspaceEventFrames(response, controller.signal, frame => {
          if (frame.includes('event: change')) {
            setRevision(r => r + 1);
          }
          if (frame.includes('event: unavailable')) {
            void pool.peekWorkbench(projectId);
            return false;
          }
          return true;
        });
      } catch {
        if (!controller.signal.aborted) {
          void pool.peekWorkbench(projectId);
        }
      }
      if (!controller.signal.aborted) {
        const delayMs = Math.min(30_000, 3_000 * 2 ** Math.min(attempt++, 3));
        retryTimer = setTimeout(() => {
          void connect();
        }, delayMs);
      }
    };

    void connect();
    return () => {
      controller.abort();
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [generation, isRunning, liveDisabled, pool, projectId]);

  const files = useMemo<FileClient>(() => {
    if (!isRunning || !workspace || liveDisabled) {
      return publishedFiles;
    }
    return createResilientFileClient(
      workspace,
      () => false,
      reason => {
        setFallbackState({ key: workspaceKey, reason: reason || adeT('dr.liveDown') });
      },
    );
  }, [isRunning, liveDisabled, workspace, workspaceKey]);

  let mode: AdeFileSourceMode = 'published';
  if (isRunning) {
    mode = liveDisabled ? 'published-fallback' : 'live';
  }

  const contextValue = useMemo(
    () => ({
      files,
      identity: liveDisabled ? `fallback:${workspaceKey}` : workspaceKey,
      revision,
      ready: true,
      workspace: liveDisabled ? null : workspace,
    }),
    [files, liveDisabled, revision, workspace, workspaceKey],
  );

  const statusValue = useMemo<AdeFilesStatus>(
    () => ({
      mode,
      fallbackReason,
      retryLive: () => {
        setFallbackState(null);
        void pool.peekWorkbench(projectId);
        setRevision(r => r + 1);
      },
    }),
    [fallbackReason, mode, pool, projectId],
  );

  return (
    <AdeFilesStatusContext.Provider value={statusValue}>
      <WorkspaceFilesContext.Provider value={contextValue}>
        {children}
      </WorkspaceFilesContext.Provider>
    </AdeFilesStatusContext.Provider>
  );
}
