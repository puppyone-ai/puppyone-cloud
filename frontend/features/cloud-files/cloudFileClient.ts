/**
 * The drawer's `FileClient` over one project's shared `CloudProjectFiles`, so
 * the Files browser and the editor read and write through the same pinned
 * workspace, caches and mutation order. The computer is the only writer: a
 * write never falls back to published content, it wakes the computer instead.
 */
import * as published from '@/lib/contentTreeApi';
import type { FileClient } from '@/lib/workspaceFiles';
import { resolveFormat } from '@/lib/fileFormats';
import type { CloudProjectFiles } from './cloudDataPort';
import { type CloudEntry, workspaceParentPath } from './protocol';

function nodeType(entry: Pick<CloudEntry, 'name' | 'type'>): published.NodeType {
  if (entry.type === 'folder') return 'folder';
  const format = resolveFormat({ name: entry.name, mimeType: null });
  if (format.id === 'markdown') return 'markdown';
  if (format.id === 'json') return 'json';
  return 'file';
}

function modifiedAt(modifiedNs: string | undefined): string | null {
  if (!modifiedNs) return null;
  try {
    const ms = Number(BigInt(modifiedNs) / BigInt(1_000_000));
    return Number.isFinite(ms) && ms > 0 ? new Date(ms).toISOString() : null;
  } catch {
    return null;
  }
}

function toNodeInfo(entry: CloudEntry, projectId: string): published.NodeInfo {
  return published.entryToNodeInfo(
    {
      name: entry.name,
      path: entry.path,
      type: nodeType(entry),
      size_bytes: entry.size_bytes ?? 0,
      content_hash: entry.modified_ns ? `native:${entry.modified_ns}:${entry.size_bytes ?? 0}` : null,
      mime_type: entry.mime_type ?? null,
      children_count: entry.children_count ?? null,
      updated_at: modifiedAt(entry.modified_ns),
    },
    projectId,
  );
}

export function createCloudFileClient(cloud: CloudProjectFiles, projectId: string): FileClient {
  const live = cloud.liveFiles;
  /** Versions seen by reads; a write without one may only create the file. */
  const versions = new Map<string, string>();
  const assertProject = (project: string) => {
    if (project !== projectId) throw new Error('Workspace Project changed.');
  };
  const baselineFor = (path: string, expected?: string | null) =>
    expected && expected.startsWith('cloud-workspace:') ? expected : versions.get(path) ?? null;

  const listDir: FileClient['listDir'] = async (project, path = '') => {
    assertProject(project);
    const { entries } = await live.list(path);
    const nodes = entries.map(entry => toNodeInfo(entry, project));
    return { nodes, total: nodes.length };
  };

  const readFile: FileClient['readFile'] = async (project, path) => {
    assertProject(project);
    const result = await live.readText(path);
    versions.set(path, result.version);
    const type = nodeType(result.entry);
    let content = null;
    if (type === 'json') {
      try {
        content = JSON.parse(result.content);
      } catch {
        /* The source editor still shows invalid JSON. */
      }
    }
    return { path, type, content, content_text: result.content, content_hash: result.version };
  };

  const stat: FileClient['stat'] = async (project, path) => {
    assertProject(project);
    if (!path) return { path, type: 'folder', name: '', content_hash: null, exists: true };
    const { entries } = await live.list(workspaceParentPath(path));
    const found = entries.find(entry => entry.path === path);
    return found
      ? { ...toNodeInfo(found, project), exists: true }
      : { path, type: 'file', name: path.split('/').at(-1)!, content_hash: null, exists: false };
  };

  const fetchRawBlob: FileClient['fetchRawBlob'] = async (project, path, options = {}) => {
    assertProject(project);
    if (options.pathBytes) throw new Error('Byte-path links must be opened from published history.');
    const result = await live.read(path);
    return new Blob([new Uint8Array(result.bytes)]);
  };

  const writeBytes = async (path: string, bytes: Uint8Array, expected?: string | null) => {
    const result = await live.writeBytes(path, bytes, baselineFor(path, expected));
    versions.set(path, result.version);
    // A live save makes no Git commit. Keep this wire distinction explicit.
    return { path, commit_id: '', merged: false, conflicts: [] };
  };

  const writeFile: FileClient['writeFile'] = async (...args) => {
    const [project, path, content, , , expectedRevision] = args;
    assertProject(project);
    const text = typeof content === 'string' ? content : JSON.stringify(content, null, 2);
    return writeBytes(path, new TextEncoder().encode(text ?? 'null'), expectedRevision);
  };

  const writeBinaryFile: FileClient['writeBinaryFile'] = async (project, path, bytes) => {
    assertProject(project);
    return writeBytes(path, bytes);
  };

  const mkdir: FileClient['mkdir'] = async (project, path) => {
    assertProject(project);
    await live.change('mkdir', path);
    return { path };
  };

  const moveFile: FileClient['moveFile'] = async (project, path, destination) => {
    assertProject(project);
    await live.change('move', path, destination);
    versions.delete(path);
    return { old_path: path, new_path: destination };
  };

  const removeFile: FileClient['removeFile'] = async (project, path) => {
    assertProject(project);
    await live.change('remove', path);
    versions.delete(path);
    return { path };
  };

  const bulkRemoveFiles: FileClient['bulkRemoveFiles'] = async (project, paths) => {
    for (const path of paths) await removeFile(project, path);
    return { paths, commit_id: '' };
  };

  const downloadNode: FileClient['downloadNode'] = async (project, path) => {
    const url = URL.createObjectURL(await fetchRawBlob(project, path));
    try {
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = path.split('/').at(-1) || 'download';
      anchor.click();
    } finally {
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  };

  return {
    listDir,
    readFile,
    stat,
    fetchRawBlob,
    writeFile,
    writeBinaryFile,
    uploadFile: async (project, path, file) => {
      assertProject(project);
      await live.uploadFile(path, file);
      versions.delete(path);
    },
    mkdir,
    moveFile,
    removeFile,
    bulkRemoveFiles,
    downloadNode,
  };
}
