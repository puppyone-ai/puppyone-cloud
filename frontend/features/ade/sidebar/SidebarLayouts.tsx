'use client';

import React from 'react';
import { Plus } from 'lucide-react';
import type { AdeSidebarCardMark } from '@/lib/workspacePreferences';
import { ComputerMark } from '../computer/ComputerMark';
import { useAdeRuntime } from '../store/adeRuntime';
import { isCardListed } from '../store/libraryStore';
import { CardMark } from './CardMark';
import { StatusMark } from './StatusMark';
import {
  cardDisplayTitle,
  cardMatchesQuery,
  machineNameColor,
  resolveCardStatus,
  type CardDropPosition,
  type ContextMenuState,
} from './sidebarHelpers';
import { SidebarMachineGroup } from './SidebarMachineGroup';
import type { AdeCard, CloudMachineCatalogItem } from '../types';
import { useAdeI18n } from '../i18n';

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

/** Rust `computer_rail` layout: vertical computer icon rail + active machine's chats. */
export function SidebarComputerRailLayout(props: AltSidebarLayoutProps) {
  const { t } = useAdeI18n();
  const {
    machines,
    activeMachine,
    library,
    dark,
    getIdentity,
    getMachineSummary,
    setNewMachineOpen,
  } = useAdeRuntime();
  const focusedMachine: CloudMachineCatalogItem | null = activeMachine ?? machines[0] ?? null;

  return (
    <div className="ade-sidebar-rail-layout">
      <div className="ade-sidebar-computer-rail" role="tablist" aria-label={t('sb.cloudComputers')}>
        {machines.map(machine => {
          const id = getIdentity(machine.id);
          const summary = getMachineSummary(machine.id);
          const active = focusedMachine?.id === machine.id;
          return (
            <button
              key={machine.id}
              type="button"
              role="tab"
              aria-selected={active}
              className="ade-rail-machine-btn"
              data-active={active ? 'true' : 'false'}
              title={id.name || machine.name}
              onClick={() => {
                library.ensureActiveProject(machine.id);
                library.setMachineFolded(machine.id, false);
              }}
              onContextMenu={e => {
                e.preventDefault();
                props.onOpenMenu({ kind: 'machine', projectId: machine.id, x: e.clientX, y: e.clientY });
              }}
            >
              <ComputerMark
                shape={id.shape}
                color={id.color}
                size={20}
                dark={dark}
                busy={summary.running > 0}
              />
              {summary.mark && (
                <span className="ade-rail-status-dot" data-kind={summary.mark}>
                  <StatusMark kind={summary.mark} size={10} dark={dark} />
                </span>
              )}
            </button>
          );
        })}
        <button
          type="button"
          className="ade-rail-machine-btn ade-rail-add-btn"
          title={t('newCloudMachine')}
          aria-label={t('newCloudMachine')}
          onClick={() => setNewMachineOpen(true)}
        >
          <Plus size={15} strokeWidth={1.8} />
        </button>
      </div>

      <div className="ade-sidebar-rail-body">
        {focusedMachine && (
          <SidebarMachineGroup
            machine={focusedMachine}
            isFirst
            normalizedQuery={props.normalizedQuery}
            cardMarkStyle={props.cardMarkStyle}
            openMenu={props.openMenu}
            renamingId={props.renamingId}
            renameDraft={props.renameDraft}
            dragCardId={props.dragCardId}
            dropTarget={props.dropTarget}
            onToggleFold={props.onToggleFold}
            onSetRenamingId={props.onSetRenamingId}
            onSetRenameDraft={props.onSetRenameDraft}
            onSetDragCardId={props.onSetDragCardId}
            onSetDropTarget={props.onSetDropTarget}
            onCardDrop={props.onCardDrop}
            onOpenMenu={props.onOpenMenu}
          />
        )}
      </div>
    </div>
  );
}

/** Rust `computer_grid` layout: compact 2-column computer picker above active chats. */
export function SidebarComputerGridLayout(props: AltSidebarLayoutProps) {
  const { t } = useAdeI18n();
  const {
    machines,
    activeMachine,
    library,
    dark,
    getIdentity,
    getMachineSummary,
    setNewMachineOpen,
  } = useAdeRuntime();
  const focusedMachine = activeMachine ?? machines[0] ?? null;

  return (
    <div className="ade-sidebar-grid-layout">
      <div className="ade-sidebar-computer-grid" role="tablist" aria-label={t('sb.cloudComputers')}>
        {machines.map(machine => {
          const id = getIdentity(machine.id);
          const summary = getMachineSummary(machine.id);
          const active = focusedMachine?.id === machine.id;
          return (
            <button
              key={machine.id}
              type="button"
              role="tab"
              aria-selected={active}
              className="ade-grid-machine-tile"
              data-active={active ? 'true' : 'false'}
              onClick={() => {
                library.ensureActiveProject(machine.id);
                library.setMachineFolded(machine.id, false);
              }}
              onContextMenu={e => {
                e.preventDefault();
                props.onOpenMenu({ kind: 'machine', projectId: machine.id, x: e.clientX, y: e.clientY });
              }}
            >
              <ComputerMark
                shape={id.shape}
                color={id.color}
                size={18}
                dark={dark}
                busy={summary.running > 0}
              />
              <span className="ade-grid-machine-name" style={{ color: machineNameColor(id.color, dark) }}>
                {id.name || machine.name}
              </span>
              {summary.count > 0 && <span className="ade-machine-count">{summary.count}</span>}
            </button>
          );
        })}
        <button
          type="button"
          className="ade-grid-machine-tile ade-grid-machine-add"
          onClick={() => setNewMachineOpen(true)}
        >
          <Plus size={14} strokeWidth={1.8} />
          <span>{t('sb.newMachine')}</span>
        </button>
      </div>

      {focusedMachine && (
        <SidebarMachineGroup
          machine={focusedMachine}
          isFirst
          normalizedQuery={props.normalizedQuery}
          cardMarkStyle={props.cardMarkStyle}
          openMenu={props.openMenu}
          renamingId={props.renamingId}
          renameDraft={props.renameDraft}
          dragCardId={props.dragCardId}
          dropTarget={props.dropTarget}
          onToggleFold={props.onToggleFold}
          onSetRenamingId={props.onSetRenamingId}
          onSetRenameDraft={props.onSetRenameDraft}
          onSetDragCardId={props.onSetDragCardId}
          onSetDropTarget={props.onSetDropTarget}
          onCardDrop={props.onCardDrop}
          onOpenMenu={props.onOpenMenu}
        />
      )}
    </div>
  );
}

/** Rust `two_line` layout: flat chronological chats showing title + computer/space subtitle. */
export function SidebarTwoLineLayout({
  normalizedQuery,
  cardMarkStyle,
  onOpenMenu,
}: {
  normalizedQuery: string;
  cardMarkStyle: AdeSidebarCardMark;
  onOpenMenu: (menu: ContextMenuState) => void;
}) {
  const { t } = useAdeI18n();
  const { library, libraryState, machines, dark, getIdentity, getSessionStatus } = useAdeRuntime();
  const machineById = new Map(machines.map(m => [m.id, m]));
  const spaceById = new Map(libraryState.spaces.map(s => [s.id, s]));

  const rows = libraryState.cards
    .filter(c => isCardListed(c) && machineById.has(c.projectId))
    .filter(c => cardMatchesQuery(c, libraryState.spaces, normalizedQuery))
    .sort((a, b) => b.updatedAt - a.updatedAt);

  if (rows.length === 0) {
    return <div className="ade-sidebar-empty">{normalizedQuery ? t('sb.noMatches') : t('sb.noChats')}</div>;
  }

  return (
    <div className="ade-sidebar-twoline-list">
      {rows.map(card => {
        const machine = machineById.get(card.projectId)!;
        const identity = getIdentity(machine.id);
        const space = card.spaceId ? spaceById.get(card.spaceId) : null;
        const selected = libraryState.active.cardId === card.id;
        const status = resolveCardStatus(card, getSessionStatus);
        const subtitle = space
          ? `${identity.name || machine.name} · ${space.name}`
          : identity.name || machine.name;

        return (
          <button
            key={card.id}
            type="button"
            className="ade-twoline-card-row"
            data-selected={selected ? 'true' : 'false'}
            onClick={() => library.selectCard(card.id)}
            onContextMenu={e => {
              e.preventDefault();
              onOpenMenu({ kind: 'card', cardId: card.id, x: e.clientX, y: e.clientY });
            }}
          >
            <CardMark card={card} styleMode={cardMarkStyle} dark={dark} selected={selected} />
            <span className="ade-twoline-copy">
              <span className="ade-twoline-title">{cardDisplayTitle(card)}</span>
              <span className="ade-twoline-sub">
                <ComputerMark shape={identity.shape} color={identity.color} size={11} dark={dark} />
                <span>{subtitle}</span>
              </span>
            </span>
            {status && <StatusMark kind={status} size={15} dark={dark} />}
          </button>
        );
      })}
    </div>
  );
}
