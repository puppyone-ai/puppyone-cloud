'use client';

import { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, ShieldCheck } from 'lucide-react';
import { PanelShell } from '@/components/chrome/PanelShell';
import { DesktopChromeAction } from '@/components/chrome/DesktopChrome';
import { PageLoading } from '@/components/loading';
import { CountBadge } from '@/components/ui/CountBadge';
import { useProjectSession } from '@/features/workspace/session';
import { useProject } from '@/lib/hooks/useData';
import { projectAllows } from '@/lib/projectsApi';
import {
  enableTargetAccess,
  repositoryViewKey,
  type RepositoryView,
} from '@/lib/repoApi';
import { useAccessData } from '@/features/access/hooks/useAccessData';
import { CreateAccessModal } from '@/features/access/components/CreateAccessModal';
import { ScopeSidebar } from '@/features/access/components/ScopeSidebar';
import { ScopeDetailPanel } from '@/features/access/components/ScopeDetailPanel';
import { AccessLoadError, NoConnectorsState } from '@/features/access/components/page-shell';
import { AccessManagement } from '@/features/access/lifecycle/AccessManagement';

function resolveRequestedScope(
  panel: { type: string; selectedTargetKey?: string; accessEndpointId?: string; nodeId?: string },
  sortedScopes: RepositoryView[],
  connectorsByTarget: Map<string, Array<{ id: string }>>,
): RepositoryView | undefined {
  if (panel.type !== 'access_list') return undefined;
  if (panel.selectedTargetKey) {
    return sortedScopes.find(scope => repositoryViewKey(scope) === panel.selectedTargetKey);
  }
  if (panel.accessEndpointId) {
    for (const scope of sortedScopes) {
      const connectors = connectorsByTarget.get(repositoryViewKey(scope)) ?? [];
      if (connectors.some(connector => connector.id === panel.accessEndpointId)) return scope;
    }
  }
  if (panel.nodeId !== undefined) {
    const path = panel.nodeId.replace(/^\/+|\/+$/g, '');
    return sortedScopes.find(scope => scope.path.replace(/^\/+|\/+$/g, '') === path);
  }
  return undefined;
}

interface ProjectAccessBodyProps {
  projectId: string;
  clientsOpen: boolean;
  canManageClients: boolean;
  canManageAccess: boolean;
  detailScope: RepositoryView | undefined;
  selectedConnectors: ReturnType<typeof useAccessData>['connectorsByTarget'] extends Map<string, infer V> ? V : never;
  access: ReturnType<typeof useAccessData>;
  enablingTargetKey: string | null;
  enableError: string | null;
  onOpenCreate: () => void;
  onOpenOverview: () => void;
  onOpenScope: (targetKey: string) => void;
  onEnableStandardAccess: (scope: RepositoryView) => Promise<void>;
  onNavigationGuardChange: (guard: (() => boolean) | null) => void;
}

function ProjectAccessBody(props: ProjectAccessBodyProps) {
  const {
    projectId,
    clientsOpen,
    canManageClients,
    canManageAccess,
    detailScope,
    selectedConnectors,
    access,
    enablingTargetKey,
    enableError,
    onOpenCreate,
    onOpenOverview,
    onOpenScope,
    onEnableStandardAccess,
    onNavigationGuardChange,
  } = props;

  if (clientsOpen && canManageClients) return <AccessManagement key={projectId} projectId={projectId} />;
  if (access.loadError) return <AccessLoadError error={access.loadError} onRetry={() => { void access.refresh(); }} />;
  if (access.loading) return <PageLoading variant='fill' label='Loading access' />;
  if (access.noScopes) return <NoConnectorsState onCreateScope={canManageAccess ? onOpenCreate : undefined} />;
  if (detailScope) {
    return (
      <ScopeDetailPanel
        scope={detailScope}
        connectors={selectedConnectors}
        projectId={projectId}
        onPauseResume={access.handlePauseResume}
        onUpdate={access.handleUpdate}
        onDelete={access.handleDelete}
        pendingConnectorIds={access.pendingConnectorIds}
        onScopeMutated={access.refresh}
        onScopeDeleted={() => {
          access.clearScopeSelection();
          onOpenOverview();
        }}
        canManage={canManageAccess}
        enablingStandardAccess={enablingTargetKey === repositoryViewKey(detailScope)}
        enableStandardAccessError={enableError}
        onEnableStandardAccess={() => onEnableStandardAccess(detailScope)}
        onNavigationGuardChange={onNavigationGuardChange}
      />
    );
  }
  return (
    <ScopeSidebar
      scopes={access.sortedScopes}
      connectorsByTarget={access.connectorsByTarget}
      selectedTargetKey={undefined}
      onSelect={onOpenScope}
    />
  );
}

function ProjectAccessHeaderRight({
  clientsOpen,
  canManageClients,
  canManageAccess,
  detailOpen,
  onOpenClients,
  onOpenCreate,
}: {
  clientsOpen: boolean;
  canManageClients: boolean;
  canManageAccess: boolean;
  detailOpen: boolean;
  onOpenClients: () => void;
  onOpenCreate: () => void;
}) {
  if (clientsOpen) return null;
  return (
    <>
      {canManageClients && (
        <DesktopChromeAction
          label='Manage agent access'
          icon={<ShieldCheck size={15} strokeWidth={2} />}
          onClick={onOpenClients}
        />
      )}
      {canManageAccess && !detailOpen && (
        <DesktopChromeAction
          label='New access point'
          icon={<Plus size={15} strokeWidth={2} />}
          onClick={onOpenCreate}
        />
      )}
    </>
  );
}

export function ProjectAccessPanel({
  projectId,
  onClose,
  hideHeader = false,
}: {
  projectId: string;
  onClose: () => void;
  hideHeader?: boolean;
}) {
  const panel = useProjectSession(state => state.panel);
  const openPanel = useProjectSession(state => state.openPanel);
  const setPanelNavigationGuard = useProjectSession(state => state.setPanelNavigationGuard);
  const { project } = useProject(projectId);
  const canManageAccess = projectAllows(project, 'access_surface.manage')
    && projectAllows(project, 'scope.manage');
  const [createOpen, setCreateOpen] = useState(false);
  const [clientsOpen, setClientsOpen] = useState(false);
  const canManageClients = projectAllows(project, 'access_surface.rotate_secret');
  const [enablingTargetKey, setEnablingTargetKey] = useState<string | null>(null);
  const [enableError, setEnableError] = useState<string | null>(null);
  const access = useAccessData(projectId);

  const requestedScope = useMemo(
    () => resolveRequestedScope(panel, access.sortedScopes, access.connectorsByTarget),
    [access.connectorsByTarget, access.sortedScopes, panel],
  );
  const detailOpen = panel.type === 'access_list'
    && panel.view !== 'overview'
    && panel.view !== 'create'
    && requestedScope !== undefined;
  const detailScope = detailOpen ? requestedScope : undefined;
  const selectedConnectors = requestedScope
    ? access.connectorsByTarget.get(repositoryViewKey(requestedScope)) ?? []
    : [];

  useEffect(() => {
    setCreateOpen(panel.type === 'access_list' && panel.view === 'create');
  }, [panel]);

  useEffect(() => { setClientsOpen(false); }, [projectId, panel]);

  useEffect(() => {
    if (requestedScope) access.setSelectedTargetKey(repositoryViewKey(requestedScope));
  }, [access, requestedScope]);

  const openOverview = useCallback(() => {
    openPanel({ type: 'access_list', view: 'overview' });
  }, [openPanel]);
  const openScope = useCallback((targetKey: string) => {
    access.setSelectedTargetKey(targetKey);
    openPanel({ type: 'access_list', view: 'detail', selectedTargetKey: targetKey });
  }, [access, openPanel]);
  const openCreate = useCallback((path?: string | null) => {
    if (!canManageAccess) return;
    openPanel({ type: 'access_list', view: 'create', nodeId: path ?? '' });
    setCreateOpen(true);
  }, [canManageAccess, openPanel]);
  const closeCreate = useCallback(() => {
    setCreateOpen(false);
    openOverview();
  }, [openOverview]);
  const handleCreated = useCallback(async (scope: RepositoryView) => {
    await access.refresh();
    setCreateOpen(false);
    openScope(repositoryViewKey(scope));
  }, [access, openScope]);
  const handleEnableTargetAccess = useCallback(async (scope: RepositoryView) => {
    setEnablingTargetKey(repositoryViewKey(scope));
    setEnableError(null);
    try {
      await enableTargetAccess(projectId, scope.target);
      await access.refresh();
    } catch (error) {
      setEnableError(error instanceof Error ? error.message : 'Could not enable access.');
    } finally {
      setEnablingTargetKey(null);
    }
  }, [access, projectId]);

  const headingLabel = clientsOpen ? 'Agent access' : (detailScope?.name ?? 'Access');
  const showCount = !detailOpen && !clientsOpen;
  const title = (
    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}>
      <span>{headingLabel}</span>
      {showCount && <CountBadge value={access.sortedScopes.length} size='md' tone='neutral' />}
    </span>
  );

  let onBack: (() => void) | undefined;
  if (clientsOpen) onBack = () => setClientsOpen(false);
  else if (detailOpen) onBack = openOverview;

  const showCreateModal = canManageAccess && createOpen && panel.type === 'access_list';

  return (
    <>
      <PanelShell
        title={title}
        onClose={onClose}
        onBack={onBack}
        hideHeader={hideHeader}
        headerRight={
          <ProjectAccessHeaderRight
            clientsOpen={clientsOpen}
            canManageClients={canManageClients}
            canManageAccess={canManageAccess}
            detailOpen={detailOpen}
            onOpenClients={() => setClientsOpen(true)}
            onOpenCreate={() => openCreate()}
          />
        }
      >
        <ProjectAccessBody
          projectId={projectId}
          clientsOpen={clientsOpen}
          canManageClients={canManageClients}
          canManageAccess={canManageAccess}
          detailScope={detailScope}
          selectedConnectors={selectedConnectors}
          access={access}
          enablingTargetKey={enablingTargetKey}
          enableError={enableError}
          onOpenCreate={() => openCreate()}
          onOpenOverview={openOverview}
          onOpenScope={openScope}
          onEnableStandardAccess={handleEnableTargetAccess}
          onNavigationGuardChange={setPanelNavigationGuard}
        />
      </PanelShell>
      {showCreateModal ? (
        <CreateAccessModal
          projectId={projectId}
          existingScopes={access.allScopes}
          connectorsByTarget={access.connectorsByTarget}
          initialPath={panel.nodeId ?? null}
          onClose={closeCreate}
          onCreated={handleCreated}
        />
      ) : null}
    </>
  );
}
