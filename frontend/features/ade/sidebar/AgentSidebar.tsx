'use client';

import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PanelLeftClose, Plus, Search, SquarePen, X } from 'lucide-react';
import { useWorkspacePreferences } from '@/lib/workspacePreferences';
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
  SidebarTwoLineLayout,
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
  type CardDropPosition,
  type ContextMenuState,
} from './sidebarHelpers';
import type { AdeCard, CloudMachineCatalogItem } from '../types';
import { AddToChatDialog, type AddToChatTarget } from '../chatApps/AddToChatDialog';
import { OwnComputersSection } from '../hosts/OwnComputersSection';
import { useAdeI18n } from '../i18n';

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

function SidebarScrollBody({
  scrollRef,
  leftSidebarLayout,
  leftSidebarCardMark,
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
  leftSidebarCardMark: ReturnType<typeof useWorkspacePreferences>['leftSidebarCardMark'];
  pinnedHeader: { machineId: string; pushY: number } | null;
  pinnedMachine: CloudMachineCatalogItem | null;
  normalizedQuery: string;
  hasAnySearchMatch: boolean;
  sharedLayoutProps: {
    normalizedQuery: string;
    cardMarkStyle: ReturnType<typeof useWorkspacePreferences>['leftSidebarCardMark'];
    openMenu: ContextMenuState;
    renamingId: string | null;
    renameDraft: string;
    dragCardId: string | null;
    dropTarget: { cardId: string; position: CardDropPosition } | null;
    onToggleFold: (projectId: string) => void;
    onSetRenamingId: (id: string | null) => void;
    onSetRenameDraft: (draft: string) => void;
    onSetDragCardId: (id: string | null) => void;
    onSetDropTarget: (target: { cardId: string; position: CardDropPosition } | null) => void;
    onCardDrop: (targetCard: AdeCard, event: React.DragEvent) => void;
    onOpenMenu: (menu: ContextMenuState) => void;
  };
  onScroll: () => void;
  onToggleFold: (projectId: string) => void;
  onOpenMenu: (menu: ContextMenuState) => void;
}) {
  const { t } = useAdeI18n();
  const {
    dark,
    machines,
    machinesLoading,
    machinesError,
    refreshMachines,
    setNewMachineOpen,
    creatingMachine,
    resumeCreatingMachine,
  } = useAdeRuntime();
  const showNewMachineRow =
    machines.length > 0 &&
    !normalizedQuery &&
    leftSidebarLayout !== 'computer_rail' &&
    leftSidebarLayout !== 'computer_grid';
  const showDefaultGroups =
    leftSidebarLayout === 'default' || leftSidebarLayout === 'machine_sections';

  return (
    <div className="ade-sidebar-scroll-host">
      {leftSidebarLayout === 'default' && pinnedMachine && pinnedHeader && (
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

      <div ref={scrollRef} className="ade-sidebar-scroll" onScroll={onScroll}>
        <SidebarEmptyNotices
          machinesCount={machines.length}
          machinesLoading={machinesLoading}
          machinesError={machinesError}
          normalizedQuery={normalizedQuery}
          hasAnySearchMatch={hasAnySearchMatch}
          onRetry={() => void refreshMachines()}
          onNewMachine={() => setNewMachineOpen(true)}
        />

        {creatingMachine && (
          <CreatingMachineRow
            creating={creatingMachine}
            dark={dark}
            onResume={resumeCreatingMachine}
          />
        )}

        {leftSidebarLayout === 'computer_rail' && machines.length > 0 && (
          <SidebarComputerRailLayout {...sharedLayoutProps} />
        )}

        {leftSidebarLayout === 'computer_grid' && machines.length > 0 && (
          <SidebarComputerGridLayout {...sharedLayoutProps} />
        )}

        {leftSidebarLayout === 'two_line' && machines.length > 0 && (
          <SidebarTwoLineLayout
            normalizedQuery={normalizedQuery}
            cardMarkStyle={leftSidebarCardMark}
            onOpenMenu={onOpenMenu}
          />
        )}

        {showDefaultGroups &&
          machines.map((machine, mIdx) => (
            <SidebarMachineGroup
              key={machine.id}
              machine={machine}
              isFirst={mIdx === 0}
              layoutMode={leftSidebarLayout}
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

        <OwnComputersSection query={normalizedQuery} />
      </div>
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
    activeMachine,
    setNewMachineOpen,
    searchRequestTick,
    deleteCloudMachine,
  } = useAdeRuntime();
  const { leftSidebarCardMark, leftSidebarLayout } = useWorkspacePreferences();

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [menu, setMenu] = useState<ContextMenuState>(null);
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
      if (event.key === 'Escape') dismissTopLayer();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [dismissTopLayer]);

  useEffect(() => {
    if (!menu && !accountMenuOpen) return;
    const close = () => {
      setMenu(null);
      setAccountMenuOpen(false);
    };
    window.addEventListener('click', close);
    return () => window.removeEventListener('click', close);
  }, [accountMenuOpen, menu]);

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

  const handleNewChat = useCallback(() => {
    const targetId = libraryState.active.projectId ?? machines[0]?.id ?? null;
    if (targetId) library.createBlankCard(targetId, null);
    else setNewMachineOpen(true);
  }, [library, libraryState.active.projectId, machines, setNewMachineOpen]);

  const handleToggleMachine = useCallback(
    (projectId: string) => {
      const folded = library.isMachineFolded(projectId);
      library.setMachineFolded(projectId, !folded);
      if (folded) void pool.syncMachineSessions(projectId);
    },
    [library, pool],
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
    onOpenMenu: setMenu,
  };

  return (
    <aside className="ade-sidebar" data-layout={leftSidebarLayout} aria-label={t('sb.label')}>
      <div className="ade-sidebar-top">
        <button type="button" className="ade-new-chat-btn" onClick={handleNewChat}>
          <span className="ade-machine-mark-box">
            <SquarePen size={16} strokeWidth={1.8} />
          </span>
          <span className="ade-new-chat-label">{t('newChat')}</span>
          <span className="ade-new-chat-kbd">Alt+N</span>
        </button>
        <button
          type="button"
          className="ade-row-icon-btn ade-search-trigger-btn"
          aria-label={t('sb.searchChats')}
          title={t('sb.searchShortcut')}
          onClick={() => {
            setSearchOpen(prev => !prev);
            window.setTimeout(() => searchInputRef.current?.focus(), 0);
          }}
        >
          <Search size={14} strokeWidth={1.8} />
        </button>
        <button
          type="button"
          className="ade-row-icon-btn ade-sidebar-collapse-btn"
          aria-label={t('sb.hide')}
          title={t('sb.hideShortcut')}
          onClick={() => library.setSidebarCollapsed(true)}
        >
          <PanelLeftClose size={14} strokeWidth={1.8} />
        </button>
      </div>

      <SidebarSearchRow
        open={searchOpen}
        query={searchQuery}
        inputRef={searchInputRef}
        firstMatchCardId={matchingCardsAll[0]?.id ?? null}
        onQueryChange={setSearchQuery}
        onSelectFirst={cardId => library.selectCard(cardId)}
        onClose={() => {
          setSearchOpen(false);
          setSearchQuery('');
        }}
      />

      <SidebarScrollBody
        scrollRef={scrollRef}
        leftSidebarLayout={leftSidebarLayout}
        leftSidebarCardMark={leftSidebarCardMark}
        pinnedHeader={pinnedHeader}
        pinnedMachine={pinnedMachine}
        normalizedQuery={normalizedQuery}
        hasAnySearchMatch={hasAnySearchMatch}
        sharedLayoutProps={sharedLayoutProps}
        onScroll={handleScroll}
        onToggleFold={handleToggleMachine}
        onOpenMenu={setMenu}
      />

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
          } finally {
            setDeleting(false);
          }
        }}
      />

      <span className="sr-only" data-active-machine={activeMachine?.id ?? ''} />
    </aside>
  );
}
