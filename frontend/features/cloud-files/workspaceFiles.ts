/**
 * Live file I/O for one pinned workbench. Caches are keyed by workspace-relative
 * path and invalidated by path: a write touches only the entries it names.
 * Ported from Desktop `cloudWorkspaceFiles.ts`.
 */
import { getFileSemanticKind } from '@puppyone/shared-ui';
import {
  decodeWorkspaceBytes,
  encodeWorkspaceBytes,
  formatWorkspaceVersion,
  parseWorkspaceVersion,
  workspaceFailure as failure,
  workspaceParentPath,
  type CloudEntry,
  type WorkspaceEntry,
  type WorkspaceFileReply,
} from './protocol';
import type { CloudWorkspaceSession } from './workspaceSession';

export type CloudWorkspaceFiles = ReturnType<typeof createCloudWorkspaceFiles>;

const MAX_CACHED_DIRECTORIES = 128;

export function createCloudWorkspaceFiles(workspace: CloudWorkspaceSession, assertCurrent: () => void) {
  const directories = new Map<string, { entries: CloudEntry[] }>();
  const reads = new Map<string, Promise<WorkspaceFileReply>>();
  const listings = new Map<string, Promise<{ entries: CloudEntry[] }>>();
  let cacheEpoch = 0;

  async function query(path: string) {
    const row = await workspace.ensure();
    return new URLSearchParams({ generation: row.generation, path });
  }
  const version = (revision: string) => formatWorkspaceVersion(workspace.current()!, revision);
  const map = (entry: WorkspaceEntry, parent: string): CloudEntry => {
    if (!entry || !entry.name || /[/\\\0]/.test(entry.name) || ['.', '..', '.git'].includes(entry.name)) {
      throw failure('Invalid workspace directory entry.');
    }
    const path = parent ? `${parent}/${entry.name}` : entry.name;
    return {
      path,
      name: entry.name,
      type: entry.kind === 'directory' ? 'folder' : getFileSemanticKind(path),
      size_bytes: entry.size,
      modified_ns: entry.modified_ns,
    };
  };

  /** Drop every cached byte and listing: the scope of a change is unknown. */
  function invalidate() {
    cacheEpoch++;
    workspace.forgetOpening();
    directories.clear();
    reads.clear();
    listings.clear();
  }

  /** Drop what a change to these paths can affect: themselves, descendants and parent listings. */
  function invalidatePaths(paths: readonly string[]) {
    if (paths.length === 0) return;
    cacheEpoch++;
    const affected = (key: string) => paths.some(path => key === path || key.startsWith(`${path}/`));
    const parents = new Set(paths.map(workspaceParentPath));
    for (const cache of [directories, listings]) {
      for (const key of [...cache.keys()]) if (affected(key) || parents.has(key)) cache.delete(key);
    }
    for (const key of [...reads.keys()]) if (affected(key)) reads.delete(key);
  }

  async function list(path: string) {
    assertCurrent();
    let pending = listings.get(path);
    if (!pending) {
      const epoch = cacheEpoch;
      pending = (async () => {
        if (!path) {
          await workspace.ensure();
          assertCurrent();
          const root = workspace.takeOpeningRoot();
          if (root) {
            const value = { entries: root.map(entry => map(entry, '')) };
            if (epoch === cacheEpoch) directories.set(path, value);
            return value;
          }
        }
        const parameters = await query(path);
        if (!path) workspace.setFilesPhase();
        const result = await workspace.request<{ entries: WorkspaceEntry[] }>(`/files?${parameters}`);
        const value = { entries: result.entries.map(entry => map(entry, path)) };
        if (epoch === cacheEpoch) {
          directories.set(path, value);
          if (directories.size > MAX_CACHED_DIRECTORIES) directories.delete(directories.keys().next().value!);
        }
        return value;
      })();
      listings.set(path, pending);
      void pending
        .finally(() => {
          if (listings.get(path) === pending) listings.delete(path);
        })
        .catch(() => {});
    }
    const value = await pending;
    assertCurrent();
    return value;
  }

  async function stat(path: string, rootName: string): Promise<CloudEntry> {
    if (!path) {
      await workspace.ensure();
      return { path, name: rootName, type: 'folder', exists: true };
    }
    const value = (await list(workspaceParentPath(path))).entries.find(entry => entry.path === path);
    if (!value) throw failure('Cloud file not found.', 404);
    return value;
  }

  async function read(path: string) {
    let pending = reads.get(path);
    if (!pending) {
      pending = (async () => workspace.request<WorkspaceFileReply>(`/file?${await query(path)}`))();
      reads.set(path, pending);
      void pending
        .finally(() => {
          if (reads.get(path) === pending) reads.delete(path);
        })
        .catch(() => {});
    }
    const result = await pending;
    assertCurrent();
    const bytes = decodeWorkspaceBytes(result.content_base64);
    if (result.name !== path.split('/').at(-1) || result.size !== bytes.length) {
      throw failure('Cloud returned a different file.');
    }
    return { bytes, version: version(result.revision), entry: { ...map(result, workspaceParentPath(path)), path } };
  }

  /** A null baseline creates the file; the server refuses to replace one that exists. */
  async function writeBytes(path: string, bytes: Uint8Array, baseline: string | null) {
    const row = await workspace.ensure();
    const base = baseline === null ? null : parseWorkspaceVersion(baseline);
    if (base && (base.workspace !== row.id || base.generation !== row.generation)) {
      throw failure('The file belongs to a different workspace generation. Reload before saving.');
    }
    const result = await workspace.request<{ revision: string }>(`/file?${await query(path)}`, {
      method: 'PUT',
      body: JSON.stringify({
        path,
        content_base64: encodeWorkspaceBytes(bytes),
        expected_revision: base?.revision ?? null,
      }),
    });
    // Saving an existing file changes only its bytes; creating one changes its parent listing.
    if (base) reads.delete(path);
    else invalidatePaths([path]);
    return { path, version: version(result.revision) };
  }

  /** Create-only upload. The worker publishes the name only on the final chunk. */
  async function uploadFile(path: string, file: File) {
    if (file.size > 1_000_000_000) throw failure('File exceeds the 1 GB upload limit.', 413);
    const uploadId = crypto.randomUUID();
    const url = `/file?${await query(path)}`;
    const chunkSize = 4 * 1024 * 1024;
    try {
      for (let offset = 0; offset < file.size; offset += chunkSize) {
        const end = Math.min(offset + chunkSize, file.size);
        const bytes = await file.slice(offset, end).arrayBuffer();
        assertCurrent();
        const receipt = await workspace.request<{ size: number; revision?: string }>(url, {
          method: 'PUT',
          body: JSON.stringify({
            path, upload_id: uploadId, total_bytes: file.size, offset,
            content_base64: encodeWorkspaceBytes(new Uint8Array(bytes)),
          }),
        });
        assertCurrent();
        if (receipt.size !== end || (end === file.size && !/^[0-9a-f]{64}$/.test(receipt.revision ?? ''))) {
          throw failure('Cloud upload receipt could not be verified.');
        }
      }
    } finally {
      invalidatePaths([path]);
    }
  }

  const write = (path: string, content: string, baseline: string | null) =>
    writeBytes(path, new TextEncoder().encode(content), baseline);

  async function change(action: 'mkdir' | 'move' | 'remove', path: string, destination?: string) {
    await workspace.request(`/files?${await query(path)}`, {
      method: 'POST',
      body: JSON.stringify({ action, path, ...(destination ? { destination } : {}) }),
    });
    invalidatePaths(destination ? [path, destination] : [path]);
  }

  return {
    list,
    stat,
    read,
    write,
    writeBytes,
    uploadFile,
    change,
    invalidate,
    invalidatePaths,
    readText: async (path: string) => {
      const result = await read(path);
      return { ...result, content: new TextDecoder('utf-8', { fatal: true }).decode(result.bytes) };
    },
    peekDirectory: (path: string) => directories.get(path),
  };
}
