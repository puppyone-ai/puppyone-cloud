'use client';

/**
 * The four refined left-sidebar layouts — the web twin of the desktop's
 * `agent_sidebar/strategies.rs` + `rail.rs`:
 * - Computer grid (Scheme I): icon-only computer tiles on top, a hairline, the
 *   chosen computer's header (name · count · ⋯ … ✎), then its chats.
 * - Computer rail (Scheme H): a 48px column of computer logos, and beside it
 *   the chosen computer's header (with search) and its chats.
 * - Sections (Scheme E) and Two-line (E2): one calm section per computer,
 *   no indent guides, three chats then "N more".
 * None of them has the top "New chat" row; grid and rail start a chat from
 * the chosen computer's ✎.
 */
import React, { useMemo, useState } from 'react';
import { ChevronUp, LayoutGrid, MoreHorizontal, Plus, Search, SquarePen } from 'lucide-react';
import { useWorkspacePreferences, type AdeSidebarCardMark } from '@/lib/workspacePreferences';
import { ComputerMark } from '../computer/ComputerMark';
import { useAdeRuntime, useMachineChats } from '../store/adeRuntime';
import { isCardListed } from '../store/libraryStore';
import { SidebarCardRow, type CardRowPlacement, type CardRowStyle } from './SidebarCardRow';
import { CreatingMachineRow, SidebarMachineHeading, SidebarSpaceHeaderRow } from './SidebarMachineGroup';
import {
  cardMatchesQuery,
  hasPaneDragType,
  machineNameSoftColor,
  parsePaneDragPayload,
  type CardDropPosition,
  type ContextMenuState,
} from './sidebarHelpers';
import type { AdeCard, AdeCreatingMachine, CloudMachineCatalogItem, MachineSummary } from '../types';
import { useAdeI18n } from '../i18n';
import { menuTriggerProps } from '../menu/AdeMenu';

export interface AltSidebarLayoutProps {
  normalizedQuery: string;
  cardMarkStyle: AdeSidebarCardMark;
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

/** Rust `SECTION_PREVIEW_LIMIT`: loose chats shown per computer before "N more". */
const SECTION_PREVIEW_LIMIT = 3;

// ------------------------------------------------------------ one computer's chats

interface SectionBodyOptions {
  rowStyle: CardRowStyle;
  /** Rows line their logos up with the computer logo above (grid, sections). */
  alignToMachine: boolean;
  /** Two-line rows with the 10px status lane (logos hidden, or the rail). */
  compactTwoLine: boolean;
  inRail: boolean;
  capLoose: boolean;
  /** Where "Empty" starts (`empty_indent`). */
  emptyInset: 'body' | 'aligned' | 'compact' | 'none';
}

/** Rust `append_section_machine_body`: Spaces, then loose chats, no guides. */
function SectionMachineBody({
  machine,
  options,
  expandedSections,
  onToggleSection,
  props,
}: {
  machine: CloudMachineCatalogItem;
  options: SectionBodyOptions;
  expandedSections: ReadonlySet<string>;
  onToggleSection: (projectId: string) => void;
  props: AltSidebarLayoutProps;
}) {
  const { t } = useAdeI18n();
  const { library, libraryState, homeState, dark, userId, getSessionStatus, openChatCard } = useAdeRuntime();
  const inHome = homeState.view === 'home';
  const query = props.normalizedQuery;
  const spaces = libraryState.spaces.filter(s => s.projectId === machine.id);
  const cards = libraryState.cards.filter(c => c.projectId === machine.id && isCardListed(c));
  useMachineChats(machine.id, !inHome);
  const matching = query ? cards.filter(c => cardMatchesQuery(c, spaces, query)) : cards;
  const placement: CardRowPlacement = { kind: 'section', alignToMachine: options.alignToMachine };
  const spacePlacement = options.alignToMachine ? 'section-aligned' : 'section';
  const isCardSelected = (cardId: string) =>
    inHome ? homeState.chat?.cardId === cardId : libraryState.active.cardId === cardId;

  const dragOverCard = (card: AdeCard, event: React.DragEvent) => {
    event.preventDefault();
    const pane = hasPaneDragType(event);
    if (!pane && (!props.dragCardId || props.dragCardId === card.id)) return;
    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const relY = (event.clientY - rect.top) / Math.max(1, rect.height);
    let position: CardDropPosition = relY < 0.5 ? 'before' : 'after';
    if (pane) {
      if (relY < 0.25) position = 'before';
      else if (relY > 0.75) position = 'after';
      else position = 'into';
    }
    if (props.dropTarget?.cardId !== card.id || props.dropTarget.position !== position) {
      props.onSetDropTarget({ cardId: card.id, position });
    }
  };

  const row = (card: AdeCard, inSpace: boolean) => (
    <SidebarCardRow
      key={card.id}
      card={card}
      machine={machine}
      inSpace={inSpace}
      placement={placement}
      rowStyle={options.rowStyle}
      compactTwoLine={options.compactTwoLine}
      inRail={options.inRail}
      selected={isCardSelected(card.id)}
      menuOpen={props.openMenu?.kind === 'card' && props.openMenu.cardId === card.id}
      dark={dark}
      userId={userId}
      cardMarkStyle={props.cardMarkStyle}
      isRenaming={props.renamingId === card.id}
      renameDraft={props.renameDraft}
      dropPosition={props.dropTarget?.cardId === card.id ? props.dropTarget.position : null}
      getSessionStatus={getSessionStatus}
      onSelect={() => openChatCard(card.id)}
      onRenameDraftChange={props.onSetRenameDraft}
      onCommitRename={() => {
        library.renameCard(card.id, props.renameDraft);
        props.onSetRenamingId(null);
      }}
      onCancelRename={() => props.onSetRenamingId(null)}
      onDragStart={() => props.onSetDragCardId(card.id)}
      onDragEnd={() => {
        props.onSetDragCardId(null);
        props.onSetDropTarget(null);
      }}
      onDragOver={e => dragOverCard(card, e)}
      onDragLeave={() => {
        if (props.dropTarget?.cardId === card.id) props.onSetDropTarget(null);
      }}
      onDrop={e => props.onCardDrop(card, e)}
      onOpenMenu={props.onOpenMenu}
    />
  );

  const dropInto = (spaceId: string | null) => (event: React.DragEvent) => {
    event.preventDefault();
    const pane = parsePaneDragPayload(event);
    if (pane) {
      library.extractPaneToCard(pane.cardId, pane.sessionId, spaceId);
      return;
    }
    if (props.dragCardId) {
      library.moveCardToSpace(props.dragCardId, spaceId);
      props.onSetDragCardId(null);
    }
  };

  let shownSpaces = false;
  const spaceBlocks = spaces.map(space => {
    const all = cards.filter(c => c.spaceId === space.id);
    const inSpace = matching.filter(c => c.spaceId === space.id);
    if (query && inSpace.length === 0) return null;
    shownSpaces = true;
    const folded = space.folded && !query;
    return (
      <div key={space.id} className="ade-space-group">
        <SidebarSpaceHeaderRow
          machine={machine}
          space={space}
          spaceCards={all}
          isExpanded={!folded}
          machineCap="middle"
          placement={spacePlacement}
          menuOpen={props.openMenu?.kind === 'space' && props.openMenu.spaceId === space.id}
          renamingId={props.renamingId}
          renameDraft={props.renameDraft}
          dragCardId={props.dragCardId}
          onSetRenamingId={props.onSetRenamingId}
          onSetRenameDraft={props.onSetRenameDraft}
          onSetDragCardId={props.onSetDragCardId}
          onOpenMenu={props.onOpenMenu}
        />
        {!folded && all.length === 0 && (
          <div
            className="ade-section-empty"
            data-inset="space"
            onDragOver={e => e.preventDefault()}
            onDrop={dropInto(space.id)}
          >
            {t('sb.dragHere')}
          </div>
        )}
        {!folded && inSpace.map(card => row(card, true))}
      </div>
    );
  });

  const loose = matching.filter(c => c.spaceId === null);
  const chatsHeading = query ? shownSpaces && loose.length > 0 : spaces.length > 0;
  const activeCardId = libraryState.active.cardId;
  const activeInTail = loose.slice(SECTION_PREVIEW_LIMIT).some(c => c.id === activeCardId);
  const canCap = options.capLoose && !query && loose.length > SECTION_PREVIEW_LIMIT;
  const userExpanded = expandedSections.has(machine.id);
  const showAll = !canCap || userExpanded || activeInTail;
  const visibleLoose = showAll ? loose : loose.slice(0, SECTION_PREVIEW_LIMIT);
  const hasContent = shownSpaces || loose.length > 0;

  return (
    <div className="ade-section-body">
      {spaceBlocks}
      {chatsHeading && (
        <div
          className="ade-space-row ade-chats-subheading-row"
          data-placement={spacePlacement}
          onDragOver={e => e.preventDefault()}
          onDrop={dropInto(null)}
        >
          <div className="ade-chats-subheading">{t('sb.chats')}</div>
        </div>
      )}
      {visibleLoose.map(card => row(card, false))}
      {canCap && (
        <ShowMoreRow
          expanded={showAll}
          hiddenCount={loose.length - SECTION_PREVIEW_LIMIT}
          compact={options.compactTwoLine && !options.inRail}
          onToggle={() => onToggleSection(machine.id)}
        />
      )}
      {!hasContent && !query && (
        <div className="ade-section-empty" data-inset={options.emptyInset}>
          {machine.sessionsLoading ? t('sb.loadingChats') : t('sb.noChats')}
        </div>
      )}
    </div>
  );
}

/** Rust `render_show_more_row`: three dots while chats are hidden, ˄ once shown. */
function ShowMoreRow({
  expanded,
  hiddenCount,
  compact,
  onToggle,
}: {
  expanded: boolean;
  hiddenCount: number;
  compact: boolean;
  onToggle: () => void;
}) {
  const { t } = useAdeI18n();
  const label = expanded ? t('sb.showLess') : t('sb.showMoreCount', { count: hiddenCount });
  return (
    <div className="ade-show-more-wrap">
      <button
        type="button"
        className="ade-show-more-row"
        data-compact={compact ? 'true' : undefined}
        title={label}
        aria-label={label}
        aria-expanded={expanded}
        onClick={onToggle}
      >
        {expanded ? (
          <ChevronUp size={12} strokeWidth={1.8} aria-hidden="true" />
        ) : (
          <span className="ade-show-more-dots" aria-hidden="true">
            <span />
            <span />
            <span />
          </span>
        )}
      </button>
    </div>
  );
}

function useSectionToggles() {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = (projectId: string) =>
    setExpanded(prev => {
      const next = new Set(prev);
      if (!next.delete(projectId)) next.add(projectId);
      return next;
    });
  return [expanded, toggle] as const;
}

// ------------------------------------------------------------ Sections & Two-line

/** Rust `build_machine_sections_layout` (Sections and Two-line). */
export function SidebarSectionsLayout(props: AltSidebarLayoutProps & { twoLine: boolean }) {
  const { machineRows, library, libraryState, homeState } = useAdeRuntime();
  const { leftSidebarHideComputerLogo: hideLogo, leftSidebarSectionPreviewCap: cap } =
    useWorkspacePreferences();
  const [expandedSections, toggleSection] = useSectionToggles();
  const query = props.normalizedQuery;
  const inHome = homeState.view === 'home';

  const shown = machineRows.filter(row => {
    if (!query || row.kind === 'creation') return true;
    const { machine } = row;
    const spaces = libraryState.spaces.filter(s => s.projectId === machine.id);
    return libraryState.cards.some(
      c => c.projectId === machine.id && isCardListed(c) && cardMatchesQuery(c, spaces, query),
    );
  });

  let emptyInset: SectionBodyOptions['emptyInset'] = 'body';
  if (props.twoLine && hideLogo) emptyInset = 'compact';
  const options: SectionBodyOptions = {
    rowStyle: props.twoLine ? 'twoLine' : 'standard',
    alignToMachine: true,
    compactTwoLine: props.twoLine && hideLogo,
    inRail: false,
    capLoose: cap,
    emptyInset,
  };

  return (
    <div className="ade-sections-layout">
      {shown.map((row, index) => {
        if (row.kind === 'creation') return <CreatingMachineRow key={row.key} creating={row.creation} />;
        const { machine } = row;
        const hasChats = libraryState.cards.some(c => c.projectId === machine.id && isCardListed(c));
        // In Home, temporarily expand sections that have visible chats without mutating user fold preference (L03).
        const expanded = Boolean(query) || (inHome ? hasChats : !library.isMachineFolded(machine.id));
        return (
          <div key={machine.id} className="ade-section-block" data-first={index === 0 ? 'true' : 'false'}>
            {index > 0 && !inHome && <div className="ade-section-divider" aria-hidden="true" />}
            <SidebarMachineHeading
              machine={machine}
              variant="section"
              showMark={!hideLogo}
              onToggleFold={props.onToggleFold}
              onOpenMenu={props.onOpenMenu}
            />
            {expanded && (
              <SectionMachineBody
                machine={machine}
                options={options}
                expandedSections={expandedSections}
                onToggleSection={toggleSection}
                props={props}
              />
            )}
          </div>
        );
      })}
    </div>
  );
}

// ------------------------------------------------------------ computer tiles

type TileLed = 'waiting' | 'failed' | 'running' | 'connecting';

/** Rust `tile_led`: waiting before failed before running before connecting. */
function tileLed(summary: MachineSummary, connecting: boolean): TileLed | null {
  if (summary.waiting > 0) return 'waiting';
  if (summary.failed > 0) return 'failed';
  if (summary.running > 0) return 'running';
  if (connecting) return 'connecting';
  return null;
}

export function ComputerTile({
  machine,
  selected,
  chatOwner = false,
  screenFocused = false,
  kind,
  onSelect,
  onOpenMenu,
}: {
  machine: CloudMachineCatalogItem;
  selected: boolean;
  chatOwner?: boolean;
  screenFocused?: boolean;
  kind: 'grid' | 'rail';
  onSelect: () => void;
  /** Without it (the collapsed rail) a right-click keeps the browser's own menu. */
  onOpenMenu?: (menu: ContextMenuState) => void;
}) {
  const { dark, getIdentity, getMachineSummary, pool } = useAdeRuntime();
  const identity = getIdentity(machine.id);
  const summary = getMachineSummary(machine.id);
  const led = tileLed(summary, pool.getComputeState(machine.id).status === 'connecting');
  const name = identity.name || machine.name;
  return (
    <button
      type="button"
      role="tab"
      aria-selected={selected}
      aria-label={name}
      title={[name, machine.spaceLabel].filter(Boolean).join(' · ')}
      aria-description={machine.spaceLabel}
      className="ade-computer-tile"
      data-kind={kind}
      data-selected={selected ? 'true' : 'false'}
      data-chat-owner={chatOwner ? 'true' : 'false'}
      data-screen-focused={screenFocused ? 'true' : 'false'}
      onClick={onSelect}
      onContextMenu={
        onOpenMenu
          ? e => {
              e.preventDefault();
              onOpenMenu({ kind: 'machine', projectId: machine.id, x: e.clientX, y: e.clientY });
            }
          : undefined
      }
    >
      <span className="ade-computer-tile-mark">
        <ComputerMark
          shape={identity.shape}
          color={identity.color}
          size={18}
          dark={dark}
          busy={summary.running > 0}
        />
      </span>
      {led && (
        <span className="ade-tile-led" data-led={led} aria-hidden="true">
          <span className="ade-tile-led-lamp">
            <span className="ade-tile-led-core" />
          </span>
        </span>
      )}
    </button>
  );
}

/** A computer still being created: faint logo, breathing blue light. */
function CreatingComputerTile({ kind, creatingMachine }: {
  kind: 'grid' | 'rail';
  creatingMachine: AdeCreatingMachine;
}) {
  const { t } = useAdeI18n();
  const { setNewMachineOpen, dark } = useAdeRuntime();
  const label = `${creatingMachine.name} · ${creatingMachine.error ? t('sb.failed') : t('place.creating')}`;
  return (
    <button
      type="button"
      className="ade-computer-tile ade-computer-tile-creating"
      data-kind={kind}
      title={label}
      aria-label={label}
      onClick={() => setNewMachineOpen(true)}
    >
      <span className="ade-computer-tile-mark">
        <ComputerMark shape={creatingMachine.shape} color={creatingMachine.color} size={18} dark={dark} />
      </span>
      <span className="ade-tile-led" data-led={creatingMachine.error ? 'failed' : 'connecting'} aria-hidden="true">
        <span className="ade-tile-led-lamp">
          <span className="ade-tile-led-core" />
        </span>
      </span>
    </button>
  );
}

export function AddComputerTile({ kind }: { kind: 'grid' | 'rail' }) {
  const { t } = useAdeI18n();
  const { setNewMachineOpen } = useAdeRuntime();
  return (
    <button
      type="button"
      className="ade-computer-tile ade-computer-tile-add"
      data-kind={kind}
      title={t('newCloudMachine')}
      aria-label={t('newCloudMachine')}
      onClick={() => setNewMachineOpen(true)}
    >
      <Plus size={15} strokeWidth={1.8} />
    </button>
  );
}

export function HomeNavTile({ kind }: { kind: 'grid' | 'rail' }) {
  const { t } = useAdeI18n();
  const { homeState, goHome } = useAdeRuntime();
  const isHome = homeState.view === 'home';
  return (
    <button
      type="button"
      className="ade-computer-tile ade-computer-tile-home"
      data-kind={kind}
      data-home-nav="true"
      data-selected={isHome ? 'true' : 'false'}
      aria-current={isHome ? 'page' : undefined}
      title={t('home.title')}
      aria-label={t('home.title')}
      onClick={goHome}
    >
      <LayoutGrid size={15} strokeWidth={1.8} />
    </button>
  );
}

/** Shared by grid, rail and the collapsed sidebar. */
export function ComputerTiles({ kind, onOpenMenu }: {
  kind: 'grid' | 'rail';
  onOpenMenu?: (menu: ContextMenuState) => void;
}) {
  const { machineRows, activeMachine, homeState, enterComputer } = useAdeRuntime();
  const inHome = homeState.view === 'home';
  return (
    <>
      <HomeNavTile kind={kind} />
      {machineRows.map(row => row.kind === 'creation' ? (
        <CreatingComputerTile key={row.key} kind={kind} creatingMachine={row.creation} />
      ) : (
        <ComputerTile
          key={row.key}
          machine={row.machine}
          kind={kind}
          selected={!inHome && activeMachine?.id === row.machine.id}
          chatOwner={inHome && homeState.chat?.projectId === row.machine.id}
          screenFocused={inHome && homeState.focusedProjectId === row.machine.id}
          onSelect={() => enterComputer(row.machine.id)}
          onOpenMenu={onOpenMenu}
        />
      ))}
      <AddComputerTile kind={kind} />
    </>
  );
}

/**
 * Rust `render_rail_list_header`: the chosen computer's name in its soft ink,
 * its chat count and a quiet ⋯; on the right ✎ New chat (and search in the rail).
 */
function ChosenComputerHeader({
  machine,
  showSearch,
  onSearch,
  onOpenMenu,
}: {
  machine: CloudMachineCatalogItem;
  showSearch: boolean;
  onSearch: () => void;
  onOpenMenu: (menu: ContextMenuState) => void;
}) {
  const { t } = useAdeI18n();
  const { enterComputer, openNewChat, dark, getIdentity, getMachineSummary } = useAdeRuntime();
  const identity = getIdentity(machine.id);
  const summary = getMachineSummary(machine.id);
  return (
    <div className="ade-chosen-header" data-search={showSearch ? 'true' : 'false'}>
      <div className="ade-chosen-header-lead">
        <button
          type="button"
          className="ade-chosen-header-name"
          style={{ color: machineNameSoftColor(identity.color, dark) }}
          onClick={() => {
            enterComputer(machine.id, { openSurface: 'files' });
          }}
        >
          {identity.name || machine.name}
        </button>
        {summary.count > 0 && <span className="ade-chosen-header-count">{summary.count}</span>}
        <button
          {...menuTriggerProps}
          type="button"
          className="ade-row-icon-btn ade-chosen-header-quiet"
          aria-label={t('sb.more')}
          onClick={e => {
            e.stopPropagation();
            const rect = e.currentTarget.getBoundingClientRect();
            onOpenMenu({ kind: 'machine', projectId: machine.id, x: rect.left, y: rect.bottom + 4 });
          }}
        >
          <MoreHorizontal size={13} strokeWidth={1.9} />
        </button>
      </div>
      <div className="ade-chosen-header-trail">
        {showSearch && (
          <button
            type="button"
            className="ade-row-icon-btn ade-chosen-header-quiet"
            aria-label={t('sb.search')}
            onClick={onSearch}
          >
            <Search size={14} strokeWidth={1.8} />
          </button>
        )}
        <button
          type="button"
          className="ade-row-icon-btn ade-chosen-header-new"
          aria-label={t('newChat')}
          title={t('newChat')}
          onClick={() => openNewChat(machine.id, null)}
        >
          <SquarePen size={15} strokeWidth={1.8} />
        </button>
      </div>
    </div>
  );
}

export interface ChosenLayoutSlots {
  /** The search field, shown under the header while open. */
  search: React.ReactNode;
  onSearch: () => void;
  scrollRef: React.RefObject<HTMLDivElement>;
  onScroll: () => void;
}

/** Rust `build_selected_machine_layout`: one computer's chats, no headings above. */
function ChosenComputerList({
  machine,
  rowStyle,
  inRail,
  props,
}: {
  machine: CloudMachineCatalogItem;
  rowStyle: CardRowStyle;
  inRail: boolean;
  props: AltSidebarLayoutProps;
}) {
  const { t } = useAdeI18n();
  const { libraryState } = useAdeRuntime();
  const [expandedSections, toggleSection] = useSectionToggles();
  const query = props.normalizedQuery;
  const noMatches = useMemo(() => {
    if (!query) return false;
    const spaces = libraryState.spaces.filter(s => s.projectId === machine.id);
    return !libraryState.cards.some(
      c => c.projectId === machine.id && isCardListed(c) && cardMatchesQuery(c, spaces, query),
    );
  }, [libraryState.cards, libraryState.spaces, machine.id, query]);
  return (
    <>
      <SectionMachineBody
        machine={machine}
        options={{
          rowStyle,
          alignToMachine: !inRail,
          compactTwoLine: inRail,
          inRail,
          capLoose: false,
          emptyInset: inRail ? 'none' : 'aligned',
        }}
        expandedSections={expandedSections}
        onToggleSection={toggleSection}
        props={props}
      />
      {noMatches && <div className="ade-sidebar-empty">{t('sb.noMatches')}</div>}
    </>
  );
}

function HomeOverviewHeader({
  showSearch,
  onSearch,
}: {
  showSearch: boolean;
  onSearch: () => void;
}) {
  const { t } = useAdeI18n();
  const { openNewChat } = useAdeRuntime();
  return (
    <div className="ade-chosen-header" data-search={showSearch ? 'true' : 'false'}>
      <div className="ade-chosen-header-lead">
        <span className="ade-chosen-header-name">{t('home.title')}</span>
      </div>
      <div className="ade-chosen-header-trail">
        {showSearch && (
          <button
            type="button"
            className="ade-row-icon-btn ade-chosen-header-quiet"
            aria-label={t('sb.search')}
            onClick={onSearch}
          >
            <Search size={14} strokeWidth={1.8} />
          </button>
        )}
        <button
          type="button"
          className="ade-row-icon-btn ade-chosen-header-new"
          aria-label={t('newChat')}
          title={t('newChat')}
          onClick={() => openNewChat()}
        >
          <SquarePen size={15} strokeWidth={1.8} />
        </button>
      </div>
    </div>
  );
}

/** Cross-computer chat list shown in Grid/Rail layouts while Home is open (Rust `overview_cards`). */
function HomeCrossComputerList({
  rowStyle,
  inRail,
  props,
}: {
  rowStyle: CardRowStyle;
  inRail: boolean;
  props: AltSidebarLayoutProps;
}) {
  const { t } = useAdeI18n();
  const { machines, libraryState, poolState } = useAdeRuntime();
  const [recent, setRecent] = useState(false);
  const [expandedSections, toggleSection] = useSectionToggles();
  const query = props.normalizedQuery;

  const visibleMachines = useMemo(
    () =>
      machines.filter(machine => {
        const spaces = libraryState.spaces.filter(s => s.projectId === machine.id);
        const cards = libraryState.cards.filter(c => c.projectId === machine.id && isCardListed(c));
        if (cards.length === 0) return false;
        if (!query) return true;
        return cards.some(c => cardMatchesQuery(c, spaces, query));
      }),
    [libraryState.cards, libraryState.spaces, machines, query],
  );

  const ordered = useMemo(() => {
    if (!recent) return visibleMachines;
    const latest = new Map<string, number>();
    for (const card of libraryState.cards) {
      if (isCardListed(card)) latest.set(card.projectId, Math.max(card.updatedAt, latest.get(card.projectId) ?? 0));
    }
    return [...visibleMachines].sort((a, b) => (latest.get(b.id) ?? 0) - (latest.get(a.id) ?? 0));
  }, [libraryState.cards, recent, visibleMachines]);

  return (
    <div className="ade-sections-layout">
      {visibleMachines.length > 1 && (
        <button className="ade-history-order" type="button" aria-pressed={recent} onClick={() => setRecent(v => !v)}>
          {t('sb.recentFirst')}
        </button>
      )}
      {ordered.map((machine, idx) => (
        <div key={machine.id} className="ade-section-block" data-first={idx === 0 ? 'true' : 'false'}>
          <SidebarMachineHeading
            machine={machine}
            variant="section"
            showMark
            onToggleFold={props.onToggleFold}
            onOpenMenu={props.onOpenMenu}
          />
          <SectionMachineBody
            machine={machine}
            options={{
              rowStyle,
              alignToMachine: !inRail,
              compactTwoLine: inRail,
              inRail,
              capLoose: false,
              emptyInset: inRail ? 'none' : 'aligned',
            }}
            expandedSections={expandedSections}
            onToggleSection={toggleSection}
            props={props}
          />
        </div>
      ))}
      {query && visibleMachines.length === 0 && machines.every(m => m.sessionsLoaded && !poolState.sessionsError?.[m.id]) && (
        <div className="ade-sidebar-empty">{t('sb.noMatches')}</div>
      )}
    </div>
  );
}

/** Rust `render_computer_grid` + header + list (Scheme I). */
export function SidebarComputerGridLayout(props: AltSidebarLayoutProps & ChosenLayoutSlots) {
  const { t } = useAdeI18n();
  const { activeMachine: chosen, homeState } = useAdeRuntime();
  const { leftSidebarGridTwoLine } = useWorkspacePreferences();
  const inHome = homeState.view === 'home';
  const rowStyle: CardRowStyle = leftSidebarGridTwoLine ? 'twoLine' : 'standard';
  return (
    <div className="ade-grid-layout">
      <div className="ade-computer-grid">
        <div className="ade-computer-grid-tiles" role="tablist" aria-label={t('sb.cloudComputers')}>
          <ComputerTiles kind="grid" onOpenMenu={props.onOpenMenu} />
        </div>
      </div>
      <div className="ade-computer-grid-rule" aria-hidden="true" />
      {inHome ? (
        <HomeOverviewHeader showSearch={false} onSearch={props.onSearch} />
      ) : (
        chosen && (
          <ChosenComputerHeader
            machine={chosen}
            showSearch={false}
            onSearch={props.onSearch}
            onOpenMenu={props.onOpenMenu}
          />
        )
      )}
      {props.search}
      <div ref={props.scrollRef} className="ade-sidebar-scroll" data-flush="true" onScroll={props.onScroll}>
        {inHome ? (
          <HomeCrossComputerList rowStyle={rowStyle} inRail={false} props={props} />
        ) : (
          chosen && (
            <ChosenComputerList
              machine={chosen}
              rowStyle={rowStyle}
              inRail={false}
              props={props}
            />
          )
        )}
      </div>
    </div>
  );
}

/** Rust `render_computer_rail` + header + list (Scheme H). */
export function SidebarComputerRailLayout(props: AltSidebarLayoutProps & ChosenLayoutSlots) {
  const { t } = useAdeI18n();
  const { activeMachine: chosen, homeState } = useAdeRuntime();
  const { leftSidebarRailTwoLine } = useWorkspacePreferences();
  const inHome = homeState.view === 'home';
  const rowStyle: CardRowStyle = leftSidebarRailTwoLine ? 'twoLine' : 'standard';
  return (
    <div className="ade-rail-layout">
      <div className="ade-computer-rail" role="tablist" aria-label={t('sb.cloudComputers')}>
        <ComputerTiles kind="rail" onOpenMenu={props.onOpenMenu} />
      </div>
      <div className="ade-rail-column">
        {inHome ? (
          <HomeOverviewHeader showSearch onSearch={props.onSearch} />
        ) : (
          chosen && (
            <ChosenComputerHeader
              machine={chosen}
              showSearch
              onSearch={props.onSearch}
              onOpenMenu={props.onOpenMenu}
            />
          )
        )}
        {props.search}
        <div ref={props.scrollRef} className="ade-sidebar-scroll" data-flush="true" onScroll={props.onScroll}>
          {inHome ? (
            <HomeCrossComputerList rowStyle={rowStyle} inRail props={props} />
          ) : (
            chosen && (
              <ChosenComputerList
                machine={chosen}
                rowStyle={rowStyle}
                inRail
                props={props}
              />
            )
          )}
        </div>
      </div>
    </div>
  );
}
