'use client';

import type { WorkspaceLocation } from '@/features/workspace/navigation/routes';

import { useCallback, useEffect, useRef } from 'react';
import { isFolderType } from '@/lib/nodeTypeConfig';
import { useOptionalWorkspaceNavigation } from '@/features/workspace/navigation';
import type { AdeCard, CloudMachineCatalogItem, RightDrawerSurface } from '../types';
import type { AdeHomeStore, AdeWorkspaceView, HomeDetailSurface, HomePresentationState } from './homeStore';
import type { AdeLibraryStore, AdeLibraryState } from './libraryStore';
import type { AdeMachinePool, MachinePoolSnapshot } from './machinePool';
import type { AdeScreenRuntime } from '../screen/screenRuntime';
import { buildComputerRoute, resolveTargetMachineId } from './machineSelection';

interface RouteIntent {
  key: string;
  view: AdeWorkspaceView;
  projectId: string | null;
  sessionId: string | null;
  consumed: boolean;
}

interface NavArgs {
  initialView: AdeWorkspaceView;
  initialProjectId?: string | null;
  initialLocation?: WorkspaceLocation | null;
  initialSessionId?: string | null;
  isAuthReady: boolean;
  hasSession: boolean;
  catalogSettled: boolean;
  machines: readonly CloudMachineCatalogItem[];
  library: AdeLibraryStore;
  libraryState: AdeLibraryState;
  pool: AdeMachinePool;
  poolState: MachinePoolSnapshot;
  home: AdeHomeStore;
  homeState: HomePresentationState;
  screen: AdeScreenRuntime;
  setNewMachineOpen: (open: boolean) => void;
  setNewChatPickerOpen: (open: boolean) => void;
}

function applyComputerRouteIntent(intent: RouteIntent, args: NavArgs): boolean {
  const { machines, catalogSettled, home, library, libraryState, pool, poolState } = args;
  if (intent.projectId) {
    if (!machines.some(m => m.id === intent.projectId)) {
      if (!catalogSettled) return false;
      home.enterComputer();
      home.setRouteError({ kind: 'project_unavailable', projectId: intent.projectId, sessionId: intent.sessionId });
      return true;
    }
    home.enterComputer();
    if (intent.sessionId) {
      const existingCard = libraryState.cards.find(
        c => c.projectId === intent.projectId && c.sessions.some(s => s.remoteSessionId === intent.sessionId),
      );
      if (existingCard) {
        const match = existingCard.sessions.find(s => s.remoteSessionId === intent.sessionId);
        library.selectCard(existingCard.id, match?.id);
        home.setRouteError(null);
        return true;
      }
      if (!poolState.sessionsLoaded[intent.projectId]) {
        void pool.syncMachineSessions(intent.projectId);
        return false;
      }
      home.setRouteError({ kind: 'session_unavailable', projectId: intent.projectId, sessionId: intent.sessionId });
      return true;
    }
    home.setRouteError(null);
    library.ensureActiveProject(intent.projectId);
    return true;
  }

  if (machines.length === 0) return catalogSettled;
  const resolved = resolveTargetMachineId(machines, {
    currentActiveId: libraryState.active.projectId,
    restoredProjectId: libraryState.restoredProjectId,
    catalogSettled,
  });
  if (!resolved) return false;
  home.enterComputer();
  library.ensureActiveProject(resolved);
  return true;
}

function restoreHomeChat(home: AdeHomeStore, library: AdeLibraryStore) {
  const chat = home.getSnapshot().chat;
  const { active, cards } = library.getSnapshot();
  if (!chat || (active.cardId === chat.cardId && active.focusedSessionId === chat.sessionId)) return;
  const card = cards.find(c => c.id === chat.cardId && c.projectId === chat.projectId);
  if (card) library.selectCard(card.id, chat.sessionId ?? undefined);
}

function canHandoffScreen(home: HomePresentationState, screen: ReturnType<AdeScreenRuntime['getSnapshot']>, id: string) {
  return home.view === 'home' && home.focusedProjectId === id && screen.targetProjectId === id &&
    screen.phase === 'connected' && screen.hasLiveFrame;
}

function hasReadyScreen(pool: AdeMachinePool, id: string) {
  const { compute, sandbox } = pool.getSnapshot();
  const info = sandbox[id];
  const stream = info?.features.find(feature => feature.id === 'screen_stream');
  return compute[id]?.status === 'live' && info?.desktop_entitled === true && stream?.enabled && stream.installed;
}

function openEntryDrawer(library: AdeLibraryStore, pool: AdeMachinePool, machine: CloudMachineCatalogItem, handoff: boolean) {
  const ready = machine.canRun && (handoff || hasReadyScreen(pool, machine.id));
  library.openDrawerSurface(ready ? 'screen' : 'files');
}

function applyFileLocation(args: NavArgs, previous: WorkspaceLocation | null) {
  const { library, initialLocation: location, home } = args;
  if (!location || location.view !== 'files' || home.getSnapshot().routeError) return;
  if (library.getSnapshot().active.projectId !== location.projectId) return;
  if (!location.path.length) {
    const { surface } = library.getSnapshot().drawer;
    if (previous?.projectId === location.projectId && previous.path.length && (surface === 'files' || surface === 'preview')) {
      library.navigateDir('');
    }
    return;
  }
  const { path, typeHint, projectId } = location;
  const fullPath = path.join('/');
  if (isFolderType(typeHint)) {
    library.navigateDir(fullPath);
  } else {
    library.openPreview({ projectId, path: fullPath, name: path[path.length - 1]!, resolveType: !typeHint });
  }
}

function useRouteSyncEffects(
  args: NavArgs,
  intentRef: React.MutableRefObject<RouteIntent>,
  propsKey: string,
  navigation: ReturnType<typeof useOptionalWorkspaceNavigation>,
) {
  const { isAuthReady, hasSession, catalogSettled, machines, library, libraryState, pool, poolState, home } = args;

  const lastLocation = useRef<WorkspaceLocation | null>(null);
  useEffect(() => {
    if (!isAuthReady || !hasSession) return;
    const intent = intentRef.current;
    if (intent.consumed) {
      const id = libraryState.active.projectId;
      if (catalogSettled && id && args.homeState.view === 'computer' && !args.homeState.routeError &&
          !machines.some(machine => machine.id === id)) {
        args.screen.releaseControl();
        library.discardUnavailableResources(id);
        home.setRouteError({ kind: 'project_unavailable', projectId: id, sessionId: null });
      }
      return;
    }
    if (intent.view === 'home') {
      lastLocation.current = null;
      if (home.getSnapshot().view !== 'home') args.screen.releaseControl();
      restoreHomeChat(home, library);
      home.enterHome(library.getSnapshot().active.projectId);
      if (typeof window !== 'undefined' && window.location.pathname.replace(/\/+$/, '') === '/ade') {
        navigation?.navigate('/home', { replace: true });
      }
      intent.consumed = true;
      return;
    }
    if (applyComputerRouteIntent(intent, args)) {
      applyFileLocation(args, lastLocation.current);
      lastLocation.current = args.initialLocation ?? null;
      intent.consumed = true;
    }
  }, [
    args, catalogSettled, hasSession, home, intentRef, isAuthReady, library,
    libraryState.active.projectId, libraryState.cards, libraryState.restoredProjectId,
    machines, navigation, pool, poolState.sessionsLoaded, propsKey,
  ]);

  useEffect(() => {
    if (isAuthReady && hasSession) {
      home.reconcile(machines, libraryState.cards, catalogSettled, poolState.sessionsLoaded);
    }
  }, [catalogSettled, hasSession, home, isAuthReady, libraryState.cards, machines, poolState.sessionsLoaded]);
}

export function useAdeNavigation(args: NavArgs) {
  const {
    initialView,
    initialProjectId,
    initialSessionId,
    catalogSettled,
    machines,
    library,
    pool,
    home,
    screen,
    setNewMachineOpen,
    setNewChatPickerOpen,
  } = args;

  const navigation = useOptionalWorkspaceNavigation();
  const propsKey = JSON.stringify([initialView, initialProjectId, initialSessionId, args.initialLocation?.href]);
  const lastPropsKeyRef = useRef(propsKey);
  const previousHome = useRef(home);
  const intentRef = useRef<RouteIntent>({
    key: propsKey,
    view: initialView,
    projectId: initialProjectId ?? null,
    sessionId: initialSessionId ?? null,
    consumed: false,
  });
  if (lastPropsKeyRef.current !== propsKey || previousHome.current !== home) {
    previousHome.current = home;
    lastPropsKeyRef.current = propsKey;
    intentRef.current = {
      key: propsKey,
      view: initialView,
      projectId: initialProjectId ?? null,
      sessionId: initialSessionId ?? null,
      consumed: false,
    };
  }

  useRouteSyncEffects(args, intentRef, propsKey, navigation);

  const goHome = useCallback(() => {
    const snap = home.getSnapshot();
    if (snap.view === 'home' && !snap.routeError) return true;
    if (navigation?.navigate('/home') === false) return false;
    const screenSnap = screen.getSnapshot();
    const focused = snap.focusedProjectId;
    if (!focused || screenSnap.targetProjectId !== focused) screen.onReturnToGrid();
    else screen.releaseControl();
    home.reconcile(machines, library.getSnapshot().cards, catalogSettled, pool.getSnapshot().sessionsLoaded);
    restoreHomeChat(home, library);
    home.enterHome(library.getSnapshot().active.projectId);
    return true;
  }, [catalogSettled, home, library, machines, navigation, pool, screen]);

  // Creation has already confirmed the new project, even if the list hasn't caught up.
  const enterCreatedComputer = useCallback((projectId: string) => {
    if (navigation?.navigate(buildComputerRoute(projectId)) === false) return false;
    screen.releaseControl();
    home.enterComputer();
    library.openDrawerSurface('files');
    return true;
  }, [home, library, navigation, screen]);

  const enterComputer = useCallback(
    (projectId: string, opts?: { sessionId?: string | null; openSurface?: RightDrawerSurface; settingsSubview?: AdeLibraryState['drawer']['settingsSubview'] }) => {
      const machine = machines.find(m => m.id === projectId);
      if (!machine) return;
      const card = library.entryCard(projectId, opts?.sessionId);
      const remoteId = opts?.sessionId ?? card?.sessions.find(s => s.id === card.focusedSessionId)?.remoteSessionId;
      if (navigation?.navigate(buildComputerRoute(projectId, remoteId)) === false) return;
      const homeSnap = home.getSnapshot();
      const screenSnap = screen.getSnapshot();
      const handoffLive = canHandoffScreen(homeSnap, screenSnap, projectId);

      if (!handoffLive && screenSnap.targetProjectId && screenSnap.targetProjectId !== projectId) {
        screen.releaseControl();
      }
      home.enterComputer();
      library.setMachineFolded(projectId, false);
      library.ensureActiveProject(projectId, opts?.sessionId ?? undefined);
      if (opts?.openSurface) library.openDrawerSurface(opts.openSurface, opts.settingsSubview);
      else if (homeSnap.view === 'home') openEntryDrawer(library, pool, machine, handoffLive);
    },
    [home, library, machines, navigation, pool, screen],
  );

  const openChatCard = useCallback(
    (cardId: string, focusedSessionId?: string) => {
      const card = library.getSnapshot().cards.find(c => c.id === cardId);
      if (!card || !machines.some(m => m.id === card.projectId)) return;
      const focus = focusedSessionId ?? card.focusedSessionId;
      const sess = card.sessions.find(s => s.id === focus);
      if (!sess) return;
      const inHome = home.getSnapshot().view === 'home';
      if (!inHome && navigation?.navigate(buildComputerRoute(card.projectId, sess.remoteSessionId), {
        replace: library.getSnapshot().active.projectId === card.projectId,
      }) === false) return;
      library.selectCard(card.id, focus);
      if (inHome) home.openChat({ projectId: card.projectId, cardId, sessionId: focus });
    },
    [home, library, machines, navigation],
  );

  const openNewChat = useCallback(
    (explicitProjectId?: string | null, spaceId: string | null = null) => {
      const snap = home.getSnapshot();
      const createFor = (projectId: string) => {
        if (snap.view !== 'home' && navigation?.navigate(buildComputerRoute(projectId), {
          replace: library.getSnapshot().active.projectId === projectId,
        }) === false) return;
        const card = library.createBlankCard(projectId, spaceId);
        if (snap.view === 'home') {
          home.openChat({ projectId, cardId: card.id, sessionId: card.focusedSessionId });
        }
        return card;
      };

      if (explicitProjectId) {
        if (machines.some(m => m.id === explicitProjectId)) return createFor(explicitProjectId);
        return;
      }
      if (snap.view === 'home') {
        if (snap.chat && machines.some(m => m.id === snap.chat!.projectId)) return createFor(snap.chat.projectId);
        if (machines.length === 0) { setNewMachineOpen(true); return; }
        if (machines.length === 1) return createFor(machines[0]!.id);
        setNewChatPickerOpen(true);
        return;
      }
      const activeId = library.getSnapshot().active.projectId;
      const targetId = activeId && machines.some(m => m.id === activeId) ? activeId : machines[0]?.id;
      if (!targetId) setNewMachineOpen(true);
      else return createFor(targetId);
    },
    [home, library, machines, navigation, setNewChatPickerOpen, setNewMachineOpen],
  );

  const moveDraft = useCallback((cardId: string, sessionId: string, projectId: string) => {
    const source = library.getSnapshot().cards.find(c => c.id === cardId);
    const session = source?.sessions.find(s => s.id === sessionId);
    if (!session || session.remoteSessionId || !machines.some(m => m.id === projectId && m.canRun)) return false;
    if (session.projectId === projectId) return true;
    const tr = pool.getTranscript(sessionId);
    // Never move an in-flight submission. Leave its receipt with the source
    // and open a separate composer at the destination.
    if (tr.submitting || tr.pending || library.recovery.pending(session)) return !!openNewChat(projectId);
    const inHome = home.getSnapshot().view === 'home';
    if (!inHome && navigation?.navigate(buildComputerRoute(projectId)) === false) return false;
    library.retargetBlankSession(cardId, sessionId, projectId);
    const active = library.getSnapshot().active;
    if (active.projectId !== projectId || !active.cardId || active.focusedSessionId !== sessionId) return false;
    pool.setSessionProvider(sessionId, 'hosted');
    pool.setDraftVisibility(sessionId, 'private');
    if (inHome) home.openChat({ projectId, cardId: active.cardId, sessionId });
    return true;
  }, [home, library, machines, navigation, openNewChat, pool]);

  const openChatResource = useCallback(
    (resource: HomeDetailSurface) => {
      if (home.getSnapshot().view === 'home') {
        screen.onOcclude();
        home.openDetail(resource);
        return;
      }
      if (resource.kind === 'preview') library.openPreview(resource.target);
      else if (resource.kind === 'browser') library.openBrowserUrl(resource.url);
      else library.openDrawerSurface('files');
    },
    [home, library, screen],
  );

  const retryRouteSession = useCallback(() => {
    const err = home.getSnapshot().routeError;
    if (!err || err.kind !== 'session_unavailable' || !err.sessionId) return;
    intentRef.current = {
      key: `retry:${Date.now()}:${err.projectId}:${err.sessionId}`,
      view: 'computer',
      projectId: err.projectId,
      sessionId: err.sessionId,
      consumed: false,
    };
    home.setRouteError(null);
    void pool.syncMachineSessions(err.projectId, true);
  }, [home, pool]);

  return { goHome, enterCreatedComputer, enterComputer, openChatCard, openNewChat, moveDraft, openChatResource, retryRouteSession };
}

export function resolveVisibleReadingCardId(
  homeState: HomePresentationState,
  activeCard: AdeCard | null,
  narrowSinglePane: boolean,
): string | null {
  if (homeState.view === 'home') {
    if (!homeState.chat) return null;
    if (narrowSinglePane && homeState.narrowPane !== 'chat') return null;
    return homeState.chat.cardId;
  }
  return homeState.routeError ? null : activeCard?.id ?? null;
}
