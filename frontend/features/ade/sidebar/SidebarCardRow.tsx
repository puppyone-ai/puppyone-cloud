'use client';

import React from 'react';
import { LockKeyhole, MoreHorizontal, Users } from 'lucide-react';
import type { AdeSidebarCardMark } from '@/lib/workspacePreferences';
import { memberAvatarColor, memberAvatarInitial } from '../livery/liveryEngine';
import { CardMark } from './CardMark';
import { PlatformMark } from '../chatApps/chatParts';
import { slackMessage } from '../chatApps/api';
import { useSlackOrigin } from '../store/adeRuntime';
import { AgentTileGlyph } from '../agentMarks';
import { StatusMark } from './StatusMark';
import {
  cardDisplayTitle,
  cardProviders,
  compactTime,
  resolveCardStatus,
  type CardDropPosition,
  type ContextMenuState,
  type GuideCap,
} from './sidebarHelpers';
import type { AdeCard, CloudMachineCatalogItem, SidebarStatusPriority } from '../types';
import { useAdeI18n } from '../i18n';
import { menuTriggerProps } from '../menu/AdeMenu';
import { isComposingKey } from '../keys';

/**
 * Where a row sits: `tree` (Default layout, with indent guides) or `section`
 * (grid, rail, sections, two-line: no guides).
 */
export type CardRowPlacement =
  | { kind: 'tree'; machineCap: GuideCap; spaceCap?: GuideCap }
  | { kind: 'section'; alignToMachine: boolean };

/** Rust `CardRowStyle`: one line, or the two-line row of the Two-line layout. */
export type CardRowStyle = 'standard' | 'twoLine';

export interface SidebarCardRowProps {
  card: AdeCard;
  machine: CloudMachineCatalogItem;
  inSpace: boolean;
  placement: CardRowPlacement;
  rowStyle?: CardRowStyle;
  /** Two-line rows without computer logos (or in the rail): 10px status lane. */
  compactTwoLine?: boolean;
  /** The rail's list starts its rows at the content edge. */
  inRail?: boolean;
  selected: boolean;
  menuOpen: boolean;
  dark: boolean;
  userId: string | null;
  cardMarkStyle: AdeSidebarCardMark;
  isRenaming: boolean;
  renameDraft: string;
  dropPosition: CardDropPosition | null;
  getSessionStatus: (sessionId: string) => SidebarStatusPriority | null;
  onSelect: () => void;
  onRenameDraftChange: (value: string) => void;
  onCommitRename: () => void;
  onCancelRename: () => void;
  onDragStart: () => void;
  onDragEnd: () => void;
  onDragOver: (e: React.DragEvent) => void;
  onDragLeave: () => void;
  onDrop: (e: React.DragEvent) => void;
  onOpenMenu: (menu: ContextMenuState) => void;
}

function deriveCardPresentation(
  card: AdeCard,
  machine: CloudMachineCatalogItem,
  userId: string | null,
) {
  const isBlank = card.sessions.length === 1 && card.sessions[0]?.remoteSessionId === null;
  const primarySession =
    card.sessions.find(s => s.id === card.focusedSessionId) ?? card.sessions[0];
  const ownerUserId = primarySession?.ownerUserId ?? null;
  const ownerName = primarySession?.ownerName ?? null;
  const isTeammateOwned = Boolean(userId && ownerUserId && ownerUserId !== userId);
  const isOwnPrivateTeam =
    machine.isTeamSpace && !isBlank && !isTeammateOwned && primarySession?.visibility !== 'project';
  const isSharedTeam = machine.isTeamSpace && !isBlank && primarySession?.visibility === 'project';
  return {
    title: cardDisplayTitle(card),
    remoteId: primarySession?.remoteSessionId,
    isBlank,
    isSharedTeam,
    isTeammateOwned,
    isOwnPrivateTeam,
    ownerUserId,
    ownerName,
  };
}

function CardRowTitleSlot({
  slack,
  isRenaming,
  renameDraft,
  title,
  isOwnPrivateTeam,
  onChange,
  onCommit,
  onCancel,
}: {
  slack?: string;
  isRenaming: boolean;
  renameDraft: string;
  title: string;
  isOwnPrivateTeam: boolean;
  onChange: (value: string) => void;
  onCommit: () => void;
  onCancel: () => void;
}) {
  const { t } = useAdeI18n();
  if (isRenaming) {
    return (
      <input
        type="text"
        className="ade-inline-rename"
        autoFocus
        value={renameDraft}
        onClick={e => e.stopPropagation()}
        onChange={e => onChange(e.target.value)}
        onBlur={onCommit}
        onKeyDown={e => {
          if (isComposingKey(e)) return;
          if (e.key === 'Enter') onCommit();
          else if (e.key === 'Escape') onCancel();
        }}
      />
    );
  }
  return (
    <span className="ade-card-title-group">
      {slack && <span className="ade-slack-mark" title={`Slack · ${slack}`} role="img" aria-label={`Slack · ${slack}`}><PlatformMark platform="slack" size={13} /></span>}
      <span className="ade-card-title">{slack ? slackMessage(title) : title}</span>
      {isOwnPrivateTeam && (
        <LockKeyhole
          size={11}
          strokeWidth={1.8}
          className="ade-card-lock-icon"
          aria-label={t('sb.onlyMe')}
        />
      )}
    </span>
  );
}

function CardRowTrailingBadges({
  isTeammateOwned,
  ownerUserId,
  ownerName,
  status,
  dark,
}: {
  isTeammateOwned: boolean;
  ownerUserId: string | null;
  ownerName: string | null;
  status: SidebarStatusPriority | null;
  dark: boolean;
}) {
  const { t } = useAdeI18n();
  const teammateLabel = ownerName ? t('sb.ownerTask', { name: ownerName }) : t('sb.teammateTask');
  return (
    <>
      {isTeammateOwned && (
        <span
          className="ade-person-mark"
          title={teammateLabel}
          style={{ backgroundColor: memberAvatarColor(ownerUserId ?? ownerName ?? 'member') }}
        >
          {memberAvatarInitial(ownerName, null)}
        </span>
      )}
      {status && (
        <span className="ade-card-status-slot">
          <StatusMark kind={status} size={16} dark={dark} />
        </span>
      )}
    </>
  );
}

export function SidebarCardRow(props: SidebarCardRowProps) {
  const { t } = useAdeI18n();
  const {
    card,
    machine,
    inSpace,
    placement,
    rowStyle = 'standard',
    compactTwoLine = false,
    inRail = false,
    selected,
    menuOpen,
    dark,
    userId,
    cardMarkStyle,
    isRenaming,
    renameDraft,
    dropPosition,
    getSessionStatus,
    onSelect,
    onRenameDraftChange,
    onCommitRename,
    onCancelRename,
    onDragStart,
    onDragEnd,
    onDragOver,
    onDragLeave,
    onDrop,
    onOpenMenu,
  } = props;

  const status = resolveCardStatus(card, getSessionStatus);
  const meta = deriveCardPresentation(card, machine, userId);
  const origin = useSlackOrigin(card.projectId, meta.remoteId);

  const twoLine = rowStyle === 'twoLine';
  const titleSlot = (
    <CardRowTitleSlot
      slack={origin?.channel}
      isRenaming={isRenaming}
      renameDraft={renameDraft}
      title={meta.title}
      isOwnPrivateTeam={meta.isOwnPrivateTeam}
      onChange={onRenameDraftChange}
      onCommit={onCommitRename}
      onCancel={onCancelRename}
    />
  );
  const moreButton = !meta.isBlank && (
    <button
      {...menuTriggerProps}
      type="button"
      className="ade-row-more-btn"
      aria-label={t('sb.moreActions')}
      onClick={e => {
        e.stopPropagation();
        const rect = e.currentTarget.getBoundingClientRect();
        onOpenMenu({ kind: 'card', cardId: card.id, x: rect.right, y: rect.bottom + 4 });
      }}
    >
      <MoreHorizontal size={13} strokeWidth={1.9} />
    </button>
  );

  return (
    <div
      className="ade-sidebar-tree-row"
      data-placement={placement.kind}
      data-in-space={inSpace ? 'true' : 'false'}
      data-drop-position={dropPosition ?? undefined}
      draggable={!isRenaming}
      onDragStart={e => {
        onDragStart();
        e.dataTransfer.effectAllowed = 'move';
        e.dataTransfer.setData('text/plain', card.id);
        e.dataTransfer.setData(
          'application/x-puppyone-ade-card',
          JSON.stringify({ cardId: card.id, projectId: card.projectId }),
        );
      }}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDragLeave={onDragLeave}
      onDrop={onDrop}
    >
      {placement.kind === 'tree' && (
        <>
          <span className="ade-guide-machine" data-cap={placement.machineCap} aria-hidden="true" />
          {inSpace && placement.spaceCap && (
            <span className="ade-guide-space" data-cap={placement.spaceCap} aria-hidden="true" />
          )}
        </>
      )}
      <div
        role="button"
        tabIndex={0}
        className="ade-card-row"
        {...rowLayoutAttrs(placement, twoLine, compactTwoLine, inRail)}
        data-selected={selected ? 'true' : 'false'}
        data-menu-open={menuOpen ? 'true' : 'false'}
        data-unread={card.unread ? 'true' : 'false'}
        data-draft={meta.isBlank ? 'true' : 'false'}
        onClick={onSelect}
        onKeyDown={e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelect();
          }
        }}
        onContextMenu={e => {
          e.preventDefault();
          onOpenMenu({ kind: 'card', cardId: card.id, x: e.clientX, y: e.clientY });
        }}
      >
        <CardRowBody
          card={card}
          twoLine={twoLine}
          compactTwoLine={compactTwoLine}
          status={status}
          meta={meta}
          dark={dark}
          selected={selected}
          cardMarkStyle={cardMarkStyle}
          titleSlot={titleSlot}
        />
        {moreButton}
      </div>
    </div>
  );
}

function rowLayoutAttrs(
  placement: CardRowPlacement,
  twoLine: boolean,
  compactTwoLine: boolean,
  inRail: boolean,
): Record<string, string | undefined> {
  return {
    'data-style': twoLine ? 'two-line' : 'standard',
    'data-align': placement.kind === 'section' && placement.alignToMachine ? 'machine' : undefined,
    'data-compact': twoLine && compactTwoLine ? 'true' : undefined,
    'data-rail': inRail ? 'true' : undefined,
  };
}

function CardRowBody({
  card,
  twoLine,
  compactTwoLine,
  status,
  meta,
  dark,
  selected,
  cardMarkStyle,
  titleSlot,
}: {
  card: AdeCard;
  twoLine: boolean;
  compactTwoLine: boolean;
  status: SidebarStatusPriority | null;
  meta: ReturnType<typeof deriveCardPresentation>;
  dark: boolean;
  selected: boolean;
  cardMarkStyle: AdeSidebarCardMark;
  titleSlot: React.ReactNode;
}) {
  if (twoLine) {
    return (
      <TwoLineBody
        card={card}
        status={status}
        compact={compactTwoLine}
        dark={dark}
        titleSlot={titleSlot}
        isSharedTeam={meta.isSharedTeam}
        owner={
          meta.isTeammateOwned ? (
            <CardRowTrailingBadges
              isTeammateOwned
              ownerUserId={meta.ownerUserId}
              ownerName={meta.ownerName}
              status={null}
              dark={dark}
            />
          ) : null
        }
      />
    );
  }
  return (
    <>
      <CardMark card={card} styleMode={cardMarkStyle} dark={dark} selected={selected} />
      {titleSlot}
      <CardRowTrailingBadges
        isTeammateOwned={meta.isTeammateOwned}
        ownerUserId={meta.ownerUserId}
        ownerName={meta.ownerName}
        status={status}
        dark={dark}
      />
    </>
  );
}

const STATUS_WORDS = {
  running: 'sb.statusRunning',
  waiting: 'sb.statusWaiting',
  failed: 'sb.statusFailed',
} as const;

/**
 * Rust `card_row.rs::render_two_line_card_row`: line 1 is the status lane and
 * the title; line 2 the time, each chat's provider logo, and the status words
 * (only "Needs approval" and "Failed" carry colour).
 */
function TwoLineBody({
  card,
  status,
  compact,
  dark,
  titleSlot,
  isSharedTeam,
  owner,
}: {
  card: AdeCard;
  status: SidebarStatusPriority | null;
  compact: boolean;
  dark: boolean;
  titleSlot: React.ReactNode;
  isSharedTeam: boolean;
  owner: React.ReactNode;
}) {
  const { t, lang } = useAdeI18n();
  const time = compactTime(card.updatedAt, lang, t);
  const providers = cardProviders(card);
  const words = status && status !== 'unread' ? STATUS_WORDS[status] : null;
  const parts: React.ReactNode[] = [];
  if (time) parts.push(<span key="time" className="ade-two-meta-time">{time}</span>);
  if (providers.length > 0) {
    parts.push(
      <span key="logos" className="ade-two-meta-logos">
        {providers.map((provider, index) => (
          <AgentTileGlyph key={`${provider}-${index}`} brand={provider} dark={dark} size={12} />
        ))}
      </span>,
    );
  }
  const tail: React.ReactNode[] = [];
  if (words) {
    tail.push(
      <span key="status" className="ade-two-meta-status" data-kind={status ?? undefined}>
        {t(words)}
      </span>,
    );
  }
  if (isSharedTeam) tail.push(<Users key="team" size={11} strokeWidth={1.7} aria-hidden="true" />);
  return (
    <>
      <span className="ade-two-lead" data-compact={compact ? 'true' : undefined}>
        {status && <StatusMark kind={status} size={compact ? 10 : 16} dark={dark} />}
      </span>
      <span className="ade-two-copy">
        <span className="ade-two-title">
          {titleSlot}
          {owner}
        </span>
        <span className="ade-two-meta">
          {parts}
          {tail.map((node, index) => (
            <React.Fragment key={index}>
              {(parts.length > 0 || index > 0) && <span className="ade-two-meta-sep">·</span>}
              {node}
            </React.Fragment>
          ))}
        </span>
      </span>
    </>
  );
}
