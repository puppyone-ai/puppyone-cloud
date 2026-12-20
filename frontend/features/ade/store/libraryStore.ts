'use client';

import type { AgentSession, SessionVisibility } from '@/features/agent/runtime/types';
import {
  setAdeFilesViewMode,
  type AdeFilesViewMode,
} from '@/lib/workspacePreferences';
import { cloudDeterministicIdentity } from '../computer/cloudAppearance';
import { TabRecovery } from './tabRecovery';
import type {
  ActiveContext,
  AdeCard,
  AdeSessionRef,
  SessionGroup,
  ComputerIdentity,
  PreviewTarget,
  RightDrawerSurface,
  SettingsSubview,
  SplitAxis,
} from '../types';
import {
  MAX_CARD_PANES,
  countLeaves,
  containsSession,
  leafNode,
  listLeafSessionIds,
  movePaneToEdge,
  removePane,
  setRatioAtPath,
  splitPane,
  type DropEdge,
} from './paneTree';
import {
  buildCombineCardsResult,
  buildCombinePaneIntoCardResult,
  buildExtractPaneResult,
} from './libraryPaneOps';
import {
  drawerGoBack,
  drawerGoForward,
  drawerNavigateDir,
  drawerOpenBrowser,
  drawerOpenPreview,
  drawerOpenSurface,
  DrawerLocations,
} from './libraryDrawerOps';

import {
  LIBRARY_STORAGE_KEY,
  deduplicateCardThreads,
  hydrateLibraryState,
  findEntryCard,
  isCardListed,
  makeLibraryId as makeId,
  persistLibraryState,
  type AdeLibraryState,
} from './libraryPersistence';
import {
  appendDismissed,
  clearExplicitFoldIfTrue,
  dismissedKey,
  mergeRemoteSessionsIntoCards,
} from './libraryRemoteSync';

export { isCardListed, type AdeLibraryState } from './libraryPersistence';

export class AdeLibraryStore {
  private listeners = new Set<() => void>();
  private removedSessionListeners = new Set<(sessionIds: string[]) => void>();
  private identityEditListeners = new Set<(projectId: string, identity: ComputerIdentity) => void>();
  // A submitted launcher is no longer a reusable blank, even before the Host assigns an id.
  private readonly submitting = new Set<string>();
  // A visit is independent of server update order and of the Home monitor.
  private readonly locations = new DrawerLocations();
  private readonly lastCard = new Map<string, string>();
  // A cold entry may yield to the first history result until the user acts on it.
  private pendingEntry: string | null = null;
  private readonly drafts = new Set<string>();
  private readonly removedMachines = new Set<string>();
  private readonly removalListeners = new Set<(projectId: string) => void>();
  /** Explicitly tracks the card currently visible and read by the user (null when hidden in Home). */
  private readingCardOverride: string | null | undefined = undefined;

  onMachineRemoved(listener: (projectId: string) => void) {
    this.removalListeners.add(listener);
    return () => { this.removalListeners.delete(listener); };
  }

  machineRemoved(projectId: string) {
    return this.removedMachines.has(projectId);
  }
  private state: AdeLibraryState;
  private storageKey: string;
  readonly recovery: TabRecovery;

  constructor(scopeKey = 'default') {
    this.storageKey = `${LIBRARY_STORAGE_KEY}:${scopeKey}`;
    this.recovery = new TabRecovery(this.storageKey);
    this.state = hydrateLibraryState(this.storageKey, this.lastCard);
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  onSessionsRemoved(listener: (sessionIds: string[]) => void): () => void {
    this.removedSessionListeners.add(listener);
    return () => {
      this.removedSessionListeners.delete(listener);
    };
  }

  private emitRemovedSessions(sessionIds: string[]) {
    if (sessionIds.length === 0) return;
    for (const id of sessionIds) this.drafts.delete(id);
    for (const listener of this.removedSessionListeners) listener(sessionIds);
  }

  getSnapshot = (): AdeLibraryState => this.state;

  setSubmitting(sessionId: string, busy: boolean) {
    if (busy && this.state.active.focusedSessionId === sessionId) this.pendingEntry = null;
    if (busy) this.submitting.add(sessionId);
    else this.submitting.delete(sessionId);
  }

  setDraftPresent(sessionId: string, present: boolean) {
    if (present && this.state.active.focusedSessionId === sessionId) this.pendingEntry = null;
    if (present) this.drafts.add(sessionId);
    else this.drafts.delete(sessionId);
  }

  private reusableBlank(card: AdeCard, projectId?: string) {
    if (card.sessions.length !== 1 || isCardListed(card) || this.submitting.has(card.focusedSessionId)) return false;
    return !this.drafts.has(card.focusedSessionId) || card.projectId === projectId;
  }

  private commit(next: AdeLibraryState, persist = true) {
    const from = this.state.active.projectId;
    const to = next.active.projectId;
    if (this.pendingEntry && (this.pendingEntry !== next.active.cardId || from !== to)) this.pendingEntry = null;
    if (from !== to) next = this.locations.switchProject(this.state, next, Boolean(from && this.machineRemoved(from)));
    this.state = next;
    const { projectId, cardId } = next.active;
    if (projectId && cardId && !this.machineRemoved(projectId)) this.lastCard.set(projectId, cardId);
    if (persist) persistLibraryState(this.storageKey, this.state, this.lastCard);
    for (const listener of this.listeners) listener();
  }

  private bumpActive(patch: Partial<Omit<ActiveContext, 'generation'>>): ActiveContext {
    return {
      ...this.state.active,
      ...patch,
      generation: this.state.active.generation + 1,
    };
  }

  /** Stored look, else the desktop's deterministic one (same on every device). */
  resolveIdentity(projectId: string): ComputerIdentity {
    return this.state.identities[projectId] ?? cloudDeterministicIdentity(projectId);
  }

  /** The person changed the machine's look here; listeners save it to the cloud. */
  setIdentity(projectId: string, identity: ComputerIdentity) {
    this.storeIdentity(projectId, identity);
    for (const listener of this.identityEditListeners) listener(projectId, identity);
  }

  onIdentityEdited(listener: (projectId: string, identity: ComputerIdentity) => void): () => void {
    this.identityEditListeners.add(listener);
    return () => {
      this.identityEditListeners.delete(listener);
    };
  }

  /** Stores a look that came from the cloud (or with a new machine) without echoing it back. */
  storeIdentity(projectId: string, identity: ComputerIdentity) {
    this.commit({
      ...this.state,
      identities: { ...this.state.identities, [projectId]: identity },
    });
  }

  entryCard(projectId: string, preferredSessionId?: string | null) {
    return findEntryCard(this.state, this.lastCard, projectId, preferredSessionId);
  }

  ensureActiveProject(projectId: string | null, preferredSessionId?: string | null) {
    if (!projectId || this.machineRemoved(projectId)) return;
    const card = this.entryCard(projectId, preferredSessionId);
    if (card) {
      const focus = preferredSessionId ? card.sessions.find(s => s.remoteSessionId === preferredSessionId)?.id : undefined;
      if (card.id !== this.state.active.cardId || focus) this.selectCard(card.id, focus);
    } else if (!preferredSessionId) {
      const recovering = this.recovery.launcher(projectId);
      const blank = this.createBlankCard(projectId, null);
      if (!recovering) this.pendingEntry = blank.id;
    }
  }

  setMachineFolded(projectId: string, folded: boolean) {
    const foldedMachines = { ...this.state.foldedMachines, [projectId]: folded };
    this.commit({ ...this.state, foldedMachines });
  }

  isMachineFolded(projectId: string): boolean {
    if (projectId in this.state.foldedMachines) {
      return Boolean(this.state.foldedMachines[projectId]);
    }
    return this.state.active.projectId !== projectId;
  }

  markArrivedMachine(projectId: string | null) {
    this.commit({ ...this.state, arrivedMachineId: projectId }, false);
  }

  /** Merges remote Control Plane sessions into local sidebar cards without overwriting open splits. */
  mergeRemoteSessions(
    projectId: string,
    sessions: readonly AgentSession[],
    currentUserId: string | null = null,
  ) {
    if (this.machineRemoved(projectId)) return;
    const nextCards = mergeRemoteSessionsIntoCards({
      cards: this.state.cards,
      projectId,
      sessions,
      dismissedCloud: this.state.dismissedCloud,
      activeCardId: this.state.active.cardId,
      currentUserId,
    });
    const awaiting = this.pendingEntry && this.state.active.projectId === projectId;
    if (awaiting) this.pendingEntry = null;
    if (!nextCards) return;
    const retained = new Set(nextCards.map(c => c.id));
    const removed = this.state.cards.filter(c => !retained.has(c.id));
    this.commit({ ...this.state, cards: nextCards });
    this.emitRemovedSessions(removed.flatMap(c => c.sessions.map(s => s.id)));
    if (awaiting) {
      const first = nextCards.find(card => card.projectId === projectId && isCardListed(card));
      if (first) this.selectCard(first.id);
    }
  }

  /**
   * Matches Rust `Sessions::new_session_on` (`sessions/mod.rs:1088-1142`):
   * - Reuse the untouched launcher globally; typed text and attachments stay with their computer.
   * - Only the explicit Place picker can move a populated draft to a different computer.
   * - Never lists an unsent draft in the Left Sidebar until the first message is sent.
   */
  createBlankCard(projectId: string, spaceId: string | null = null, fresh = false): AdeCard {
    this.pendingEntry = null;
    const saved = fresh ? null : this.recovery.launcher(projectId);
    const restored = saved && !this.state.cards.some(c => c.sessions.some(s => s.id === saved)) ? saved : null;
    const existingUnsent = this.state.cards.find(c => c.projectId === projectId && this.reusableBlank(c, projectId))
      ?? (!restored && this.state.cards.find(c => this.reusableBlank(c)));
    if (!fresh && existingUnsent) {
      const firstSession = existingUnsent.sessions[0];
      const sessionId = firstSession?.id ?? makeId('sess');
      const rehomed: AdeCard = {
        ...existingUnsent,
        projectId,
        spaceId,
        sessions: existingUnsent.sessions.map(s =>
          s.id === sessionId ? { ...s, projectId, agentId: null } : s,
        ),
      };
      this.commit(
        {
          ...this.state,
          cards: this.state.cards.map(c => (c.id === existingUnsent.id ? rehomed : c)),
          foldedMachines: clearExplicitFoldIfTrue(this.state.foldedMachines, projectId),
          active: this.bumpActive({ projectId, cardId: rehomed.id, focusedSessionId: sessionId }),
        },
        false,
      );
      return rehomed;
    }

    const now = Date.now();
    const sessionId = restored ?? makeId('sess');
    if (restored) this.drafts.add(restored);
    const session: AdeSessionRef = {
      id: sessionId,
      projectId,
      remoteSessionId: null,
      agentId: null,
      title: null,
      visibility: 'private',
      ownerUserId: null,
      ownerName: null,
      createdAt: now,
      updatedAt: now,
    };
    const card: AdeCard = {
      id: makeId('card'),
      projectId,
      spaceId,
      title: null,
      sessions: [session],
      layout: leafNode(sessionId),
      focusedSessionId: sessionId,
      unread: false,
      updatedAt: now,
    };
    this.commit(
      {
        ...this.state,
        cards: [card, ...this.state.cards],
        foldedMachines: clearExplicitFoldIfTrue(this.state.foldedMachines, projectId),
        active: this.bumpActive({ projectId, cardId: card.id, focusedSessionId: sessionId }),
      },
      false,
    );
    return card;
  }

  selectCard(cardId: string, focusedSessionId?: string) {
    const card = this.state.cards.find(c => c.id === cardId);
    if (!card) return;
    if (focusedSessionId && !containsSession(card.layout, focusedSessionId)) return;
    this.pendingEntry = null;
    const nextFocused = focusedSessionId ?? card.focusedSessionId ?? card.sessions[0]?.id ?? null;
    const discarded = this.state.cards.filter(c => c.id !== cardId && this.reusableBlank(c));
    // Matches Rust `show_card` + `close_untouched`: leaving a blank draft discards untouched unsent drafts.
    const nextCards = this.state.cards
      .filter(c => c.id === cardId || !this.reusableBlank(c))
      .map(c =>
        c.id === cardId
          ? { ...c, unread: false, focusedSessionId: nextFocused ?? c.focusedSessionId }
          : c,
      );
    this.commit({
      ...this.state,
      cards: nextCards,
      foldedMachines: clearExplicitFoldIfTrue(this.state.foldedMachines, card.projectId),
      active: this.bumpActive({
        projectId: card.projectId,
        cardId: card.id,
        focusedSessionId: nextFocused,
      }),
    });
    this.emitRemovedSessions(discarded.map(c => c.focusedSessionId));
  }

  /** Switches a blank session's target Cloud Machine (from Place picker). */
  retargetBlankSession(cardId: string, sessionId: string, nextProjectId: string) {
    const card = this.state.cards.find(c => c.id === cardId);
    const session = card?.sessions.find(s => s.id === sessionId);
    if (!card || !session || session.remoteSessionId || session.projectId === nextProjectId) return;
    if (this.submitting.has(sessionId) || this.recovery.pending(session)) {
      this.createBlankCard(nextProjectId);
      return;
    }
    // Place applies only to the chosen launcher. A card cannot span two computers.
    const detached = card.sessions.length > 1 ? buildExtractPaneResult({
      cards: this.state.cards, spaces: this.state.spaces, sourceCardId: cardId, sessionId, spaceId: null,
    }) : null;
    if (card.sessions.length > 1 && !detached) return;
    const targetId = detached?.cardId ?? cardId;
    const draft = this.recovery.draft(sessionId);
    if (draft) this.recovery.setDraft(sessionId, draft, { ...session, projectId: nextProjectId });
    const nextCards = (detached?.cards ?? this.state.cards).map(c => c.id !== targetId ? c : {
      ...c, projectId: nextProjectId, spaceId: null, sessions: [{ ...session, projectId: nextProjectId, agentId: null }],
    });
    this.commit({
      ...this.state,
      cards: nextCards,
      foldedMachines: clearExplicitFoldIfTrue(this.state.foldedMachines, nextProjectId),
      active: this.bumpActive({ projectId: nextProjectId, cardId: targetId, focusedSessionId: sessionId }),
    });
  }

  bindRemoteSession(
    cardId: string,
    sessionId: string,
    patch: {
      remoteSessionId: string;
      agentId: string;
      providerId?: string | null;
      title: string;
      visibility?: SessionVisibility;
      ownerUserId?: string | null;
      ownerName?: string | null;
    },
  ) {
    const now = Date.now();
    const target = this.state.cards.find(c => c.id === cardId);
    if (!target || !containsSession(target.layout, sessionId)) return;
    const wasListed = isCardListed(target);
    const updatedTarget: AdeCard = {
      ...target,
      updatedAt: now,
      sessions: target.sessions.map(s =>
        s.id === sessionId
          ? {
              ...s,
              remoteSessionId: patch.remoteSessionId,
              agentId: patch.agentId,
              providerId: patch.providerId ?? s.providerId,
              title: s.title || patch.title,
              visibility: patch.visibility ?? s.visibility,
              ownerUserId: patch.ownerUserId ?? s.ownerUserId,
              ownerName: patch.ownerName ?? s.ownerName,
              updatedAt: now,
            }
          : s,
      ),
    };
    const nextCards = wasListed
      ? this.state.cards.map(card => (card.id === cardId ? updatedTarget : card))
      : [updatedTarget, ...this.state.cards.filter(card => card.id !== cardId)];
    // A background list can discover the conversation before the POST returns.
    const duplicates = nextCards.filter(c => c.id !== cardId && c.projectId === target.projectId)
      .flatMap(c => c.sessions).filter(s => s.remoteSessionId === patch.remoteSessionId);
    if (!duplicates.length) {
      this.commit({ ...this.state, cards: nextCards });
      return;
    }
    const unique = deduplicateCardThreads([updatedTarget, ...nextCards.filter(c => c.id !== cardId)]);
    const byId = new Map(unique.map(c => [c.id, c]));
    const active = duplicates.some(s => s.id === this.state.active.focusedSessionId)
      ? this.bumpActive({ cardId, focusedSessionId: sessionId }) : this.state.active;
    this.commit({ ...this.state, active, cards: nextCards.flatMap(c => byId.get(c.id) ?? []) });
    this.emitRemovedSessions(duplicates.map(s => s.id));
  }

  updateSessionMeta(
    sessionLocalId: string,
    patch: Partial<Pick<AdeSessionRef, 'title' | 'visibility' | 'ownerUserId' | 'ownerName'>>,
  ) {
    this.commit({
      ...this.state,
      cards: this.state.cards.map(card => {
        if (!card.sessions.some(s => s.id === sessionLocalId)) return card;
        return {
          ...card,
          updatedAt: Date.now(),
          sessions: card.sessions.map(s =>
            s.id === sessionLocalId ? { ...s, ...patch, updatedAt: Date.now() } : s,
          ),
        };
      }),
    });
  }

  setReadingCard(cardId: string | null) {
    this.readingCardOverride = cardId;
    if (!cardId || !this.state.cards.some(c => c.id === cardId && c.unread)) return;
    this.commit({ ...this.state, cards: this.state.cards.map(c => (c.id === cardId ? { ...c, unread: false } : c)) });
  }

  markCardUnread(cardId: string) {
    const reading = this.readingCardOverride !== undefined ? this.readingCardOverride : this.state.active.cardId;
    if (reading === cardId) return;
    this.commit({ ...this.state, cards: this.state.cards.map(c => (c.id === cardId ? { ...c, unread: true } : c)) });
  }

  renameCard(cardId: string, title: string) {
    const cleaned = title.trim();
    this.commit({
      ...this.state,
      cards: this.state.cards.map(c =>
        c.id === cardId ? { ...c, title: cleaned || null } : c,
      ),
    });
  }

  deleteCard(cardId: string) {
    const target = this.state.cards.find(c => c.id === cardId);
    if (!target) return;
    const removedSessionIds = target.sessions.map(s => s.id);
    const tombstones = target.sessions
      .filter(s => s.remoteSessionId)
      .map(s => dismissedKey(target.projectId, s.remoteSessionId!));
    const remaining = this.state.cards.filter(c => c.id !== cardId);
    const wasActive = this.state.active.cardId === cardId;
    const nextDismissed = appendDismissed(this.state.dismissedCloud, tombstones);
    this.commit({
      ...this.state,
      cards: remaining,
      dismissedCloud: nextDismissed,
      active: wasActive
        ? this.bumpActive({
            projectId: target.projectId,
            cardId: null,
            focusedSessionId: null,
          })
        : this.state.active,
    });
    this.emitRemovedSessions(removedSessionIds);
    if (wasActive) {
      this.createBlankCard(target.projectId, null);
    }
  }

  discardUnavailableResources(projectId: string) {
    this.locations.forget(projectId);
    this.commit({ ...this.state, drawer: this.locations.restore(null, this.state.drawer) }, false);
  }

  removeMachine(projectId: string) {
    this.removedMachines.add(projectId);
    this.lastCard.delete(projectId);
    this.locations.forget(projectId);
    for (const listener of this.removalListeners) listener(projectId);
    const removedSessionIds = this.state.cards
      .filter(c => c.projectId === projectId)
      .flatMap(c => c.sessions.map(s => s.id));
    const remaining = this.state.cards.filter(c => c.projectId !== projectId);
    const nextSpaces = this.state.spaces.filter(s => s.projectId !== projectId);
    const nextIdentities = { ...this.state.identities };
    delete nextIdentities[projectId];
    const nextFolded = { ...this.state.foldedMachines };
    delete nextFolded[projectId];
    const wasActive = this.state.active.projectId === projectId;
    const fallback = remaining.find(isCardListed) ?? remaining[0] ?? null;
    this.commit({
      ...this.state,
      cards: remaining,
      spaces: nextSpaces,
      identities: nextIdentities,
      foldedMachines: nextFolded,
      active: wasActive
        ? this.bumpActive({
            projectId: fallback?.projectId ?? null,
            cardId: fallback?.id ?? null,
            focusedSessionId: fallback?.focusedSessionId ?? null,
          })
        : this.state.active,
    });
    this.emitRemovedSessions(removedSessionIds);
  }

  // Session groups belong to a single computer. Keep legacy storage keys.

  createSessionGroup(projectId: string, name = 'New group', withCardId?: string): SessionGroup {
    const space: SessionGroup = { id: makeId('space'), projectId, name, folded: false };
    const nextCards = withCardId
      ? this.state.cards.map(c =>
          c.id === withCardId && c.projectId === projectId ? { ...c, spaceId: space.id } : c,
        )
      : this.state.cards;
    this.commit({
      ...this.state,
      spaces: [space, ...this.state.spaces],
      cards: nextCards,
      foldedMachines: clearExplicitFoldIfTrue(this.state.foldedMachines, projectId),
    });
    return space;
  }

  renameSessionGroup(spaceId: string, name: string) {
    const cleaned = name.trim();
    if (!cleaned) return;
    this.commit({
      ...this.state,
      spaces: this.state.spaces.map(s => (s.id === spaceId ? { ...s, name: cleaned } : s)),
    });
  }

  toggleSessionGroupFold(spaceId: string) {
    this.commit({
      ...this.state,
      spaces: this.state.spaces.map(s => (s.id === spaceId ? { ...s, folded: !s.folded } : s)),
    });
  }

  /** Matches Rust `remove_space`: deletes the space AND all cards inside it, recording tombstones. */
  deleteSessionGroup(spaceId: string) {
    const space = this.state.spaces.find(s => s.id === spaceId);
    if (!space) return;
    const removedCards = this.state.cards.filter(c => c.spaceId === spaceId);
    const removedSessionIds = removedCards.flatMap(c => c.sessions.map(s => s.id));
    const tombstones = removedCards.flatMap(card =>
      card.sessions
        .filter(s => s.remoteSessionId)
        .map(s => dismissedKey(card.projectId, s.remoteSessionId!)),
    );
    const wasActiveRemoved = removedCards.some(c => c.id === this.state.active.cardId);
    const remaining = this.state.cards.filter(c => c.spaceId !== spaceId);
    this.commit({
      ...this.state,
      spaces: this.state.spaces.filter(s => s.id !== spaceId),
      cards: remaining,
      dismissedCloud: appendDismissed(this.state.dismissedCloud, tombstones),
      active: wasActiveRemoved
        ? this.bumpActive({ projectId: space.projectId, cardId: null, focusedSessionId: null })
        : this.state.active,
    });
    this.emitRemovedSessions(removedSessionIds);
    if (wasActiveRemoved) {
      this.createBlankCard(space.projectId, null);
    }
  }

  moveCardToSpace(
    cardId: string,
    spaceId: string | null,
    targetCardId?: string | null,
    placeAfter = false,
  ) {
    const moving = this.state.cards.find(c => c.id === cardId);
    if (!moving) return;
    if (spaceId) {
      const targetSpace = this.state.spaces.find(s => s.id === spaceId);
      if (!targetSpace || targetSpace.projectId !== moving.projectId) return;
    }
    if (targetCardId) {
      const targetCard = this.state.cards.find(c => c.id === targetCardId);
      if (!targetCard || targetCard.projectId !== moving.projectId) return;
    }
    const updated: AdeCard = { ...moving, spaceId };
    const without = this.state.cards.filter(c => c.id !== cardId);
    if (targetCardId) {
      const idx = without.findIndex(c => c.id === targetCardId);
      if (idx >= 0) {
        const insertAt = placeAfter ? idx + 1 : idx;
        without.splice(insertAt, 0, updated);
        this.commit({ ...this.state, cards: without });
        return;
      }
    }
    this.commit({ ...this.state, cards: [updated, ...without] });
  }

  // --- Multi-Session Split Pane Operations (up to 6 panes) ---

  splitSession(cardId: string, targetSessionId: string, axis: SplitAxis): AdeSessionRef | null {
    const card = this.state.cards.find(c => c.id === cardId);
    if (!card || !containsSession(card.layout, targetSessionId) || countLeaves(card.layout) >= MAX_CARD_PANES) return null;
    const now = Date.now();
    const newSession: AdeSessionRef = {
      id: makeId('sess'),
      projectId: card.projectId,
      remoteSessionId: null,
      agentId: null,
      title: null,
      visibility: 'private',
      ownerUserId: null,
      ownerName: null,
      createdAt: now,
      updatedAt: now,
    };
    const nextLayout = splitPane(card.layout, targetSessionId, newSession.id, axis, false);
    this.commit({
      ...this.state,
      cards: this.state.cards.map(c =>
        c.id === cardId
          ? {
              ...c,
              sessions: [...c.sessions, newSession],
              layout: nextLayout,
              focusedSessionId: newSession.id,
            }
          : c,
      ),
      active: this.bumpActive({ projectId: card.projectId, cardId, focusedSessionId: newSession.id }),
    });
    return newSession;
  }

  /**
   * Matches Rust `sessions/mod.rs:1235-1262`:
   * Closing a pane NEVER deletes a started conversation from the sidebar!
   * - Standalone started card -> stays in sidebar, opens fresh blank launcher.
   * - Multi-pane started session -> extracts into its own standalone card in sidebar.
   * - Unsent blank session -> silently discarded.
   */
  closeSessionPane(cardId: string, sessionId: string) {
    if (this.submitting.has(sessionId)) return;
    const card = this.state.cards.find(c => c.id === cardId);
    if (!card || !containsSession(card.layout, sessionId)) return;
    if (card.sessions.length <= 1) {
      if (isCardListed(card)) {
        this.createBlankCard(card.projectId, null);
      }
      return;
    }
    const closingSession = card.sessions.find(s => s.id === sessionId);
    const nextLayout = removePane(card.layout, sessionId);
    if (!nextLayout) {
      if (isCardListed(card)) {
        this.createBlankCard(card.projectId, null);
      }
      return;
    }
    const remainingSessions = card.sessions.filter(s => s.id !== sessionId);
    const nextFocused =
      card.focusedSessionId === sessionId
        ? listLeafSessionIds(nextLayout)[0] ?? remainingSessions[0]?.id ?? ''
        : card.focusedSessionId;
    const updatedCards = this.state.cards.map(c =>
      c.id === cardId
        ? { ...c, sessions: remainingSessions, layout: nextLayout, focusedSessionId: nextFocused }
        : c,
    );
    if (closingSession?.remoteSessionId) {
      const standalone: AdeCard = {
        id: makeId('card'),
        projectId: card.projectId,
        spaceId: card.spaceId,
        title: closingSession.title,
        sessions: [closingSession],
        layout: leafNode(closingSession.id),
        focusedSessionId: closingSession.id,
        unread: false,
        updatedAt: closingSession.updatedAt,
      };
      const sourceIdx = updatedCards.findIndex(c => c.id === cardId);
      if (sourceIdx >= 0) updatedCards.splice(sourceIdx + 1, 0, standalone);
      else updatedCards.push(standalone);
    } else if (closingSession) {
      this.emitRemovedSessions([closingSession.id]);
    }
    this.commit({
      ...this.state,
      cards: updatedCards,
      active:
        this.state.active.cardId === cardId
          ? this.bumpActive({ focusedSessionId: nextFocused })
          : this.state.active,
    });
  }

  focusSessionPane(cardId: string, sessionId: string) {
    const card = this.state.cards.find(c => c.id === cardId);
    if (!card || card.focusedSessionId === sessionId || !containsSession(card.layout, sessionId)) return;
    this.commit({
      ...this.state,
      cards: this.state.cards.map(c =>
        c.id === cardId ? { ...c, focusedSessionId: sessionId } : c,
      ),
      active:
        this.state.active.cardId === cardId
          ? this.bumpActive({ focusedSessionId: sessionId })
          : this.state.active,
    });
  }

  setSplitRatio(cardId: string, path: readonly number[], ratio: number) {
    this.commit({
      ...this.state,
      cards: this.state.cards.map(c =>
        c.id === cardId ? { ...c, layout: setRatioAtPath(c.layout, path, ratio) } : c,
      ),
    });
  }

  movePane(cardId: string, sourceSessionId: string, targetSessionId: string, edge: DropEdge) {
    this.commit({
      ...this.state,
      cards: this.state.cards.map(c =>
        c.id === cardId
          ? { ...c, layout: movePaneToEdge(c.layout, sourceSessionId, targetSessionId, edge) }
          : c,
      ),
    });
  }

  combineCards(
    targetCardId: string,
    sourceCardId: string,
    axisOrTargetSession: SplitAxis | string | null = 'horizontal',
    edge?: DropEdge,
  ): boolean {
    const isAxis = axisOrTargetSession === 'horizontal' || axisOrTargetSession === 'vertical';
    const result = buildCombineCardsResult({
      cards: this.state.cards,
      targetCardId,
      sourceCardId,
      targetSessionId: isAxis ? null : axisOrTargetSession,
      edge,
      axis: isAxis ? axisOrTargetSession : undefined,
    });
    if (!result) return false;
    this.commit({
      ...this.state,
      cards: result.cards,
      active: this.bumpActive({
        projectId: result.projectId,
        cardId: result.cardId,
        focusedSessionId: result.focusedSessionId,
      }),
    });
    return true;
  }

  combinePaneIntoCard(sourceCardId: string, sessionId: string, targetCardId: string): boolean {
    const result = buildCombinePaneIntoCardResult({
      cards: this.state.cards,
      sourceCardId,
      sessionId,
      targetCardId,
    });
    if (!result) return false;
    this.commit({
      ...this.state,
      cards: result.cards,
      active: this.bumpActive({
        projectId: result.projectId,
        cardId: result.cardId,
        focusedSessionId: result.focusedSessionId,
      }),
    });
    return true;
  }

  extractPaneToCard(
    sourceCardId: string,
    sessionId: string,
    spaceId: string | null = null,
    targetCardId?: string | null,
    placeAfter = false,
  ): boolean {
    const result = buildExtractPaneResult({
      cards: this.state.cards,
      spaces: this.state.spaces,
      sourceCardId,
      sessionId,
      spaceId,
      targetCardId,
      placeAfter,
    });
    if (!result) return false;
    this.commit({
      ...this.state,
      cards: result.cards,
      active: this.bumpActive({
        projectId: result.projectId,
        cardId: result.cardId,
        focusedSessionId: result.focusedSessionId,
      }),
    });
    return true;
  }

  // --- Chrome & Right Context Drawer ---

  folderScroll = this.locations.scroll.bind(this.locations);

  setSidebarWidth(width: number) {
    this.commit({ ...this.state, sidebarWidth: Math.min(520, Math.max(220, Math.round(width))) });
  }

  setSidebarCollapsed(collapsed: boolean) {
    this.commit({ ...this.state, sidebarCollapsed: collapsed });
  }

  setDrawerOpen(open: boolean) {
    this.commit({ ...this.state, drawer: { ...this.state.drawer, open } });
  }

  setDrawerWidth(width: number) {
    const drawer = { ...this.state.drawer, width: Math.max(320, Math.round(width)) };
    this.commit({ ...this.state, drawer });
  }

  openDrawerSurface(surface: RightDrawerSurface, settingsSubview: SettingsSubview = 'overview') {
    const drawer = drawerOpenSurface(this.state.drawer, surface, settingsSubview);
    this.commit({ ...this.state, drawer });
  }

  setSettingsSubview(subview: SettingsSubview) {
    this.commit({ ...this.state, drawer: { ...this.state.drawer, open: true, surface: 'settings', settingsSubview: subview } });
  }

  setFilesView(view: AdeFilesViewMode) {
    setAdeFilesViewMode(view);
    this.commit({ ...this.state, drawer: { ...this.state.drawer, filesView: view } });
  }

  navigateDir(dirPath: string) { const d = drawerNavigateDir(this.state.drawer, dirPath); if (d) this.commit({ ...this.state, drawer: d }, false); }
  goBackDir() { const d = drawerGoBack(this.state.drawer); if (d) this.commit({ ...this.state, drawer: d }, false); }
  goForwardDir() { const d = drawerGoForward(this.state.drawer); if (d) this.commit({ ...this.state, drawer: d }, false); }

  openPreview(target: PreviewTarget) {
    if (this.machineRemoved(target.projectId) || (this.state.active.projectId && this.state.active.projectId !== target.projectId)) return;
    this.commit({ ...this.state, drawer: drawerOpenPreview(this.state.drawer, target) }, false);
  }

  openBrowserUrl(url: string) {
    const drawer = drawerOpenBrowser(this.state.drawer, url);
    if (drawer) this.commit({ ...this.state, drawer }, false);
  }
}
