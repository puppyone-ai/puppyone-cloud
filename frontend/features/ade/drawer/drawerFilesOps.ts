import {
  entryToNodeInfo,
  treeList,
  type NodeInfo,
} from '@/lib/contentTreeApi';
import { uploadFilesWithAuth } from '@/lib/uploadApi';
import type { FileClient } from '@/lib/workspaceFiles';
import { adeT } from '../i18n';

/** Produces a collision-safe sibling name (`untitled.md` -> `untitled 2.md`). */
export function uniqueSiblingName(desiredName: string, existingNames: readonly string[]): string {
  const taken = new Set(existingNames.map(n => n.toLowerCase()));
  if (!taken.has(desiredName.toLowerCase())) return desiredName;
  const dot = desiredName.lastIndexOf('.');
  const hasExt = dot > 0 && dot < desiredName.length - 1;
  const stem = hasExt ? desiredName.slice(0, dot) : desiredName;
  const ext = hasExt ? desiredName.slice(dot) : '';
  for (let i = 2; i < 200; i += 1) {
    const candidate = `${stem} ${i}${ext}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return `${stem} ${Date.now()}${ext}`;
}

export function sortFileNodes(nodes: readonly NodeInfo[]): NodeInfo[] {
  return [...nodes].sort((a, b) => {
    const aDir = a.type === 'folder' ? 0 : 1;
    const bDir = b.type === 'folder' ? 0 : 1;
    if (aDir !== bDir) return aDir - bDir;
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
  });
}

/**
 * Binary-safe & directory-aware upload:
 * - Published mode: uses `uploadFilesWithAuth` multipart S3 upload (preserves `webkitRelativePath`).
 * - Live sandbox mode: creates nested subdirectories via `mkdir` and writes raw bytes via `writeBinaryFile`.
 */
export async function uploadWorkspaceFiles(params: {
  projectId: string;
  currentDir: string;
  filesList: File[];
  fileClient: FileClient;
  isLiveWorkspace: boolean;
}): Promise<void> {
  const { projectId, currentDir, filesList, fileClient, isLiveWorkspace } = params;
  const realFiles = filesList.filter(f => !f.name.endsWith('.puppyone-skipped'));
  if (realFiles.length === 0) return;

  if (!isLiveWorkspace) {
    const results = await uploadFilesWithAuth({
      projectId,
      files: realFiles,
      parentPath: currentDir || null,
    });
    const failed = results.find(r => r.status !== 'completed');
    if (failed) {
      throw new Error(failed.error || adeT('dr.uploadOneFailed', { name: failed.filename }));
    }
    return;
  }

  const createdDirs = new Set<string>();
  for (const file of realFiles) {
    const rel = (file.webkitRelativePath || file.name).replace(/^\/+/, '');
    const dest = currentDir ? `${currentDir}/${rel}` : rel;
    const segments = dest.split('/');
    if (segments.length > 1) {
      let acc = '';
      for (let i = 0; i < segments.length - 1; i += 1) {
        acc = acc ? `${acc}/${segments[i]}` : segments[i];
        if (!createdDirs.has(acc)) {
          createdDirs.add(acc);
          await fileClient.mkdir(projectId, acc).catch(() => {});
        }
      }
    }
    const buf = await file.arrayBuffer();
    await fileClient.writeBinaryFile(
      projectId,
      dest,
      new Uint8Array(buf),
      file.type || 'application/octet-stream',
    );
  }
}

/** Recursive workspace search capped cleanly for both published (`/tree`) and live BFS. */
export async function searchWorkspaceRecursive(params: {
  projectId: string;
  baseDir: string;
  query: string;
  fileClient: FileClient;
  isLiveWorkspace: boolean;
  signal: AbortSignal;
}): Promise<NodeInfo[]> {
  const { projectId, baseDir, query, fileClient, isLiveWorkspace, signal } = params;
  const q = query.trim().toLowerCase();
  if (!q) return [];

  if (!isLiveWorkspace) {
    const entries = await treeList(projectId, baseDir, 8);
    if (signal.aborted) return [];
    return sortFileNodes(
      entries
        .map(e => entryToNodeInfo(e, projectId))
        .filter(n => n.name.toLowerCase().includes(q) || n.path.toLowerCase().includes(q)),
    ).slice(0, 120);
  }

  const hits: NodeInfo[] = [];
  const queue: string[] = [baseDir];
  const visited = new Set<string>();
  let scannedDirs = 0;
  const MAX_DIRS = 60;

  while (queue.length > 0 && scannedDirs < MAX_DIRS && !signal.aborted) {
    const dir = queue.shift()!;
    if (visited.has(dir)) continue;
    visited.add(dir);
    scannedDirs += 1;
    try {
      const res = await fileClient.listDir(projectId, dir, { signal });
      for (const node of res.nodes) {
        if (node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q)) {
          hits.push(node);
        }
        if (node.type === 'folder' && !node.name.startsWith('.') && node.name !== 'node_modules') {
          queue.push(node.path);
        }
      }
    } catch {
      // Skip unreadable subdirectories during search.
    }
  }
  return sortFileNodes(hits).slice(0, 120);
}
