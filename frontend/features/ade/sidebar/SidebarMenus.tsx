'use client';

import React, { useState } from 'react';
import {
  ArrowLeft,
  Check,
  ChevronRight,
  ChevronsUpDown,
  FolderInput,
  FolderOpen,
  Layers,
  LockKeyhole,
  LogOut,
  Monitor,
  Palette,
  Pencil,
  Plus,
  Settings,
  SlidersHorizontal,
  SquarePen,
  Trash2,
  Users,
} from 'lucide-react';
import { useAdeRuntime } from '../store/adeRuntime';
import { memberAvatarColor, memberAvatarInitial } from '../livery/liveryEngine';
import { cardDisplayTitle, isCardBusy, type ContextMenuState } from './sidebarHelpers';
import { AddToChatMenuItem } from '../chatApps/AddToChatMenuItem';
import type { AddToChatTarget } from '../chatApps/AddToChatDialog';
import type { AdeCard, CloudMachineCatalogItem } from '../types';

export interface ShareConfirmTarget {
  cardId: string;
  projectId: string;
  sessionLocalId: string;
  remoteSessionId: string;
  title: string;
}

function handleMenuArrowKeys(e: React.KeyboardEvent<HTMLDivElement>) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'Home' && e.key !== 'End') return;
  const items = Array.from(
    e.currentTarget.querySelectorAll<HTMLButtonElement>('button.ade-menu-item:not(:disabled)'),
  );
  if (items.length === 0) return;
  e.preventDefault();
  const idx = items.indexOf(document.activeElement as HTMLButtonElement);
  if (e.key === 'Home') {
    items[0]?.focus();
  } else if (e.key === 'End') {
    items[items.length - 1]?.focus();
  } else if (e.key === 'ArrowDown') {
    items[(idx + 1 + items.length) % items.length]?.focus();
  } else {
    items[(idx - 1 + items.length) % items.length]?.focus();
  }
}

export function SidebarAccountFooter({
  accountMenuOpen,
  onToggleMenu,
  onCloseMenu,
}: {
  accountMenuOpen: boolean;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
}) {
  const {
    userId,
    userEmail,
    userName,
    userAvatarUrl,
    signOut,
    orgs,
    currentOrg,
    switchOrg,
    openSettings,
  } = useAdeRuntime();

  return (
    <div className="ade-sidebar-footer">
      <button
        type="button"
        className="ade-account-footer-btn"
        onClick={e => {
          e.stopPropagation();
          onToggleMenu();
        }}
      >
        <span
          className="ade-account-avatar"
          style={{
            backgroundColor: userAvatarUrl
              ? 'transparent'
              : memberAvatarColor(userId ?? userEmail ?? 'user'),
          }}
        >
          {userAvatarUrl ? (
            <img src={userAvatarUrl} alt="" className="ade-account-avatar-img" />
          ) : (
            memberAvatarInitial(userName, userEmail)
          )}
        </span>
        <span className="ade-account-meta">
          <span className="ade-account-email">{userEmail ?? userName ?? 'Account'}</span>
        </span>
        <ChevronsUpDown size={13} strokeWidth={1.7} style={{ color: 'var(--po-text-subtle)', flexShrink: 0 }} />
      </button>

      {accountMenuOpen && (
        <div
          className="ade-popover-menu ade-account-popover"
          role="menu"
          onClick={e => e.stopPropagation()}
          onKeyDown={handleMenuArrowKeys}
        >
          {(userEmail || userName) && (
            <>
              <div className="ade-account-menu-header">
                {userName && <div className="ade-account-menu-name">{userName}</div>}
                {userEmail && <div className="ade-account-menu-email">{userEmail}</div>}
              </div>
              <div className="ade-menu-divider" />
            </>
          )}
          {orgs.length > 0 && (
            <>
              <div className="ade-menu-section-title">Spaces</div>
              {orgs.map(org => (
                <button
                  key={org.id}
                  type="button"
                  role="menuitem"
                  className="ade-menu-item"
                  onClick={() => {
                    switchOrg(org.id);
                    onCloseMenu();
                  }}
                >
                  <Users size={14} strokeWidth={1.7} />
                  <span className="ade-menu-item-label">{org.name}</span>
                  {currentOrg?.id === org.id && <Check size={13} strokeWidth={2} />}
                </button>
              ))}
              <div className="ade-menu-divider" />
            </>
          )}
          <button
            type="button"
            role="menuitem"
            className="ade-menu-item"
            onClick={() => {
              onCloseMenu();
              openSettings('experimental');
            }}
          >
            <SlidersHorizontal size={14} strokeWidth={1.7} />
            <span className="ade-menu-item-label">Experimental (IDE / ADE)</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ade-menu-item"
            onClick={() => {
              onCloseMenu();
              openSettings('appearance');
            }}
          >
            <Palette size={14} strokeWidth={1.7} />
            <span className="ade-menu-item-label">Appearance</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ade-menu-item"
            onClick={() => {
              onCloseMenu();
              openSettings('account');
            }}
          >
            <Settings size={14} strokeWidth={1.7} />
            <span className="ade-menu-item-label">Account &amp; Settings</span>
          </button>
          <div className="ade-menu-divider" />
          <button
            type="button"
            role="menuitem"
            className="ade-menu-item ade-menu-item-danger"
            onClick={() => {
              onCloseMenu();
              void signOut();
            }}
          >
            <LogOut size={14} strokeWidth={1.7} />
            <span className="ade-menu-item-label">Sign out</span>
          </button>
        </div>
      )}
    </div>
  );
}

function SidebarCardContextMenu({
  card,
  x,
  y,
  onClose,
  onStartRename,
  onRequestShare,
}: {
  card: AdeCard;
  x: number;
  y: number;
  onClose: () => void;
  onStartRename: (id: string, draft: string) => void;
  onRequestShare: (target: ShareConfirmTarget) => void;
}) {
  const { library, libraryState, pool, machines, userId, getSessionStatus } = useAdeRuntime();
  const machine = machines.find(m => m.id === card.projectId);
  const primary = card.sessions.find(s => s.id === card.focusedSessionId) ?? card.sessions[0];
  const canToggleVis =
    Boolean(machine?.isTeamSpace) &&
    Boolean(primary?.remoteSessionId) &&
    (!primary?.ownerUserId || primary.ownerUserId === userId);
  const otherSpaces = libraryState.spaces.filter(
    s => s.projectId === card.projectId && s.id !== card.spaceId,
  );
  const busy = isCardBusy(card, getSessionStatus);
  const [moveOpen, setMoveOpen] = useState(false);

  return (
    <div
      className="ade-popover-menu ade-floating-menu"
      role="menu"
      style={{
        left: Math.min(x, window.innerWidth - 220),
        top: Math.min(y, window.innerHeight - 280),
      }}
      onClick={e => e.stopPropagation()}
      onKeyDown={handleMenuArrowKeys}
    >
      <button
        type="button"
        role="menuitem"
        className="ade-menu-item"
        onClick={() => {
          onStartRename(card.id, cardDisplayTitle(card));
          onClose();
        }}
      >
        <Pencil size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">Rename</span>
      </button>

      <div
        className="ade-submenu-anchor"
        onMouseEnter={() => setMoveOpen(true)}
        onMouseLeave={() => setMoveOpen(false)}
      >
        <button
          type="button"
          role="menuitem"
          aria-expanded={moveOpen}
          className="ade-menu-item"
          onClick={() => setMoveOpen(o => !o)}
        >
          <FolderInput size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">Move to</span>
          <ChevronRight size={13} strokeWidth={1.8} style={{ color: 'var(--po-text-subtle)' }} />
        </button>

        {moveOpen && (
          <div className="ade-popover-menu ade-submenu-popover" role="menu">
            {otherSpaces.map(sp => (
              <button
                key={sp.id}
                type="button"
                role="menuitem"
                className="ade-menu-item"
                onClick={() => {
                  library.moveCardToSpace(card.id, sp.id);
                  onClose();
                }}
              >
                <FolderInput size={13} strokeWidth={1.7} />
                <span className="ade-menu-item-label">{sp.name}</span>
              </button>
            ))}
            {card.spaceId && (
              <button
                type="button"
                role="menuitem"
                className="ade-menu-item"
                onClick={() => {
                  library.moveCardToSpace(card.id, null);
                  onClose();
                }}
              >
                <ArrowLeft size={13} strokeWidth={1.7} />
                <span className="ade-menu-item-label">Move out of space</span>
              </button>
            )}
            {(otherSpaces.length > 0 || card.spaceId) && <div className="ade-menu-divider" />}
            <button
              type="button"
              role="menuitem"
              className="ade-menu-item"
              onClick={() => {
                const sp = library.createSpace(card.projectId, 'New space', card.id);
                onStartRename(sp.id, sp.name);
                onClose();
              }}
            >
              <Layers size={13} strokeWidth={1.7} />
              <span className="ade-menu-item-label">New space…</span>
            </button>
          </div>
        )}
      </div>

      {canToggleVis && primary?.remoteSessionId && (
        <button
          type="button"
          className="ade-menu-item"
          onClick={() => {
            if (primary.visibility === 'project') {
              void pool.updateVisibility(
                primary.id,
                card.projectId,
                primary.remoteSessionId!,
                'private',
              );
            } else {
              onRequestShare({
                cardId: card.id,
                projectId: card.projectId,
                sessionLocalId: primary.id,
                remoteSessionId: primary.remoteSessionId!,
                title: cardDisplayTitle(card),
              });
            }
            onClose();
          }}
        >
          {primary.visibility === 'project' ? (
            <LockKeyhole size={14} strokeWidth={1.7} />
          ) : (
            <Users size={14} strokeWidth={1.7} />
          )}
          <span className="ade-menu-item-label">
            {primary.visibility === 'project' ? 'Lock, only me' : 'Share with team'}
          </span>
        </button>
      )}

      <div className="ade-menu-divider" />
      <button
        type="button"
        className="ade-menu-item ade-menu-item-danger"
        disabled={busy}
        onClick={() => {
          if (busy) return;
          library.deleteCard(card.id);
          onClose();
        }}
      >
        <Trash2 size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">Delete</span>
        {busy && <span className="ade-menu-item-detail">Still running</span>}
      </button>
    </div>
  );
}

export function SidebarContextMenu({
  menu,
  onClose,
  onStartRename,
  onOpenCustomize,
  onRequestDeleteMachine,
  onRequestShare,
  onAddToChat,
}: {
  menu: ContextMenuState;
  onClose: () => void;
  onStartRename: (id: string, draft: string) => void;
  onOpenCustomize: (projectId: string, x: number, y: number) => void;
  onRequestDeleteMachine: (machine: CloudMachineCatalogItem) => void;
  onRequestShare: (target: ShareConfirmTarget) => void;
  onAddToChat: (target: AddToChatTarget) => void;
}) {
  const { library, libraryState, machines, setNewMachineOpen, getSessionStatus } = useAdeRuntime();

  if (!menu) return null;

  if (menu.kind === 'machine') {
    const machine = machines.find(m => m.id === menu.projectId);
    if (!machine) return null;
    return (
      <div
        className="ade-popover-menu ade-floating-menu"
        style={{
          left: Math.min(menu.x, window.innerWidth - 220),
          top: Math.min(menu.y, window.innerHeight - 352),
        }}
        onClick={e => e.stopPropagation()}
      >
        <button
          type="button"
          className="ade-menu-item"
          onClick={() => {
            library.ensureActiveProject(machine.id);
            library.openDrawerSurface('files');
            onClose();
          }}
        >
          <FolderOpen size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">Open files</span>
        </button>
        <button
          type="button"
          className="ade-menu-item"
          onClick={() => {
            library.ensureActiveProject(machine.id);
            library.openDrawerSurface('screen');
            onClose();
          }}
        >
          <Monitor size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">Open screen</span>
        </button>
        <button
          type="button"
          className="ade-menu-item"
          onClick={() => {
            library.ensureActiveProject(machine.id);
            library.openDrawerSurface('settings', 'overview');
            onClose();
          }}
        >
          <Settings size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">Computer settings</span>
        </button>
        <AddToChatMenuItem
          projectId={machine.id}
          onPick={platform => {
            onAddToChat({ projectId: machine.id, platform });
            onClose();
          }}
        />
        <div className="ade-menu-divider" />
        <button
          type="button"
          className="ade-menu-item"
          onClick={() => {
            library.createBlankCard(machine.id, null);
            onClose();
          }}
        >
          <SquarePen size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">New chat</span>
        </button>
        <button
          type="button"
          className="ade-menu-item"
          onClick={() => {
            const space = library.createSpace(machine.id, 'New space');
            onStartRename(space.id, space.name);
            onClose();
          }}
        >
          <Layers size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">New space</span>
        </button>
        <button
          type="button"
          className="ade-menu-item"
          onClick={() => {
            setNewMachineOpen(true);
            onClose();
          }}
        >
          <Plus size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">New cloud machine</span>
        </button>
        <button
          type="button"
          className="ade-menu-item"
          onClick={() => {
            onOpenCustomize(machine.id, menu.x, menu.y);
            onClose();
          }}
        >
          <SlidersHorizontal size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">Customize…</span>
        </button>
        {machine.canDelete && (
          <>
            <div className="ade-menu-divider" />
            <button
              type="button"
              className="ade-menu-item ade-menu-item-danger"
              onClick={() => {
                onRequestDeleteMachine(machine);
                onClose();
              }}
            >
              <Trash2 size={14} strokeWidth={1.7} />
              <span className="ade-menu-item-label">Delete computer…</span>
            </button>
          </>
        )}
      </div>
    );
  }

  if (menu.kind === 'card') {
    const card = libraryState.cards.find(c => c.id === menu.cardId);
    if (!card) return null;
    return (
      <SidebarCardContextMenu
        card={card}
        x={menu.x}
        y={menu.y}
        onClose={onClose}
        onStartRename={onStartRename}
        onRequestShare={onRequestShare}
      />
    );
  }

  const space = libraryState.spaces.find(s => s.id === menu.spaceId);
  if (!space) return null;
  const spaceBusy = libraryState.cards.some(
    c => c.spaceId === space.id && isCardBusy(c, getSessionStatus),
  );
  return (
    <div
      className="ade-popover-menu ade-floating-menu"
      role="menu"
      style={{
        left: Math.min(menu.x, window.innerWidth - 210),
        top: Math.min(menu.y, window.innerHeight - 180),
      }}
      onClick={e => e.stopPropagation()}
      onKeyDown={handleMenuArrowKeys}
    >
      <button
        type="button"
        role="menuitem"
        className="ade-menu-item"
        onClick={() => {
          library.createBlankCard(space.projectId, space.id);
          onClose();
        }}
      >
        <SquarePen size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">New chat here</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="ade-menu-item"
        onClick={() => {
          onStartRename(space.id, space.name);
          onClose();
        }}
      >
        <Pencil size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">Rename</span>
      </button>
      <button
        type="button"
        className="ade-menu-item ade-menu-item-danger"
        disabled={spaceBusy}
        onClick={() => {
          if (spaceBusy) return;
          library.deleteSpace(space.id);
          onClose();
        }}
      >
        <Trash2 size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">Delete space</span>
        {spaceBusy && <span className="ade-menu-item-detail">Still running</span>}
      </button>
    </div>
  );
}

export function SidebarShareConfirmModal({
  target,
  onCancel,
  onConfirm,
}: {
  target: ShareConfirmTarget;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <div className="ade-modal-backdrop" onClick={onCancel}>
      <div
        role="dialog"
        aria-modal="true"
        className="ade-confirm-dialog"
        onClick={e => e.stopPropagation()}
      >
        <h3 className="ade-confirm-title">Share chat with team</h3>
        <p className="ade-confirm-desc">
          Share &ldquo;{target.title}&rdquo;? Teammates on this Cloud Computer will be able to read
          its transcript, fork it, or take over.
        </p>
        <div className="ade-confirm-actions">
          <button type="button" className="ade-btn ade-btn-secondary" onClick={onCancel}>
            Cancel
          </button>
          <button type="button" className="ade-btn ade-btn-primary" onClick={onConfirm}>
            Share with team
          </button>
        </div>
      </div>
    </div>
  );
}

export function SidebarDeleteMachineModal({
  target,
  deleting,
  onCancel,
  onConfirm,
}: {
  target: CloudMachineCatalogItem;
  deleting: boolean;
  onCancel: () => void;
  onConfirm: () => Promise<void>;
}) {
  const { getIdentity } = useAdeRuntime();
  return (
    <div className="ade-modal-backdrop" onClick={() => !deleting && onCancel()}>
      <div
        role="dialog"
        aria-modal="true"
        className="ade-confirm-dialog"
        onClick={e => e.stopPropagation()}
      >
        <h3 className="ade-confirm-title">Delete cloud computer</h3>
        <p className="ade-confirm-desc">
          Delete &ldquo;{getIdentity(target.id).name || target.name}&rdquo;? Its files, chat
          history, and cloud environment will be permanently removed for everyone.
        </p>
        <div className="ade-confirm-actions">
          <button
            type="button"
            className="ade-btn ade-btn-secondary"
            disabled={deleting}
            onClick={onCancel}
          >
            Cancel
          </button>
          <button
            type="button"
            className="ade-btn ade-btn-danger"
            disabled={deleting}
            onClick={() => void onConfirm()}
          >
            {deleting ? 'Deleting…' : 'Delete computer'}
          </button>
        </div>
      </div>
    </div>
  );
}
