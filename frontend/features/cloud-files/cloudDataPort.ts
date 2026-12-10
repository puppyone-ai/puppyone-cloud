/**
 * The Desktop editor contract (`DataPort`) over one Cloud project's live files.
 *
 * Ported from Desktop `src/features/cloud/files/cloudDataPort.ts`: Cloud owns
 * the bytes, saves carry the revision they were based on, a conflicting save
 * returns the latest text instead of overwriting it, and mutations on
 * overlapping paths keep their order. Desktop-only services (native database
 * and Office previews, sandboxed HTML projections, PDF resource retention) are
 * Electron Main features; the browser previews those formats directly.
 */
import {
  assertValidDataResourceReference,
  createResourceUri,
  createWorkspaceResourceUri,
  getEditorSourceRequirement,
  getFileSemanticKind,
  getWorkspaceResourcePath,
  isDataResourceUri,
  resolveFileFormat,
  ResourceOperationQueue,
  type DataNode,
  type DataPort,
  type DocumentPersistenceResult,
  type FileContent,
  type ResourceUri,
  type Workspace,
} from '@puppyone/shared-ui';
import {
  statusOf,
  waitForCloudRead,
  type CloudEntry,
  type CloudWorkbench,
} from './protocol';
import { createCloudWorkspaceFiles, type CloudWorkspaceFiles } from './workspaceFiles';
import { createCloudWorkspaceSession, type CloudWorkspaceOpeningPhase } from './workspaceSession';

export type CloudProjectFilesInput = Readonly<{
  userId: string;
  projectId: string;
  projectName: string;
  writable: boolean;
  /** Revoked on project or account change, including queued saves. */
  isCurrent?: () => boolean;
}>;

export type CloudProjectFiles = Readonly<{
  workspace: Workspace;
  dataPort: DataPort;
  writable: boolean;
  /** Workspace-relative path → the editor's resource URI. */
  resourceUri: (path: string) => ResourceUri;
  openingPhase: Readonly<{
    getSnapshot: () => CloudWorkspaceOpeningPhase;
    subscribe: (listener: () => void) => () => void;
  }>;
  /** The last workspace row this project's session saw (woken, polled or pinned). */
  workspaceState: Readonly<{
    getSnapshot: () => CloudWorkbench | null;
    subscribe: (listener: () => void) => () => void;
  }>;
  /** Pinned live file I/O, shared by every view of this project. */
  liveFiles: CloudWorkspaceFiles;
  /** The generation this service is pinned to, once it has opened one. */
  pinnedGeneration: () => string | null;
  /** Drop cached listings and reads after a change made elsewhere (an Agent, another tab). */
  invalidate: (paths?: readonly string[]) => void;
  resume: () => Promise<unknown>;
}>;

const MAX_SNAPSHOT_PATHS = 128;
const MAX_SNAPSHOT_VERSIONS = 8;

export function createCloudProjectFiles({
  userId,
  projectId,
  projectName,
  writable,
  isCurrent = () => true,
}: CloudProjectFilesInput): CloudProjectFiles {
  const rootUri = createResourceUri({ scheme: 'puppyone-cloud', authority: 'web', path: `${userId}/${projectId}/root` });
  const storageIdentity = `cloud-workspace-files:${rootUri}`;
  const workspace: Workspace = {
    id: storageIdentity,
    name: projectName || projectId,
    path: rootUri,
    status: 'recording',
    projectId,
  };
  const folderId = storageIdentity;
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error('Cloud workspace session changed. Reopen the Cloud workspace.');
  };
  let invalidateFiles = () => {};
  const session = createCloudWorkspaceSession({
    userId,
    projectId,
    assertCurrent,
    onRequestFailed: () => invalidateFiles(),
  });
  const files = createCloudWorkspaceFiles(session, assertCurrent);
  invalidateFiles = files.invalidate;

  const snapshots = new Map<string, Map<string, string>>();
  const snapshotUrls = new Set<string>();
  // Mutations on overlapping paths keep their order; unrelated paths do not wait.
  const mutations = new ResourceOperationQueue();

  const relativePath = (resource: string | null): string => {
    assertValidDataResourceReference(resource);
    if (!resource) return '';
    return isDataResourceUri(resource) ? getWorkspaceResourcePath(rootUri, resource) : normalizeProviderPath(resource);
  };
  const resourceUri = (path: string): ResourceUri => createWorkspaceResourceUri(rootUri, normalizeProviderPath(path));
  const mapEntry = (entry: CloudEntry) => mapCloudEntry(entry, resourceUri(entry.path), folderId);
  const remember = (path: string, version: string, content: string) => {
    const versions = snapshots.get(path) ?? new Map<string, string>();
    versions.delete(version);
    versions.set(version, content);
    while (versions.size > MAX_SNAPSHOT_VERSIONS) versions.delete(versions.keys().next().value!);
    snapshots.set(path, versions);
    while (snapshots.size > MAX_SNAPSHOT_PATHS) snapshots.delete(snapshots.keys().next().value!);
  };
  const readText = async (path: string) => {
    const result = await files.readText(relativePath(path));
    remember(relativePath(path), result.version, result.content);
    return result;
  };
  const stat = async (path: string) => {
    try {
      const entry = await files.stat(relativePath(path), workspace.name);
      return entry.exists === false ? null : entry;
    } catch (error) {
      if (statusOf(error) === 404) return null;
      throw error;
    }
  };
  const mutate = <T>(paths: readonly string[], operation: () => Promise<T>): Promise<T> =>
    mutations.run(
      paths.map(path => ({ storageIdentity, resource: path || null })),
      () => {
        assertCurrent();
        return operation();
      },
    );
  const move = async (from: string, to: string) => {
    const oldPath = relativePath(from);
    const newPath = relativePath(to);
    if (!oldPath || !newPath) throw new Error('The Cloud project root cannot be moved.');
    await files.change('move', oldPath, newPath);
    for (const [path, versions] of [...snapshots]) {
      if (path === oldPath || path.startsWith(`${oldPath}/`)) {
        snapshots.delete(path);
        snapshots.set(`${newPath}${path.slice(oldPath.length)}`, versions);
      }
    }
  };

  const persist: NonNullable<DataPort['documentPersistence']>['persist'] = input =>
    mutate([relativePath(input.path)], async (): Promise<DocumentPersistenceResult> => {
      try {
        if (!relativePath(input.path) || !input.baseVersion) throw new Error('Reload this Cloud file before saving.');
        const result = await files.write(relativePath(input.path), input.content, input.baseVersion);
        remember(relativePath(input.path), result.version, input.content);
        return { ok: true, version: result.version };
      } catch (error) {
        if (statusOf(error) === 409) {
          try {
            const latest = await readText(input.path);
            return { ok: false, kind: 'conflict', content: latest.content, version: latest.version };
          } catch {
            /* Keep the draft when the workspace itself is unavailable. */
          }
        }
        let kind: 'not-found' | 'permission-denied' | 'io' = 'io';
        if (statusOf(error) === 404) kind = 'not-found';
        else if ([401, 403].includes(statusOf(error))) kind = 'permission-denied';
        return { ok: false, kind, message: error instanceof Error ? error.message : String(error) };
      }
    });

  const dataPort: DataPort = {
    getCachedChildren: path => {
      assertCurrent();
      return files.peekDirectory(relativePath(path))?.entries.map(mapEntry);
    },
    listChildren: async path => {
      assertCurrent();
      const children = (await files.list(relativePath(path))).entries.map(mapEntry);
      assertCurrent();
      return children;
    },
    resolveNode: async path => {
      assertCurrent();
      if (!relativePath(path)) {
        return {
          id: rootUri,
          name: workspace.name,
          path: rootUri,
          resourceUri: rootUri,
          type: 'folder',
          source: 'cloud',
          workspaceFolderId: folderId,
          workspaceFolderRoot: true,
        };
      }
      const entry = await stat(path);
      assertCurrent();
      return entry ? mapEntry(entry) : null;
    },
    readFile: async (path, options): Promise<FileContent> => {
      assertCurrent();
      options?.signal?.throwIfAborted();
      const result = await waitForCloudRead(
        readCloudFile(relativePath(path), () => stat(path), () => readText(path), mapEntry),
        options?.signal,
      );
      assertCurrent();
      if (typeof result.content === 'string' && result.version) {
        remember(relativePath(path), result.version, result.content);
      }
      return result;
    },
    getFileUrl: async (path, options) => {
      assertCurrent();
      const name = relativePath(path);
      const cached = options?.expectedVersion && snapshots.get(name)?.get(options.expectedVersion);
      let bytes: Uint8Array;
      if (typeof cached === 'string') bytes = new TextEncoder().encode(cached);
      else {
        const result = await files.read(name);
        if (options?.expectedVersion && options.expectedVersion !== result.version) {
          throw new Error('This file changed. Reload the preview.');
        }
        bytes = result.bytes;
      }
      const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: previewMime(name) }));
      assertCurrent();
      snapshotUrls.add(url);
      return url;
    },
    revokeFileUrl: url => {
      if (snapshotUrls.delete(url)) URL.revokeObjectURL(url);
    },
    ...(writable
      ? {
          documentPersistence: { kind: 'cloud' as const, storageIdentity, persist },
          createFolder: (path: string) =>
            mutate([relativePath(path)], async () => {
              if (!relativePath(path)) throw new Error('The Cloud project root already exists.');
              await files.change('mkdir', relativePath(path));
            }),
          // A null expected revision is the existence check: the server never replaces a file.
          createFile: (path: string, content = '') =>
            mutate([relativePath(path)], async () => {
              if (!relativePath(path)) throw new Error('A Cloud file name is required.');
              try {
                await files.write(relativePath(path), content, null);
              } catch (error) {
                if (statusOf(error) === 409) {
                  throw Object.assign(new Error('A Cloud file already exists at this path.'), { status: 409 });
                }
                throw error;
              }
            }),
          renameNode: async (path: string, name: string) => {
            if (!name || name === '.' || name === '..' || /[/\\\0]/.test(name)) throw new Error('Invalid Cloud file name.');
            const relative = relativePath(path);
            const parent = relative.includes('/') ? relative.slice(0, relative.lastIndexOf('/')) : '';
            const target = createWorkspaceResourceUri(rootUri, [parent, name].filter(Boolean).join('/'));
            return mutate([relative, relativePath(target)], () => move(path, target));
          },
          moveNode: async (from: string, to: string) =>
            mutate([relativePath(from), relativePath(to)], () => move(from, to)),
          deleteNode: (path: string) =>
            mutate([relativePath(path)], async () => {
              if (!relativePath(path)) throw new Error('The Cloud project root cannot be deleted.');
              await files.change('remove', relativePath(path));
            }),
        }
      : {}),
  };

  return {
    workspace,
    dataPort,
    writable,
    resourceUri,
    openingPhase: session.openingPhase,
    workspaceState: session.workspaceState,
    liveFiles: files,
    pinnedGeneration: () => session.current()?.generation ?? null,
    invalidate: paths => {
      if (paths?.length) files.invalidatePaths(paths.map(normalizeProviderPath));
      else files.invalidate();
    },
    resume: session.resume,
  };
}

function mapCloudEntry(entry: CloudEntry, uri: ResourceUri, folderId: string): DataNode {
  return {
    id: uri,
    path: uri,
    resourceUri: uri,
    name: entry.name,
    type: entry.type === 'folder' ? 'folder' : getFileSemanticKind(entry.path, entry.type, entry.mime_type),
    mimeType: entry.mime_type,
    size: entry.size_bytes == null ? undefined : String(entry.size_bytes),
    source: 'cloud',
    workspaceFolderId: folderId,
    hasChildren: entry.type === 'folder' ? (entry.children_count ?? 1) > 0 : undefined,
  };
}

/** Known text consumes the pinned read directly; other formats first resolve their kind. */
async function readCloudFile(
  name: string,
  stat: () => Promise<CloudEntry | null>,
  readText: () => Promise<{ content: string; version: string; entry: CloudEntry }>,
  mapEntry: (entry: CloudEntry) => DataNode,
): Promise<FileContent> {
  const needsText = (requirement: string) => requirement === 'content' || requirement === 'content-and-resource';
  const inferred = getEditorSourceRequirement({ name, type: getFileSemanticKind(name) });
  let text: Awaited<ReturnType<typeof readText>> | null = null;
  let entry: CloudEntry | null;
  if (needsText(inferred)) {
    text = await readText();
    entry = text.entry;
  } else {
    entry = await stat();
    if (!entry || entry.type === 'folder') throw new Error('Cloud file not found.');
    const node = mapEntry(entry);
    if (needsText(getEditorSourceRequirement({ name, type: node.type, mimeType: entry.mime_type }))) {
      text = await readText();
      entry = text.entry;
    }
  }
  const node = mapEntry(entry);
  return {
    path: node.path,
    name: node.name,
    type: node.type as FileContent['type'],
    mimeType: node.mimeType,
    size: node.size,
    content: text?.content ?? null,
    version: text?.version ?? null,
  };
}

function normalizeProviderPath(path: string): string {
  if (path.includes('\\') || path.includes('\0') || /^[A-Za-z]:/.test(path)) throw new Error('Invalid Cloud resource path.');
  const clean = path.replace(/^\/+|\/+$/g, '');
  if (clean.split('/').some(segment => segment === '..' || segment === '.')) {
    throw new Error('Cloud resource path traversal is not allowed.');
  }
  return clean;
}

function previewMime(name: string): string {
  const format = resolveFileFormat({ name });
  const extension = name.slice(name.lastIndexOf('.')).toLowerCase();
  return (
    format.mimeTypesByExtension?.[extension] ??
    format.mimeTypes?.find(type => type.split('/')[1] === extension.slice(1)) ??
    format.mimeTypes?.[0] ??
    'application/octet-stream'
  );
}

