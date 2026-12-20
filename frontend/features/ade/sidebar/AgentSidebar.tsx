'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LayoutGrid, Plus, Search, SquarePen, X } from 'lucide-react';
import { updateWorkspacePreferences, useWorkspacePreferences } from '@/lib/workspacePreferences';
import { isCardListed } from '../store/libraryStore';
import { useAdeRuntime } from '../store/adeRuntime';
import { ComputerCustomizePopover } from '../computer/ComputerCustomizePopover';
import { AdeSidebarSkeleton } from '../loading/AdeLoadingMark';
import {
  CreatingMachineRow,
  SidebarMachineGroup,
  SidebarMachineHeading,
} from './SidebarMachineGroup';
import {
  SidebarComputerGridLayout,
  SidebarComputerRailLayout,
  SidebarSectionsLayout,
} from './SidebarLayouts';
import {
  SidebarAccountFooter,
  SidebarContextMenu,
  SidebarDeleteMachineModal,
  SidebarShareConfirmModal,
  type ShareConfirmTarget,
} from './SidebarMenus';
import {
  cardMatchesQuery,
  parsePaneDragPayload,
  toggleMenu,
  type CardDropPosition,
  type ContextMenuState,
} from './sidebarHelpers';
import type { AdeCard, CloudMachineCatalogItem } from '../types';
import { AddToChatDialog, type AddToChatTarget } from '../chatApps/AddToChatDialog';
import { useAdeI18n } from '../i18n';
import { isComposingKey } from '../keys';
import { SidebarTopBar, newChatShortcut, useNewChat } from './SidebarChrome';

function SpaceFilter() {
  const { t } = useAdeI18n();
  const { homeState, orgs, currentOrg, switchOrg } = useAdeRuntime();
  const { adeAllSpaces } = useWorkspacePreferences();
  if (homeState.view !== 'home' || orgs.length < 2 || !currentOrg) return null;
  return (
    <select
      aria-label={t('sb.spaceFilter')}
      className="ade-space-filter"
      value={adeAllSpaces ? '' : currentOrg.id}
      onChange={event => {
        const id = event.target.value;
        if (id && id !== currentOrg.id) switchOrg(id);
        updateWorkspacePreferences({ adeAllSpaces: !id });
      }}
    >
      {orgs.map(org => <option key={org.id} value={org.id}>{org.name}</option>)}
      <option value="">{t('sb.allSpaces')}</option>
    </select>
  );
}

function HistoryStatus() {
  const { t } = useAdeI18n();
  const { homeState, machines, poolState, pool } = useAdeRuntime();
  if (homeState.view !== 'home') return null;
  const failed = machines.filter(m => poolState.sessionsError?.[m.id]);
  if (failed.length) {
    return (
      <button type="button" className="ade-menu-item" onClick={() => {
        for (const machine of failed) void pool.syncMachineSessions(machine.id, true);
      }}>
        {t('sb.retryChats', { count: failed.length })}
      </button>
    );
  }
  if (!machines.some(m => !m.sessionsLoaded)) return null;
  return <div role="status" className="ade-history-status">{t('sb.loadingChats')}</div>;
}

function computePinnedMachineHeader(
  el: HTMLDivElement,
): { machineId: string; pushY: number } | null {
  const scrollTop = el.scrollTop;
  if (scrollTop < 10) return null;
  const blocks = el.querySelectorAll<HTMLElement>('[data-ade-machine-block]');
  let nextPinned: { machineId: string; pushY: number } | null = null;
  for (const block of blocks) {
    const id = block.dataset.adeMachineBlock;
    if (!id) continue;
    const headerTop = block.offsetTop;
    const blockBottom = headerTop + block.offsetHeight;
    if (headerTop < scrollTop && blockBottom > scrollTop && block.offsetHeight > 44) {
      const remaining = blockBottom - scrollTop;
      const pushY = remaining < 32 ? remaining - 32 : 0;
      nextPinned = { machineId: id, pushY };
    }
  }
  return nextPinned;
}

function SidebarSearchRow({
  open,
  query,
  inputRef,
  firstMatchCardId,
  onQueryChange,
  onSelectFirst,
  onClose,
}: {
  open: boolean;
  query: string;
  inputRef: React.RefObject<HTMLInputElement>;
  firstMatchCardId: string | null;
  onQueryChange: (next: string) => void;
  onSelectFirst: (cardId: string) => void;
  onClose: () => void;
}) {
  const { t } = useAdeI18n();
  if (!open) return null;
  return (
    <div className="ade-sidebar-search">
      <Search size={14} strokeWidth={1.8} style={{ color: 'var(--po-text-subtle)', flexShrink: 0 }} />
      <input
        ref={inputRef}
        type="text"
        value={query}
        placeholder={t('search')}
        className="ade-sidebar-search-input"
        onChange={e => onQueryChange(e.target.value)}
        onKeyDown={e => {
          if (isComposingKey(e)) return;
          if (e.key === 'Escape') {
            onClose();
          } else if (e.key === 'Enter' && firstMatchCardId) {
            onSelectFirst(firstMatchCardId);
            onClose();
          }
        }}
      />
      {query ? (
        <button
          type="button"
          className="ade-search-clear"
          aria-label={t('sb.clearSearch')}
          onClick={() => onQueryChange('')}
        >
          <X size={12} />
        </button>
      ) : (
        <span className="ade-kbd-hint">⌘K</span>
      )}
    </div>
  );
}

function SidebarEmptyNotices({
  machinesCount,
  machinesLoading,
  machinesError,
  normalizedQuery,
  hasAnySearchMatch,
  onRetry,
  onNewMachine,
}: {
  machinesCount: number;
  machinesLoading: boolean;
  machinesError: string | null;
  normalizedQuery: string;
  hasAnySearchMatch: boolean;
  onRetry: () => void;
  onNewMachine: () => void;
}) {
  const { t } = useAdeI18n();
  if (machinesLoading && machinesCount === 0) {
    return <AdeSidebarSkeleton />;
  }
  if (!machinesLoading && machinesError && machinesCount === 0) {
    return (
      <div className="ade-sidebar-empty">
        <span>{t('sb.loadFailed')}</span>
        <button type="button" className="ade-inline-link" onClick={onRetry}>
          {t('retry')}
        </button>
      </div>
    );
  }
  if (!machinesLoading && !machinesError && machinesCount === 0) {
    return (
      <div className="ade-sidebar-empty">
        <span>{t('sb.noMachines')}</span>
        <button type="button" className="ade-inline-link" onClick={onNewMachine}>
          {t('sb.newMachinePlus')}
        </button>
      </div>
    );
  }
  if (normalizedQuery && !hasAnySearchMatch) {
    return <div className="ade-sidebar-empty">{t('sb.noMatches')}</div>;
  }
  return null;
}

function SidebarOverlays({
  menu,
  customize,
  customizeTarget,
  shareTarget,
  deleteTarget,
  deleting,
  onCloseMenu,
  onStartRename,
  onOpenCustomize,
  onCloseCustomize,
  onRequestDeleteMachine,
  onRequestShare,
  onCancelShare,
  onConfirmShare,
  onCancelDelete,
  onConfirmDelete,
  addToChat,
  onAddToChat,
  onCloseAddToChat,
}: {
  menu: ContextMenuState;
  customize: { projectId: string; x: number; y: number } | null;
  customizeTarget: CloudMachineCatalogItem | null;
  shareTarget: ShareConfirmTarget | null;
  deleteTarget: CloudMachineCatalogItem | null;
  deleting: boolean;
  onCloseMenu: () => void;
  onStartRename: (id: string, draft: string) => void;
  onOpenCustomize: (projectId: string, x: number, y: number) => void;
  onCloseCustomize: () => void;
  onRequestDeleteMachine: (machine: CloudMachineCatalogItem) => void;
  onRequestShare: (target: ShareConfirmTarget) => void;
  onCancelShare: () => void;
  onConfirmShare: () => void;
  onCancelDelete: () => void;
  onConfirmDelete: () => Promise<void>;
  addToChat: AddToChatTarget | null;
  onAddToChat: (target: AddToChatTarget) => void;
  onCloseAddToChat: () => void;
}) {
  const { library, dark, getIdentity, machines } = useAdeRuntime();
  const chatMachine = addToChat ? machines.find(m => m.id === addToChat.projectId) : undefined;
  return (
    <>
      <SidebarContextMenu
        menu={menu}
        onClose={onCloseMenu}
        onStartRename={onStartRename}
        onOpenCustomize={onOpenCustomize}
        onRequestDeleteMachine={onRequestDeleteMachine}
        onRequestShare={onRequestShare}
        onAddToChat={onAddToChat}
      />

      {customize && customizeTarget && (
        <ComputerCustomizePopover
          projectId={customizeTarget.id}
          defaultName={customizeTarget.name}
          identity={getIdentity(customizeTarget.id)}
          dark={dark}
          anchor={{ x: customize.x, y: customize.y }}
          onChange={next => library.setIdentity(customizeTarget.id, next)}
          onClose={onCloseCustomize}
        />
      )}

      {shareTarget && (
        <SidebarShareConfirmModal
          target={shareTarget}
          onCancel={onCancelShare}
          onConfirm={onConfirmShare}
        />
      )}

      {deleteTarget && (
        <SidebarDeleteMachineModal
          target={deleteTarget}
          deleting={deleting}
          onCancel={onCancelDelete}
          onConfirm={onConfirmDelete}
        />
      )}

      {addToChat && (
        <AddToChatDialog
          target={addToChat}
          machineName={getIdentity(addToChat.projectId).name || chatMachine?.name || ''}
          onClose={onCloseAddToChat}
        />
      )}
    </>
  );
}

type SharedLayoutProps = React.ComponentProps<typeof SidebarSectionsLayout>;

/**
 * Default, Sections and Two-line: the list under the "New chat" row. With no
 * computer yet (or while they load) every layout shows its notices here.
 */
function SidebarScrollBody({
  scrollRef,
  leftSidebarLayout,
  pinnedHeader,
  pinnedMachine,
  normalizedQuery,
  hasAnySearchMatch,
  sharedLayoutProps,
  onScroll,
  onToggleFold,
  onOpenMenu,
}: {
  scrollRef: React.RefObject<HTMLDivElement>;
  leftSidebarLayout: ReturnType<typeof useWorkspacePreferences>['leftSidebarLayout'];
  pinnedHeader: { machineId: string; pushY: number } | null;
  pinnedMachine: CloudMachineCatalogItem | null;
  normalizedQuery: string;
  hasAnySearchMatch: boolean;
  sharedLayoutProps: Omit<SharedLayoutProps, 'twoLine'>;
  onScroll: () => void;
  onToggleFold: (projectId: string) => void;
  onOpenMenu: (menu: ContextMenuState) => void;
}) {
  const { t } = useAdeI18n();
  const {
    machineRows,
    machinesLoading,
    machinesError,
    refreshMachines,
    setNewMachineOpen,
  } = useAdeRuntime();
  const sections = leftSidebarLayout === 'machine_sections' || leftSidebarLayout === 'two_line';
  const tree = !sections;
  const showNewMachineRow = tree && machineRows.length > 0 && !normalizedQuery;

  return (
    <div className="ade-sidebar-scroll-host">
      {tree && pinnedMachine && pinnedHeader && (
        <div className="ade-sticky-overlay">
          <div style={{ transform: `translateY(${pinnedHeader.pushY}px)` }}>
            <SidebarMachineHeading
              machine={pinnedMachine}
              sticky
              onToggleFold={onToggleFold}
              onOpenMenu={onOpenMenu}
            />
          </div>
        </div>
      )}

      <div
        ref={scrollRef}
        className="ade-sidebar-scroll"
        data-sections={sections ? 'true' : undefined}
        onScroll={onScroll}
      >
        <SidebarEmptyNotices
          machinesCount={machineRows.length}
          machinesLoading={machinesLoading}
          machinesError={machinesError}
          normalizedQuery={normalizedQuery}
          hasAnySearchMatch={hasAnySearchMatch}
          onRetry={() => void refreshMachines()}
          onNewMachine={() => setNewMachineOpen(true)}
        />

        {sections && machineRows.length > 0 && (
          <SidebarSectionsLayout
            {...sharedLayoutProps}
            twoLine={leftSidebarLayout === 'two_line'}
          />
        )}

        {tree &&
          machineRows.map((row, mIdx) => row.kind === 'creation' ? (
            <CreatingMachineRow key={row.key} creating={row.creation} />
          ) : (
            <SidebarMachineGroup
              key={row.key}
              machine={row.machine}
              isFirst={mIdx === 0}
              layoutMode="default"
              {...sharedLayoutProps}
            />
          ))}

        {showNewMachineRow && (
          <button
            type="button"
            className="ade-sidebar-new-machine-row"
            onClick={() => setNewMachineOpen(true)}
          >
            <Plus size={14} strokeWidth={1.8} />
            <span>{t('newCloudMachine')}</span>
          </button>
        )}
      </div>
    </div>
  );
}

/** Home (All computers) navigation row for Default, Sections and Two-line layouts. */
function HomeNavRow() {
  const { t } = useAdeI18n();
  const { homeState, goHome } = useAdeRuntime();
  const isHome = homeState.view === 'home';
  return (
    <div className="ade-home-nav-wrap">
      <button
        type="button"
        className="ade-home-nav-btn"
        data-home-nav="true"
        data-selected={isHome ? 'true' : 'false'}
        aria-current={isHome ? 'page' : undefined}
        onClick={goHome}
      >
        <span className="ade-machine-mark-box">
          <LayoutGrid size={15} strokeWidth={1.8} />
        </span>
        <span className="ade-home-nav-label">{t('home.title')}</span>
      </button>
    </div>
  );
}

/** Rust `render_new_chat_row`: the Default, Sections and Two-line layouts only. */
function NewChatRow({ onNewChat }: { onNewChat: () => void }) {
  const { t } = useAdeI18n();
  return (
    <div className="ade-new-chat-wrap">
      <button type="button" className="ade-new-chat-btn" onClick={onNewChat}>
        <span className="ade-machine-mark-box">
          <SquarePen size={16} strokeWidth={1.8} />
        </span>
        <span className="ade-new-chat-label">{t('newChat')}</span>
        <span className="ade-new-chat-kbd">{newChatShortcut()}</span>
      </button>
    </div>
  );
}

export function AgentSidebar() {
  const { t } = useAdeI18n();
  const {
    library,
    libraryState,
    pool,
    machines,
    machineRows,
    activeMachine,
    searchRequestTick,
    deleteCloudMachine,
    openChatCard,
    pushNotice,
  } = useAdeRuntime();
  const { leftSidebarCardMark, leftSidebarLayout } = useWorkspacePreferences();

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [menu, setMenu] = useState<ContextMenuState>(null);
  const openMenu = useCallback((next: ContextMenuState) => setMenu(current => toggleMenu(current, next)), []);
  const [accountMenuOpen, setAccountMenuOpen] = useState(false);
  const [customize, setCustomize] = useState<{ projectId: string; x: number; y: number } | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [deleteTarget, setDeleteTarget] = useState<CloudMachineCatalogItem | null>(null);
  const [shareTarget, setShareTarget] = useState<ShareConfirmTarget | null>(null);
  const [addToChat, setAddToChat] = useState<AddToChatTarget | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [dragCardId, setDragCardId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{
    cardId: string;
    position: CardDropPosition;
  } | null>(null);
  const [pinnedHeader, setPinnedHeader] = useState<{ machineId: string; pushY: number } | null>(
    null,
  );
  const searchInputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number>(0);

  const dismissTopLayer = useCallback(() => {
    if (menu || accountMenuOpen) {
      setMenu(null);
      setAccountMenuOpen(false);
    } else if (shareTarget) {
      setShareTarget(null);
    } else if (deleteTarget && !deleting) {
      setDeleteTarget(null);
    } else if (searchOpen) {
      setSearchOpen(false);
      setSearchQuery('');
    }
  }, [accountMenuOpen, deleteTarget, deleting, menu, searchOpen, shareTarget]);

  useEffect(() => {
    if (searchRequestTick === 0) return;
    setSearchOpen(true);
    window.setTimeout(() => searchInputRef.current?.focus(), 0);
  }, [searchRequestTick]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isComposingKey(event)) dismissTopLayer();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dismissTopLayer]);

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      const el = scrollRef.current;
      if (!el) return;
      const next = computePinnedMachineHeader(el);
      setPinnedHeader(prev =>
        prev?.machineId === next?.machineId && prev?.pushY === next?.pushY ? prev : next,
      );
    });
  }, []);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current) window.cancelAnimationFrame(scrollRafRef.current);
    };
  }, []);

  const handleNewChat = useNewChat();

  const handleToggleMachine = useCallback(
    (projectId: string) => {
      // Unfolding shows the group, which loads its chats (useMachineChats).
      library.setMachineFolded(projectId, !library.isMachineFolded(projectId));
    },
    [library],
  );

  const handleCardDrop = useCallback(
    (targetCard: AdeCard, event: React.DragEvent) => {
      event.preventDefault();
      setDropTarget(null);
      const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
      const relY = (event.clientY - rect.top) / Math.max(1, rect.height);
      const pane = parsePaneDragPayload(event);
      if (pane) {
        if (pane.cardId && pane.cardId !== targetCard.id) {
          if (relY >= 0.25 && relY <= 0.75) {
            library.combinePaneIntoCard(pane.cardId, pane.sessionId, targetCard.id);
          } else {
            library.extractPaneToCard(
              pane.cardId,
              pane.sessionId,
              targetCard.spaceId,
              targetCard.id,
              relY > 0.75,
            );
          }
        }
        return;
      }
      if (!dragCardId || dragCardId === targetCard.id) return;
      library.moveCardToSpace(dragCardId, targetCard.spaceId, targetCard.id, relY >= 0.5);
      setDragCardId(null);
    },
    [dragCardId, library],
  );

  const normalizedQuery = searchQuery.trim().toLowerCase();
  const matchingCardsAll = useMemo(() => {
    if (!normalizedQuery) return [];
    const results: AdeCard[] = [];
    for (const machine of machines) {
      const machineSpaces = libraryState.spaces.filter(s => s.projectId === machine.id);
      const cards = libraryState.cards.filter(c => c.projectId === machine.id && isCardListed(c));
      for (const card of cards) {
        if (cardMatchesQuery(card, machineSpaces, normalizedQuery)) results.push(card);
      }
    }
    return results;
  }, [libraryState.cards, libraryState.spaces, machines, normalizedQuery]);

  const hasAnySearchMatch =
    !normalizedQuery ||
    matchingCardsAll.length > 0 ||
    libraryState.spaces.some(sp => sp.name.toLowerCase().includes(normalizedQuery));

  const pinnedMachine = useMemo(
    () => (pinnedHeader ? machines.find(m => m.id === pinnedHeader.machineId) ?? null : null),
    [machines, pinnedHeader],
  );
  const customizeTarget = customize ? machines.find(m => m.id === customize.projectId) ?? null : null;

  const sharedLayoutProps = {
    normalizedQuery,
    cardMarkStyle: leftSidebarCardMark,
    openMenu: menu,
    renamingId,
    renameDraft,
    dragCardId,
    dropTarget,
    onToggleFold: handleToggleMachine,
    onSetRenamingId: setRenamingId,
    onSetRenameDraft: setRenameDraft,
    onSetDragCardId: setDragCardId,
    onSetDropTarget: setDropTarget,
    onCardDrop: handleCardDrop,
    onOpenMenu: openMenu,
  };

  const openSearch = () => {
    setSearchOpen(true);
    window.setTimeout(() => searchInputRef.current?.focus(), 0);
  };
  const searchRow = (
    <SidebarSearchRow
      open={searchOpen}
      query={searchQuery}
      inputRef={searchInputRef}
      firstMatchCardId={matchingCardsAll[0]?.id ?? null}
      onQueryChange={setSearchQuery}
      onSelectFirst={cardId => openChatCard(cardId)}
      onClose={() => {
        setSearchOpen(false);
        setSearchQuery('');
      }}
    />
  );
  // A first computer in progress already has a tile, but no chat list yet.
  let chosenLayout: 'computer_grid' | 'computer_rail' | null = null;
  if (machineRows.length > 0 && (leftSidebarLayout === 'computer_grid' || leftSidebarLayout === 'computer_rail')) {
    chosenLayout = leftSidebarLayout;
  }

  return (
    <aside className="ade-sidebar" data-layout={leftSidebarLayout} aria-label={t('sb.label')}>
      <SidebarTopBar
        showSearch={leftSidebarLayout !== 'computer_rail' || machines.length === 0}
        onSearch={openSearch}
        onCollapse={() => library.setSidebarCollapsed(true)}
      />

      <SpaceFilter />
      <HistoryStatus />

      {chosenLayout === 'computer_grid' && (
        <SidebarComputerGridLayout
          {...sharedLayoutProps}
          search={searchRow}
          onSearch={openSearch}
          scrollRef={scrollRef}
          onScroll={handleScroll}
        />
      )}

      {chosenLayout === 'computer_rail' && (
        <SidebarComputerRailLayout
          {...sharedLayoutProps}
          search={searchRow}
          onSearch={openSearch}
          scrollRef={scrollRef}
          onScroll={handleScroll}
        />
      )}

      {chosenLayout === null && (
        <>
          <HomeNavRow />
          {machines.length > 0 && <NewChatRow onNewChat={handleNewChat} />}
          {searchRow}
          <SidebarScrollBody
            scrollRef={scrollRef}
            leftSidebarLayout={leftSidebarLayout}
            pinnedHeader={pinnedHeader}
            pinnedMachine={pinnedMachine}
            normalizedQuery={normalizedQuery}
            hasAnySearchMatch={hasAnySearchMatch}
            sharedLayoutProps={sharedLayoutProps}
            onScroll={handleScroll}
            onToggleFold={handleToggleMachine}
            onOpenMenu={openMenu}
          />
        </>
      )}

      <SidebarAccountFooter
        accountMenuOpen={accountMenuOpen}
        onToggleMenu={() => setAccountMenuOpen(open => !open)}
        onCloseMenu={() => setAccountMenuOpen(false)}
      />

      <SidebarOverlays
        menu={menu}
        customize={customize}
        customizeTarget={customizeTarget}
        shareTarget={shareTarget}
        deleteTarget={deleteTarget}
        deleting={deleting}
        onCloseMenu={() => setMenu(null)}
        onStartRename={(id, draft) => {
          setRenamingId(id);
          setRenameDraft(draft);
        }}
        onOpenCustomize={(projectId, x, y) => setCustomize({ projectId, x, y })}
        onCloseCustomize={() => setCustomize(null)}
        onRequestDeleteMachine={setDeleteTarget}
        onRequestShare={setShareTarget}
        onCancelShare={() => setShareTarget(null)}
        onConfirmShare={() => {
          if (!shareTarget) return;
          void pool.updateVisibility(
            shareTarget.sessionLocalId,
            shareTarget.projectId,
            shareTarget.remoteSessionId,
            'project',
          );
          setShareTarget(null);
        }}
        addToChat={addToChat}
        onAddToChat={setAddToChat}
        onCloseAddToChat={() => setAddToChat(null)}
        onCancelDelete={() => setDeleteTarget(null)}
        onConfirmDelete={async () => {
          if (!deleteTarget) return;
          setDeleting(true);
          try {
            await deleteCloudMachine(deleteTarget.id);
            setDeleteTarget(null);
          } catch (error) {
            pushNotice(error instanceof Error ? error.message : t('dr.deleteMachineFailed'), 'error');
          } finally {
            setDeleting(false);
          }
        }}
      />

      <span className="sr-only" data-active-machine={activeMachine?.id ?? ''} />
    </aside>
  );
}
