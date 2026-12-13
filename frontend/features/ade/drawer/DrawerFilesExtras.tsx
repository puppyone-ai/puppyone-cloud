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
  Trash2,
  Upload,
} from 'lucide-react';
import type { NodeInfo } from '@/lib/contentTreeApi';
import { FileKindGlyph } from './FileKindGlyph';
import { AdeSubmenu } from '../menu/AdeSubmenu';
import { AdeFloatingMenu, AdeMenu, useAdeMenuDismiss } from '../menu/AdeMenu';
import { useAdeI18n } from '../i18n';

export interface CrumbItem {
  label: string;
  path: string;
  current?: boolean;
  nonInteractive?: boolean;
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
              data-current={item.current ? 'true' : 'false'}
              onClick={() => onNavigate(item.path)}
            >
              {item.label}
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
  {
    id: 'whiteboard',
    label: 'Whiteboard',
    ext: '.excalidraw',
    fileName: 'untitled.excalidraw',
    // Desktop `Entry::Whiteboard.initial_text()`: an empty board.
    content:
      '{\n  "type": "excalidraw",\n  "version": 2,\n  "source": "https://excalidraw.com",\n  "elements": [],\n  "appState": {\n    "viewBackgroundColor": "#ffffff"\n  },\n  "files": {}\n}\n',
  },
  { id: 'json', label: 'JSON', ext: '.json', fileName: 'data.json', content: '{\n  \n}\n' },
  { id: 'txt', label: 'Text', ext: '.txt', fileName: 'notes.txt', content: '' },
] as const;

type FileCreateTemplate = (typeof FILE_CREATE_TEMPLATES)[number];

/** A template's menu label: the format's own name, words where it has none. */
function templateLabel(tpl: FileCreateTemplate, t: ReturnType<typeof useAdeI18n>['t']): string {
  if (tpl.id === 'txt') return t('dr.text');
  if (tpl.id === 'whiteboard') return t('dr.kindWhiteboard');
  return tpl.label;
}

/** The desktop's default `+ New` main entries (`MenuSettings::default`), Folder after them. */
const EMPTY_FOLDER_TEMPLATE_IDS: readonly FileCreateTemplate['id'][] = ['md', 'csv', 'html', 'whiteboard'];

/**
 * Exact port of Rust `files_browser/empty_state.rs`: a 268px column of menu
 * rows — heading, one row per file kind plus Folder, a hairline, Upload files,
 * the drop hint — every label on one vertical line after an 18px icon slot.
 * A read-only folder shows the heading alone.
 */
export function EmptyFolderOnboardingCard({
  canEdit = true,
  onCreateFile,
  onCreateFolder,
  onUploadClick,
}: {
  canEdit?: boolean;
  onCreateFile: (fileName: string, content: string) => void;
  onCreateFolder: () => void;
  onUploadClick: () => void;
}) {
  const { t } = useAdeI18n();
  if (!canEdit) {
    return (
      <div className="ade-empty-folder-stage">
        <div className="ade-empty-folder-list" data-readonly="true">
          <div className="ade-empty-folder-heading">{t('dr.emptyFolder')}</div>
        </div>
      </div>
    );
  }
  const templates = FILE_CREATE_TEMPLATES.filter(tpl => EMPTY_FOLDER_TEMPLATE_IDS.includes(tpl.id));
  return (
    <div className="ade-empty-folder-stage">
      <div className="ade-empty-folder-list">
        <div className="ade-empty-folder-heading">{t('dr.emptyFolder')}</div>
        {templates.map(tpl => (
          <button
            key={tpl.id}
            type="button"
            className="ade-empty-folder-row"
            data-kind={tpl.id}
            onClick={() => onCreateFile(tpl.fileName, tpl.content)}
          >
            <span className="ade-empty-folder-icon">
              <FileKindGlyph name={tpl.fileName} />
            </span>
            <span className="ade-empty-folder-label">{templateLabel(tpl, t)}</span>
          </button>
        ))}
        <button type="button" className="ade-empty-folder-row" data-kind="folder" onClick={onCreateFolder}>
          <span className="ade-empty-folder-icon">
            <FileKindGlyph name="folder" folder />
          </span>
          <span className="ade-empty-folder-label">{t('dr.folder')}</span>
        </button>
        <div className="ade-empty-folder-rule" />
        <button type="button" className="ade-empty-folder-row" data-kind="upload" onClick={onUploadClick}>
          <span className="ade-empty-folder-icon">
            <Upload size={14} strokeWidth={1.6} className="ade-empty-folder-upload-icon" />
          </span>
          <span className="ade-empty-folder-label">{t('dr.uploadFiles')}</span>
        </button>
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
                <span className="ade-menu-item-label">{templateLabel(tpl, t)}</span>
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
