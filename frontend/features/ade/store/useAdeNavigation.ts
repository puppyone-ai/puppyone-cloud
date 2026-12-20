'use client';

import { useCallback, useEffect, useRef } from 'react';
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

function useRouteSyncEffects(
  args: NavArgs,
  intentRef: React.MutableRefObject<RouteIntent>,
  propsKey: string,
  navigation: ReturnType<typeof useOptionalWorkspaceNavigation>,
) {
  const { isAuthReady, hasSession, catalogSettled, machines, library, libraryState, pool, poolState, home } = args;

  useEffect(() => {
    if (!isAuthReady || !hasSession) return;
    const intent = intentRef.current;
    if (intent.consumed) return;
    if (intent.view === 'home') {
      home.enterHome(libraryState.active.projectId);
      if (typeof window !== 'undefined' && window.location.pathname.replace(/\/+$/, '') === '/ade') {
        navigation?.navigate('/home', { replace: true });
      }
      intent.consumed = true;
      return;
    }
    if (applyComputerRouteIntent(intent, args)) {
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
  const propsKey = `${initialView}|${initialProjectId ?? ''}|${initialSessionId ?? ''}`;
  const lastPropsKeyRef = useRef(propsKey);
  const intentRef = useRef<RouteIntent>({
    key: propsKey,
    view: initialView,
    projectId: initialProjectId ?? null,
    sessionId: initialSessionId ?? null,
    consumed: false,
  });
  if (lastPropsKeyRef.current !== propsKey) {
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
    if (snap.view === 'home' && !snap.routeError) return;
    const screenSnap = screen.getSnapshot();
    const focused = snap.focusedProjectId;
    if (!focused || screenSnap.targetProjectId !== focused) screen.onReturnToGrid();
    else screen.releaseControl();
    home.reconcile(machines, library.getSnapshot().cards, catalogSettled, pool.getSnapshot().sessionsLoaded);
    const nextChat = home.getSnapshot().chat;
    if (nextChat) {
      const card = library.getSnapshot().cards.find(c => c.id === nextChat.cardId && c.projectId === nextChat.projectId);
      if (card) library.selectCard(card.id, nextChat.sessionId ?? undefined);
    }
    home.enterHome(library.getSnapshot().active.projectId);
    navigation?.navigate('/home');
  }, [catalogSettled, home, library, machines, navigation, pool, screen]);

  const enterComputer = useCallback(
    (projectId: string, opts?: { sessionId?: string | null; openSurface?: RightDrawerSurface }) => {
      if (!machines.some(m => m.id === projectId)) return;
      const homeSnap = home.getSnapshot();
      const screenSnap = screen.getSnapshot();
      const handoffLive =
        homeSnap.view === 'home' &&
        homeSnap.focusedProjectId === projectId &&
        screenSnap.targetProjectId === projectId &&
        screenSnap.phase === 'connected' &&
        screenSnap.hasLiveFrame;

      if (!handoffLive && screenSnap.targetProjectId && screenSnap.targetProjectId !== projectId) {
        screen.releaseControl();
      }
      home.enterComputer();
      library.setMachineFolded(projectId, false);
      library.ensureActiveProject(projectId, opts?.sessionId ?? undefined);
      if (opts?.openSurface) library.openDrawerSurface(opts.openSurface);
      else if (handoffLive) library.openDrawerSurface('screen');
      const activeCard = library.getSnapshot().cards.find(c => c.id === library.getSnapshot().active.cardId);
      const focusedSess = activeCard?.sessions.find(s => s.id === activeCard.focusedSessionId);
      navigation?.navigate(buildComputerRoute(projectId, focusedSess?.remoteSessionId ?? opts?.sessionId ?? null));
    },
    [home, library, machines, navigation, screen],
  );

  const openChatCard = useCallback(
    (cardId: string, focusedSessionId?: string) => {
      const card = library.getSnapshot().cards.find(c => c.id === cardId);
      if (!card || !machines.some(m => m.id === card.projectId)) return;
      library.selectCard(card.id, focusedSessionId);
      if (home.getSnapshot().view === 'home') {
        home.openChat({
          projectId: card.projectId,
          cardId: card.id,
          sessionId: focusedSessionId ?? card.focusedSessionId,
        });
        return;
      }
      const sess = card.sessions.find(s => s.id === (focusedSessionId ?? card.focusedSessionId)) ?? card.sessions[0];
      navigation?.navigate(buildComputerRoute(card.projectId, sess?.remoteSessionId ?? null), { replace: true });
    },
    [home, library, machines, navigation],
  );

  const openNewChat = useCallback(
    (explicitProjectId?: string | null, spaceId: string | null = null) => {
      const snap = home.getSnapshot();
      const createFor = (projectId: string) => {
        const card = library.createBlankCard(projectId, spaceId);
        if (snap.view === 'home') {
          home.openChat({ projectId, cardId: card.id, sessionId: card.focusedSessionId });
        } else {
          navigation?.navigate(buildComputerRoute(projectId, null), { replace: true });
        }
      };

      if (explicitProjectId) {
        if (machines.some(m => m.id === explicitProjectId)) createFor(explicitProjectId);
        return;
      }
      if (snap.view === 'home') {
        if (snap.chat && machines.some(m => m.id === snap.chat!.projectId)) return createFor(snap.chat.projectId);
        if (machines.length === 0) return setNewMachineOpen(true);
        if (machines.length === 1) return createFor(machines[0]!.id);
        return setNewChatPickerOpen(true);
      }
      const activeId = library.getSnapshot().active.projectId;
      const targetId = activeId && machines.some(m => m.id === activeId) ? activeId : machines[0]?.id;
      if (!targetId) setNewMachineOpen(true);
      else createFor(targetId);
    },
    [home, library, machines, navigation, setNewChatPickerOpen, setNewMachineOpen],
  );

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

  return { goHome, enterComputer, openChatCard, openNewChat, openChatResource, retryRouteSession };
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
