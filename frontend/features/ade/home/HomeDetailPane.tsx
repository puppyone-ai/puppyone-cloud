'use client';

import React from 'react';
import { ArrowLeft, X } from 'lucide-react';
import { ExplorerSessionProvider } from '@/features/files/explorerSession';
import { ProjectSessionProvider } from '@/features/workspace/session';
import { VersionWebSocketProvider } from '@/contexts/VersionWebSocketContext';
import { AdeFilesProvider } from '../drawer/AdeFilesProvider';
import { DrawerFilesBrowser } from '../drawer/DrawerFilesBrowser';
import { DrawerPreviewPane } from '../drawer/DrawerPreviewPane';
import { DrawerBrowserPane } from '../drawer/DrawerBrowserPane';
import { ComputerMark } from '../computer/ComputerMark';
import { useAdeRuntime } from '../store/adeRuntime';
import { useAdeI18n } from '../i18n';
import type { HomeDetailSurface } from '../store/homeStore';

/**
 * Temporary chat resource pane inside Home (Files / Preview / Browser).
 *
 * Strictly scoped to the chat's `detail.projectId` so opening a file from computer A
 * while viewing computer B's screen NEVER reads or writes computer B, and closing it
 * restores computer B (or the grid) without touching single-computer `drawer` preferences (M03 / C05 / R03).
 */
function detailHeading(
  detail: HomeDetailSurface,
  t: ReturnType<typeof useAdeI18n>['t'],
): string {
  if (detail.kind === 'preview') return detail.target.name;
  if (detail.kind === 'browser') return t('browser');
  return t('files');
}

export function HomeDetailPane({
  detail,
  onClose,
}: {
  detail: HomeDetailSurface;
  onClose: () => void;
}) {
  const { t } = useAdeI18n();
  const { dark, machines, getIdentity, home, library } = useAdeRuntime();
  const machine = machines.find(m => m.id === detail.projectId) ?? null;
  if (!machine) return null;

  const identity = getIdentity(machine.id);
  const machineName = identity.name || machine.name;
  const heading = detailHeading(detail, t);
  const showFiles = () => home.openDetail({ kind: 'files', projectId: machine.id, cardId: detail.cardId });
  const goBack = detail.kind === 'preview' && detail.fromFiles ? showFiles : onClose;

  return (
    <section
      className="ade-home-surface ade-home-detail"
      data-home-view="detail"
      data-detail-project={detail.projectId}
      aria-label={`${machineName} · ${heading}`}
    >
      <header className="ade-home-header">
        <button
          type="button"
          className="ade-home-icon-btn ade-home-back-btn"
          data-home-close-detail="true"
          aria-label={t('home.closeResource')}
          title={t('home.closeResource')}
          onClick={goBack}
        >
          <ArrowLeft size={14} strokeWidth={1.85} />
        </button>

        <div className="ade-home-focus-identity">
          <ComputerMark shape={identity.shape} color={identity.color} size={15} dark={dark} />
          <span className="ade-home-detail-machine">{machineName}</span>
          <span className="ade-home-detail-sep" aria-hidden="true">/</span>
          <span className="ade-home-header-title">{heading}</span>
        </div>

        <div className="ade-home-header-spacer" />

        <button
          type="button"
          className="ade-home-icon-btn"
          aria-label={t('close')}
          title={t('close')}
          onClick={onClose}
        >
          <X size={14} strokeWidth={1.85} />
        </button>
      </header>

      <ProjectSessionProvider key={`home-session:${machine.id}`} projectId={machine.id}>
        <ExplorerSessionProvider projectId={machine.id}>
          <AdeFilesProvider key={`home-files:${machine.id}`} projectId={machine.id}>
            <VersionWebSocketProvider projectId={machine.id}>
              <div className="ade-drawer-body">
                {detail.kind === 'files' && (
                  <div className="ade-drawer-surface-stage">
                    <DrawerFilesBrowser projectId={machine.id} />
                  </div>
                )}
                {detail.kind === 'preview' && (
                  <div className="ade-drawer-surface-stage">
                    <DrawerPreviewPane
                      target={detail.target}
                      onBack={goBack}
                      onNavigateDir={path => {
                        library.navigateDir(path);
                        showFiles();
                      }}
                    />
                  </div>
                )}
                {detail.kind === 'browser' && (
                  <div className="ade-drawer-surface-stage">
                    <DrawerBrowserPane initialUrl={detail.url} />
                  </div>
                )}
              </div>
            </VersionWebSocketProvider>
          </AdeFilesProvider>
        </ExplorerSessionProvider>
      </ProjectSessionProvider>
    </section>
  );
}
