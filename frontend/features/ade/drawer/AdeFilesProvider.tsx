'use client';

import React, { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { apiStreamRequest } from '@/lib/apiClient';
import { publishedFiles, workspaceEndpoint, type FileClient } from '@/lib/workspaceFiles';
import { createCloudFileClient } from '@/features/cloud-files/cloudFileClient';
import { useCloudProjectFiles } from '@/features/cloud-files/useCloudProjectFiles';
import type { CloudProjectFiles } from '@/features/cloud-files/cloudDataPort';
import { WorkspaceFilesContext } from '@/lib/hooks/useWorkspaceFiles';
import { useAdeRuntime } from '../store/adeRuntime';
import { adeT } from '../i18n';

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

const AdeCloudFilesContext = createContext<{ projectId: string; files: CloudProjectFiles } | null>(null);

/** The drawer computer's shared file service, when `projectId` is that computer. */
export function useAdeCloudFiles(projectId: string): CloudProjectFiles | null {
  const value = useContext(AdeCloudFilesContext);
  return value?.projectId === projectId ? value.files : null;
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
 * The drawer's file client for one Cloud computer. Writes always go to the
 * computer (waking it if it sleeps), through the same service the editor
 * uses; the published copy is only read, while the computer sleeps or when a
 * live read fails, and that fallback is reported instead of hidden.
 */
export function createDrawerFileClient(
  live: FileClient,
  readLive: () => boolean,
  markLiveFailed: (reason?: string) => void,
): FileClient {
  async function read<T>(liveOp: () => Promise<T>, publishedOp: () => Promise<T>): Promise<T> {
    if (!readLive()) return publishedOp();
    try {
      return await liveOp();
    } catch (error) {
      if ((error as { name?: string } | null)?.name === 'AbortError') throw error;
      markLiveFailed(error instanceof Error ? error.message : adeT('dr.liveDown'));
      return publishedOp();
    }
  }

  return {
    listDir: (project, path, options) =>
      read(() => live.listDir(project, path, options), () => publishedFiles.listDir(project, path, options)),
    readFile: (project, path, signal) =>
      read(() => live.readFile(project, path, signal), () => publishedFiles.readFile(project, path, signal)),
    stat: (project, path, signal) =>
      read(() => live.stat(project, path, signal), () => publishedFiles.stat(project, path, signal)),
    fetchRawBlob: (project, path, options) =>
      read(() => live.fetchRawBlob(project, path, options), () => publishedFiles.fetchRawBlob(project, path, options)),
    downloadNode: (project, path) =>
      read(() => live.downloadNode(project, path), () => publishedFiles.downloadNode(project, path)),
    writeFile: live.writeFile,
    writeBinaryFile: live.writeBinaryFile,
    uploadFile: live.uploadFile,
    mkdir: live.mkdir,
    moveFile: live.moveFile,
    removeFile: live.removeFile,
    bulkRemoveFiles: live.bulkRemoveFiles,
  };
}

/**
 * Follows `/workbench/events` for one generation, so the Files browser and the
 * open file refresh when an Agent edits files. Reconnects with backoff.
 */
function useWorkspaceChangeEvents({
  projectId,
  generation,
  onChange,
  onUnavailable,
}: {
  projectId: string;
  /** Empty while the computer is not live: nothing to follow. */
  generation: string;
  onChange: () => void;
  onUnavailable: () => void;
}) {
  const handlers = useRef({ onChange, onUnavailable });
  handlers.current = { onChange, onUnavailable };

  useEffect(() => {
    if (!generation) return;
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
          if (frame.includes('event: change')) handlers.current.onChange();
          if (frame.includes('event: unavailable')) {
            handlers.current.onUnavailable();
            return false;
          }
          return true;
        });
      } catch {
        if (!controller.signal.aborted) handlers.current.onUnavailable();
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
  }, [generation, projectId]);
}

/**
 * One computer's workspace as the pool knows it, and the shared file service
 * for it. The file session wakes the computer on a write; the pool (and so
 * every view of it) follows each workspace row the session sees.
 */
function useComputerFiles(projectId: string) {
  const { userId, pool, poolState, machines } = useAdeRuntime();
  const machine = machines.find(item => item.id === projectId) ?? null;
  const workspace = poolState.workspaces[projectId] ?? null;
  const isRunning = Boolean(userId && workspace?.project_id === projectId && workspace.state === 'running');
  const generation = workspace?.generation ?? '';
  const cloud = useCloudProjectFiles(userId, projectId, machine?.name ?? '', machine?.canWrite ?? false, generation || null);

  useEffect(() => {
    if (!cloud) return;
    const sync = () => pool.observeWorkbench(projectId, cloud.workspaceState.getSnapshot());
    sync();
    return cloud.workspaceState.subscribe(sync);
  }, [cloud, pool, projectId]);

  const workspaceKey = isRunning && workspace ? `${userId}:${workspace.id}:${generation}` : 'published';
  return { cloud, workspace, isRunning, generation, workspaceKey };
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
  const { pool } = useAdeRuntime();
  const { cloud, workspace, isRunning, generation, workspaceKey } = useComputerFiles(projectId);

  const [fallbackState, setFallbackState] = useState<{ key: string; reason: string } | null>(null);
  const [revision, setRevision] = useState(0);

  const liveDisabled = isRunning && fallbackState?.key === workspaceKey;
  const fallbackReason = liveDisabled ? fallbackState?.reason ?? null : null;

  useWorkspaceChangeEvents({
    projectId,
    generation: isRunning && !liveDisabled ? generation : '',
    onChange: () => {
      cloud?.invalidate();
      setRevision(r => r + 1);
    },
    onUnavailable: () => void pool.peekWorkbench(projectId),
  });

  const files = useMemo<FileClient>(() => {
    if (!cloud) return publishedFiles;
    const readLive = isRunning && !liveDisabled;
    return createDrawerFileClient(
      createCloudFileClient(cloud, projectId),
      () => readLive,
      reason => {
        setFallbackState({ key: workspaceKey, reason: reason || adeT('dr.liveDown') });
      },
    );
  }, [cloud, isRunning, liveDisabled, projectId, workspaceKey]);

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
        cloud?.invalidate();
        void pool.peekWorkbench(projectId);
        setRevision(r => r + 1);
      },
    }),
    [cloud, fallbackReason, mode, pool, projectId],
  );

  const cloudValue = useMemo(() => (cloud ? { projectId, files: cloud } : null), [cloud, projectId]);

  return (
    <AdeFilesStatusContext.Provider value={statusValue}>
      <AdeCloudFilesContext.Provider value={cloudValue}>
        <WorkspaceFilesContext.Provider value={contextValue}>{children}</WorkspaceFilesContext.Provider>
      </AdeCloudFilesContext.Provider>
    </AdeFilesStatusContext.Provider>
  );
}
