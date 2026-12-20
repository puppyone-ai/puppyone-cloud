'use client';

import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { getErrorStatus } from '@/features/agent/runtime/errors';
import { RefreshCw } from 'lucide-react';
import { AdeLoadingMark } from '../loading/AdeLoadingMark';
import { useWorkspacePreferences } from '@/lib/workspacePreferences';
import { useWorkspaceFiles } from '@/lib/hooks/useWorkspaceFiles';
import { resolveDataTransferSnapshot, snapshotDataTransfer } from '@/lib/dropFiles';
import type { PreviewTarget } from '../types';
import type { NodeInfo } from '@/lib/contentTreeApi';
import { useAdeRuntime } from '../store/adeRuntime';
import { computerPower } from '../computer/power';
import { useAdeFilesStatus } from './AdeFilesProvider';
import {
  DeleteFileConfirmModal,
  FileBrowserContextMenu,
  type FilesContextMenuState,
} from './DrawerFilesExtras';
import { DrawerInlineInputBar, FilesBody, FilesSubbar } from './DrawerFilesViews';
import {
  searchWorkspaceRecursive,
  sortFileNodes,
  uniqueSiblingName,
  uploadWorkspaceFiles,
} from './drawerFilesOps';
import { useAdeI18n, adeT } from '../i18n';

const dirCache = new Map<string, NodeInfo[]>();
const DIR_CACHE_MAX = 128;

function cacheDirEntries(cacheKey: string, nodes: NodeInfo[]) {
  if (dirCache.has(cacheKey)) dirCache.delete(cacheKey);
  dirCache.set(cacheKey, nodes);
  if (dirCache.size > DIR_CACHE_MAX) {
    const oldest = dirCache.keys().next().value;
    if (oldest) dirCache.delete(oldest);
  }
}

function useRecursiveWorkspaceSearch(params: {
  projectId: string;
  targetPath: string;
  searchQuery: string;
  isLiveWorkspace: boolean;
  entries: readonly NodeInfo[];
  filesRef: React.MutableRefObject<ReturnType<typeof useWorkspaceFiles>['files']>;
}) {
  const { projectId, targetPath, searchQuery, isLiveWorkspace, entries, filesRef } = params;
  const [searchResults, setSearchResults] = useState<NodeInfo[]>([]);
  const [searching, setSearching] = useState(false);

  useEffect(() => {
    const q = searchQuery.trim();
    if (!q) {
      setSearchResults([]);
      setSearching(false);
      return;
    }
    const ctrl = new AbortController();
    setSearching(true);
    const timer = window.setTimeout(() => {
      void searchWorkspaceRecursive({
        projectId,
        baseDir: targetPath,
        query: q,
        fileClient: filesRef.current,
        isLiveWorkspace,
        signal: ctrl.signal,
      })
        .then(hits => {
          if (!ctrl.signal.aborted) setSearchResults(hits);
        })
        .catch(() => {
          if (!ctrl.signal.aborted) {
            const lower = q.toLowerCase();
            setSearchResults(
              entries.filter(e => e.name.toLowerCase().includes(lower) || e.path.toLowerCase().includes(lower)),
            );
          }
        })
        .finally(() => {
          if (!ctrl.signal.aborted) setSearching(false);
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      ctrl.abort();
    };
  }, [entries, filesRef, isLiveWorkspace, projectId, searchQuery, targetPath]);

  return { searchResults, searching };
}

function useDirEntries(opts: {
  projectId: string;
  targetPath: string;
  cacheKey: string;
  identity: string;
  revision: number;
  filesRef: React.MutableRefObject<ReturnType<typeof useWorkspaceFiles>['files']>;
  pool: ReturnType<typeof useAdeRuntime>['pool'];
}) {
  const { t } = useAdeI18n();
  const { projectId, targetPath, cacheKey, identity, revision, filesRef, pool } = opts;
  const { library } = useAdeRuntime();
  const sequence = useRef(0);
  const lifetime = useRef<AbortSignal>();
  const [entries, setEntries] = useState<NodeInfo[]>(() => dirCache.get(cacheKey) ?? []);
  const [loading, setLoading] = useState(() => !dirCache.has(cacheKey));
  const [error, setError] = useState<string | null>(null);

  const loadEntries = useCallback(
    async (signal?: AbortSignal) => {
      const request = ++sequence.current;
      signal ??= lifetime.current;
      const cached = dirCache.get(cacheKey);
      if (cached) {
        setEntries(cached);
        setLoading(false);
      } else {
        setLoading(true);
      }
      setError(null);
      try {
        const res = await filesRef.current.listDir(
          projectId,
          targetPath,
          signal ? { signal } : undefined,
        );
        if (request !== sequence.current || signal?.aborted) return;
        const sorted = sortFileNodes(res.nodes);
        cacheDirEntries(cacheKey, sorted);
        setEntries(sorted);
      } catch (err) {
        if (request !== sequence.current || signal?.aborted) return;
        dirCache.delete(cacheKey);
        if (getErrorStatus(err) === 404 && targetPath && library.getSnapshot().active.projectId === projectId) {
          library.navigateDir(targetPath.split('/').slice(0, -1).join('/'));
          return;
        }
        setError(err instanceof Error ? err.message : adeT('dr.loadFilesFailed'));
        setEntries([]);
      } finally {
        if (request === sequence.current && !signal?.aborted) setLoading(false);
      }
    },
    [cacheKey, filesRef, library, projectId, targetPath],
  );

  useEffect(() => {
    const ctrl = new AbortController();
    lifetime.current = ctrl.signal;
    void loadEntries(ctrl.signal);
    return () => {
      ctrl.abort();
    };
  }, [identity, loadEntries, revision]);

  useEffect(() => {
    return pool.onPublicationCommitted(committedProjectId => {
      if (committedProjectId === projectId) void loadEntries();
    });
  }, [loadEntries, pool, projectId]);

  return { entries, loading, error, setError, loadEntries };
}

function FilesUploadInputs({
  uploadInputRef,
  uploadFolderInputRef,
  onFilesSelected,
}: {
  uploadInputRef: React.RefObject<HTMLInputElement>;
  uploadFolderInputRef: React.RefObject<HTMLInputElement>;
  onFilesSelected: (files: File[]) => void;
}) {
  const onInputChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files?.length) onFilesSelected(Array.from(e.target.files));
    e.target.value = '';
  };
  return (
    <>
      <input ref={uploadInputRef} type="file" multiple style={{ display: 'none' }} onChange={onInputChange} />
      <input
        ref={uploadFolderInputRef}
        type="file"
        multiple
        {...({ webkitdirectory: '', directory: '' } as React.InputHTMLAttributes<HTMLInputElement>)}
        style={{ display: 'none' }}
        onChange={onInputChange}
      />
    </>
  );
}

/** Exact port of Rust `right_sidebar/files_browser/views.rs` (38px nav, 82px Icons, 30px List, 32px Outline). */
const NO_PATHS: ReadonlySet<string> = new Set();

/** Paths that appeared since the folder was first shown, so they can land rather than just be there. */
function useFreshPaths(entries: readonly NodeInfo[], loading: boolean): ReadonlySet<string> {
  const seen = useRef<Set<string> | null>(null);
  const [fresh, setFresh] = useState<ReadonlySet<string>>(NO_PATHS);
  useLayoutEffect(() => {
    if (loading) return;
    const paths = new Set(entries.map(entry => entry.path));
    const before = seen.current;
    seen.current = paths;
    if (!before) return;
    const added = [...paths].filter(path => !before.has(path));
    if (added.length) setFresh(new Set(added));
  }, [entries, loading]);
  return fresh;
}

function useFolderScroll(cacheKey: string, filesView: string, loading: boolean, searchOpen: boolean) {
  const { library } = useAdeRuntime();
  const scroll = useRef<HTMLDivElement>(null);
  const scrollKey = JSON.stringify([cacheKey, filesView]);
  useLayoutEffect(() => {
    const node = scroll.current;
    if (!node || loading || searchOpen) return;
    node.scrollTop = library.folderScroll(scrollKey);
    const remember = () => library.folderScroll(scrollKey, node.scrollTop);
    node.addEventListener('scroll', remember);
    return () => node.removeEventListener('scroll', remember);
  }, [library, loading, scrollKey, searchOpen]);
  return scroll;
}

export function DrawerFilesBrowser({ projectId }: { projectId: string }) {
  const { userId, activeMachine, libraryState } = useAdeRuntime();
  const canEdit = activeMachine?.id === projectId && activeMachine.canWrite;
  // A destructive confirmation is scoped to one user, directory and write grant.
  const key = JSON.stringify([userId, projectId, libraryState.drawer.currentDir, canEdit]);
  return <ScopedFilesBrowser key={key} projectId={projectId} canEdit={canEdit} />;
}

function ScopedFilesBrowser({ projectId, canEdit }: { projectId: string; canEdit: boolean }) {
  const { t } = useAdeI18n();
  const { library, libraryState, pool, dark, activeMachine, getIdentity, userId, openChatResource } = useAdeRuntime();
  const { files, identity, revision, workspace } = useWorkspaceFiles();
  const { mode: filesSourceMode, retryLive } = useAdeFilesStatus();
  const { currentDir, dirHistory, dirHistoryIndex, forwardFile, filesView } = libraryState.drawer;

  const targetPath = filesView === 'outline' ? '' : currentDir;
  const cacheKey = JSON.stringify([userId, projectId, identity, targetPath]);
  const filesRef = useRef(files);
  filesRef.current = files;

  const { entries, loading, error, setError, loadEntries } = useDirEntries({
    projectId,
    targetPath,
    cacheKey,
    identity,
    revision,
    filesRef,
    pool,
  });

  /** What a running change is waiting for; a sleeping computer wakes first. */
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [creatingFolder, setCreatingFolder] = useState(false);
  const [folderNameDraft, setFolderNameDraft] = useState('');
  const [renamingNode, setRenamingNode] = useState<NodeInfo | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<NodeInfo | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [contextMenu, setContextMenu] = useState<FilesContextMenuState>(null);
  const [dragHover, setDragHover] = useState(false);
  const searchRef = useRef<HTMLInputElement>(null);
  const uploadInputRef = useRef<HTMLInputElement>(null);
  const uploadFolderInputRef = useRef<HTMLInputElement>(null);

  const isLiveWorkspace = Boolean(workspace && workspace.state === 'running');
  const scope = useRef<AbortController | null>(null);
  useEffect(() => {
    const ctrl = new AbortController();
    scope.current = ctrl;
    return () => ctrl.abort();
  }, []);

  const { searchResults, searching } = useRecursiveWorkspaceSearch({
    projectId,
    targetPath,
    searchQuery,
    isLiveWorkspace,
    entries,
    filesRef,
  });

  useEffect(() => {
    setSearchOpen(false);
    setSearchQuery('');
    setContextMenu(null);
  }, [currentDir, projectId]);

  // The open menu dismisses itself (AdeMenu); Escape otherwise closes the search.
  useEffect(() => {
    if (contextMenu || deleteTarget || !searchOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented) return;
      setSearchOpen(false);
      setSearchQuery('');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [contextMenu, searchOpen, deleteTarget]);

  const rootName = activeMachine ? getIdentity(activeMachine.id).name || activeMachine.name : t('files');
  const segments = useMemo(() => (currentDir ? currentDir.split('/').filter(Boolean) : []), [currentDir]);
  const scroll = useFolderScroll(cacheKey, filesView, loading, searchOpen);
  const openPreview = (target: PreviewTarget) => {
    openChatResource({ kind: 'preview', projectId, cardId: libraryState.active.cardId, target, fromFiles: true });
  };
  const { adeShowHiddenFiles } = useWorkspacePreferences();
  const candidates = searchQuery.trim() ? searchResults : entries;
  const displayedEntries = adeShowHiddenFiles ? candidates : candidates.filter(node =>
    !node.path.slice(targetPath ? targetPath.length + 1 : 0).split('/').some(part => part.startsWith('.')),
  );
  const freshPaths = useFreshPaths(entries, loading);
  // The computer's top folder is its desktop: its wallpaper, lit by whether it's awake.
  const desk = filesView === 'icons' && !currentDir;
  const power = computerPower(pool.getComputeState(projectId));
  const canBack = filesView !== 'outline' && dirHistoryIndex > 0;
  const canForward = filesView !== 'outline' && (dirHistoryIndex < dirHistory.length - 1 || forwardFile !== null);

  const handleOpenNode = (node: NodeInfo) => {
    if (node.type === 'folder') library.navigateDir(node.path);
    else openPreview({ projectId, path: node.path, name: node.name, mimeType: node.mime_type });
  };

  const runMutation = async (op: () => Promise<void>, fallbackMsg: string, label?: string) => {
    const signal = scope.current?.signal;
    if (!canEdit || !signal || signal.aborted) return;
    setBusyLabel(label ?? (isLiveWorkspace ? null : t('dr.connectingComputer')));
    try {
      await op();
      if (!signal.aborted) await loadEntries(signal);
    } catch (err) {
      setError(err instanceof Error ? err.message : fallbackMsg);
    } finally {
      setBusyLabel(null);
    }
  };

  const handleUploadFileArray = async (filesList: File[]) => {
    if (filesList.length === 0) return;
    setError(null);
    await runMutation(
      () => uploadWorkspaceFiles({ projectId, currentDir, filesList, fileClient: filesRef.current }),
      t('dr.uploadFailed'),
      t('dr.uploading'),
    );
  };

  const handleCreateTemplateFile = (desiredName: string, content: string) => {
    const safeName = uniqueSiblingName(desiredName, entries.map(e => e.name));
    const fullPath = currentDir ? `${currentDir}/${safeName}` : safeName;
    void runMutation(
      async () => {
        await files.writeFile(projectId, fullPath, content);
        if (!scope.current?.signal.aborted) openPreview({ projectId, path: fullPath, name: safeName, startEditing: true });
      },
      t('dr.createFileFailed'),
      isLiveWorkspace ? t('dr.creatingFile', { name: safeName }) : undefined,
    );
  };

  return (
    <div
      className="ade-files-browser"
      data-drop-active={dragHover ? 'true' : 'false'}
      data-desk={desk ? 'true' : undefined}
      data-power={desk ? power : undefined}
      onDragOver={e => {
        if (e.dataTransfer.types.includes('Files')) {
          e.preventDefault();
          if (canEdit) setDragHover(true);
        }
      }}
      onDragLeave={e => {
        if (e.currentTarget === e.target) setDragHover(false);
      }}
      onDrop={e => {
        if (!e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
        if (!canEdit) return;
        const snapshot = snapshotDataTransfer(e.nativeEvent);
        setDragHover(false);
        void resolveDataTransferSnapshot(snapshot).then(list => handleUploadFileArray(list));
      }}
    >
      {canEdit && <FilesUploadInputs
        uploadInputRef={uploadInputRef}
        uploadFolderInputRef={uploadFolderInputRef}
        onFilesSelected={list => void handleUploadFileArray(list)}
      />}

      <FilesSubbar
        rootName={rootName}
        segments={segments}
        isOutline={filesView === 'outline'}
        canBack={canBack}
        canForward={canForward}
        searchOpen={searchOpen}
        searchQuery={searchQuery}
        searchRef={searchRef}
        onBack={() => library.goBackDir()}
        onForward={() => library.goForwardDir()}
        onNavigate={dir => library.navigateDir(dir)}
        onOpenSearch={() => {
          setSearchOpen(true);
          window.setTimeout(() => searchRef.current?.focus(), 0);
        }}
        onCloseSearch={() => {
          setSearchOpen(false);
          setSearchQuery('');
        }}
        onSearchQueryChange={setSearchQuery}
      />

      {filesSourceMode === 'published-fallback' && (
        <div className="ade-files-fallback-bar" role="status">
          <span>{t('dr.liveDownPublished')}</span>
          <button type="button" className="ade-inline-link" onClick={retryLive}>
            <RefreshCw size={11} />
            <span>{t('dr.retryLive')}</span>
          </button>
        </div>
      )}

      {busyLabel && (
        <div className="ade-files-fallback-bar" role="status">
          <AdeLoadingMark layout="inline" size="xs" ariaHidden />
          <span>{busyLabel}</span>
        </div>
      )}

      {creatingFolder && (
        <DrawerInlineInputBar
          placeholder={t('dr.newFolderName')}
          submitLabel={t('dr.create')}
          value={folderNameDraft}
          onChange={setFolderNameDraft}
          onSubmit={() => {
            const raw = folderNameDraft.trim().replace(/^\/+|\/+$/g, '');
            setCreatingFolder(false);
            if (!raw) return;
            const safeName = uniqueSiblingName(raw, entries.map(e => e.name));
            const fullPath = currentDir ? `${currentDir}/${safeName}` : safeName;
            setFolderNameDraft('');
            void runMutation(async () => { await files.mkdir(projectId, fullPath); }, t('dr.createFolderFailed'));
          }}
          onCancel={() => setCreatingFolder(false)}
        />
      )}

      {renamingNode && (
        <DrawerInlineInputBar
          placeholder={t('dr.newName')}
          submitLabel={t('dr.rename')}
          value={renameDraft}
          onChange={setRenameDraft}
          onSubmit={() => {
            const clean = renameDraft.trim().replace(/^\/+|\/+$/g, '');
            const node = renamingNode;
            setRenamingNode(null);
            if (!clean || clean === node.name) return;
            const parent = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : '';
            const nextPath = parent ? `${parent}/${clean}` : clean;
            void runMutation(async () => { await files.moveFile(projectId, node.path, nextPath); }, t('dr.renameFailed'));
          }}
          onCancel={() => setRenamingNode(null)}
        />
      )}

      <div
        ref={scroll}
        className="ade-files-scroll"
        onContextMenu={e => {
          if ((e.target as HTMLElement).closest('.ade-icon-tile, .ade-list-row, .ade-outline-row')) return;
          e.preventDefault();
          setContextMenu({ kind: 'canvas', x: e.clientX, y: e.clientY });
        }}
      >
        <FilesBody
          projectId={projectId}
          entries={displayedEntries}
          freshPaths={freshPaths}
          filesView={filesView}
          dark={dark}
          canEdit={canEdit}
          loading={loading}
          error={error}
          searchQuery={searchQuery}
          searching={searching}
          identity={identity}
          revision={revision}
          onRetry={() => void loadEntries()}
          onOpenNode={handleOpenNode}
          onNodeContextMenu={(node, event) => {
            event.preventDefault();
            event.stopPropagation();
            setContextMenu({ kind: 'node', node, x: event.clientX, y: event.clientY });
          }}
          onDropIntoFolder={(src, targetFolder) => {
            const name = src.split('/').pop();
            if (!name) return;
            const dest = targetFolder ? `${targetFolder}/${name}` : name;
            if (dest === src) return;
            void runMutation(async () => { await files.moveFile(projectId, src, dest); }, t('dr.moveFailed'));
          }}
          onCreateFile={handleCreateTemplateFile}
          onCreateFolder={() => setCreatingFolder(true)}
          onUploadClick={() => uploadInputRef.current?.click()}
        />
      </div>

      <FileBrowserContextMenu
        menu={contextMenu}
        canEdit={canEdit}
        onClose={() => setContextMenu(null)}
        onOpenNode={handleOpenNode}
        onDownloadNode={node => void files.downloadNode(projectId, node.path)}
        onStartRename={node => {
          setRenamingNode(node);
          setRenameDraft(node.name);
        }}
        onRequestDeleteNode={setDeleteTarget}
        onCreateFolder={() => setCreatingFolder(true)}
        onCreateTemplateFile={handleCreateTemplateFile}
        onUploadClick={() => uploadInputRef.current?.click()}
        onUploadFolderClick={() => uploadFolderInputRef.current?.click()}
        onRefresh={() => void loadEntries()}
      />

      {deleteTarget && (
        <DeleteFileConfirmModal
          node={deleteTarget}
          deleting={deleting}
          onCancel={() => setDeleteTarget(null)}
          onConfirm={async () => {
            setDeleting(true);
            await runMutation(async () => {
              await files.removeFile(projectId, deleteTarget.path);
              setDeleteTarget(null);
            }, t('dr.deleteItemFailed'));
            setDeleting(false);
          }}
        />
      )}
    </div>
  );
}
