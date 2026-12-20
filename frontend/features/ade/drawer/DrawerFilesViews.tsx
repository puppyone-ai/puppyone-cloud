'use client';

import React, { useEffect, useMemo, useState } from 'react';
import { ChevronLeft, ChevronRight, Search } from 'lucide-react';
import { AdeFilesSkeleton, AdeSpinner } from '../loading/AdeLoadingMark';
import { DisclosureReveal } from '../motion/motionPrimitives';
import { useWorkspaceFiles } from '@/lib/hooks/useWorkspaceFiles';
import type { NodeInfo } from '@/lib/contentTreeApi';
import { useWorkspacePreferences, type AdeFilesViewMode } from '@/lib/workspacePreferences';
import { AdeFileTileIcon } from './AdeFileTileIcon';
import {
  DrawerBreadcrumbBar,
  EmptyFolderOnboardingCard,
  type CrumbItem,
} from './DrawerFilesExtras';
import { sortFileNodes } from './drawerFilesOps';
import { useAdeI18n, adeT } from '../i18n';
import { isComposingKey } from '../keys';

function formatByteSize(bytes?: number | null): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return '';
  if (bytes < 1024) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let val = bytes / 1024;
  let unitIdx = 0;
  while (val >= 1024 && unitIdx < units.length - 1) {
    val /= 1024;
    unitIdx += 1;
  }
  const formatted = val >= 10 ? String(Math.round(val)) : val.toFixed(1).replace(/\.0$/, '');
  return `${formatted} ${units[unitIdx]}`;
}

function formatShortDate(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const d = new Date(ts);
  const now = new Date();
  if (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  ) {
    return adeT('dr.today', { time: `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` });
  }
  const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);
  if (
    d.getFullYear() === yesterday.getFullYear() &&
    d.getMonth() === yesterday.getMonth() &&
    d.getDate() === yesterday.getDate()
  ) {
    return adeT('dr.yesterday');
  }
  if (d.getFullYear() === now.getFullYear()) {
    return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
  }
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function splitNameAndExt(name: string): { stem: string; ext: string | null } {
  const dot = name.lastIndexOf('.');
  if (dot <= 0 || dot >= name.length - 1) return { stem: name, ext: null };
  return { stem: name.slice(0, dot), ext: name.slice(dot + 1).toLowerCase() };
}

function handleOutlineArrowNav(event: React.KeyboardEvent<HTMLButtonElement>) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
  const container = event.currentTarget.closest('.ade-outline-view');
  if (!container) return;
  const rows = Array.from(container.querySelectorAll<HTMLButtonElement>('button.ade-outline-row'));
  const idx = rows.indexOf(event.currentTarget);
  if (idx < 0) return;
  event.preventDefault();
  const next = event.key === 'ArrowDown' ? rows[idx + 1] : rows[idx - 1];
  next?.focus();
}

function OutlineNode({
  projectId,
  node,
  depth,
  dark,
  identity,
  revision,
  onOpenFile,
  onContextMenu,
  onDropIntoFolder,
}: {
  projectId: string;
  node: NodeInfo;
  depth: number;
  dark: boolean;
  identity: string;
  revision: number;
  onOpenFile: (node: NodeInfo) => void;
  onContextMenu: (node: NodeInfo, event: React.MouseEvent) => void;
  onDropIntoFolder: (sourcePath: string, targetFolderPath: string) => void;
}) {
  const { t } = useAdeI18n();
  const { files } = useWorkspaceFiles();
  const [open, setOpen] = useState(false);
  const { adeShowHiddenFiles } = useWorkspacePreferences();
  const [children, setChildren] = useState<NodeInfo[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [dropActive, setDropActive] = useState(false);
  const isFolder = node.type === 'folder';
  const { stem, ext } = isFolder ? { stem: node.name, ext: null } : splitNameAndExt(node.name);

  useEffect(() => {
    if (!isFolder || !open) return;
    let cancelled = false;
    setLoading(true);
    void files
      .listDir(projectId, node.path)
      .then(res => {
        if (!cancelled) setChildren(sortFileNodes(res.nodes));
      })
      .catch(() => {
        if (!cancelled) setChildren([]);
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [files, identity, isFolder, node.path, open, projectId, revision]);

  return (
    <div>
      <button
        type="button"
        className="ade-outline-row"
        data-drop-folder={dropActive ? 'true' : 'false'}
        style={{ paddingLeft: 10 + depth * 24 }}
        draggable
        onDragStart={e => {
          e.dataTransfer.setData('application/x-puppyone-ade-file', node.path);
          e.dataTransfer.setData('application/x-puppyone-ade-project', projectId);
          e.dataTransfer.effectAllowed = 'copyMove';
        }}
        onDragOver={e => {
          if (isFolder && e.dataTransfer.types.includes('application/x-puppyone-ade-file')) {
            e.preventDefault();
            e.stopPropagation();
            setDropActive(true);
          }
        }}
        onDragLeave={() => setDropActive(false)}
        onDrop={e => {
          setDropActive(false);
          if (!isFolder) return;
          const src = e.dataTransfer.getData('application/x-puppyone-ade-file');
          if (src && src !== node.path && !node.path.startsWith(`${src}/`)) {
            e.preventDefault();
            e.stopPropagation();
            onDropIntoFolder(src, node.path);
          }
        }}
        onContextMenu={e => onContextMenu(node, e)}
        onClick={() => (isFolder ? setOpen(prev => !prev) : onOpenFile(node))}
        onKeyDown={e => {
          if (e.key === 'ArrowRight' && isFolder && !open) {
            e.preventDefault();
            setOpen(true);
            return;
          }
          if (e.key === 'ArrowLeft' && isFolder && open) {
            e.preventDefault();
            setOpen(false);
            return;
          }
          handleOutlineArrowNav(e);
        }}
      >
        {Array.from({ length: depth }, (_, level) => (
          <span
            key={level}
            className="ade-outline-guide"
            style={{ left: 15 + level * 24 }}
            aria-hidden="true"
          />
        ))}
        {isFolder ? (
          <ChevronRight
            size={12}
            strokeWidth={2}
            className="ade-outline-chevron"
            data-open={open ? 'true' : 'false'}
          />
        ) : (
          <AdeFileTileIcon name={node.name} type={node.type} mimeType={node.mime_type} dark={dark} size={18} />
        )}
        <span className="ade-outline-name">
          {stem}
          {ext && <span className="ade-outline-ext"> · {ext}</span>}
        </span>
        {loading && <AdeSpinner size={11} ariaLabel={t('dr.loadingFolder')} />}
      </button>
      <DisclosureReveal open={open && Boolean(children && children.length > 0)}>
        <div className="ade-outline-children">
          {(children ?? []).filter(child => adeShowHiddenFiles || !child.name.startsWith('.')).map(child => (
            <OutlineNode
              key={child.path}
              projectId={projectId}
              node={child}
              depth={depth + 1}
              dark={dark}
              identity={identity}
              revision={revision}
              onOpenFile={onOpenFile}
              onContextMenu={onContextMenu}
              onDropIntoFolder={onDropIntoFolder}
            />
          ))}
        </div>
      </DisclosureReveal>
    </div>
  );
}

export function FilesSubbar({
  rootName,
  segments,
  isOutline,
  canBack,
  canForward,
  searchOpen,
  searchQuery,
  searchRef,
  onBack,
  onForward,
  onNavigate,
  onOpenSearch,
  onCloseSearch,
  onSearchQueryChange,
}: {
  rootName: string;
  segments: readonly string[];
  isOutline: boolean;
  canBack: boolean;
  canForward: boolean;
  searchOpen: boolean;
  searchQuery: string;
  searchRef: React.RefObject<HTMLInputElement>;
  onBack: () => void;
  onForward: () => void;
  onNavigate: (dir: string) => void;
  onOpenSearch: () => void;
  onCloseSearch: () => void;
  onSearchQueryChange: (q: string) => void;
}) {
  const { t } = useAdeI18n();
  const crumbs: CrumbItem[] = useMemo(() => {
    if (isOutline || segments.length === 0) {
      return [{ label: rootName, path: '', current: true }];
    }
    return [
      { label: rootName, path: '', current: false },
      ...segments.map((seg, idx) => ({
        label: seg,
        path: segments.slice(0, idx + 1).join('/'),
        current: idx === segments.length - 1,
      })),
    ];
  }, [isOutline, rootName, segments]);

  return (
    <div className="ade-drawer-subbar">
      <button type="button" className="ade-subbar-icon-btn" aria-label={t('dr.back')} disabled={!canBack} onClick={onBack}>
        <ChevronLeft size={15} strokeWidth={1.5} />
      </button>
      <button type="button" className="ade-subbar-icon-btn" aria-label={t('dr.forward')} disabled={!canForward} onClick={onForward}>
        <ChevronRight size={15} strokeWidth={1.5} />
      </button>

      {searchOpen ? (
        <div className="ade-subbar-search-pill">
          <Search size={14} strokeWidth={1.6} style={{ color: 'var(--po-text-muted)', flexShrink: 0 }} />
          <input
            ref={searchRef}
            type="text"
            className="ade-subbar-search-input"
            placeholder={t('dr.searchWorkspaceMore')}
            value={searchQuery}
            onChange={e => onSearchQueryChange(e.target.value)}
            onKeyDown={e => {
              if (e.key === 'Escape' && !isComposingKey(e)) onCloseSearch();
            }}
          />
          <button type="button" className="ade-esc-chip" onClick={onCloseSearch}>
            Esc
          </button>
        </div>
      ) : (
        <>
          <DrawerBreadcrumbBar crumbs={crumbs} onNavigate={onNavigate} />
          <div className="ade-drawer-header-spacer" />
          <button
            type="button"
            className="ade-subbar-icon-btn"
            aria-label={t('dr.searchFiles')}
            title={t('dr.searchWorkspace')}
            onClick={onOpenSearch}
          >
            <Search size={15} strokeWidth={1.5} />
          </button>
        </>
      )}
    </div>
  );
}

export function DrawerInlineInputBar({
  placeholder,
  submitLabel,
  value,
  onChange,
  onSubmit,
  onCancel,
}: {
  placeholder: string;
  submitLabel: string;
  value: string;
  onChange: (next: string) => void;
  onSubmit: () => void;
  onCancel: () => void;
}) {
  return (
    <div className="ade-drawer-inline-create">
      <input
        type="text"
        className="ade-inline-rename"
        placeholder={placeholder}
        autoFocus
        value={value}
        onChange={e => onChange(e.target.value)}
        onKeyDown={e => {
          if (isComposingKey(e)) return;
          if (e.key === 'Enter') onSubmit();
          else if (e.key === 'Escape') onCancel();
        }}
      />
      <button type="button" className="ade-btn ade-btn-secondary" onClick={onSubmit}>
        {submitLabel}
      </button>
    </div>
  );
}

function SearchHitsView({
  entries,
  dark,
  onOpenNode,
  onNodeContextMenu,
}: {
  entries: readonly NodeInfo[];
  dark: boolean;
  onOpenNode: (node: NodeInfo) => void;
  onNodeContextMenu: (node: NodeInfo, event: React.MouseEvent) => void;
}) {
  return (
    <div className="ade-list-view">
      {entries.map(node => {
        const parent = node.path.includes('/') ? node.path.slice(0, node.path.lastIndexOf('/')) : '';
        return (
          <button
            key={node.path}
            type="button"
            className="ade-list-row ade-search-hit-row"
            onContextMenu={e => onNodeContextMenu(node, e)}
            onClick={() => onOpenNode(node)}
          >
            <span className="ade-list-col-name">
              <AdeFileTileIcon
                name={node.name}
                type={node.type}
                mimeType={node.mime_type}
                childrenCount={node.type === 'folder' ? node.children_count : null}
                dark={dark}
                size={18}
              />
              <span className="ade-search-hit-copy">
                <span className="ade-list-filename">{node.name}</span>
                {parent && <span className="ade-search-hit-path">{parent}</span>}
              </span>
            </span>
            <span className="ade-list-col-size">
              {node.type === 'folder' ? '' : formatByteSize(node.size_bytes)}
            </span>
          </button>
        );
      })}
    </div>
  );
}

function makeFolderDropHandlers(params: {
  node: NodeInfo;
  canEdit: boolean;
  dropFolderPath: string | null;
  setDropFolderPath: (p: string | null) => void;
  onDropIntoFolder: (src: string, dst: string) => void;
}) {
  const { node, canEdit, dropFolderPath, setDropFolderPath, onDropIntoFolder } = params;
  if (node.type !== 'folder' || !canEdit) return {};
  return {
    onDragOver: (e: React.DragEvent) => {
      if (e.dataTransfer.types.includes('application/x-puppyone-ade-file')) {
        e.preventDefault();
        e.stopPropagation();
        setDropFolderPath(node.path);
      }
    },
    onDragLeave: () => {
      if (dropFolderPath === node.path) setDropFolderPath(null);
    },
    onDrop: (e: React.DragEvent) => {
      setDropFolderPath(null);
      const src = e.dataTransfer.getData('application/x-puppyone-ade-file');
      if (src && src !== node.path && !node.path.startsWith(`${src}/`)) {
        e.preventDefault();
        e.stopPropagation();
        onDropIntoFolder(src, node.path);
      }
    },
  };
}

export function FilesBody({
  projectId,
  entries,
  freshPaths,
  filesView,
  dark,
  canEdit,
  loading,
  error,
  searchQuery,
  searching,
  identity,
  revision,
  onRetry,
  onOpenNode,
  onNodeContextMenu,
  onDropIntoFolder,
  onCreateFile,
  onCreateFolder,
  onUploadClick,
}: {
  projectId: string;
  entries: readonly NodeInfo[];
  /** Entries that just appeared; the icon view lands them. */
  freshPaths?: ReadonlySet<string>;
  filesView: AdeFilesViewMode;
  dark: boolean;
  canEdit: boolean;
  loading: boolean;
  error: string | null;
  searchQuery: string;
  searching: boolean;
  identity: string;
  revision: number;
  onRetry: () => void;
  onOpenNode: (node: NodeInfo) => void;
  onNodeContextMenu: (node: NodeInfo, event: React.MouseEvent) => void;
  onDropIntoFolder: (sourcePath: string, targetFolderPath: string) => void;
  onCreateFile: (fileName: string, content: string) => void;
  onCreateFolder: () => void;
  onUploadClick: () => void;
}) {
  const { t } = useAdeI18n();
  const [dropFolderPath, setDropFolderPath] = useState<string | null>(null);

  if ((loading || searching) && entries.length === 0) {
    return (
      <AdeFilesSkeleton
        viewMode={filesView}
        label={searching ? t('dr.searchingFiles') : t('dr.loadingFiles')}
      />
    );
  }
  if (!loading && error) {
    return (
      <div className="ade-drawer-empty">
        <span style={{ color: 'var(--po-danger)' }}>{error}</span>
        <button type="button" className="ade-inline-link" onClick={onRetry}>
          Retry
        </button>
      </div>
    );
  }
  if (!loading && entries.length === 0) {
    if (searchQuery) return <div className="ade-drawer-empty"><span>{t('dr.noMatchingFiles')}</span></div>;
    return (
      <EmptyFolderOnboardingCard
        canEdit={canEdit}
        onCreateFile={onCreateFile}
        onCreateFolder={onCreateFolder}
        onUploadClick={onUploadClick}
      />
    );
  }
  if (searchQuery.trim()) {
    return (
      <SearchHitsView
        entries={entries}
        dark={dark}
        onOpenNode={onOpenNode}
        onNodeContextMenu={onNodeContextMenu}
      />
    );
  }
  if (filesView === 'icons') {
    return (
      <div className="ade-icons-grid">
        {entries.map(node => (
          <button
            key={node.path}
            type="button"
            className="ade-icon-tile"
            data-drop-folder={dropFolderPath === node.path ? 'true' : 'false'}
            data-fresh={freshPaths?.has(node.path) ? 'true' : undefined}
            title={node.name}
            draggable
            onDragStart={e => {
              e.dataTransfer.setData('application/x-puppyone-ade-file', node.path);
              e.dataTransfer.setData('application/x-puppyone-ade-project', projectId);
              e.dataTransfer.effectAllowed = 'copyMove';
            }}
            {...makeFolderDropHandlers({ node, canEdit, dropFolderPath, setDropFolderPath, onDropIntoFolder })}
            onContextMenu={e => onNodeContextMenu(node, e)}
            onClick={() => onOpenNode(node)}
          >
            <span className="ade-icon-tile-glyph">
              <AdeFileTileIcon
                name={node.name}
                type={node.type}
                mimeType={node.mime_type}
                childrenCount={node.type === 'folder' ? node.children_count : null}
                dark={dark}
                size={48}
              />
            </span>
            <span className="ade-icon-tile-label">{node.name}</span>
          </button>
        ))}
      </div>
    );
  }
  if (filesView === 'list') {
    return (
      <div className="ade-list-view">
        {entries.map(node => (
          <button
            key={node.path}
            type="button"
            className="ade-list-row"
            data-drop-folder={dropFolderPath === node.path ? 'true' : 'false'}
            draggable
            onDragStart={e => {
              e.dataTransfer.setData('application/x-puppyone-ade-file', node.path);
              e.dataTransfer.setData('application/x-puppyone-ade-project', projectId);
              e.dataTransfer.effectAllowed = 'copyMove';
            }}
            {...makeFolderDropHandlers({ node, canEdit, dropFolderPath, setDropFolderPath, onDropIntoFolder })}
            onContextMenu={e => onNodeContextMenu(node, e)}
            onClick={() => onOpenNode(node)}
          >
            <span className="ade-list-col-name">
              <AdeFileTileIcon
                name={node.name}
                type={node.type}
                mimeType={node.mime_type}
                childrenCount={node.type === 'folder' ? node.children_count : null}
                dark={dark}
                size={18}
              />
              <span className="ade-list-filename">{node.name}</span>
            </span>
            <span className="ade-list-col-date">
              {node.type === 'folder' ? '' : formatShortDate(node.updated_at)}
            </span>
            <span className="ade-list-col-size">
              {node.type === 'folder' ? '' : formatByteSize(node.size_bytes)}
            </span>
          </button>
        ))}
      </div>
    );
  }
  return (
    <div className="ade-outline-view">
      {entries.map(node => (
        <OutlineNode
          key={node.path}
          projectId={projectId}
          node={node}
          depth={0}
          dark={dark}
          identity={identity}
          revision={revision}
          onOpenFile={onOpenNode}
          onContextMenu={onNodeContextMenu}
          onDropIntoFolder={onDropIntoFolder}
        />
      ))}
    </div>
  );
}
