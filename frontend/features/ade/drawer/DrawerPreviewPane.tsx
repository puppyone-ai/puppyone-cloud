'use client';

/**
 * A file opened from the drawer. Like Desktop (`SidebarEvent::OpenFile` →
 * the document session → the drawer's preview), the file opens in the full
 * Desktop editor: Markdown, code, tables, HTML, whiteboards and the rest edit
 * in place and save as you type. Row 2 keeps the Files path bar, with the
 * editor's own switches at its end.
 */
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import type { EditorPaneMenuContribution } from '@puppyone/shared-ui';
import { useCloudProjectFiles } from '@/features/cloud-files/useCloudProjectFiles';
import { CloudFileDocument } from '@/features/editor-host/CloudFileDocument';
import { EditorDocumentControls } from '@/features/editor-host/EditorDocumentControls';
import { EditorSurfaceRoot } from '@/features/editor-host/EditorSurfaceRoot';
import { useAdeRuntime } from '../store/adeRuntime';
import { DrawerBreadcrumbBar, type CrumbItem } from './DrawerFilesExtras';
import { DrawerDatabaseInspector, isDatabaseFile } from './DrawerDatabaseInspector';
import { useAdeCloudFiles } from './AdeFilesProvider';
import type { PreviewTarget } from '../types';
import { useAdeI18n } from '../i18n';

function PreviewSubbar({
  crumbs,
  contribution,
  onBack,
  onNavigate,
}: {
  crumbs: readonly CrumbItem[];
  contribution: EditorPaneMenuContribution | null;
  onBack: () => void;
  onNavigate: (dir: string) => void;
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
      <EditorDocumentControls contribution={contribution} moreLabel={t('sb.more')} />
    </div>
  );
}

/** A file created to be written opens with the editor's Edit switch on, once. */
function useStartEditing(target: PreviewTarget, contribution: EditorPaneMenuContribution | null) {
  const applied = useRef<string | null>(null);
  const key = `${target.projectId}:${target.path}`;
  useEffect(() => {
    if (!target.startEditing || applied.current === key || !contribution) return;
    const edit = contribution.viewItems.find(item => item.kind === 'toggle' && item.id === 'document-editing');
    if (edit?.kind !== 'toggle') return;
    applied.current = key;
    if (!edit.checked) edit.setChecked(true);
  }, [contribution, key, target.startEditing]);
}

export function DrawerPreviewPane({
  target,
  onBack,
  onNavigateDir,
}: {
  target: PreviewTarget;
  onBack?: () => void;
  onNavigateDir?: (dir: string) => void;
}) {
  const { t, lang } = useAdeI18n();
  const { library, getIdentity, machines, userId, dark, poolState } = useAdeRuntime();
  const [contribution, setContribution] = useState<EditorPaneMenuContribution | null>(null);
  useStartEditing(target, contribution);
  const machine = machines.find(item => item.id === target.projectId) ?? null;
  // The drawer computer's own service; a file of another computer gets that computer's.
  const drawerFiles = useAdeCloudFiles(target.projectId);
  const otherFiles = useCloudProjectFiles(
    userId,
    target.inlineHtml || drawerFiles ? null : target.projectId,
    machine?.name ?? '',
    machine?.canWrite ?? false,
    poolState.workspaces[target.projectId]?.generation ?? null,
  );
  const files = target.inlineHtml ? null : drawerFiles ?? otherFiles;

  const rootName = machine ? getIdentity(machine.id).name || machine.name : t('files');
  const crumbs: CrumbItem[] = useMemo(() => {
    const ancestors = target.path.split('/').filter(Boolean).slice(0, -1);
    return [
      { label: rootName, path: '', current: false },
      ...ancestors.map((seg, idx) => ({ label: seg, path: ancestors.slice(0, idx + 1).join('/'), current: false })),
      { label: target.name, path: target.path, current: true, nonInteractive: true },
    ];
  }, [rootName, target.name, target.path]);

  let body: React.ReactNode;
  if (target.inlineHtml) {
    body = (
      <iframe title={target.name} sandbox="allow-scripts" srcDoc={target.inlineHtml} className="ade-preview-inline-iframe" />
    );
  } else if (isDatabaseFile(target.name)) {
    body = <DrawerDatabaseInspector projectId={target.projectId} filePath={target.path} nodeName={target.name} />;
  } else if (files) {
    body = (
      <EditorSurfaceRoot dark={dark} lang={lang} className="ade-preview-editor">
        <CloudFileDocument
          key={`${target.projectId}:${target.path}`}
          files={files}
          path={target.path}
          onMenuContribution={setContribution}
          openingLabel={phase => {
            if (phase === 'connecting') return t('dr.connectingComputer');
            if (phase === 'files') return t('dr.checkingComputerFiles');
            return null;
          }}
        />
      </EditorSurfaceRoot>
    );
  }

  return (
    <div className="ade-preview-pane">
      <PreviewSubbar
        crumbs={crumbs}
        contribution={target.inlineHtml ? null : contribution}
        onBack={onBack ?? (() => library.goBackDir())}
        onNavigate={onNavigateDir ?? (dir => library.navigateDir(dir))}
      />
      <div className="ade-preview-body">{body}</div>
    </div>
  );
}
