'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Code2, Eye, Pencil, Save } from 'lucide-react';
import { FileViewer } from '@/lib/viewers/FileViewer';
import { resolveViewer } from '@/lib/viewers/resolveViewer';
import type { CsvViewMode } from '@/components/editors/spreadsheet/CsvTableViewer';
import type { HtmlArtifactMode } from '@/components/editors/html/HtmlArtifactPreview';
import { useWorkspaceFiles } from '@/lib/hooks/useWorkspaceFiles';
import { useAdeRuntime } from '../store/adeRuntime';
import { DrawerBreadcrumbBar, type CrumbItem } from './DrawerFilesExtras';
import { AdeCustomFileViewer, resolveAdeCustomViewerKind } from './AdeCustomViewers';
import type { PreviewTarget } from '../types';
import { useAdeI18n, adeT } from '../i18n';

const DRAFT_JOURNAL_PREFIX = 'puppyone_ade_file_draft_v1:';

function draftStorageKey(projectId: string, path: string): string {
  return `${DRAFT_JOURNAL_PREFIX}${projectId}:${path}`;
}

function readDraftJournal(projectId: string, path: string): string | null {
  if (typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(draftStorageKey(projectId, path));
  } catch {
    return null;
  }
}

function writeDraftJournal(projectId: string, path: string, content: string | null): void {
  if (typeof window === 'undefined') return;
  try {
    const key = draftStorageKey(projectId, path);
    if (content === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, content.slice(0, 500_000));
  } catch {
    // Ignore storage quota issues.
  }
}

function DirtyLeaveDialog({
  fileName,
  saving,
  onSaveAndLeave,
  onDiscardAndLeave,
  onCancel,
}: {
  fileName: string;
  saving: boolean;
  onSaveAndLeave: () => void;
  onDiscardAndLeave: () => void;
  onCancel: () => void;
}) {
  const { t } = useAdeI18n();
  return (
    <div className="ade-modal-backdrop" onClick={onCancel}>
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t('dr.unsaved')}
        className="ade-confirm-dialog"
        onClick={e => e.stopPropagation()}
      >
        <h3 className="ade-confirm-title">{t('dr.unsaved')}</h3>
        <p className="ade-confirm-desc">
          {t('dr.unsavedDesc', { name: fileName })}
        </p>
        <div className="ade-confirm-actions">
          <button type="button" className="ade-btn ade-btn-secondary" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="ade-btn ade-btn-danger" onClick={onDiscardAndLeave}>
            {t('dr.discard')}
          </button>
          <button
            type="button"
            className="ade-btn ade-btn-primary"
            disabled={saving}
            onClick={onSaveAndLeave}
          >
            {saving ? t('dr.saving') : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}

function PreviewSubbar({
  crumbs,
  isCsv,
  isHtml,
  isDirty,
  saving,
  justSaved,
  csvViewMode,
  htmlArtifactMode,
  onBack,
  onNavigate,
  onCsvModeChange,
  onHtmlModeChange,
  onSave,
}: {
  crumbs: readonly CrumbItem[];
  isCsv: boolean;
  isHtml: boolean;
  isDirty: boolean;
  saving: boolean;
  justSaved: boolean;
  csvViewMode: CsvViewMode;
  htmlArtifactMode: HtmlArtifactMode;
  onBack: () => void;
  onNavigate: (dir: string) => void;
  onCsvModeChange: (mode: CsvViewMode) => void;
  onHtmlModeChange: (mode: HtmlArtifactMode) => void;
  onSave: () => void;
}) {
  const { t } = useAdeI18n();
  return (
    <div className="ade-drawer-subbar">
      <button type="button" className="ade-subbar-icon-btn" aria-label={t('dr.backToFiles')} title={t('dr.back')} onClick={onBack}>
        <ChevronLeft size={15} strokeWidth={1.5} />
      </button>
      <button type="button" className="ade-subbar-icon-btn" aria-label={t('dr.forward')} disabled>
        <ChevronRight size={15} strokeWidth={1.5} />
      </button>

      <DrawerBreadcrumbBar crumbs={crumbs} onNavigate={onNavigate} />
      <div className="ade-drawer-header-spacer" />

      {isCsv && (
        <div className="ade-segmented-mini" role="group" aria-label={t('dr.csvMode')}>
          <button type="button" className="ade-segmented-mini-btn" data-active={csvViewMode === 'edit' ? 'true' : 'false'} onClick={() => onCsvModeChange('edit')}>
            <Pencil size={11} />
            <span>{t('dr.edit')}</span>
          </button>
          <button type="button" className="ade-segmented-mini-btn" data-active={csvViewMode === 'preview' ? 'true' : 'false'} onClick={() => onCsvModeChange('preview')}>
            <Eye size={11} />
            <span>{t('dr.preview')}</span>
          </button>
          <button type="button" className="ade-segmented-mini-btn" data-active={csvViewMode === 'source' ? 'true' : 'false'} onClick={() => onCsvModeChange('source')}>
            <Code2 size={11} />
            <span>{t('dr.raw')}</span>
          </button>
        </div>
      )}

      {isHtml && (
        <div className="ade-segmented-mini" role="group" aria-label={t('dr.htmlMode')}>
          <button type="button" className="ade-segmented-mini-btn" data-active={htmlArtifactMode === 'preview' ? 'true' : 'false'} onClick={() => onHtmlModeChange('preview')}>
            <Eye size={11} />
            <span>{t('dr.preview')}</span>
          </button>
          <button type="button" className="ade-segmented-mini-btn" data-active={htmlArtifactMode === 'source' ? 'true' : 'false'} onClick={() => onHtmlModeChange('source')}>
            <Code2 size={11} />
            <span>{t('dr.source')}</span>
          </button>
        </div>
      )}

      {isDirty && (
        <button
          type="button"
          className="ade-save-chip ade-save-chip-enter"
          disabled={saving}
          onClick={onSave}
        >
          {saving ? (
            <span className="ade-save-pulse-dot" aria-hidden="true" />
          ) : (
            <Save size={12} strokeWidth={1.8} />
          )}
          <span>{saving ? t('dr.saving') : 'Save'}</span>
        </button>
      )}
      {!isDirty && justSaved && (
        <span className="ade-save-chip ade-save-chip-saved ade-save-chip-enter" role="status">
          <Check size={12} strokeWidth={2.2} />
          <span>{t('dr.saved')}</span>
        </span>
      )}
    </div>
  );
}

function PreviewBodyStage({
  target,
  customKind,
  isCsv,
  isHtml,
  csvViewMode,
  htmlArtifactMode,
  textContent,
  loading,
  requiresText,
  onTextChange,
}: {
  target: PreviewTarget;
  customKind: ReturnType<typeof resolveAdeCustomViewerKind>;
  isCsv: boolean;
  isHtml: boolean;
  csvViewMode: CsvViewMode;
  htmlArtifactMode: HtmlArtifactMode;
  textContent: string;
  loading: boolean;
  requiresText: boolean;
  onTextChange: (next: string) => void;
}) {
  if (target.inlineHtml) {
    return (
      <iframe
        title={target.name}
        sandbox="allow-scripts"
        srcDoc={target.inlineHtml}
        className="ade-preview-inline-iframe"
      />
    );
  }
  if (customKind) {
    return (
      <AdeCustomFileViewer
        kind={customKind}
        projectId={target.projectId}
        filePath={target.path}
        nodeName={target.name}
        textContent={textContent}
        editable={requiresText}
        onTextChange={onTextChange}
      />
    );
  }
  if (isHtml && htmlArtifactMode === 'preview') {
    return (
      <iframe
        title={target.name}
        sandbox="allow-scripts"
        srcDoc={textContent}
        className="ade-preview-inline-iframe"
      />
    );
  }
  return (
    <FileViewer
      projectId={target.projectId}
      filePath={target.path}
      pathBytes={target.pathBytes}
      mimeType={target.mimeType ?? undefined}
      nodeName={target.name}
      textContent={textContent}
      isTextLoading={loading}
      editable={requiresText}
      csvViewMode={isCsv ? csvViewMode : undefined}
      htmlArtifactMode={isHtml ? htmlArtifactMode : undefined}
      onTextChange={onTextChange}
    />
  );
}

const BINARY_VIEWERS = new Set([
  'image-preview',
  'audio-preview',
  'video-preview',
  'pdf-preview',
  'office-preview',
  'binary-placeholder',
]);

/** Exact port of Rust `right_sidebar/context_drawer/preview_bar.rs` + shared FileViewer + Draft Journal. */
export function DrawerPreviewPane({ target }: { target: PreviewTarget }) {
  const { t } = useAdeI18n();
  const { library, activeMachine, getIdentity } = useAdeRuntime();
  const { files, identity, revision } = useWorkspaceFiles();
  const filesRef = useRef(files);
  filesRef.current = files;

  const [textContent, setTextContent] = useState<string>('');
  const [savedContent, setSavedContent] = useState<string>('');
  const [recoveredDraft, setRecoveredDraft] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [saving, setSaving] = useState<boolean>(false);
  const [justSaved, setJustSaved] = useState<boolean>(false);
  const savedTimerRef = useRef<number>(0);
  const [error, setError] = useState<string | null>(null);
  const [csvViewMode, setCsvViewMode] = useState<CsvViewMode>('edit');
  const [htmlArtifactMode, setHtmlArtifactMode] = useState<HtmlArtifactMode>('preview');
  const [pendingLeaveAction, setPendingLeaveAction] = useState<(() => void) | null>(null);

  const customKind = resolveAdeCustomViewerKind(target.name);
  const resolved = resolveViewer({ name: target.name, mimeType: target.mimeType });
  const requiresText = !target.inlineHtml && customKind !== 'database' && !BINARY_VIEWERS.has(resolved.viewerId);

  useEffect(() => {
    if (target.inlineHtml || !requiresText) {
      setLoading(false);
      setError(null);
      setRecoveredDraft(null);
      return;
    }
    const ctrl = new AbortController();
    setLoading(true);
    setError(null);
    void filesRef.current
      .readFile(target.projectId, target.path, ctrl.signal)
      .then(result => {
        if (ctrl.signal.aborted) return;
        let text = '';
        if (typeof result.content_text === 'string') text = result.content_text;
        else if (result.content !== null && result.content !== undefined) text = JSON.stringify(result.content, null, 2);
        setTextContent(text);
        setSavedContent(text);
        const storedDraft = readDraftJournal(target.projectId, target.path);
        setRecoveredDraft(storedDraft !== null && storedDraft !== text ? storedDraft : null);
      })
      .catch(err => {
        if (!ctrl.signal.aborted) setError(err instanceof Error ? err.message : adeT('dr.loadFileFailed'));
      })
      .finally(() => {
        if (!ctrl.signal.aborted) setLoading(false);
      });
    return () => ctrl.abort();
  }, [identity, revision, requiresText, target.inlineHtml, target.path, target.projectId]);

  const isDirty = requiresText && textContent !== savedContent;

  useEffect(() => {
    if (!requiresText || target.inlineHtml) return;
    if (!isDirty) {
      writeDraftJournal(target.projectId, target.path, null);
      return;
    }
    const timer = window.setTimeout(() => writeDraftJournal(target.projectId, target.path, textContent), 350);
    return () => window.clearTimeout(timer);
  }, [isDirty, requiresText, target.inlineHtml, target.path, target.projectId, textContent]);

  useEffect(() => {
    if (!isDirty) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', onBeforeUnload);
    return () => window.removeEventListener('beforeunload', onBeforeUnload);
  }, [isDirty]);

  const handleSave = useCallback(async (): Promise<boolean> => {
    if (!isDirty || saving) return true;
    setSaving(true);
    setError(null);
    try {
      await files.writeFile(target.projectId, target.path, textContent);
      setSavedContent(textContent);
      setRecoveredDraft(null);
      writeDraftJournal(target.projectId, target.path, null);
      setJustSaved(true);
      if (savedTimerRef.current) window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = window.setTimeout(() => setJustSaved(false), 1800);
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : adeT('dr.saveFailed'));
      return false;
    } finally {
      setSaving(false);
    }
  }, [files, isDirty, saving, target.path, target.projectId, textContent]);

  useEffect(() => {
    if (!isDirty) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 's') {
        event.preventDefault();
        void handleSave();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleSave, isDirty]);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  const guardedNavigate = useCallback(
    (action: () => void) => {
      if (isDirty) setPendingLeaveAction(() => action);
      else action();
    },
    [isDirty],
  );

  const rootName = activeMachine ? getIdentity(activeMachine.id).name || activeMachine.name : t('files');
  const crumbs: CrumbItem[] = useMemo(() => {
    const ancestors = target.path.split('/').filter(Boolean).slice(0, -1);
    return [
      { label: rootName, path: '', current: false },
      ...ancestors.map((seg, idx) => ({ label: seg, path: ancestors.slice(0, idx + 1).join('/'), current: false })),
      { label: target.name, path: target.path, current: true, nonInteractive: true },
    ];
  }, [rootName, target.name, target.path]);

  const isCsv = !customKind && !target.inlineHtml && resolved.viewerId === 'csv-table';
  const isHtml = !customKind && !target.inlineHtml && resolved.viewerId === 'html-artifact';

  return (
    <div className="ade-preview-pane">
      <PreviewSubbar
        crumbs={crumbs}
        isCsv={isCsv}
        isHtml={isHtml}
        isDirty={isDirty}
        saving={saving}
        justSaved={justSaved}
        csvViewMode={csvViewMode}
        htmlArtifactMode={htmlArtifactMode}
        onBack={() => guardedNavigate(() => library.goBackDir())}
        onNavigate={dir => guardedNavigate(() => library.navigateDir(dir))}
        onCsvModeChange={setCsvViewMode}
        onHtmlModeChange={setHtmlArtifactMode}
        onSave={() => void handleSave()}
      />

      {recoveredDraft !== null && (
        <div className="ade-files-fallback-bar" role="status">
          <span>{t('dr.draftFound')}</span>
          <div style={{ display: 'inline-flex', gap: 8 }}>
            <button type="button" className="ade-inline-link" onClick={() => { setTextContent(recoveredDraft); setRecoveredDraft(null); }}>
              {t('dr.restoreDraft')}
            </button>
            <button type="button" className="ade-inline-link" onClick={() => { writeDraftJournal(target.projectId, target.path, null); setRecoveredDraft(null); }}>
              {t('dr.discard')}
            </button>
          </div>
        </div>
      )}

      {error && <div className="ade-drawer-error-bar">{error}</div>}

      <div className="ade-preview-body">
        <PreviewBodyStage
          target={target}
          customKind={customKind}
          isCsv={isCsv}
          isHtml={isHtml}
          csvViewMode={csvViewMode}
          htmlArtifactMode={htmlArtifactMode}
          textContent={textContent}
          loading={loading}
          requiresText={requiresText}
          onTextChange={setTextContent}
        />
      </div>

      {pendingLeaveAction && (
        <DirtyLeaveDialog
          fileName={target.name}
          saving={saving}
          onCancel={() => setPendingLeaveAction(null)}
          onDiscardAndLeave={() => {
            const fn = pendingLeaveAction;
            setPendingLeaveAction(null);
            writeDraftJournal(target.projectId, target.path, null);
            setTextContent(savedContent);
            fn();
          }}
          onSaveAndLeave={() => {
            const fn = pendingLeaveAction;
            void handleSave().then(ok => {
              if (ok) {
                setPendingLeaveAction(null);
                fn();
              }
            });
          }}
        />
      )}
    </div>
  );
}
