'use client';

import { setLeftSidebarLayout } from '@/lib/workspacePreferences';
import { ADE_DRAWER_WIDTH, GRID_SIDEBAR_WIDTH } from '../store/libraryPersistence';

import React, { useEffect, useRef, useState } from 'react';
import { createOrganization } from '@/lib/organizationsApi';
import {
  ArrowLeft,
  Check,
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
import { spaceDisplayName } from '../store/machineCatalog';
import { useAdeI18n } from '../i18n';
import { AdeSubmenu } from '../menu/AdeSubmenu';
import { AdeFloatingMenu, AdeMenu, useAdeMenuDismiss } from '../menu/AdeMenu';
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

function AccountAvatar() {
  const { userId, userEmail, userName, userAvatarUrl } = useAdeRuntime();
  return (
    <span
      className="ade-account-avatar"
      aria-hidden="true"
      style={{
        backgroundColor: userAvatarUrl ? 'transparent' : memberAvatarColor(userId ?? userEmail ?? 'user'),
      }}
    >
      {userAvatarUrl ? (
        <img src={userAvatarUrl} alt="" className="ade-account-avatar-img" />
      ) : (
        memberAvatarInitial(userName, userEmail)
      )}
    </span>
  );
}

function planName(plan: string | undefined) {
  if (['plus', 'personal', 'team_v2'].includes(plan ?? '')) return 'Pro';
  if (['business', 'pro', 'team', 'enterprise_v2', 'enterprise'].includes(plan ?? '')) return 'Team';
  return plan === 'free' ? 'Free' : null;
}

function NewOrganization({ select }: { select: (id: string) => void }) {
  const { t } = useAdeI18n();
  const { orgs, refreshOrgs } = useAdeRuntime();
  const [name, setName] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [created, setCreated] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  // Re-read membership before activating the new organization. Closing the
  // menu while this is in flight must not change the user's selection later.
  useEffect(() => {
    if (created && orgs.some(org => org.id === created)) select(created);
  }, [created, orgs, select]);

  if (name === null) return (
    <button type="button" role="menuitem" className="ade-menu-item" onClick={() => setName('')}>
      <Plus size={14} /><span className="ade-menu-item-label">{t('sb.newOrg')}</span>
    </button>
  );
  return (
    <form className="ade-account-menu-header" onSubmit={async event => {
      event.preventDefault();
      if (!name.trim() || pending) return;
      setPending(true);
      setFailed(false);
      try {
        if (!created) setCreated((await createOrganization(name.trim())).id);
        await refreshOrgs();
      } catch {
        setFailed(true);
      } finally {
        setPending(false);
      }
    }}>
      <div className="ade-collab-input-row">
        <input autoFocus className="ade-collab-email-input" value={name} disabled={pending || !!created}
          aria-label={t('sb.orgName')} placeholder={t('sb.orgName')} onChange={e => setName(e.target.value)} />
        <button type="submit" className="ade-btn ade-btn-secondary" disabled={!name.trim() || pending}>
          {created ? t('sb.refreshOrg') : t('dr.create')}
        </button>
      </div>
      {failed && <span role="alert">{t('sb.orgFailed')}</span>}
    </form>
  );
}

export function SidebarAccountFooter({
  accountMenuOpen,
  onToggleMenu,
  onCloseMenu,
  compact = false,
}: {
  accountMenuOpen: boolean;
  onToggleMenu: () => void;
  onCloseMenu: () => void;
  /** The collapsed rail: the avatar alone, the menu opening to its right. */
  compact?: boolean;
}) {
  const { t } = useAdeI18n();
  const {
    library,
    userEmail,
    userName,
    signOut,
    openSettings,
  } = useAdeRuntime();
  const footerRef = useRef<HTMLDivElement>(null);
  useAdeMenuDismiss({ rootRef: footerRef, open: accountMenuOpen, onDismiss: onCloseMenu });
  const { orgs, currentOrg, switchOrg, goHome, userId } = useAdeRuntime();
  const selectedId = currentOrg?.id;
  const accountLabel = currentOrg ? spaceDisplayName(currentOrg, t('sb.personal')) : t('sb.account');
  const selectOrganization = (id: string) => {
    onCloseMenu();
    if (id !== selectedId && orgs.some(org => org.id === id) && goHome()) switchOrg(id);
  };

  return (
    <div ref={footerRef} className="ade-sidebar-footer" data-compact={compact ? 'true' : undefined}>
      <button
        type="button"
        className="ade-account-footer-btn"
        aria-haspopup="menu"
        aria-expanded={accountMenuOpen}
        aria-label={compact ? accountLabel : undefined}
        title={compact ? accountLabel : undefined}
        onClick={onToggleMenu}
      >
        <AccountAvatar />
        {!compact && <span className="ade-account-label">{accountLabel}</span>}
      </button>
      {!compact && (
        <button
          type="button"
          className="ade-chrome-toggle-btn"
          aria-label={t('sb.accountSettings')}
          title={t('sb.accountSettings')}
          onClick={() => {
            onCloseMenu();
            openSettings('account');
          }}
        >
          <Settings size={15} strokeWidth={1.7} />
        </button>
      )}

      {accountMenuOpen && (
        <AdeMenu className="ade-account-popover" label={t('sb.account')}>
          {(userEmail || userName) && (
            <>
              <div className="ade-account-menu-header">
                {userName && <div className="ade-account-menu-name">{userName}</div>}
                {userEmail && <div className="ade-account-menu-email">{userEmail}</div>}
              </div>
              <div className="ade-menu-divider" />
            </>
          )}
          <div className="ade-menu-section-title">{t('sb.spaces')}</div>
          {orgs.map(org => (
            <button
              key={org.id}
              type="button"
              role="menuitemradio"
              aria-label={spaceDisplayName(org, t('sb.personal'))}
              aria-checked={selectedId === org.id}
              className="ade-menu-item"
              onClick={() => selectOrganization(org.id)}
            >
              <Users size={14} strokeWidth={1.7} />
              <span className="ade-menu-item-label">{spaceDisplayName(org, t('sb.personal'))}</span>
              <span className="ade-account-menu-email">{planName(org.billing_plan_id ?? undefined)}</span>
              {selectedId === org.id && <Check size={13} strokeWidth={2} />}
            </button>
          ))}
          <NewOrganization key={userId} select={selectOrganization} />
          <div className="ade-menu-divider" />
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
            <span className="ade-menu-item-label">{t('sb.experimental')}</span>
          </button>
          <button
            type="button"
            role="menuitem"
            className="ade-menu-item"
            onClick={() => {
              onCloseMenu();
              setLeftSidebarLayout('computer_grid');
              library.setSidebarWidth(GRID_SIDEBAR_WIDTH);
              library.setDrawerWidth(ADE_DRAWER_WIDTH);
              library.setSidebarCollapsed(false);
            }}
          >
            <SlidersHorizontal size={14} strokeWidth={1.7} />
            <span className="ade-menu-item-label">{t('sb.desktopLayout')}</span>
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
            <span className="ade-menu-item-label">{t('sb.appearance')}</span>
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
            <span className="ade-menu-item-label">{t('sb.accountSettings')}</span>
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
            <span className="ade-menu-item-label">{t('signOut')}</span>
          </button>
        </AdeMenu>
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
  const { t } = useAdeI18n();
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

  return (
    <AdeFloatingMenu x={x} y={y} label={t('sb.moreActions')} onDismiss={onClose}>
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
        <span className="ade-menu-item-label">{t('sb.rename')}</span>
      </button>

      <AdeSubmenu icon={<FolderInput size={14} strokeWidth={1.7} />} label={t('sb.moveTo')}>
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
            <span className="ade-menu-item-label">{t('sb.moveOut')}</span>
          </button>
        )}
        {(otherSpaces.length > 0 || card.spaceId) && <div className="ade-menu-divider" />}
        <button
          type="button"
          role="menuitem"
          className="ade-menu-item"
          onClick={() => {
            const sp = library.createSessionGroup(card.projectId, t('sb.newSpace'), card.id);
            onStartRename(sp.id, sp.name);
            onClose();
          }}
        >
          <Layers size={13} strokeWidth={1.7} />
          <span className="ade-menu-item-label">{t('sb.newSpaceMore')}</span>
        </button>
      </AdeSubmenu>

      {canToggleVis && primary?.remoteSessionId && (
        <button
          type="button"
          role="menuitem"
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
            {primary.visibility === 'project' ? t('sb.lockOnlyMe') : t('sb.shareTeam')}
          </span>
        </button>
      )}

      <div className="ade-menu-divider" />
      <button
        type="button"
        role="menuitem"
        className="ade-menu-item ade-menu-item-danger"
        disabled={busy}
        onClick={() => {
          if (busy) return;
          library.deleteCard(card.id);
          onClose();
        }}
      >
        <Trash2 size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">{t('delete')}</span>
        {busy && <span className="ade-menu-item-detail">{t('sb.stillRunning')}</span>}
      </button>
    </AdeFloatingMenu>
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
  const { t } = useAdeI18n();
  const { library, libraryState, machines, setNewMachineOpen, getSessionStatus, enterComputer, openNewChat } = useAdeRuntime();

  if (!menu) return null;

  if (menu.kind === 'machine') {
    const machine = machines.find(m => m.id === menu.projectId);
    if (!machine) return null;
    return (
      <AdeFloatingMenu x={menu.x} y={menu.y} label={machine.name} onDismiss={onClose}>
        <button
          type="button"
          role="menuitem"
          className="ade-menu-item"
          onClick={() => {
            enterComputer(machine.id, { openSurface: 'files' });
            onClose();
          }}
        >
          <FolderOpen size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">{t('sb.openFiles')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="ade-menu-item"
          disabled={!machine.canRun}
          onClick={() => {
            enterComputer(machine.id, { openSurface: 'screen' });
            onClose();
          }}
        >
          <Monitor size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">{t('sb.openScreen')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="ade-menu-item"
          onClick={() => {
            enterComputer(machine.id, { openSurface: 'settings' });
            onClose();
          }}
        >
          <Settings size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">{t('sb.computerSettings')}</span>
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
          role="menuitem"
          className="ade-menu-item"
          onClick={() => {
            openNewChat(machine.id, null);
            onClose();
          }}
        >
          <SquarePen size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">{t('newChat')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="ade-menu-item"
          onClick={() => {
            const space = library.createSessionGroup(machine.id, t('sb.newSpace'));
            onStartRename(space.id, space.name);
            onClose();
          }}
        >
          <Layers size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">{t('sb.newSpace')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="ade-menu-item"
          onClick={() => {
            setNewMachineOpen(true);
            onClose();
          }}
        >
          <Plus size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">{t('newCloudMachine')}</span>
        </button>
        <button
          type="button"
          role="menuitem"
          className="ade-menu-item"
          onClick={() => {
            onOpenCustomize(machine.id, menu.x, menu.y);
            onClose();
          }}
        >
          <SlidersHorizontal size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">{t('sb.customize')}</span>
        </button>
        {machine.canDelete && (
          <>
            <div className="ade-menu-divider" />
            <button
              type="button"
              role="menuitem"
              className="ade-menu-item ade-menu-item-danger"
              onClick={() => {
                onRequestDeleteMachine(machine);
                onClose();
              }}
            >
              <Trash2 size={14} strokeWidth={1.7} />
              <span className="ade-menu-item-label">{t('sb.deleteComputerMore')}</span>
            </button>
          </>
        )}
      </AdeFloatingMenu>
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
    <AdeFloatingMenu x={menu.x} y={menu.y} label={space.name} onDismiss={onClose}>
      <button
        type="button"
        role="menuitem"
        className="ade-menu-item"
        onClick={() => {
          openNewChat(space.projectId, space.id);
          onClose();
        }}
      >
        <SquarePen size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">{t('sb.newChatHere')}</span>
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
        <span className="ade-menu-item-label">{t('sb.rename')}</span>
      </button>
      <button
        type="button"
        role="menuitem"
        className="ade-menu-item ade-menu-item-danger"
        disabled={spaceBusy}
        onClick={() => {
          if (spaceBusy) return;
          library.deleteSessionGroup(space.id);
          onClose();
        }}
      >
        <Trash2 size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">{t('sb.deleteSpace')}</span>
        {spaceBusy && <span className="ade-menu-item-detail">{t('sb.stillRunning')}</span>}
      </button>
    </AdeFloatingMenu>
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
  const { t } = useAdeI18n();
  return (
    <div className="ade-modal-backdrop" onClick={onCancel}>
      <div
        role="dialog"
        aria-modal="true"
        className="ade-confirm-dialog"
        onClick={e => e.stopPropagation()}
      >
        <h3 className="ade-confirm-title">{t('sb.shareTitle')}</h3>
        <p className="ade-confirm-desc">{t('sb.shareDesc', { title: target.title })}</p>
        <div className="ade-confirm-actions">
          <button type="button" className="ade-btn ade-btn-secondary" onClick={onCancel}>
            {t('cancel')}
          </button>
          <button type="button" className="ade-btn ade-btn-primary" onClick={onConfirm}>
            {t('sb.shareTeam')}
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
  const { t } = useAdeI18n();
  const { getIdentity } = useAdeRuntime();
  return (
    <div className="ade-modal-backdrop" onClick={() => !deleting && onCancel()}>
      <div
        role="dialog"
        aria-modal="true"
        className="ade-confirm-dialog"
        onClick={e => e.stopPropagation()}
      >
        <h3 className="ade-confirm-title">{t('sb.deleteTitle')}</h3>
        <p className="ade-confirm-desc">
          {t('sb.deleteDesc', {
            name: [getIdentity(target.id).name || target.name, target.spaceLabel].filter(Boolean).join(' · '),
          })}
        </p>
        <div className="ade-confirm-actions">
          <button
            type="button"
            className="ade-btn ade-btn-secondary"
            disabled={deleting}
            onClick={onCancel}
          >
            {t('cancel')}
          </button>
          <button
            type="button"
            className="ade-btn ade-btn-danger"
            disabled={deleting}
            onClick={() => void onConfirm()}
          >
            {deleting ? t('sb.deleting') : t('sb.deleteComputer')}
          </button>
        </div>
      </div>
    </div>
  );
}
