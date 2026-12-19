'use client';

import React from 'react';
import { ChevronRight, MoreHorizontal, Plus } from 'lucide-react';
import type { AdeSidebarCardMark, AdeSidebarLayoutMode } from '@/lib/workspacePreferences';
import { isCardListed } from '../store/libraryStore';
import { useAdeRuntime, useMachineChats } from '../store/adeRuntime';
import { ComputerMark } from '../computer/ComputerMark';
import { AdeInlineLoading, AdeSpinner } from '../loading/AdeLoadingMark';
import { DisclosureReveal } from '../motion/motionPrimitives';
import { StatusMark } from './StatusMark';
import { SidebarCardRow } from './SidebarCardRow';
import {
  cardMatchesQuery,
  computeSpaceStatusCounts,
  guideCapFor,
  hasPaneDragType,
  machineNameColor,
  machineNameSoftColor,
  parsePaneDragPayload,
  type CardDropPosition,
  type ContextMenuState,
  type GuideCap,
  type SpaceStatusCounts,
} from './sidebarHelpers';
import type { AdeCard, AdeCreatingMachine, AdeSpace, CloudMachineCatalogItem } from '../types';
import { useAdeI18n } from '../i18n';
import { menuTriggerProps } from '../menu/AdeMenu';
import { isComposingKey } from '../keys';

function FoldedStatusChips({
  counts,
  dark,
  className,
}: {
  counts: SpaceStatusCounts;
  dark: boolean;
  className: string;
}) {
  if (
    counts.running === 0 &&
    counts.waiting === 0 &&
    counts.failed === 0 &&
    counts.unread === 0
  ) {
    return null;
  }
  return (
    <span className={className}>
      {counts.running > 0 && (
        <span className="ade-folded-status-chip" data-kind="running">
          <StatusMark kind="running" size={15} dark={dark} />
          <span>{counts.running}</span>
        </span>
      )}
      {counts.waiting > 0 && (
        <span className="ade-folded-status-chip" data-kind="waiting">
          <StatusMark kind="waiting" size={15} dark={dark} />
          <span>{counts.waiting}</span>
        </span>
      )}
      {counts.failed > 0 && (
        <span className="ade-folded-status-chip" data-kind="failed">
          <StatusMark kind="failed" size={15} dark={dark} />
          <span>{counts.failed}</span>
        </span>
      )}
      {counts.unread > 0 && (
        <span className="ade-folded-status-chip" data-kind="unread">
          <StatusMark kind="unread" size={15} dark={dark} />
          <span>{counts.unread}</span>
        </span>
      )}
    </span>
  );
}

export function CreatingMachineRow({ creating }: { creating: AdeCreatingMachine }) {
  const { t } = useAdeI18n();
  const { dark, setNewMachineOpen } = useAdeRuntime();
  return (
    <button
      type="button"
      className="ade-machine-header ade-machine-creating-row"
      onClick={() => setNewMachineOpen(true)}
      title={t('sb.bootProgress')}
    >
      <span className="ade-machine-mark-box">
        <ComputerMark shape={creating.shape} color={creating.color} size={16} dark={dark} busy={!creating.error} />
      </span>
      <span className="ade-machine-name ade-machine-creating-name">{creating.name}</span>
      <span className="ade-machine-creating-badge">
        {!creating.error && <AdeSpinner size={11} ariaLabel={t('place.creating')} />}
        <span>{creating.error ? t('sb.failed') : t('place.creatingMore')}</span>
      </span>
    </button>
  );
}

export type MachineHeadingVariant = 'tree' | 'section';

/**
 * A computer's heading (Rust `agent_sidebar/list.rs::machine_heading`).
 *
 * With its logo, the fold control lives in the logo's slot: hovering the row
 * swaps the computer for a chevron button, and only the chevron's glyph turns
 * (90° open, 220ms) — never the button. Without a logo (Sections / Two-line
 * with "Computer logo: Hide") the chevron sits after the name instead.
 * `tree` is the Default layout's heading; `section` the calmer 30px heading of
 * Sections and Two-line (soft name ink, medium weight).
 */
function HeadingStatusTrail({
  connecting,
  folded,
  summary,
  dark,
}: {
  connecting: boolean;
  folded: boolean;
  summary: ReturnType<ReturnType<typeof useAdeRuntime>['getMachineSummary']>;
  dark: boolean;
}) {
  const { t } = useAdeI18n();
  if (connecting) {
    return (
      <span className="ade-machine-status-chips">
        <AdeSpinner size={12} ariaLabel={t('place.connecting')} />
      </span>
    );
  }
  if (!folded) return null;
  return <FoldedStatusChips counts={summary} dark={dark} className="ade-machine-status-chips" />;
}

function HeadingMainTrigger({
  showMark,
  identity,
  dark,
  busy,
  displayName,
  nameColor,
  folded,
  count,
  chevronLabel,
  onInspect,
  onToggle,
}: {
  showMark: boolean;
  identity: ReturnType<ReturnType<typeof useAdeRuntime>['getIdentity']>;
  dark: boolean;
  busy: boolean;
  displayName: string;
  nameColor: string;
  folded: boolean;
  count: number;
  chevronLabel: string;
  onInspect: () => void;
  onToggle: (e: React.MouseEvent) => void;
}) {
  const glyph = (
    <ChevronRight
      size={12}
      strokeWidth={1.8}
      className="ade-machine-chevron-glyph"
      data-open={folded ? 'false' : 'true'}
      aria-hidden="true"
    />
  );
  return (
    <div
      role="button"
      tabIndex={0}
      className="ade-machine-header-main"
      onClick={onInspect}
      onKeyDown={e => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onInspect();
        }
      }}
    >
      {showMark && (
        <span className="ade-machine-mark-slot">
          <span className="ade-machine-mark-face">
            <ComputerMark shape={identity.shape} color={identity.color} size={16} dark={dark} busy={busy} />
          </span>
          <button type="button" className="ade-machine-chevron-btn" aria-label={chevronLabel} aria-expanded={!folded} onClick={onToggle}>
            {glyph}
          </button>
        </span>
      )}
      <span className="ade-machine-title">
        <span className="ade-machine-name" style={{ color: nameColor }}>{displayName}</span>
        {folded && count > 0 && <span className="ade-machine-count">{count}</span>}
        {!showMark && (
          <button type="button" className="ade-machine-chevron-inline" aria-label={chevronLabel} aria-expanded={!folded} onClick={onToggle}>
            {glyph}
          </button>
        )}
      </span>
    </div>
  );
}

export function SidebarMachineHeading({
  machine,
  sticky = false,
  variant = 'tree',
  showMark = true,
  onToggleFold,
  onOpenMenu,
}: {
  machine: CloudMachineCatalogItem;
  sticky?: boolean;
  variant?: MachineHeadingVariant;
  showMark?: boolean;
  onToggleFold: (projectId: string) => void;
  onOpenMenu: (menu: ContextMenuState) => void;
}) {
  const { t } = useAdeI18n();
  const {
    library,
    libraryState,
    homeState,
    pool,
    dark,
    getIdentity,
    getMachineSummary,
    enterComputer,
    openNewChat,
  } = useAdeRuntime();
  const identity = getIdentity(machine.id);
  const inHome = homeState.view === 'home';
  const folded = !inHome && library.isMachineFolded(machine.id);
  const summary = getMachineSummary(machine.id);
  const connecting = pool.getComputeState(machine.id).status === 'connecting';
  const nameColor = variant === 'section' ? machineNameSoftColor(identity.color, dark) : machineNameColor(identity.color, dark);

  return (
    <div
      className={sticky ? 'ade-machine-header ade-machine-header-sticky' : 'ade-machine-header'}
      data-variant={variant}
      data-has-mark={showMark ? 'true' : 'false'}
      data-folded={folded ? 'true' : 'false'}
      data-chat-owner={inHome && homeState.chat?.projectId === machine.id ? 'true' : 'false'}
      data-screen-focused={inHome && homeState.focusedProjectId === machine.id ? 'true' : 'false'}
      data-ade-machine-header={sticky ? undefined : machine.id}
      data-arrived={libraryState.arrivedMachineId === machine.id ? 'true' : 'false'}
      onDragOver={e => { if (hasPaneDragType(e)) e.preventDefault(); }}
      onDrop={e => {
        const pane = parsePaneDragPayload(e);
        if (!pane) return;
        e.preventDefault();
        library.extractPaneToCard(pane.cardId, pane.sessionId, null);
      }}
      onContextMenu={e => {
        e.preventDefault();
        onOpenMenu({ kind: 'machine', projectId: machine.id, x: e.clientX, y: e.clientY });
      }}
    >
      <HeadingMainTrigger
        showMark={showMark}
        identity={identity}
        dark={dark}
        busy={summary.running > 0}
        displayName={identity.name || machine.name}
        nameColor={nameColor}
        folded={folded}
        count={summary.count}
        chevronLabel={folded ? t('sb.expandChats') : t('sb.collapseChats')}
        onInspect={() => enterComputer(machine.id, { openSurface: inHome ? undefined : 'files' })}
        onToggle={e => {
          e.stopPropagation();
          onToggleFold(machine.id);
        }}
      />

      <HeadingStatusTrail connecting={connecting} folded={folded} summary={summary} dark={dark} />

      <div className="ade-machine-hover-actions">
        <button
          {...menuTriggerProps}
          type="button"
          className="ade-row-icon-btn"
          aria-label={t('sb.more')}
          onClick={e => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            onOpenMenu({ kind: 'machine', projectId: machine.id, x: rect.right, y: rect.bottom + 4 });
          }}
        >
          <MoreHorizontal size={13} strokeWidth={1.9} />
        </button>
        <button
          type="button"
          className="ade-row-icon-btn"
          aria-label={t('sb.newChatHere')}
          onClick={e => {
            e.stopPropagation();
            openNewChat(machine.id, null);
          }}
        >
          <Plus size={14} strokeWidth={1.8} />
        </button>
      </div>
    </div>
  );
}

function resolveGuideCap(isFirst: boolean, isLast: boolean): GuideCap {
  if (isFirst && isLast) return 'only';
  if (isFirst) return 'first';
  if (isLast) return 'last';
  return 'middle';
}

interface MachineSpaceSection {
  space: AdeSpace;
  cards: AdeCard[];
  isExpanded: boolean;
}

function buildMachineTreeSections({
  machineSpaces,
  matchingCards,
  looseCards,
  normalizedQuery,
  draggingCard,
}: {
  machineSpaces: readonly AdeSpace[];
  matchingCards: readonly AdeCard[];
  looseCards: readonly AdeCard[];
  normalizedQuery: string;
  draggingCard: boolean;
}): {
  spaceSections: MachineSpaceSection[];
  showChatsHeading: boolean;
  isEmptyMachine: boolean;
} {
  const spaceSections: MachineSpaceSection[] = [];
  for (const space of machineSpaces) {
    const spaceCards = matchingCards.filter(c => c.spaceId === space.id);
    const spaceNameMatch =
      Boolean(normalizedQuery) && space.name.toLowerCase().includes(normalizedQuery);
    if (normalizedQuery && spaceCards.length === 0 && !spaceNameMatch) continue;
    const isExpanded = Boolean(normalizedQuery) || !space.folded;
    spaceSections.push({ space, cards: spaceCards, isExpanded });
  }
  const showChatsHeading = machineSpaces.length > 0 && (looseCards.length > 0 || draggingCard);
  const isEmptyMachine = spaceSections.length === 0 && !showChatsHeading && looseCards.length === 0;
  return { spaceSections, showChatsHeading, isEmptyMachine };
}

export function SidebarSpaceHeaderRow({
  machine,
  space,
  spaceCards,
  isExpanded,
  machineCap,
  placement = 'tree',
  menuOpen,
  renamingId,
  renameDraft,
  dragCardId,
  onSetRenamingId,
  onSetRenameDraft,
  onSetDragCardId,
  onOpenMenu,
}: {
  machine: CloudMachineCatalogItem;
  space: AdeSpace;
  spaceCards: readonly AdeCard[];
  isExpanded: boolean;
  machineCap: GuideCap;
  /** `section`: no guide; `machine-aligned` lines its name up with the computer logo. */
  placement?: 'tree' | 'section' | 'section-aligned';
  menuOpen: boolean;
  renamingId: string | null;
  renameDraft: string;
  dragCardId: string | null;
  onSetRenamingId: (id: string | null) => void;
  onSetRenameDraft: (draft: string) => void;
  onSetDragCardId: (id: string | null) => void;
  onOpenMenu: (menu: ContextMenuState) => void;
}) {
  const { t } = useAdeI18n();
  const { library, dark, getSessionStatus } = useAdeRuntime();
  const statusCounts = computeSpaceStatusCounts(spaceCards, getSessionStatus);

  return (
    <div
      className="ade-space-row"
      data-placement={placement}
      data-menu-open={menuOpen ? 'true' : 'false'}
      onDragOver={e => e.preventDefault()}
      onDrop={e => {
        e.preventDefault();
        const pane = parsePaneDragPayload(e);
        if (pane) {
          library.extractPaneToCard(pane.cardId, pane.sessionId, space.id);
          return;
        }
        if (dragCardId) {
          library.moveCardToSpace(dragCardId, space.id);
          onSetDragCardId(null);
        }
      }}
      onContextMenu={e => {
        e.preventDefault();
        onOpenMenu({ kind: 'space', spaceId: space.id, x: e.clientX, y: e.clientY });
      }}
    >
      {placement === 'tree' && (
        <span className="ade-guide-machine" data-cap={machineCap} aria-hidden="true" />
      )}
      <div className="ade-space-inner-row">
        <button
          type="button"
          className="ade-space-header-btn"
          onClick={() => library.toggleSpaceFold(space.id)}
        >
          {renamingId === space.id ? (
            <input
              type="text"
              className="ade-inline-rename"
              autoFocus
              value={renameDraft}
              onClick={e => e.stopPropagation()}
              onChange={e => onSetRenameDraft(e.target.value)}
              onBlur={() => {
                library.renameSpace(space.id, renameDraft);
                onSetRenamingId(null);
              }}
              onKeyDown={e => {
                if (isComposingKey(e)) return;
                if (e.key === 'Enter') {
                  library.renameSpace(space.id, renameDraft);
                  onSetRenamingId(null);
                } else if (e.key === 'Escape') {
                  onSetRenamingId(null);
                }
              }}
            />
          ) : (
            <span className="ade-space-name">{space.name}</span>
          )}
          {!isExpanded && spaceCards.length > 0 && (
            <span className="ade-machine-count">{spaceCards.length}</span>
          )}
          <ChevronRight
            size={11}
            strokeWidth={2}
            className="ade-space-chevron"
            data-folded={isExpanded ? 'false' : 'true'}
          />
        </button>

        {!isExpanded && (
          <FoldedStatusChips counts={statusCounts} dark={dark} className="ade-space-status-chips" />
        )}

        <div className="ade-space-hover-actions">
          <button
            type="button"
            className="ade-row-icon-btn"
            aria-label={t('sb.newChatInSpace')}
            onClick={e => {
              e.stopPropagation();
              library.createBlankCard(machine.id, space.id);
            }}
          >
            <Plus size={13} strokeWidth={1.8} />
          </button>
          <button
            {...menuTriggerProps}
            type="button"
            className="ade-row-icon-btn"
            aria-label={t('sb.spaceOptions')}
            onClick={e => {
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              onOpenMenu({ kind: 'space', spaceId: space.id, x: rect.right, y: rect.bottom + 4 });
            }}
          >
            <MoreHorizontal size={13} strokeWidth={1.9} />
          </button>
        </div>
      </div>
    </div>
  );
}

export interface SidebarMachineGroupProps {
  machine: CloudMachineCatalogItem;
  isFirst: boolean;
  normalizedQuery: string;
  cardMarkStyle: AdeSidebarCardMark;
  layoutMode?: AdeSidebarLayoutMode;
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
  onCardDrop: (targetCard: AdeCard, e: React.DragEvent) => void;
  onOpenMenu: (menu: ContextMenuState) => void;
}

export function SidebarMachineGroup({
  machine,
  isFirst,
  normalizedQuery,
  cardMarkStyle,
  layoutMode = 'default',
  openMenu,
  renamingId,
  renameDraft,
  dragCardId,
  dropTarget,
  onToggleFold,
  onSetRenamingId,
  onSetRenameDraft,
  onSetDragCardId,
  onSetDropTarget,
  onCardDrop,
  onOpenMenu,
}: SidebarMachineGroupProps) {
  const { t } = useAdeI18n();
  const { library, libraryState, homeState, machines, dark, userId, getSessionStatus, openChatCard } = useAdeRuntime();
  const inHome = homeState.view === 'home';
  const machineSpaces = libraryState.spaces.filter(s => s.projectId === machine.id);
  const allCards = libraryState.cards.filter(c => c.projectId === machine.id && isCardListed(c));
  const hasVisibleChats = allCards.length > 0;
  // In Home, temporarily expand groups with visible chats without modifying user fold preferences (L03).
  const folded = !normalizedQuery && (inHome ? !hasVisibleChats : library.isMachineFolded(machine.id));
  // For large catalogs (>8) in Home, avoid firing background syncs for every folded machine (P01).
  const shouldSyncChats = inHome ? hasVisibleChats || machines.length <= 8 : !folded;
  useMachineChats(machine.id, shouldSyncChats);
  const matchingCards = normalizedQuery
    ? allCards.filter(c => cardMatchesQuery(c, machineSpaces, normalizedQuery))
    : allCards;

  if (normalizedQuery && matchingCards.length === 0) {
    const spaceMatch = machineSpaces.some(sp => sp.name.toLowerCase().includes(normalizedQuery));
    if (!spaceMatch) return null;
  }

  const cardSelected = (cardId: string) =>
    inHome ? homeState.chat?.cardId === cardId : libraryState.active.cardId === cardId;

  const looseCards = matchingCards.filter(c => c.spaceId === null);
  const { spaceSections, showChatsHeading, isEmptyMachine } = buildMachineTreeSections({
    machineSpaces,
    matchingCards,
    looseCards,
    normalizedQuery,
    draggingCard: Boolean(dragCardId),
  });
  const hasTrailingAfterSpaces = showChatsHeading || looseCards.length > 0;

  const handleDragOverCard = (card: AdeCard, event: React.DragEvent) => {
    event.preventDefault();
    const isPaneDrag = hasPaneDragType(event);
    if (!isPaneDrag && (!dragCardId || dragCardId === card.id)) return;
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const relY = (event.clientY - rect.top) / Math.max(1, rect.height);
    let position: CardDropPosition;
    if (isPaneDrag) {
      if (relY < 0.25) position = 'before';
      else if (relY > 0.75) position = 'after';
      else position = 'into';
    } else {
      position = relY < 0.5 ? 'before' : 'after';
    }
    if (dropTarget?.cardId !== card.id || dropTarget.position !== position) {
      onSetDropTarget({ cardId: card.id, position });
    }
  };

  const renderCardRow = (card: AdeCard, inSpace: boolean, machineCap: GuideCap, spaceCap?: GuideCap) => (
    <SidebarCardRow
      key={card.id}
      card={card}
      machine={machine}
      inSpace={inSpace}
      placement={{ kind: 'tree', machineCap, spaceCap }}
      selected={cardSelected(card.id)}
      menuOpen={openMenu?.kind === 'card' && openMenu.cardId === card.id}
      dark={dark}
      userId={userId}
      cardMarkStyle={cardMarkStyle}
      isRenaming={renamingId === card.id}
      renameDraft={renameDraft}
      dropPosition={dropTarget?.cardId === card.id ? dropTarget.position : null}
      getSessionStatus={getSessionStatus}
      onSelect={() => openChatCard(card.id)}
      onRenameDraftChange={onSetRenameDraft}
      onCommitRename={() => {
        library.renameCard(card.id, renameDraft);
        onSetRenamingId(null);
      }}
      onCancelRename={() => onSetRenamingId(null)}
      onDragStart={() => onSetDragCardId(card.id)}
      onDragEnd={() => {
        onSetDragCardId(null);
        onSetDropTarget(null);
      }}
      onDragOver={e => handleDragOverCard(card, e)}
      onDragLeave={() => {
        if (dropTarget?.cardId === card.id) onSetDropTarget(null);
      }}
      onDrop={e => onCardDrop(card, e)}
      onOpenMenu={onOpenMenu}
    />
  );

  return (
    <div
      className="ade-machine-block"
      data-ade-machine-block={machine.id}
      data-layout-mode={layoutMode}
      style={{ marginTop: isFirst ? 0 : 14 }}
    >
      <SidebarMachineHeading
        machine={machine}
        onToggleFold={onToggleFold}
        onOpenMenu={onOpenMenu}
      />

      <DisclosureReveal open={!folded} suspendAnimation={Boolean(normalizedQuery)}>
        <div className="ade-machine-children">
          {spaceSections.map((section, sectionIdx) => {
            const isFirstRow = sectionIdx === 0;
            const isLastSection = sectionIdx === spaceSections.length - 1 && !hasTrailingAfterSpaces;
            const hasSpaceBody = section.cards.length > 0 || !normalizedQuery;
            const headerIsLast = isLastSection && (!section.isExpanded || !hasSpaceBody);
            const headerCap = resolveGuideCap(isFirstRow, headerIsLast);

            return (
              <div key={`sp-${section.space.id}`} className="ade-space-group">
                <SidebarSpaceHeaderRow
                  machine={machine}
                  space={section.space}
                  spaceCards={section.cards}
                  isExpanded={section.isExpanded}
                  machineCap={headerCap}
                  menuOpen={openMenu?.kind === 'space' && openMenu.spaceId === section.space.id}
                  renamingId={renamingId}
                  renameDraft={renameDraft}
                  dragCardId={dragCardId}
                  onSetRenamingId={onSetRenamingId}
                  onSetRenameDraft={onSetRenameDraft}
                  onSetDragCardId={onSetDragCardId}
                  onOpenMenu={onOpenMenu}
                />
                <DisclosureReveal
                  open={section.isExpanded && hasSpaceBody}
                  suspendAnimation={Boolean(normalizedQuery)}
                >
                  {section.cards.length > 0 ? (
                    section.cards.map((card, cardIdx) => {
                      const isLastChild = cardIdx === section.cards.length - 1;
                      const machineCap: GuideCap = isLastSection && isLastChild ? 'last' : 'middle';
                      const spaceCap = guideCapFor(cardIdx, section.cards.length);
                      return renderCardRow(card, true, machineCap, spaceCap);
                    })
                  ) : (
                    <div
                      className="ade-sidebar-tree-row"
                      data-in-space="true"
                      onDragOver={e => e.preventDefault()}
                      onDrop={e => {
                        e.preventDefault();
                        const pane = parsePaneDragPayload(e);
                        if (pane) {
                          library.extractPaneToCard(pane.cardId, pane.sessionId, section.space.id);
                          return;
                        }
                        if (dragCardId) {
                          library.moveCardToSpace(dragCardId, section.space.id);
                          onSetDragCardId(null);
                        }
                      }}
                    >
                      <span
                        className="ade-guide-machine"
                        data-cap={isLastSection ? 'last' : 'middle'}
                        aria-hidden="true"
                      />
                      <span className="ade-guide-space" data-cap="only" aria-hidden="true" />
                      <div className="ade-empty-machine-row">{t('sb.dragHere')}</div>
                    </div>
                  )}
                </DisclosureReveal>
              </div>
            );
          })}

          {showChatsHeading && (
            <div
              key="chats-heading"
              className="ade-space-row ade-chats-subheading-row"
              onDragOver={e => e.preventDefault()}
              onDrop={e => {
                e.preventDefault();
                const pane = parsePaneDragPayload(e);
                if (pane) {
                  library.extractPaneToCard(pane.cardId, pane.sessionId, null);
                  return;
                }
                if (dragCardId) {
                  library.moveCardToSpace(dragCardId, null);
                  onSetDragCardId(null);
                }
              }}
            >
              <span
                className="ade-guide-machine"
                data-cap={resolveGuideCap(spaceSections.length === 0, looseCards.length === 0)}
                aria-hidden="true"
              />
              <div className="ade-chats-subheading">{t('sb.chats')}</div>
            </div>
          )}

          {looseCards.map((card, idx) => {
            const firstOverall = spaceSections.length === 0 && !showChatsHeading && idx === 0;
            const lastOverall = idx === looseCards.length - 1;
            return renderCardRow(card, false, resolveGuideCap(firstOverall, lastOverall));
          })}

          {isEmptyMachine && (
            <div key="empty-machine" className="ade-sidebar-tree-row">
              <span className="ade-guide-machine" data-cap="only" aria-hidden="true" />
              <div className="ade-empty-machine-row">
                {machine.sessionsLoading ? (
                  <AdeInlineLoading label={t('sb.loadingChats')} size="xs" />
                ) : (
                  t('sb.noChats')
                )}
              </div>
            </div>
          )}
        </div>
      </DisclosureReveal>
    </div>
  );
}
