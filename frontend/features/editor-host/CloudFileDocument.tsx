'use client';

/**
 * One Cloud file in the Desktop editor. Mirrors Desktop `FileModeDocument`
 * (`src/app/FileModeApp.tsx`): the shared document input reads the file, the
 * editor saves as you type through the project's `DataPort`, and returning to
 * the page reads the file again so an Agent's edits show up.
 */
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { useLocalization } from '@puppyone/localization/react';
import {
  createDataPortMarkdownAssetResolver,
  createDocumentNavigationPort,
  DEFAULT_EDITOR_INTERACTION_PREFERENCES,
  EditorPaneMenuContributionProvider,
  EMPTY_MARKDOWN_WORKSPACE_ENVIRONMENT,
  FilePreview,
  getEditorProviderPolicy,
  isDocumentDataNode,
  LoadingMark,
  useDocumentInput,
  type DocumentDataNode,
  type EditorPaneMenuContribution,
  type MarkdownWorkspaceEnvironment,
} from '@puppyone/shared-ui';
import type { CloudProjectFiles } from '@/features/cloud-files/cloudDataPort';
import type { CloudWorkspaceOpeningPhase } from '@/features/cloud-files/workspaceSession';

/** Links leave for a new browser tab; a drawer file has no neighbours to open in place. */
const CLOUD_FILE_NAVIGATION = createDocumentNavigationPort({
  openExternalUrl: async (url: string) => {
    window.open(url, '_blank', 'noopener,noreferrer');
  },
});

type Resolved =
  | { status: 'loading' }
  | { status: 'ready'; node: DocumentDataNode }
  | { status: 'missing' }
  | { status: 'failed'; message: string };

export function CloudFileDocument({
  files,
  path,
  onMenuContribution,
  openingLabel,
}: {
  files: CloudProjectFiles;
  /** Workspace-relative path, e.g. `notes/plan.md`. */
  path: string;
  /** The editor's own switches (Edit, source panel, view) for the host's bar. */
  onMenuContribution?: (contribution: EditorPaneMenuContribution | null) => void;
  /** What a sleeping computer is doing while the file waits for it. */
  openingLabel?: (phase: CloudWorkspaceOpeningPhase) => string | null;
}) {
  const { t } = useLocalization();
  const [resolved, setResolved] = useState<Resolved>({ status: 'loading' });
  const [attempt, setAttempt] = useState(0);
  const phase = useSyncExternalStore(
    files.openingPhase.subscribe,
    files.openingPhase.getSnapshot,
    files.openingPhase.getSnapshot,
  );

  useEffect(() => {
    let cancelled = false;
    setResolved({ status: 'loading' });
    const resource = files.resourceUri(path);
    void files.dataPort.resolveNode!(resource).then(
      node => {
        if (cancelled) return;
        setResolved(isDocumentDataNode(node) ? { status: 'ready', node } : { status: 'missing' });
      },
      error => {
        if (!cancelled) setResolved({ status: 'failed', message: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => {
      cancelled = true;
    };
  }, [attempt, files, path]);

  if (resolved.status === 'loading') {
    // Phases describe a computer being opened; a pinned one is already open.
    const label = files.pinnedGeneration() ? null : openingLabel?.(phase) ?? null;
    return (
      <div className="po-editor-surface-state" role="status">
        <LoadingMark size="md" ariaLabel={label ?? t('editor.loadingFile')} />
        {label && <span className="po-editor-surface-state-label">{label}</span>}
      </div>
    );
  }
  if (resolved.status !== 'ready') {
    return (
      <div className="editor-state editor-state--stacked" role="alert">
        <strong>{t('editor.unavailable.title')}</strong>
        {resolved.status === 'failed' && <span dir="auto">{resolved.message}</span>}
        <button type="button" onClick={() => setAttempt(value => value + 1)}>
          {t('common.action.retry')}
        </button>
      </div>
    );
  }
  return (
    <EditorPaneMenuContributionProvider onContributionChange={onMenuContribution ?? noop}>
      <CloudFileEditor files={files} node={resolved.node} />
    </EditorPaneMenuContributionProvider>
  );
}

function noop() {}

function CloudFileEditor({ files, node }: { files: CloudProjectFiles; node: DocumentDataNode }) {
  const { t } = useLocalization();
  const { dataPort, workspace } = files;
  const source = useDocumentInput(node, dataPort);
  const { retry } = source;
  const markdownEnvironment = useMemo<MarkdownWorkspaceEnvironment>(
    () => ({
      ...EMPTY_MARKDOWN_WORKSPACE_ENVIRONMENT,
      assetUrlResolver: createDataPortMarkdownAssetResolver(dataPort, workspace.path),
    }),
    [dataPort, workspace.path],
  );

  // Agents edit these files too: coming back to the page reads the file again.
  useEffect(() => {
    const refresh = () => {
      files.invalidate();
      retry();
    };
    window.addEventListener('focus', refresh);
    return () => window.removeEventListener('focus', refresh);
  }, [files, retry]);

  // Text that could not be read as UTF-8 cannot be written back unchanged.
  const encoding = source.content?.encoding;
  const readOnly = !files.writable || (encoding !== undefined && encoding !== 'utf-8');
  const { sourceToggle } = getEditorProviderPolicy({
    path: node.path,
    name: node.name,
    type: node.type,
    mimeType: node.mimeType,
  });

  return (
    <>
      {encoding !== undefined && encoding !== 'utf-8' && (
        <p className="po-editor-surface-notice" role="status">
          {t('editor.fileMode.readOnlyEncoding')}
        </p>
      )}
      <FilePreview
        node={node}
        inputGeneration={source.generation}
        fileContent={source.content}
        fileUrl={source.fileUrl}
        fileUrlLoading={source.fileUrlLoading}
        fileUrlError={source.fileUrlError}
        loading={source.loading}
        error={source.error}
        onRetry={source.retry}
        showHeader={false}
        hideSourceView={!sourceToggle}
        documentControls="edit-and-source-panel"
        editorSaveMode="auto"
        htmlTrustMode="safe"
        workspaceId={workspace.id}
        workspaceRoot={workspace.path}
        markdownEnvironment={markdownEnvironment}
        documentNavigation={CLOUD_FILE_NAVIGATION}
        editorInteractionPreferences={DEFAULT_EDITOR_INTERACTION_PREFERENCES}
        previewServices={dataPort.previewServices}
        openExternalFile={dataPort.openExternalFile}
        documentSourceKind="cloud"
        documentPersistence={readOnly ? null : dataPort.documentPersistence ?? null}
        onDocumentPersisted={source.applyPersistedCommit}
      />
    </>
  );
}
