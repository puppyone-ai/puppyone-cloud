'use client';

/**
 * One file service per (account, Cloud project), shared by every surface that
 * shows the project's files, so a drawer reopening a file reuses the pinned
 * workspace, its listings and its revision snapshots.
 */
import { useMemo } from 'react';
import { createCloudProjectFiles, type CloudProjectFiles } from './cloudDataPort';

type Entry = { files: CloudProjectFiles; projectName: string; writable: boolean };

const services = new Map<string, Entry>();
let currentUserId: string | null = null;

function serviceKey(userId: string, projectId: string) {
  return `${userId}\u0000${projectId}`;
}

export function getCloudProjectFiles(input: {
  userId: string;
  projectId: string;
  projectName: string;
  writable: boolean;
  /** The generation the caller knows is current; a service pinned to another one is replaced. */
  generation?: string | null;
}): CloudProjectFiles {
  if (currentUserId !== input.userId) {
    // Another account: nothing pinned for the previous one may be reused.
    services.clear();
    currentUserId = input.userId;
  }
  const key = serviceKey(input.userId, input.projectId);
  const existing = services.get(key);
  const pinned = existing?.files.pinnedGeneration() ?? null;
  const replaced = Boolean(input.generation && pinned && pinned !== input.generation);
  if (existing && existing.writable === input.writable && !replaced) return existing.files;
  const { userId, projectId, projectName, writable } = input;
  const files = createCloudProjectFiles({
    userId,
    projectId,
    projectName,
    writable,
    isCurrent: () => currentUserId === userId && services.get(key)?.files === files,
  });
  services.set(key, { files, projectName: input.projectName, writable: input.writable });
  return files;
}

/** Forget a project's service (deleted computer, rebuilt workspace generation). */
export function dropCloudProjectFiles(userId: string, projectId: string): void {
  services.delete(serviceKey(userId, projectId));
}

export function useCloudProjectFiles(
  userId: string | null,
  projectId: string | null,
  projectName: string,
  writable: boolean,
  generation?: string | null,
): CloudProjectFiles | null {
  return useMemo(
    () =>
      userId && projectId ? getCloudProjectFiles({ userId, projectId, projectName, writable, generation }) : null,
    [generation, projectId, projectName, userId, writable],
  );
}
