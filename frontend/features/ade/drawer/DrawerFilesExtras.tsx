'use client';

import React, { useEffect, useRef, useState } from 'react';
import {
  Copy,
  Download,
  FilePlus2,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderUp,
  Pencil,
  RefreshCw,
  Shield,
  Trash2,
  Upload,
} from 'lucide-react';
import type { NodeInfo } from '@/lib/contentTreeApi';
import { AdeFileTileIcon } from './AdeFileTileIcon';
import { AdeSubmenu } from '../menu/AdeSubmenu';
import { AdeFloatingMenu, AdeMenu, useAdeMenuDismiss } from '../menu/AdeMenu';
import { ComputerMark } from '../computer/ComputerMark';
import { useAdeRuntime } from '../store/adeRuntime';
import { useAdeI18n } from '../i18n';

export interface CrumbItem {
  label: string;
  path: string;
  current?: boolean;
  nonInteractive?: boolean;
}

/** The path starts at the computer: its mark before its name (the drawer band no longer names it). */
function RootCrumbMark() {
  const { activeMachine, getIdentity, dark } = useAdeRuntime();
  if (!activeMachine) return null;
  const identity = getIdentity(activeMachine.id);
  return <ComputerMark shape={identity.shape} color={identity.color} size={14} dark={dark} />;
}

/** Exact port of Rust `collapse_breadcrumbs`: collapses when total crumbs (including root) > 3. */
export function DrawerBreadcrumbBar({
  crumbs,
  onNavigate,
}: {
  crumbs: readonly CrumbItem[];
  onNavigate: (dirPath: string) => void;
}) {
  const { t } = useAdeI18n();
  const [ancestorOpen, setAncestorOpen] = useState(false);
  const popRef = useRef<HTMLDivElement>(null);

  useAdeMenuDismiss({ rootRef: popRef, open: ancestorOpen, onDismiss: () => setAncestorOpen(false) });

  const shouldCollapse = crumbs.length > 3;
  const hiddenAncestors = shouldCollapse ? crumbs.slice(0, crumbs.length - 2) : [];
  const visibleCrumbs = shouldCollapse ? crumbs.slice(-2) : crumbs;

  return (
    <div className="ade-breadcrumbs">
      {hiddenAncestors.length > 0 && (
        <>
          <div ref={popRef} style={{ position: 'relative' }}>
            <button
              type="button"
              className="ade-crumb-ellipsis"
              aria-label={t('dr.parentFolders')}
              aria-haspopup="menu"
              aria-expanded={ancestorOpen}
              onClick={() => setAncestorOpen(o => !o)}
            >
              …
            </button>
            {ancestorOpen && (
              <AdeMenu className="ade-ancestor-menu" label={t('dr.parentFolders')}>
                {hiddenAncestors.map(item => (
                  <button
                    key={item.path || '__root__'}
                    type="button"
                    role="menuitem"
                    className="ade-menu-item"
                    onClick={() => {
                      setAncestorOpen(false);
                      onNavigate(item.path);
                    }}
                  >
                    <Folder size={13} strokeWidth={1.7} style={{ color: 'var(--po-text-muted)', flexShrink: 0 }} />
                    <span className="ade-menu-item-label">{item.label}</span>
                  </button>
                ))}
              </AdeMenu>
            )}
          </div>
          <span className="ade-crumb-sep">›</span>
        </>
      )}

      {visibleCrumbs.map((item, idx) => (
        <React.Fragment key={`${item.path}:${idx}`}>
          {idx > 0 && <span className="ade-crumb-sep">›</span>}
          {item.nonInteractive ? (
            <span className="ade-crumb ade-crumb-preview-name" data-current="true">
              {item.label}
            </span>
          ) : (
            <button
              type="button"
              className="ade-crumb"
              data-root={item.path === '' ? 'true' : undefined}
              data-current={item.current ? 'true' : 'false'}
              onClick={() => onNavigate(item.path)}
            >
              {item.path === '' ? (
                <>
                  <RootCrumbMark />
                  <span className="ade-crumb-label">{item.label}</span>
                </>
              ) : (
                item.label
              )}
            </button>
          )}
        </React.Fragment>
      ))}
    </div>
  );
}

export const FILE_CREATE_TEMPLATES = [
  { id: 'md', label: 'Markdown', ext: '.md', fileName: 'untitled.md', content: '# Untitled\n\n' },
  { id: 'csv', label: 'CSV', ext: '.csv', fileName: 'data.csv', content: 'name,value\n' },
  {
    id: 'html',
    label: 'HTML',
    ext: '.html',
    fileName: 'index.html',
    content: '<!doctype html>\n<html>\n<body>\n  <h1>Hello</h1>\n</body>\n</html>\n',
  },
  { id: 'json', label: 'JSON', ext: '.json', fileName: 'data.json', content: '{\n  \n}\n' },
  { id: 'txt', label: 'Text', ext: '.txt', fileName: 'notes.txt', content: '' },
] as const;

/** Exact port of Rust `files_browser/empty_state.rs` (268px centered onboarding card + read-only guard). */
export function EmptyFolderOnboardingCard({
  dark,
  canEdit = true,
  onCreateFile,
  onCreateFolder,
  onUploadClick,
  onUploadFolderClick,
  onConnectAgent,
}: {
  dark: boolean;
  canEdit?: boolean;
  onCreateFile: (fileName: string, content: string) => void;
  onCreateFolder: () => void;
  onUploadClick: () => void;
  onUploadFolderClick?: () => void;
  onConnectAgent?: () => void;
}) {
  const { t } = useAdeI18n();
  if (!canEdit) {
    return (
      <div className="ade-empty-folder-stage">
        <div className="ade-empty-folder-card">
          <div className="ade-empty-folder-title">{t('dr.emptyFolder')}</div>
          <div className="ade-empty-folder-hint">{t('dr.readOnly')}</div>
        </div>
      </div>
    );
  }
  return (
    <div className="ade-empty-folder-stage">
      <div className="ade-empty-folder-card">
        <div className="ade-empty-folder-title">{t('dr.emptyFolder')}</div>
        <div className="ade-empty-folder-list">
          {FILE_CREATE_TEMPLATES.map(tpl => (
            <button
              key={tpl.id}
              type="button"
              className="ade-empty-folder-row"
              onClick={() => onCreateFile(tpl.fileName, tpl.content)}
            >
              <AdeFileTileIcon name={tpl.fileName} type="file" dark={dark} size={18} />
              <span className="ade-empty-folder-label">{tpl.id === 'txt' ? t('dr.text') : tpl.label}</span>
              <span className="ade-empty-folder-ext">{tpl.ext}</span>
            </button>
          ))}
          <button type="button" className="ade-empty-folder-row" onClick={onCreateFolder}>
            <AdeFileTileIcon name="folder" type="folder" childrenCount={0} dark={dark} size={18} />
            <span className="ade-empty-folder-label">{t('dr.folder')}</span>
          </button>
        </div>
        <div className="ade-menu-divider" />
        <button type="button" className="ade-empty-folder-row" onClick={onUploadClick}>
          <Upload size={14} strokeWidth={1.7} style={{ color: 'var(--po-text-muted)' }} />
          <span className="ade-empty-folder-label">{t('dr.uploadFiles')}</span>
        </button>
        {onUploadFolderClick && (
          <button type="button" className="ade-empty-folder-row" onClick={onUploadFolderClick}>
            <FolderUp size={14} strokeWidth={1.7} style={{ color: 'var(--po-text-muted)' }} />
            <span className="ade-empty-folder-label">{t('dr.uploadFolder')}</span>
          </button>
        )}
        {onConnectAgent && (
          <>
            <div className="ade-menu-divider" />
            <button type="button" className="ade-empty-folder-row" onClick={onConnectAgent}>
              <Shield size={14} strokeWidth={1.7} style={{ color: 'var(--po-text-muted)' }} />
              <span className="ade-empty-folder-label">{t('dr.connectAgent')}</span>
            </button>
          </>
        )}
        <div className="ade-empty-folder-hint">{t('dr.dropHint')}</div>
      </div>
    </div>
  );
}

export function DeleteFileConfirmModal({
  node,
  deleting,
  onCancel,
  onConfirm,
}: {
  node: NodeInfo;
  deleting: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const { t } = useAdeI18n();
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return;
      event.preventDefault();
      if (!deleting) onCancel();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [deleting, onCancel]);
  return (
    <div className="ade-modal-backdrop" onClick={() => !deleting && onCancel()}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('dr.deleteItem')}
        className="ade-confirm-dialog"
        onClick={e => e.stopPropagation()}
      >
        <h3 className="ade-confirm-title">
          Delete {node.type === 'folder' ? 'folder' : 'file'}
        </h3>
        <p className="ade-confirm-desc">
          Delete &ldquo;{node.name}&rdquo;?
          {node.type === 'folder' ? ' All files inside this folder will be removed.' : ''}
        </p>
        <div className="ade-confirm-actions">
          <button
            type="button"
            className="ade-btn ade-btn-secondary"
            disabled={deleting}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="ade-btn ade-btn-danger"
            disabled={deleting}
            onClick={() => void onConfirm()}
          >
            {deleting ? t('dr.deleting') : 'Delete'}
          </button>
        </div>
      </div>
    </div>
  );
}

export type FilesContextMenuState =
  | { kind: 'node'; node: NodeInfo; x: number; y: number }
  | { kind: 'canvas'; x: number; y: number }
  | null;

export function FileBrowserContextMenu({
  menu,
  canEdit = true,
  onClose,
  onOpenNode,
  onDownloadNode,
  onStartRename,
  onRequestDeleteNode,
  onCreateFolder,
  onCreateTemplateFile,
  onUploadClick,
  onUploadFolderClick,
  onRefresh,
}: {
  menu: FilesContextMenuState;
  canEdit?: boolean;
  onClose: () => void;
  onOpenNode: (node: NodeInfo) => void;
  onDownloadNode: (node: NodeInfo) => void;
  onStartRename: (node: NodeInfo) => void;
  onRequestDeleteNode: (node: NodeInfo) => void;
  onCreateFolder: () => void;
  onCreateTemplateFile: (fileName: string, content: string) => void;
  onUploadClick: () => void;
  onUploadFolderClick: () => void;
  onRefresh: () => void;
}) {
  const { t } = useAdeI18n();

  if (!menu) return null;

  if (menu.kind === 'node') {
    const { node } = menu;
    return (
      <AdeFloatingMenu x={menu.x} y={menu.y} label={t('sb.moreActions')} onDismiss={onClose}>
        <button
          type="button"
          role="menuitem"
          className="ade-menu-item"
          onClick={() => {
            onOpenNode(node);
            onClose();
          }}
        >
          <FolderOpen size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">{t('dr.open')}</span>
        </button>
        {node.type !== 'folder' && (
          <button
            type="button"
            role="menuitem"
            className="ade-menu-item"
            onClick={() => {
              onDownloadNode(node);
              onClose();
            }}
          >
            <Download size={14} strokeWidth={1.7} />
            <span className="ade-menu-item-label">{t('dr.download')}</span>
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          className="ade-menu-item"
          onClick={() => {
            if (navigator.clipboard?.writeText) {
              void navigator.clipboard.writeText(node.path).catch(() => {});
            }
            onClose();
          }}
        >
          <Copy size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">{t('dr.copyPath')}</span>
        </button>
        {canEdit && (
          <>
            <button
              type="button"
              role="menuitem"
              className="ade-menu-item"
              onClick={() => {
                onStartRename(node);
                onClose();
              }}
            >
              <Pencil size={14} strokeWidth={1.7} />
              <span className="ade-menu-item-label">{t('dr.rename')}</span>
            </button>
            <div className="ade-menu-divider" />
            <button
              type="button"
              role="menuitem"
              className="ade-menu-item ade-menu-item-danger"
              onClick={() => {
                onRequestDeleteNode(node);
                onClose();
              }}
            >
              <Trash2 size={14} strokeWidth={1.7} />
              <span className="ade-menu-item-label">{t('dr.deleteMore')}</span>
            </button>
          </>
        )}
      </AdeFloatingMenu>
    );
  }

  return (
    <AdeFloatingMenu x={menu.x} y={menu.y} label={t('sb.moreActions')} onDismiss={onClose}>
      {canEdit && (
        <>
          <button
            type="button"
            role="menuitem"
            className="ade-menu-item"
            onClick={() => {
              onCreateFolder();
              onClose();
            }}
          >
            <FolderPlus size={14} strokeWidth={1.7} />
            <span className="ade-menu-item-label">{t('dr.newFolder')}</span>
          </button>
          <AdeSubmenu icon={<FilePlus2 size={14} strokeWidth={1.7} />} label={t('dr.newFile')}>
            {FILE_CREATE_TEMPLATES.map(tpl => (
              <button
                key={tpl.id}
                type="button"
                role="menuitem"
                className="ade-menu-item"
                onClick={() => {
                  onCreateTemplateFile(tpl.fileName, tpl.content);
                  onClose();
                }}
              >
                <span className="ade-menu-item-label">
                  {tpl.id === 'txt' ? t('dr.text') : tpl.label}
                </span>
                <span className="ade-menu-item-detail">{tpl.ext}</span>
              </button>
            ))}
          </AdeSubmenu>
          <button
            type="button"
            role="menuitem"
            className="ade-menu-item"
            onClick={() => {
              onUploadClick();
              onClose();
            }}
          >
            <Upload size={14} strokeWidth={1.7} />
            <span className="ade-menu-item-label">{t('dr.uploadFiles')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ade-menu-item"
            onClick={() => {
              onUploadFolderClick();
              onClose();
            }}
          >
            <FolderUp size={14} strokeWidth={1.7} />
            <span className="ade-menu-item-label">{t('dr.uploadFolder')}</span>
          </button>
          <div className="ade-menu-divider" />
        </>
      )}
      <button
        type="button"
        role="menuitem"
        className="ade-menu-item"
        onClick={() => {
          onRefresh();
          onClose();
        }}
      >
        <RefreshCw size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">{t('dr.refresh')}</span>
      </button>
    </AdeFloatingMenu>
  );
}
