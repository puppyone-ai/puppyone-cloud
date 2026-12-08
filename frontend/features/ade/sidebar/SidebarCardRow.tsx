'use client';

import React from 'react';
import { LockKeyhole, MoreVertical } from 'lucide-react';
import type { AdeSidebarCardMark } from '@/lib/workspacePreferences';
import { memberAvatarColor, memberAvatarInitial } from '../livery/liveryEngine';
import { CardMark } from './CardMark';
import { StatusMark } from './StatusMark';
import {
  cardDisplayTitle,
  resolveCardStatus,
  type CardDropPosition,
  type ContextMenuState,
  type GuideCap,
} from './sidebarHelpers';
import type { AdeCard, CloudMachineCatalogItem, SidebarStatusPriority } from '../types';
import { useAdeI18n } from '../i18n';

export interface SidebarCardRowProps {
  card: AdeCard;
  machine: CloudMachineCatalogItem;
  inSpace: boolean;
  machineCap: GuideCap;
  spaceCap?: GuideCap;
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
  return {
    title: cardDisplayTitle(card),
    isBlank,
    isTeammateOwned,
    isOwnPrivateTeam,
    ownerUserId,
    ownerName,
  };
}

function CardRowTitleSlot({
  isRenaming,
  renameDraft,
  title,
  isOwnPrivateTeam,
  onChange,
  onCommit,
  onCancel,
}: {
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
          if (e.key === 'Enter') onCommit();
          else if (e.key === 'Escape') onCancel();
        }}
      />
    );
  }
  return (
    <span className="ade-card-title-group">
      <span className="ade-card-title">{title}</span>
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
    machineCap,
    spaceCap,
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

  return (
    <div
      className="ade-sidebar-tree-row"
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
      <span className="ade-guide-machine" data-cap={machineCap} aria-hidden="true" />
      {inSpace && spaceCap && (
        <span className="ade-guide-space" data-cap={spaceCap} aria-hidden="true" />
      )}
      <div
        role="button"
        tabIndex={0}
        className="ade-card-row"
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
        <CardMark card={card} styleMode={cardMarkStyle} dark={dark} selected={selected} />

        <CardRowTitleSlot
          isRenaming={isRenaming}
          renameDraft={renameDraft}
          title={meta.title}
          isOwnPrivateTeam={meta.isOwnPrivateTeam}
          onChange={onRenameDraftChange}
          onCommit={onCommitRename}
          onCancel={onCancelRename}
        />

        <CardRowTrailingBadges
          isTeammateOwned={meta.isTeammateOwned}
          ownerUserId={meta.ownerUserId}
          ownerName={meta.ownerName}
          status={status}
          dark={dark}
        />

        {!meta.isBlank && (
          <button
            type="button"
            className="ade-row-more-btn"
            aria-label={t('sb.moreActions')}
            onClick={e => {
              e.stopPropagation();
              const rect = e.currentTarget.getBoundingClientRect();
              onOpenMenu({ kind: 'card', cardId: card.id, x: rect.right, y: rect.bottom + 4 });
            }}
          >
            <MoreVertical size={12} strokeWidth={1.9} />
          </button>
        )}
      </div>
    </div>
  );
}
