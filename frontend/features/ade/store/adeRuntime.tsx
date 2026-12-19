'use client';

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
import { buildMachineCatalog, type MachineRow } from './machineCatalog';
import { MachineCreationController, type MachineCreateInput } from './machineCreation';
import { resolveTargetMachineId } from './machineSelection';
import { useAuth } from '@/contexts/SupabaseAuthProvider';
import { useOrganization } from '@/contexts/OrganizationContext';
import { useCloudAppearanceSync } from './appearanceSync';
import { refreshProjects, upsertProjectCache, useProjects } from '@/lib/hooks/useData';
import {
  deleteProject,
  getProjects,
  type ProjectInfo,
} from '@/lib/projectsApi';
import { getMembers, type OrgMember, type OrganizationInfo } from '@/lib/organizationsApi';
import { AdeLibraryStore, isCardListed, type AdeLibraryState } from './libraryStore';
import { AdeMachinePool, type MachinePoolSnapshot } from './machinePool';
import type {
  AdeCard,
  AdeCreatingMachine,
  AdeNotice,
  CloudMachineCatalogItem,
  ComputerIdentity,
  MachinePresence,
  MachineSummary,
  SidebarStatusPriority,
  TranscriptSessionState,
  WorkbenchMemberPresence,
} from '../types';
import { runActive } from '@/features/agent/runtime/types';
import { adeT } from '../i18n';

export interface AdeRuntimeContextValue {
  library: AdeLibraryStore;
  libraryState: AdeLibraryState;
  pool: AdeMachinePool;
  poolState: MachinePoolSnapshot;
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
  machinesError: string | null;
  refreshMachines: () => Promise<void>;
  activeMachine: CloudMachineCatalogItem | null;
  activeCard: AdeCard | null;
  getIdentity: (projectId: string) => ComputerIdentity;
  getMachineSummary: (projectId: string) => MachineSummary;
  getSessionStatus: (localSessionId: string) => SidebarStatusPriority | null;
  getPresence: (projectId: string) => MachinePresence;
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

function statusWeight(status: SidebarStatusPriority | null): number {
  switch (status) {
    case 'waiting':
      return 4;
    case 'running':
      return 3;
    case 'failed':
      return 2;
    case 'unread':
      return 1;
    default:
      return 0;
  }
}

function deriveSessionStatus(tr: TranscriptSessionState | undefined): SidebarStatusPriority | null {
  if (!tr) return null;
  const tail = tr.runs.at(-1);
  if (tail?.state === 'waiting_approval') return 'waiting';
  if (tr.submitting || tr.waking || runActive(tail)) return 'running';
  if (tail?.state === 'failed' || tail?.state === 'conflict' || tail?.state === 'outcome_unknown' || Boolean(tr.error)) return 'failed';
  return null;
}

function computeMachineSummary(
  cards: readonly AdeCard[],
  projectId: string,
  transcripts: Record<string, TranscriptSessionState>,
): MachineSummary {
  const projectCards = cards.filter(c => c.projectId === projectId && isCardListed(c));
  let running = 0;
  let waiting = 0;
  let failed = 0;
  let unread = 0;
  let topMark: SidebarStatusPriority | null = null;

  for (const card of projectCards) {
    let cardMark: SidebarStatusPriority | null = card.unread ? 'unread' : null;
    for (const s of card.sessions) {
      const st = deriveSessionStatus(transcripts[s.id]);
      if (statusWeight(st) > statusWeight(cardMark)) cardMark = st;
    }
    if (cardMark === 'waiting') waiting += 1;
    else if (cardMark === 'running') running += 1;
    else if (cardMark === 'failed') failed += 1;
    else if (cardMark === 'unread') unread += 1;
    if (statusWeight(cardMark) > statusWeight(topMark)) topMark = cardMark;
  }

  return { count: projectCards.length, mark: topMark, running, waiting, failed, unread };
}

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
  orgs: readonly OrganizationInfo[];
  currentOrgId: string | null;
}) {
  const { hasSession, orgs, currentOrgId } = args;
  const {
    projects: currentOrgProjects,
    isLoading: currentLoading,
    error: currentError,
    refresh: refreshCurrentProjects,
  } = useProjects(hasSession ? currentOrgId : null);
  const [extraProjects, setExtraProjects] = useState<ProjectInfo[]>([]);
  const [extraTick, setExtraTick] = useState(0);
  const publishExtra = useRef<((project: ProjectInfo) => void) | null>(null);
  /** The other-organization set whose projects have arrived (or failed). */
  const [extraSettledKey, setExtraSettledKey] = useState<string | null>(null);

  const otherOrgIds = useMemo(
    () => orgs.map(o => o.id).filter(id => id !== currentOrgId),
    [currentOrgId, orgs],
  );
  const otherOrgKey = otherOrgIds.join(',');

  useEffect(() => {
    const ids = otherOrgKey ? otherOrgKey.split(',').filter(Boolean) : [];
    if (!hasSession || ids.length === 0) {
      setExtraProjects([]);
      setExtraSettledKey(otherOrgKey);
      return;
    }
    // A creation can finish after an org switch or during an older list read.
    // Route it to the current org set, and merge it into that read if still pending.
    let cancelled = false;
    let additions: ProjectInfo[] | null = [];
    publishExtra.current = project => {
      if (!project.org_id || !ids.includes(project.org_id)) return;
      additions?.push(project);
      setExtraProjects(prev => [project, ...prev.filter(p => p.id !== project.id)]);
    };
    void Promise.allSettled(ids.map(id => getProjects(id))).then(results => {
      if (cancelled) return;
      const merged: ProjectInfo[] = [];
      for (const r of results) {
        if (r.status === 'fulfilled' && Array.isArray(r.value)) merged.push(...r.value);
      }
      setExtraProjects([...merged, ...(additions ?? [])]);
      additions = null;
      setExtraSettledKey(otherOrgKey);
    });
    return () => {
      cancelled = true;
      publishExtra.current = null;
    };
  }, [extraTick, hasSession, otherOrgKey]);

  const allProjects = useMemo(() => {
    const byId = new Map<string, ProjectInfo>();
    for (const p of currentOrgProjects) byId.set(p.id, p);
    for (const p of extraProjects) {
      if (!byId.has(p.id)) byId.set(p.id, p);
    }
    return [...byId.values()];
  }, [currentOrgProjects, extraProjects]);

  // Publish the server response instead of waiting for two list revalidations.
  // Non-current organizations have their own list outside SWR.
  const publishProject = useCallback((project: ProjectInfo) => {
    void upsertProjectCache(project.org_id, project).catch(() => {});
    publishExtra.current?.(project);
  }, []);

  const refreshAll = useCallback(async () => {
    await refreshCurrentProjects();
    setExtraTick(t => t + 1);
  }, [refreshCurrentProjects]);

  return {
    projects: allProjects,
    publishProject,
    isLoading: currentLoading,
    /** Every organization's computers have arrived, not only the current one's. */
    complete: !currentLoading && (!hasSession || extraSettledKey === otherOrgKey),
    error: currentError,
    refreshAll,
  };
}

function usePresenceHeartbeat(args: {
  authToken: string | null;
  activeProjectId: string | null;
  activeComputeStatus: string;
  previewPath: string | null;
  library: AdeLibraryStore;
  pool: AdeMachinePool;
}) {
  const { authToken, activeProjectId, activeComputeStatus, previewPath, library, pool } = args;
  useEffect(() => {
    if (!authToken || !activeProjectId || activeComputeStatus !== 'live') return;
    void pool.heartbeatPresence(activeProjectId, previewPath, false);
    const interval = window.setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void pool.heartbeatPresence(activeProjectId, library.getSnapshot().drawer.preview?.path ?? null, false);
    }, 15_000);
    return () => {
      window.clearInterval(interval);
      void pool.heartbeatPresence(activeProjectId, null, true);
    };
  }, [activeComputeStatus, activeProjectId, authToken, library, pool, previewPath]);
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

function useScopedAdeStores(scopeKey: string, userId: string | null) {
  const storesRef = useRef<{
    key: string; library: AdeLibraryStore; pool: AdeMachinePool; creation: MachineCreationController;
  } | null>(null);
  if (!storesRef.current || storesRef.current.key !== scopeKey) {
    storesRef.current?.creation.dispose();
    storesRef.current?.pool.dispose();
    const library = new AdeLibraryStore(scopeKey);
    const pool = new AdeMachinePool(library);
    storesRef.current = { key: scopeKey, library, pool, creation: new MachineCreationController(library, pool) };
  }
  storesRef.current.pool.setCurrentUserId(userId);
  // React StrictMode runs cleanup + setup synchronously on first mount. Only a
  // real unmount should permanently dispose the pool and its subscriptions.
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      queueMicrotask(() => {
        if (mounted.current) return;
        storesRef.current?.creation.dispose();
        storesRef.current?.pool.dispose();
      });
    };
  }, []);
  return storesRef.current;
}

export function AdeRuntimeProvider({
  initialProjectId,
  initialSessionId,
  children,
}: {
  initialProjectId?: string | null;
  initialSessionId?: string | null;
  children: ReactNode;
}) {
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
    orgs,
    currentOrgId: currentOrg?.id ?? null,
  });

  // Scope stores by userId only so switching orgs/machines never wipes open streams/splits.
  const scopeKey = userId ?? 'anon';
  const { library, pool, creation } = useScopedAdeStores(scopeKey, userId);
  const catalog = useMemo(() => new ByoStore(project => pool.ensureAgentCompute(project)), [pool]);
  useCloudAppearanceSync(library, projects);

  const libraryState = useSyncExternalStore(library.subscribe, library.getSnapshot, library.getSnapshot);
  const poolState = useSyncExternalStore(pool.subscribe, pool.getSnapshot, pool.getSnapshot);

  const { newMachineOpen, creatingMachine } = useSyncExternalStore(
    creation.subscribe, creation.getSnapshot, creation.getSnapshot,
  );
  const [notices, setNotices] = useState<AdeNotice[]>([]);
  const [searchRequestTick, setSearchRequestTick] = useState(0);
  const [orgMembersCache, setOrgMembersCache] = useState<Record<string, OrgMember[]>>({});
  const [settingsTab, setSettingsTab] = useState<
    'account' | 'appearance' | 'integrations' | 'experimental' | 'about' | null
  >(null);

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

  const createMachine = useCallback((input: MachineCreateInput) => {
    creation.start(input, projects, {
      publishProject,
      notifyReady: name => pushNotice(adeT('nm.ready', { name }), 'success'),
    });
  }, [creation, projects, publishProject, pushNotice]);

  const requestSidebarSearch = useCallback(() => {
    library.setSidebarCollapsed(false);
    setSearchRequestTick(t => t + 1);
  }, [library]);

  const { machines, machineRows } = useMemo(
    () =>
      buildMachineCatalog({
        projects,
        orgs,
        fallbackOrgId: currentOrg?.id ?? '',
        sessionsLoaded: poolState.sessionsLoaded,
        sessionsLoading: poolState.sessionsLoading,
        creation: creatingMachine,
      }),
    [creatingMachine, currentOrg?.id, orgs, poolState.sessionsLoaded, poolState.sessionsLoading, projects],
  );

  const catalogSettled = projectsComplete && !orgsLoading;
  useEffect(() => {
    if (!isAuthReady || !session || machines.length === 0) return;
    const targetId = resolveTargetMachineId(machines, {
      initialProjectId,
      currentActiveId: libraryState.active.projectId,
      restoredProjectId: libraryState.restoredProjectId,
      catalogSettled,
    });
    if (targetId) library.ensureActiveProject(targetId, initialSessionId);
  }, [
    catalogSettled,
    initialProjectId,
    initialSessionId,
    isAuthReady,
    library,
    libraryState.active.projectId,
    libraryState.restoredProjectId,
    machines,
    session,
  ]);

  const activeProjectId = libraryState.active.projectId;
  const authToken = session?.access_token ?? null;
  useEffect(() => {
    if (!authToken || !activeProjectId) return;
    void pool.syncMachineSessions(activeProjectId);
    void pool.peekWorkbench(activeProjectId);
  }, [activeProjectId, authToken, pool]);

  const activeMachine = useMemo(
    () => machines.find(m => m.id === activeProjectId) ?? machines[0] ?? null,
    [activeProjectId, machines],
  );

  // Lazy-load org members once per team space so Presence popover has teammate roster even if /presence 404s.
  useEffect(() => {
    if (!authToken || !activeMachine?.isTeamSpace || !activeMachine.orgId) return;
    if (orgMembersCache[activeMachine.orgId]) return;
    let cancelled = false;
    void getMembers(activeMachine.orgId)
      .then(list => {
        if (!cancelled) {
          setOrgMembersCache(prev => ({ ...prev, [activeMachine.orgId]: list }));
        }
      })
      .catch(() => {
        // Non-fatal; fallback stays self-only.
      });
    return () => {
      cancelled = true;
    };
  }, [activeMachine?.isTeamSpace, activeMachine?.orgId, authToken, orgMembersCache]);

  const activeComputeStatus = activeProjectId
    ? poolState.compute[activeProjectId]?.status ?? 'cold'
    : 'cold';
  usePresenceHeartbeat({
    authToken,
    activeProjectId,
    activeComputeStatus,
    previewPath: libraryState.drawer.preview?.path ?? null,
    library,
    pool,
  });
  useRecoveryLifecycle({ authToken, activeProjectId, pool, pushNotice });

  useEffect(() => {
    if (!libraryState.arrivedMachineId) return;
    const timer = window.setTimeout(() => library.markArrivedMachine(null), 1600);
    return () => window.clearTimeout(timer);
  }, [library, libraryState.arrivedMachineId]);

  const activeCard = useMemo(
    () => libraryState.cards.find(c => c.id === libraryState.active.cardId) ?? null,
    [libraryState.active.cardId, libraryState.cards],
  );
  const getIdentity = useCallback(
    (projectId: string) => library.resolveIdentity(projectId),
    // Re-resolve when looks change (cloud looks arrive in the library too).
    [library, libraryState.identities],
  );
  const getSessionStatus = useCallback(
    (localSessionId: string) => deriveSessionStatus(poolState.transcripts[localSessionId]),
    [poolState.transcripts],
  );
  const getMachineSummary = useCallback(
    (projectId: string) => computeMachineSummary(libraryState.cards, projectId, poolState.transcripts),
    [libraryState.cards, poolState.transcripts],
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
      const targetOrgId = machines.find(m => m.id === projectId)?.orgId ?? currentOrg?.id;
      await deleteProject(projectId);
      library.removeMachine(projectId);
      await refreshProjects(targetOrgId);
      await refreshProjectList();
    },
    [currentOrg?.id, library, machines, refreshProjectList],
  );

  const value = useMemo<AdeRuntimeContextValue>(
    () => ({
      library,
      libraryState,
      pool,
      poolState,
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
      machinesError: orgsError ?? projectsError ?? null,
      refreshMachines,
      activeMachine,
      activeCard,
      getIdentity,
      getMachineSummary,
      getSessionStatus,
      getPresence,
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
      activeCard, activeMachine, creatingMachine, currentOrg, dark, deleteCloudMachine,
      dismissNotice, getIdentity, getMachineSummary, getPresence, getSessionStatus, isAuthReady,
      library, libraryState, machines, machineRows, newMachineOpen, notices, orgs, orgsError, orgsLoading,
      pool, poolState, projectsError, projectsLoading, pushNotice, refreshMachines, refreshOrgs,
      requestSidebarSearch, creation, createMachine, searchRequestTick, session, settingsTab,
      signOut, switchOrg, userAvatarUrl, userEmail, userId, userName,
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
