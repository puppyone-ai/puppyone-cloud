'use client';

import React, { lazy, Suspense, useEffect, useState } from 'react';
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

/** Exact port of Rust `right_sidebar/context_drawer/mod.rs` (560px default, canvas ground, 1px left divider). */
export function ContextDrawer() {
  const { t } = useAdeI18n();
  const { library, libraryState, activeMachine } = useAdeRuntime();
  const [projectSettingsOpen, setProjectSettingsOpen] = useState(false);
  // Track which machines have opened Screen so switching drawer tabs keeps the live RFB session warm.
  const [screenMountedMachineId, setScreenMountedMachineId] = useState<string | null>(null);

  const surface = libraryState.drawer.surface;
  const activeId = activeMachine?.id ?? null;

  useEffect(() => {
    if (surface === 'screen' && activeId) {
      setScreenMountedMachineId(activeId);
    }
  }, [activeId, surface]);

  if (!activeMachine) return null;

  const { preview, browserUrl } = libraryState.drawer;
  const keepScreenAlive = screenMountedMachineId === activeMachine.id;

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
                    <DrawerPreviewPane target={preview} />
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
                {(surface === 'screen' || keepScreenAlive) && (
                  <div
                    className={
                      surface === 'screen'
                        ? 'ade-screen-keepalive ade-drawer-surface-stage'
                        : 'ade-screen-keepalive'
                    }
                    style={{
                      display: surface === 'screen' ? 'flex' : 'none',
                      flex: 1,
                      minHeight: 0,
                      width: '100%',
                    }}
                  >
                    <DrawerScreenPane key={activeMachine.id} projectId={activeMachine.id} />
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
