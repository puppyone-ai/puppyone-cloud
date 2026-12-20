'use client';

import React, { lazy, Suspense, useEffect, useState } from 'react';
import { useWorkspaceFiles } from '@/lib/hooks/useWorkspaceFiles';
import { isFolderType } from '@/lib/nodeTypeConfig';
import type { PreviewTarget } from '../types';
import { FileText } from 'lucide-react';
import { ExplorerSessionProvider } from '@/features/files/explorerSession';
import { ProjectSessionProvider } from '@/features/workspace/session';
import { VersionWebSocketProvider } from '@/contexts/VersionWebSocketContext';
import { ProjectAccessPanel } from '@/features/access/components/ProjectAccessPanel';
import { ProjectSettingsDialogFrame } from '@/components/project/ProjectSettingsDialogFrame';
import { AdeLoadingArea } from '../loading/AdeLoadingMark';
import { useAdeRuntime } from '../store/adeRuntime';
import { AdeFilesProvider } from './AdeFilesProvider';
import { ContextDrawerHeader } from './ContextDrawerHeader';
import { DrawerFilesBrowser } from './DrawerFilesBrowser';
import { DrawerPreviewPane } from './DrawerPreviewPane';
import { DrawerBrowserPane } from './DrawerBrowserPane';
import { DrawerHistoryPane } from './DrawerHistoryPane';
import { DrawerSettingsPane } from './DrawerSettingsPane';
import { DrawerScreenPane } from '../screen/DrawerScreenPane';
import { useAdeI18n } from '../i18n';

const ProjectSettingsDialog = lazy(() => import('@/components/project/ProjectSettingsDialog'));

/** Exact port of Rust `right_sidebar/context_drawer/mod.rs` (360px default, canvas ground, 1px left divider). */
export function ContextDrawer() {
  const { t } = useAdeI18n();
  const { library, libraryState, activeMachine, screen } = useAdeRuntime();
  const [projectSettingsOpen, setProjectSettingsOpen] = useState(false);

  const surface = libraryState.drawer.surface;
  const activeId = activeMachine?.id ?? null;

  // When switching away from Screen inside the drawer, release control and pause
  // hidden retries so a background Screen tab never leaks listeners or reconnects (M08 / R03).
  useEffect(() => {
    if (surface !== 'screen' && activeId && screen.getSnapshot().targetProjectId === activeId) {
      screen.onOcclude();
    }
  }, [activeId, screen, surface]);

  if (!activeMachine) return null;

  const { preview, browserUrl } = libraryState.drawer;

  return (
    <aside className="ade-drawer" aria-label={t('dr.inspector')}>
      <ContextDrawerHeader onOpenProjectSettings={() => setProjectSettingsOpen(true)} />

      <ProjectSessionProvider key={`session:${activeMachine.id}`} projectId={activeMachine.id}>
        <ExplorerSessionProvider projectId={activeMachine.id}>
          <AdeFilesProvider key={`files:${activeMachine.id}`} projectId={activeMachine.id}>
            <VersionWebSocketProvider projectId={activeMachine.id}>
              <div className="ade-drawer-body">
                {surface === 'files' && (
                  <div key="surface-files" className="ade-drawer-surface-stage">
                    <DrawerFilesBrowser projectId={activeMachine.id} />
                  </div>
                )}
                {surface === 'preview' && preview && (
                  <div key={`surface-preview-${preview.path}`} className="ade-drawer-surface-stage">
                    <ProjectFilePreview target={preview} />
                  </div>
                )}
                {surface === 'preview' && !preview && (
                  <div key="surface-preview-empty" className="ade-drawer-empty ade-drawer-surface-stage">
                    <FileText size={24} strokeWidth={1.4} style={{ color: 'var(--po-text-subtle)', opacity: 0.7 }} />
                    <span>{t('dr.selectFile')}</span>
                    <button
                      type="button"
                      className="ade-btn ade-btn-secondary"
                      onClick={() => library.openDrawerSurface('files')}
                    >
                      {t('dr.browseFiles')}
                    </button>
                  </div>
                )}
                {surface === 'browser' && (
                  <div key="surface-browser" className="ade-drawer-surface-stage">
                    <DrawerBrowserPane initialUrl={browserUrl} />
                  </div>
                )}
                {surface === 'screen' && (
                  <div key={`surface-screen-${activeMachine.id}`} className="ade-drawer-surface-stage">
                    <DrawerScreenPane projectId={activeMachine.id} />
                  </div>
                )}
                {surface === 'history' && (
                  <div key="surface-history" className="ade-drawer-surface-stage">
                    <DrawerHistoryPane
                      projectId={activeMachine.id}
                      canRestore={activeMachine.canManage}
                    />
                  </div>
                )}
                {surface === 'access' && (
                  <div key="surface-access" className="ade-drawer-surface-stage">
                    <ProjectAccessPanel
                      projectId={activeMachine.id}
                      hideHeader
                      onClose={() => library.setDrawerOpen(false)}
                    />
                  </div>
                )}
                {surface === 'settings' && (
                  <div key="surface-settings" className="ade-drawer-surface-stage">
                    <DrawerSettingsPane onOpenProjectSettings={() => setProjectSettingsOpen(true)} />
                  </div>
                )}
              </div>
            </VersionWebSocketProvider>
          </AdeFilesProvider>
        </ExplorerSessionProvider>
      </ProjectSessionProvider>

      {projectSettingsOpen && (
        <Suspense
          fallback={
            <ProjectSettingsDialogFrame onClose={() => setProjectSettingsOpen(false)}>
              <AdeLoadingArea label={t('dr.loadingSettings')} size="md" />
            </ProjectSettingsDialogFrame>
          }
        >
          <ProjectSettingsDialog
            projectId={activeMachine.id}
            onClose={() => setProjectSettingsOpen(false)}
          />
        </Suspense>
      )}
    </aside>
  );
}

/** Resolve a link without a type hint through the same project file service as the editor. */
function ProjectFilePreview({ target }: { target: PreviewTarget }) {
  const { library } = useAdeRuntime();
  const { files, identity } = useWorkspaceFiles();
  const [pending, setPending] = useState(Boolean(target.resolveType));
  useEffect(() => {
    if (!target.resolveType) {
      setPending(false);
      return;
    }
    const ctrl = new AbortController();
    void files.stat(target.projectId, target.path, ctrl.signal).then(info => {
      if (ctrl.signal.aborted) return;
      if (info?.type && isFolderType(info.type)) library.navigateDir(target.path);
      else setPending(false);
    }).catch(() => {
      // The editor displays the actual missing-file or access error and its retry action.
      if (!ctrl.signal.aborted) setPending(false);
    });
    return () => ctrl.abort();
  }, [files, identity, library, target]);
  return pending ? <AdeLoadingArea size="md" /> : <DrawerPreviewPane target={target} />;
}
