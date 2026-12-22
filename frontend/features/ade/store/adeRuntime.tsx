'use client';

import type { WorkspaceLocation } from '@/features/workspace/navigation/routes';

import React, {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from 'react';
import { useTheme } from 'next-themes';
import { ByoStore, ByoStoreContext } from '../byo/byoStore';
import { authorizedComputers, buildMachineCatalog, type MachineRow } from './machineCatalog';
import { MachineCreationController, type MachineCreateInput } from './machineCreation';
import { AdeHomeStore, type AdeWorkspaceView, type HomeDetailSurface, type HomePresentationState } from './homeStore';
import {
  computeMachineSummary,
  deriveSessionStatus,
  projectMachineActivities,
  type MachineActivityItem,
} from './machineActivity';
import { AdeScreenRuntime, type ScreenRuntimeSnapshot } from '../screen/screenRuntime';
import { useAdeNavigation } from './useAdeNavigation';
import { useAuth } from '@/contexts/SupabaseAuthProvider';
import { useOrganization } from '@/contexts/OrganizationContext';
import { useCloudAppearanceSync } from './appearanceSync';
import { refreshProjects, upsertProjectCache, useProjects } from '@/lib/hooks/useData';
import {
  deleteProject,
  getProjects,
  type ProjectInfo,
} from '@/lib/projectsApi';
import { useWorkspacePreferences } from '@/lib/workspacePreferences';
import { getMembers, type OrgMember, type OrganizationInfo } from '@/lib/organizationsApi';
import { AdeLibraryStore, type AdeLibraryState } from './libraryStore';
import { AdeMachinePool, type MachinePoolSnapshot } from './machinePool';
import type {
  AdeCard,
  AdeCreatingMachine,
  AdeNotice,
  CloudMachineCatalogItem,
  ComputerIdentity,
  MachinePresence,
  MachineSummary,
  RightDrawerSurface,
  SidebarStatusPriority,
  WorkbenchMemberPresence,
} from '../types';
import { adeT, useAdeI18n } from '../i18n';

export interface SpaceAccessInfo {
  orgId: string | null;
  spaceName: string | null;
  /** `true` if verified space owner, `false` if verified non-owner, `null` if unknown. */
  isSpaceOwner: boolean | null;
}

export interface AdeRuntimeContextValue {
  library: AdeLibraryStore;
  libraryState: AdeLibraryState;
  pool: AdeMachinePool;
  poolState: MachinePoolSnapshot;
  home: AdeHomeStore;
  homeState: HomePresentationState;
  screen: AdeScreenRuntime;
  screenState: ScreenRuntimeSnapshot;
  dark: boolean;
  userId: string | null;
  userEmail: string | null;
  userName: string | null;
  userAvatarUrl: string | null;
  signOut: () => Promise<void>;
  orgs: OrganizationInfo[];
  currentOrg: OrganizationInfo | null;
  switchOrg: (orgId: string) => void;
  refreshOrgs: () => Promise<void>;
  /** Entry targets only. Render the full list from machineRows. */
  machines: CloudMachineCatalogItem[];
  machineRows: MachineRow[];
  machinesLoading: boolean;
  catalogSettled: boolean;
  machinesError: string | null;
  refreshMachines: () => Promise<void>;
  activeMachine: CloudMachineCatalogItem | null;
  activeCard: AdeCard | null;
  getIdentity: (projectId: string) => ComputerIdentity;
  getMachineSummary: (projectId: string) => MachineSummary;
  getMachineActivities: (
    projectId: string,
    options?: { narrow?: boolean },
  ) => {
    activities: MachineActivityItem[];
    allActivities: MachineActivityItem[];
    latestActivityAt: number | null;
    hasWaiting: boolean;
  };
  getSessionStatus: (localSessionId: string) => SidebarStatusPriority | null;
  getPresence: (projectId: string) => MachinePresence;
  getSpaceAccess: (projectId: string) => SpaceAccessInfo;
  goHome: () => boolean;
  enterComputer: (
    projectId: string,
    opts?: { sessionId?: string | null; openSurface?: RightDrawerSurface; settingsSubview?: AdeLibraryState['drawer']['settingsSubview'] },
  ) => void;
  openChatCard: (cardId: string, focusedSessionId?: string) => void;
  openNewChat: (explicitProjectId?: string | null, spaceId?: string | null) => AdeCard | undefined;
  moveDraft: (cardId: string, sessionId: string, projectId: string) => boolean;
  openChatResource: (resource: HomeDetailSurface) => void;
  retryRouteSession: () => void;
  newChatPickerOpen: boolean;
  setNewChatPickerOpen: (open: boolean) => void;
  newMachineOpen: boolean;
  setNewMachineOpen: (open: boolean) => void;
  creatingMachine: AdeCreatingMachine | null;
  createMachine: (input: MachineCreateInput) => void;
  retryMachineCreation: () => void;
  dismissMachineError: () => void;
  notices: AdeNotice[];
  pushNotice: (message: string, tone?: AdeNotice['tone']) => void;
  dismissNotice: (id: string) => void;
  searchRequestTick: number;
  requestSidebarSearch: () => void;
  settingsTab: 'account' | 'appearance' | 'integrations' | 'experimental' | 'about' | null;
  openSettings: (tab?: 'account' | 'appearance' | 'integrations' | 'experimental' | 'about') => void;
  closeSettings: () => void;
  deleteCloudMachine: (projectId: string) => Promise<void>;
}

const AdeRuntimeContext = createContext<AdeRuntimeContextValue | null>(null);

function extractUserProfile(session: ReturnType<typeof useAuth>['session']) {
  const meta = session?.user?.user_metadata as Record<string, unknown> | undefined;
  const userEmail = session?.user?.email ?? null;
  const userName =
    (meta?.full_name as string) ||
    (meta?.name as string) ||
    userEmail?.split('@')[0] ||
    null;
  const userAvatarUrl =
    (meta?.avatar_url as string) ||
    (meta?.picture as string) ||
    (meta?.avatarUrl as string) ||
    null;
  return { userEmail, userName, userAvatarUrl };
}

function buildFallbackPresence(params: {
  userId: string | null;
  userEmail: string | null;
  userName: string | null;
  userAvatarUrl: string | null;
  orgMembers: readonly OrgMember[] | undefined;
  working: boolean;
}): MachinePresence {
  const { userId, userEmail, userName, userAvatarUrl, orgMembers, working } = params;
  const members: WorkbenchMemberPresence[] = [];
  if (userId) {
    members.push({
      user_id: userId,
      display_name: userName,
      email: userEmail,
      avatar_url: userAvatarUrl,
      here: true,
      working,
    });
  }
  if (orgMembers) {
    for (const m of orgMembers) {
      if (m.user_id === userId) continue;
      members.push({
        user_id: m.user_id,
        display_name: m.display_name,
        email: m.email,
        avatar_url: m.avatar_url,
        here: false,
        working: false,
      });
    }
  }
  return {
    members,
    starMembers: members.map(m => ({ id: m.user_id, here: m.here, working: m.working })),
    activityBuckets: [],
    activeRuns: working ? 1 : 0,
  };
}

function useMultiOrgProjects(args: {
  hasSession: boolean;
  userId: string | null;
  orgs: readonly OrganizationInfo[];
  currentOrgId: string | null;
}) {
  const { hasSession, userId, orgs, currentOrgId } = args;
  const {
    projects: currentOrgProjects,
    isLoading: currentLoading,
    error: currentError,
    refresh: refreshCurrentProjects,
  } = useProjects(hasSession ? currentOrgId : null, userId);
  const [extra, setExtra] = useState<{ scope: string; projects: ProjectInfo[] } | null>(null);
  const [extraTick, setExtraTick] = useState(0);
  const publishExtra = useRef<((project: ProjectInfo) => void) | null>(null);
  /** The other-organization set whose projects have arrived (or failed). */
  const [extraSettledKey, setExtraSettledKey] = useState<string | null>(null);

  const otherOrgIds = useMemo(
    () => orgs.map(o => o.id).filter(id => id !== currentOrgId),
    [currentOrgId, orgs],
  );
  const otherOrgKey = otherOrgIds.join(',');
  const settledToken = `${userId ?? 'anon'}:${otherOrgKey}`;

  useEffect(() => {
    const ids = otherOrgKey ? otherOrgKey.split(',').filter(Boolean) : [];
    setExtra(null);
    if (!hasSession || ids.length === 0) {
      setExtraSettledKey(settledToken);
      return;
    }
    // A creation can finish after an org switch or during an older list read.
    // Route it to the current org set, and merge it into that read if still pending.
    let cancelled = false;
    let additions: ProjectInfo[] | null = [];
    publishExtra.current = project => {
      if (!project.org_id || !ids.includes(project.org_id)) return;
      additions?.push(project);
      setExtra(prev => ({
        scope: settledToken,
        projects: [project, ...(prev?.scope === settledToken ? prev.projects.filter(p => p.id !== project.id) : [])],
      }));
    };
    void Promise.allSettled(ids.map(id => getProjects(id))).then(results => {
      if (cancelled) return;
      const merged: ProjectInfo[] = [];
      results.forEach((r, index) => {
        if (r.status === 'fulfilled' && Array.isArray(r.value)) {
          merged.push(...r.value.filter(row => row.org_id === ids[index]));
        }
      });
      setExtra({ scope: settledToken, projects: [...merged, ...(additions ?? [])] });
      additions = null;
      setExtraSettledKey(settledToken);
    });
    return () => {
      cancelled = true;
      publishExtra.current = null;
    };
  }, [extraTick, hasSession, otherOrgKey, settledToken, userId]);

  const allProjects = useMemo(() => {
    // Preserve duplicates until the directory has checked owner and grant parity.
    if (!hasSession || !userId) return [];
    const current = currentOrgProjects.filter(row => row.org_id === currentOrgId);
    const others = extra?.scope === settledToken ? extra.projects : [];
    return authorizedComputers([...current, ...others], orgs);
  }, [currentOrgProjects, currentOrgId, extra, hasSession, orgs, settledToken, userId]);

  // Publish the server response instead of waiting for two list revalidations.
  // Non-current organizations have their own list outside SWR.
  const publishProject = useCallback((project: ProjectInfo) => {
    void upsertProjectCache(project.org_id, project, userId).catch(() => {});
    publishExtra.current?.(project);
  }, [userId]);

  const refreshAll = useCallback(async () => {
    await refreshCurrentProjects();
    setExtraTick(t => t + 1);
  }, [refreshCurrentProjects]);

  return {
    projects: allProjects,
    publishProject,
    isLoading: currentLoading,
    /** Every organization's computers have arrived, not only the current one's. */
    complete: !currentLoading && (!hasSession || extraSettledKey === settledToken),
    error: currentError,
    refreshAll,
  };
}

function usePresenceHeartbeat(args: {
  authToken: string | null;
  activeProjectId: string | null;
  activeComputeStatus: string;
  previewPath: string | null;
  pool: AdeMachinePool;
}) {
  const { authToken, activeProjectId, activeComputeStatus, previewPath, pool } = args;
  const previewPathRef = useRef<string | null>(previewPath);
  previewPathRef.current = previewPath;
  useEffect(() => {
    if (!authToken || !activeProjectId || activeComputeStatus !== 'live') return;
    void pool.heartbeatPresence(activeProjectId, previewPathRef.current, false);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void pool.heartbeatPresence(activeProjectId, previewPathRef.current, false);
    }, 15_000);
    return () => {
      window.clearInterval(interval);
      void pool.heartbeatPresence(activeProjectId, null, true);
    };
  }, [activeComputeStatus, activeProjectId, authToken, pool, previewPath]);
}

function useRecoveryLifecycle(args: {
  authToken: string | null;
  activeProjectId: string | null;
  pool: AdeMachinePool;
  pushNotice: (msg: string, tone?: AdeNotice['tone']) => void;
}) {
  const { authToken, activeProjectId, pool, pushNotice } = args;
  const hiddenAtRef = useRef<number>(0);

  useEffect(() => {
    if (!authToken || !activeProjectId) return;
    const onOffline = () => pushNotice(adeT('shell.offline'), 'warning');
    const onOnline = () => {
      pushNotice(adeT('shell.backOnline'), 'info');
      void pool.peekWorkbench(activeProjectId);
      void pool.syncMachineSessions(activeProjectId, true);
    };
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAtRef.current = Date.now();
      } else if (hiddenAtRef.current > 0 && Date.now() - hiddenAtRef.current > 5_000) {
        hiddenAtRef.current = 0;
        void pool.peekWorkbench(activeProjectId);
        void pool.syncMachineSessions(activeProjectId, true);
      }
    };
    window.addEventListener('offline', onOffline);
    window.addEventListener('online', onOnline);
    document.addEventListener('visibilitychange', onVisibility);
    // Slack questions arrive without any local action. Poll only the visible
    // computer's read-only catalog; never issue a wake or a send here.
    const timer = window.setInterval(() => {
      if (!document.hidden && navigator.onLine) void pool.syncMachineSessions(activeProjectId, true);
    }, 60_000);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('offline', onOffline);
      window.removeEventListener('online', onOnline);
      document.removeEventListener('visibilitychange', onVisibility);
    };
  }, [activeProjectId, authToken, pool, pushNotice]);
}

// Bootstrap even cold catalogs. Keep only four list jobs outstanding so a
// foreground selection does not queue behind dozens of unseen computers.
function useHomeDiscovery(pool: AdeMachinePool, machines: CloudMachineCatalogItem[], enabled: boolean) {
  const catalog = enabled ? JSON.stringify(machines.map(m => m.id)) : '';
  useEffect(() => {
    if (!catalog) return;
    const ids: string[] = JSON.parse(catalog);
    let cancelled = false;
    let index = 0;
    const readNext = async () => {
      while (!cancelled && index < ids.length) {
        const projectId = ids[index++]!;
        if (!pool.getSnapshot().sessionsLoaded[projectId]) await pool.syncMachineSessions(projectId);
      }
    };
    for (let worker = 0; worker < Math.min(4, ids.length); worker++) void readNext();
    return () => { cancelled = true; };
  }, [catalog, pool]);
}

function useScopedAdeStores(scopeKey: string, userId: string | null, initialView: AdeWorkspaceView) {
  const storesRef = useRef<{
    key: string;
    library: AdeLibraryStore;
    pool: AdeMachinePool;
    creation: MachineCreationController;
    home: AdeHomeStore;
    screen: AdeScreenRuntime;
  } | null>(null);
  if (!storesRef.current || storesRef.current.key !== scopeKey) {
    storesRef.current?.creation.dispose();
    storesRef.current?.screen.dispose();
    storesRef.current?.pool.dispose();
    const library = new AdeLibraryStore(scopeKey);
    const pool = new AdeMachinePool(library);
    const home = new AdeHomeStore(initialView);
    const screen = new AdeScreenRuntime(pool, userId);
    storesRef.current = {
      key: scopeKey,
      library,
      pool,
      creation: new MachineCreationController(library, pool),
      home,
      screen,
    };
  }
  storesRef.current.pool.setCurrentUserId(userId);
  // React StrictMode runs cleanup + setup synchronously on first mount. Only a
  // real unmount should permanently dispose the pool, screen and subscriptions.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      queueMicrotask(() => {
        if (mounted.current) return;
        storesRef.current?.creation.dispose();
        storesRef.current?.screen.dispose();
        storesRef.current?.pool.dispose();
      });
    };
  }, []);
  return storesRef.current;
}

function useTeamOrgMembersCache(args: {
  authToken: string | null;
  activeMachine: CloudMachineCatalogItem | null;
  focusedScreenMachine: CloudMachineCatalogItem | null;
}) {
  const { authToken, activeMachine, focusedScreenMachine } = args;
  const [orgMembersCache, setOrgMembersCache] = useState<Record<string, OrgMember[]>>({});
  const memberOrgIds = useMemo(() => {
    const ids: string[] = [];
    if (activeMachine?.isTeamSpace && activeMachine.orgId) ids.push(activeMachine.orgId);
    if (focusedScreenMachine?.isTeamSpace && focusedScreenMachine.orgId && !ids.includes(focusedScreenMachine.orgId)) {
      ids.push(focusedScreenMachine.orgId);
    }
    return ids;
  }, [activeMachine?.isTeamSpace, activeMachine?.orgId, focusedScreenMachine?.isTeamSpace, focusedScreenMachine?.orgId]);

  useEffect(() => {
    if (!authToken || memberOrgIds.length === 0) return;
    let cancelled = false;
    for (const orgId of memberOrgIds) {
      if (orgMembersCache[orgId]) continue;
      void getMembers(orgId)
        .then(list => {
          if (!cancelled) setOrgMembersCache(prev => ({ ...prev, [orgId]: list }));
        })
        .catch(() => {});
    }
    return () => {
      cancelled = true;
    };
  }, [authToken, memberOrgIds, orgMembersCache]);

  return orgMembersCache;
}

function resolveVisiblePreviewPath(
  activeProjectId: string | null,
  homeState: HomePresentationState,
  drawer: AdeLibraryState['drawer'],
): string | null {
  if (!activeProjectId) return null;
  if (homeState.view === 'home') {
    return homeState.detail?.kind === 'preview' && homeState.detail.projectId === activeProjectId
      ? homeState.detail.target.path
      : null;
  }
  if (drawer.open && drawer.surface === 'preview') {
    return drawer.preview?.projectId === activeProjectId ? drawer.preview.path : null;
  }
  return null;
}

export function resolveSpaceAccess(
  projectId: string,
  machines: readonly CloudMachineCatalogItem[],
  orgs: readonly OrganizationInfo[],
  orgMembersCache: Readonly<Record<string, OrgMember[]>>,
  userId: string | null,
): SpaceAccessInfo {
  const machine = machines.find(m => m.id === projectId);
  if (!machine) return { orgId: null, spaceName: null, isSpaceOwner: null };
  const org = orgs.find(o => o.id === machine.orgId) ?? null;
  // Managing one computer never confers ownership of the subscription.
  if (!org || !userId) return { orgId: null, spaceName: null, isSpaceOwner: null };
  const members = machine.orgId ? orgMembersCache[machine.orgId] : undefined;
  const me = members && userId ? members.find(m => m.user_id === userId) : undefined;
  const memberIsOwner = me ? me.role === 'owner' : null;
  return {
    orgId: machine.orgId || null,
    spaceName: org?.name ?? null,
    isSpaceOwner: org.role ? org.role === 'owner' : memberIsOwner,
  };
}

function useVisibleCatalog({
  projects, orgs, currentOrg, poolState, creation, inHome,
}: {
  projects: readonly ProjectInfo[];
  orgs: readonly OrganizationInfo[];
  currentOrg: OrganizationInfo | null;
  poolState: MachinePoolSnapshot;
  creation: AdeCreatingMachine | null;
  inHome: boolean;
}) {
  const { adeAllSpaces } = useWorkspacePreferences();
  const personalLabel = useAdeI18n().t('sb.personal');
  const orgId = currentOrg?.id;
  const { sessionsLoaded, sessionsLoading } = poolState;
  const catalog = useMemo(
    () => buildMachineCatalog({
      projects, orgs, personalLabel, sessionsLoaded, sessionsLoading, creation,
    }),
    [projects, orgs, personalLabel, sessionsLoaded, sessionsLoading, creation],
  );
  return useMemo(() => {
    // A named computer URL always resolves against all authorized projects.
    if (adeAllSpaces || !orgId || !inHome) return catalog;
    return {
      machines: catalog.machines.filter(machine => machine.orgId === orgId),
      machineRows: catalog.machineRows.filter(row => row.kind === 'creation' || row.machine.orgId === orgId),
    };
  }, [adeAllSpaces, catalog, inHome, orgId]);
}

function useAdeNotices() {
  const [notices, setNotices] = useState<AdeNotice[]>([]);
  const pushNotice = useCallback((message: string, tone: AdeNotice['tone'] = 'info') => {
    const id = `notice_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    setNotices(prev => [...prev.slice(-3), { id, message, tone, createdAt: Date.now() }]);
    window.setTimeout(() => {
      setNotices(prev => prev.filter(n => n.id !== id));
    }, 5_000);
  }, []);

  const dismissNotice = useCallback((id: string) => {
    setNotices(prev => prev.filter(n => n.id !== id));
  }, []);

  return { notices, pushNotice, dismissNotice };
}

export function AdeRuntimeProvider({
  initialView,
  initialProjectId,
  initialLocation,
  initialSessionId,
  children,
}: {
  initialView?: AdeWorkspaceView;
  initialProjectId?: string | null;
  initialLocation?: WorkspaceLocation | null;
  initialSessionId?: string | null;
  children: ReactNode;
}) {
  const resolvedInitialView: AdeWorkspaceView = initialView ?? (initialProjectId ? 'computer' : 'home');
  const { session, userId, isAuthReady, signOut } = useAuth();
  const { orgs, currentOrg, switchOrg, refreshOrgs, isLoading: orgsLoading, error: orgsError } =
    useOrganization();
  const { resolvedTheme } = useTheme();
  const dark = resolvedTheme === 'dark';

  const {
    projects,
    isLoading: projectsLoading,
    complete: projectsComplete,
    error: projectsError,
    refreshAll: refreshProjectList,
    publishProject,
  } = useMultiOrgProjects({
    hasSession: Boolean(session),
    userId,
    orgs,
    currentOrgId: currentOrg?.id ?? null,
  });

  // Scope stores by userId only so switching orgs/machines never wipes open streams/splits.
  const scopeKey = userId ?? 'anon';
  const { library, pool, creation, home, screen } = useScopedAdeStores(scopeKey, userId, resolvedInitialView);
  const catalog = useMemo(() => new ByoStore(project => pool.ensureAgentCompute(project)), [pool]);
  useCloudAppearanceSync(library, projects);

  const libraryState = useSyncExternalStore(library.subscribe, library.getSnapshot, library.getSnapshot);
  const poolState = useSyncExternalStore(pool.subscribe, pool.getSnapshot, pool.getSnapshot);
  const homeState = useSyncExternalStore(home.subscribe, home.getSnapshot, home.getSnapshot);
  const screenState = useSyncExternalStore(screen.subscribe, screen.getSnapshot, screen.getSnapshot);

  const { newMachineOpen, creatingMachine } = useSyncExternalStore(
    creation.subscribe, creation.getSnapshot, creation.getSnapshot,
  );
  const { notices, pushNotice, dismissNotice } = useAdeNotices();
  const [searchRequestTick, setSearchRequestTick] = useState(0);
  const [newChatPickerOpen, setNewChatPickerOpen] = useState(false);
  const [settingsTab, setSettingsTab] = useState<
    'account' | 'appearance' | 'integrations' | 'experimental' | 'about' | null
  >(null);

  const requestSidebarSearch = useCallback(() => {
    library.setSidebarCollapsed(false);
    setSearchRequestTick(t => t + 1);
  }, [library]);

  const { machines, machineRows } = useVisibleCatalog({
    projects, orgs, currentOrg, poolState, creation: creatingMachine,
    inHome: homeState.view === 'home' && resolvedInitialView === 'home',
  });
  const catalogSettled = projectsComplete && !orgsLoading;
  useHomeDiscovery(pool, machines, Boolean(userId && homeState.view === 'home'));

  const {
    goHome,
    enterCreatedComputer,
    enterComputer,
    openChatCard,
    openNewChat,
    moveDraft,
    openChatResource,
    retryRouteSession,
  } = useAdeNavigation({
    initialView: resolvedInitialView,
    initialLocation,
    initialProjectId,
    initialSessionId,
    isAuthReady,
    hasSession: Boolean(session),
    catalogSettled,
    machines,
    library,
    libraryState,
    pool,
    poolState,
    home,
    homeState,
    screen,
    setNewMachineOpen: creation.setOpen,
    setNewChatPickerOpen,
  });

  const createMachine = useCallback((input: MachineCreateInput) => {
    creation.start(input, projects, {
      publishProject,
      notifyReady: name => pushNotice(adeT('nm.ready', { name }), 'success'),
      onForegroundArrived: enterCreatedComputer,
    });
  }, [creation, enterCreatedComputer, projects, publishProject, pushNotice]);

  // Reconcile the single screen runtime whenever pool compute/sandbox state changes.
  useEffect(() => {
    screen.reconcileTarget();
  }, [poolState.agentCompute, poolState.sandbox, screen]);

  const authToken = session?.access_token ?? null;

  // Determine the active chat context strictly without falling back to machines[0] in Home.
  const activeProjectId = useMemo(() => {
    if (homeState.view === 'home') return homeState.chat?.projectId ?? null;
    if (homeState.routeError) return null;
    return libraryState.active.projectId;
  }, [homeState.chat?.projectId, homeState.routeError, homeState.view, libraryState.active.projectId]);

  useEffect(() => {
    if (!authToken || !activeProjectId) return;
    void pool.syncMachineSessions(activeProjectId);
    // Only peek workbench passively when in single-computer mode (or when active chat exists);
    // Home pure grid never pokes workbench automatically (S01 / P01).
    if (homeState.view === 'computer') {
      void pool.peekWorkbench(activeProjectId);
    }
  }, [activeProjectId, authToken, homeState.view, pool]);

  const activeMachine = useMemo(
    () => (activeProjectId ? machines.find(m => m.id === activeProjectId) ?? null : null),
    [activeProjectId, machines],
  );
  const focusedScreenMachine = useMemo(
    () => (homeState.focusedProjectId ? machines.find(m => m.id === homeState.focusedProjectId) ?? null : null),
    [homeState.focusedProjectId, machines],
  );
  const orgMembersCache = useTeamOrgMembersCache({ authToken, activeMachine, focusedScreenMachine });
  const visiblePreviewPath = useMemo(
    () => resolveVisiblePreviewPath(activeProjectId, homeState, libraryState.drawer),
    [activeProjectId, homeState, libraryState.drawer],
  );

  const activeComputeStatus = activeProjectId
    ? poolState.compute[activeProjectId]?.status ?? 'cold'
    : 'cold';
  usePresenceHeartbeat({
    authToken,
    activeProjectId,
    activeComputeStatus,
    previewPath: visiblePreviewPath,
    pool,
  });
  useRecoveryLifecycle({ authToken, activeProjectId, pool, pushNotice });

  useEffect(() => {
    if (!libraryState.arrivedMachineId) return;
    const timer = window.setTimeout(() => library.markArrivedMachine(null), 1600);
    return () => window.clearTimeout(timer);
  }, [library, libraryState.arrivedMachineId]);

  const activeCard = useMemo(() => {
    if (homeState.view === 'home') {
      const chatCardId = homeState.chat?.cardId;
      return chatCardId ? libraryState.cards.find(c => c.id === chatCardId) ?? null : null;
    }
    if (homeState.routeError) return null;
    return libraryState.cards.find(c => c.id === libraryState.active.cardId) ?? null;
  }, [homeState.chat?.cardId, homeState.routeError, homeState.view, libraryState.active.cardId, libraryState.cards]);

  const getIdentity = useCallback(
    (projectId: string) => library.resolveIdentity(projectId),
    [library],
  );
  const getSessionStatus = useCallback(
    (localSessionId: string) => {
      const sessionRef = libraryState.cards
        .flatMap(c => c.sessions)
        .find(s => s.id === localSessionId);
      return deriveSessionStatus(poolState.transcripts[localSessionId], sessionRef);
    },
    [libraryState.cards, poolState.transcripts],
  );
  const getMachineSummary = useCallback(
    (projectId: string) => computeMachineSummary(libraryState.cards, projectId, poolState.transcripts),
    [libraryState.cards, poolState.transcripts],
  );
  const getMachineActivities = useCallback(
    (projectId: string, options?: { narrow?: boolean }) =>
      projectMachineActivities(libraryState.cards, projectId, poolState.transcripts, options),
    [libraryState.cards, poolState.transcripts],
  );
  const getSpaceAccess = useCallback(
    (projectId: string) => resolveSpaceAccess(projectId, machines, orgs, orgMembersCache, userId),
    [machines, orgMembersCache, orgs, userId],
  );

  const { userEmail, userName, userAvatarUrl } = extractUserProfile(session);

  const getPresence = useCallback(
    (projectId: string) => {
      const live = poolState.presence[projectId];
      if (live && live.members.length > 0) return live;
      const machine = machines.find(m => m.id === projectId);
      const summary = computeMachineSummary(libraryState.cards, projectId, poolState.transcripts);
      return buildFallbackPresence({
        userId,
        userEmail,
        userName,
        userAvatarUrl,
        orgMembers: machine?.isTeamSpace ? orgMembersCache[machine.orgId] : undefined,
        working: summary.running > 0,
      });
    },
    [
      libraryState.cards,
      machines,
      orgMembersCache,
      poolState.presence,
      poolState.transcripts,
      userAvatarUrl,
      userEmail,
      userId,
      userName,
    ],
  );

  const refreshMachines = useCallback(async () => {
    await refreshProjectList();
  }, [refreshProjectList]);

  const deleteCloudMachine = useCallback(
    async (projectId: string) => {
      const targetOrgId = machines.find(m => m.id === projectId)?.orgId;
      if (!targetOrgId) throw new Error(adeT('sb.loadFailed'));
      await deleteProject(projectId);
      const leaving = home.getSnapshot().view === 'computer' && library.getSnapshot().active.projectId === projectId;
      library.removeMachine(projectId);
      if (leaving) goHome();
      await refreshProjects(targetOrgId, userId);
      await refreshProjectList();
    },
    [goHome, home, library, machines, refreshProjectList, userId],
  );

  const value = useMemo<AdeRuntimeContextValue>(
    () => ({
      library,
      libraryState,
      pool,
      poolState,
      home,
      homeState,
      screen,
      screenState,
      dark,
      userId,
      userEmail,
      userName,
      userAvatarUrl,
      signOut,
      orgs,
      currentOrg,
      switchOrg,
      refreshOrgs,
      machines,
      machineRows,
      machinesLoading: !isAuthReady || !session || orgsLoading || projectsLoading,
      catalogSettled,
      machinesError: orgsError ?? projectsError ?? null,
      refreshMachines,
      activeMachine,
      activeCard,
      getIdentity,
      getMachineSummary,
      getMachineActivities,
      getSessionStatus,
      getPresence,
      getSpaceAccess,
      goHome,
      enterComputer,
      openChatCard,
      openNewChat,
      moveDraft,
      openChatResource,
      retryRouteSession,
      newChatPickerOpen,
      setNewChatPickerOpen,
      newMachineOpen,
      setNewMachineOpen: creation.setOpen,
      creatingMachine,
      createMachine,
      retryMachineCreation: creation.retry,
      dismissMachineError: creation.dismissError,
      notices,
      pushNotice,
      dismissNotice,
      searchRequestTick,
      requestSidebarSearch,
      settingsTab,
      openSettings: (tab = 'account') => setSettingsTab(tab),
      closeSettings: () => setSettingsTab(null),
      deleteCloudMachine,
    }),
    [
      activeCard, activeMachine, catalogSettled, creatingMachine, currentOrg, dark, deleteCloudMachine,
      dismissNotice, enterComputer, getIdentity, getMachineActivities, getMachineSummary, getPresence,
      getSessionStatus, getSpaceAccess, goHome, home, homeState, isAuthReady, library, libraryState,
      machines, machineRows, newChatPickerOpen, newMachineOpen, notices, openChatCard, openChatResource,
      moveDraft, openNewChat, orgs, orgsError, orgsLoading, pool, poolState, projectsError, projectsLoading,
      pushNotice, refreshMachines, refreshOrgs, requestSidebarSearch, retryRouteSession, screen,
      screenState, creation, createMachine, searchRequestTick, session, settingsTab, signOut, switchOrg,
      userAvatarUrl, userEmail, userId, userName,
    ],
  );

  return <AdeRuntimeContext.Provider value={value}>
    <ByoStoreContext.Provider value={catalog}>{children}</ByoStoreContext.Provider>
  </AdeRuntimeContext.Provider>;
}

export function useSlackOrigin(projectId: string, sessionId?: string | null) {
  const runtime = useContext(AdeRuntimeContext);
  return sessionId ? runtime?.poolState.slackOrigins?.[projectId]?.get(sessionId) : undefined;
}

export function useAdeRuntime(): AdeRuntimeContextValue {
  const ctx = useContext(AdeRuntimeContext);
  if (!ctx) throw new Error('useAdeRuntime must be used inside AdeRuntimeProvider');
  return ctx;
}

/**
 * A computer's chat list loads when the sidebar shows it (an unfolded tree
 * group, a section, the chosen computer), not only for the active computer.
 * The read is control-plane only, so it never wakes the computer.
 */
export function useMachineChats(projectId: string, shown: boolean) {
  const { pool, userId } = useAdeRuntime();
  useEffect(() => {
    if (shown && userId) void pool.syncMachineSessions(projectId);
  }, [pool, projectId, shown, userId]);
}
