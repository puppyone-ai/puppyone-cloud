'use client';

import React, { useCallback, useRef, useState } from 'react';
import { Check, ChevronDown, Plus, Sparkles } from 'lucide-react';
import { ComputerMark } from '../computer/ComputerMark';
import { AdeSpinner } from '../loading/AdeLoadingMark';
import { computerBannerSurfaceCss } from '../computer/computerShapes';
import { LiveryBanner } from '../livery/LiveryBanner';
import { resolveBannerStyle } from '../livery/liveryHelpers';
import { memberAvatarColor, memberAvatarInitial } from '../livery/liveryEngine';
import { useAdeRuntime } from '../store/adeRuntime';
import type { WorkbenchMemberPresence } from '../types';
import { useAdeI18n } from '../i18n';
import { useAdeMenuDismiss, walkAdeMenu } from '../menu/AdeMenu';

export interface PlaceTrayProps {
  projectId: string;
  onSelectProject: (nextProjectId: string) => void;
}

function PlacePickerMenu({
  effectiveId,
  onSelectProject,
  onClose,
}: {
  effectiveId: string;
  onSelectProject: (nextProjectId: string) => void;
  onClose: () => void;
}) {
  const { t } = useAdeI18n();
  const {
    machineRows,
    getIdentity,
    pool,
    dark,
    setNewMachineOpen,
  } = useAdeRuntime();
  return (
    <div className="ade-place-menu" role="menu" aria-label={t('place.where')} onKeyDown={walkAdeMenu}>
      {machineRows.map(row => {
        if (row.kind === 'creation') {
          const { shape, color, name, error } = row.creation;
          return (
            <button
              key={row.key}
              type="button"
              role="menuitem"
              className="ade-place-menu-row ade-place-menu-creating"
              onClick={() => {
                onClose();
                setNewMachineOpen(true);
              }}
            >
              <ComputerMark shape={shape} color={color} size={16} dark={dark} busy={!error} />
              <span className="ade-place-menu-name-wrap">
                <span className="ade-place-menu-name">{name}</span>
                {!error && <AdeSpinner size={11} ariaLabel={t('place.creating')} />}
              </span>
              <span className="ade-place-menu-creating-tag">{error ? t('sb.failed') : t('place.creatingMore')}</span>
            </button>
          );
        }
        const m = row.machine;
        const mId = getIdentity(m.id);
        const mState = pool.getComputeState(m.id);
        const selected = m.id === effectiveId;
        return (
          <button
            key={m.id}
            type="button"
            role="menuitem"
            className="ade-place-menu-row"
            data-selected={selected ? 'true' : 'false'}
            onClick={() => {
              onSelectProject(m.id);
              onClose();
            }}
          >
            <ComputerMark
              shape={mId.shape}
              color={mId.color}
              size={16}
              dark={dark}
              busy={mState.status === 'connecting'}
            />
            <span className="ade-place-menu-name-wrap">
              <span className="ade-place-menu-name">{mId.name || m.name}</span>
              {m.spaceLabel && <span className="ade-space-label">{m.spaceLabel}</span>}
              {mState.status === 'connecting' && (
                <AdeSpinner size={11} ariaLabel={t('place.connecting')} />
              )}
              {mState.status === 'live' && <span className="ade-live-dot" title={t('place.running')} />}
              {mState.status === 'failed' && <span className="ade-failed-dot" title={mState.message} />}
            </span>
            {selected && (
              <Check
                size={15}
                strokeWidth={1.9}
                style={{ color: 'var(--po-text)', marginLeft: 6, flexShrink: 0 }}
              />
            )}
          </button>
        );
      })}
      <button
        type="button"
        role="menuitem"
        className="ade-place-menu-row ade-place-menu-action"
        onClick={() => {
          onClose();
          setNewMachineOpen(true);
        }}
      >
        <span className="ade-place-menu-plus-slot">
          <Plus size={14} strokeWidth={1.7} />
        </span>
        <span className="ade-place-menu-action-label">{t('newCloudMachine')}</span>
      </button>
    </div>
  );
}

function PresencePopover({
  displayName,
  currentUserId,
  onlineMembers,
  awayCount,
  onCustomize,
}: {
  displayName: string;
  currentUserId: string | null;
  onlineMembers: readonly WorkbenchMemberPresence[];
  awayCount: number;
  onCustomize: () => void;
}) {
  const { t } = useAdeI18n();
  return (
    <div className="ade-presence-popover">
      <div className="ade-presence-popover-header">
        <span className="ade-presence-popover-title">On {displayName} now</span>
        <span className="ade-presence-popover-count">{onlineMembers.length} online</span>
      </div>
      <div className="ade-presence-popover-list">
        {onlineMembers.map(member => {
          const isYou = Boolean(currentUserId && member.user_id === currentUserId);
          return (
            <div key={member.user_id} className="ade-presence-popover-row">
              <span
                className="ade-presence-face ade-presence-face-lg"
                style={{ backgroundColor: memberAvatarColor(member.user_id) }}
              >
                {memberAvatarInitial(member.display_name, member.email)}
              </span>
              <div className="ade-presence-popover-meta">
                <div className="ade-presence-popover-name-row">
                  <span className="ade-presence-popover-name">
                    {member.display_name || member.email || t('place.member')}
                  </span>
                  {isYou && <span className="ade-presence-you-tag">· You</span>}
                </div>
                <div className="ade-presence-popover-sub">
                  <span className="ade-live-dot" />
                  <span>{member.doing || member.active_path || t('place.online')}</span>
                </div>
              </div>
            </div>
          );
        })}
      </div>
      {awayCount > 0 && (
        <>
          <div className="ade-menu-divider" />
          <div className="ade-presence-away-row">{awayCount} away</div>
        </>
      )}
      <div className="ade-menu-divider" />
      <button type="button" className="ade-presence-customize-btn" onClick={onCustomize}>
        <Sparkles size={14} strokeWidth={1.7} />
        <span>{t('place.livery')}</span>
      </button>
    </div>
  );
}

function PresenceBareFaces({
  displayName,
  onlineMembers,
  onClick,
}: {
  displayName: string;
  onlineMembers: readonly WorkbenchMemberPresence[];
  onClick: () => void;
}) {
  const { t } = useAdeI18n();
  if (onlineMembers.length === 0) return null;
  const visibleFaces = onlineMembers.slice(0, 3);
  const overflowCount = Math.max(0, onlineMembers.length - visibleFaces.length);
  const label = t('place.onNow', { computer: displayName, n: onlineMembers.length });

  return (
    <button
      type="button"
      className="ade-presence-bare"
      aria-label={label}
      title={label}
      onClick={onClick}
    >
      {visibleFaces.map(member => (
        <span
          key={member.user_id}
          className="ade-presence-face"
          data-working={member.working ? 'true' : 'false'}
          style={{
            backgroundColor: member.avatar_url
              ? 'transparent'
              : memberAvatarColor(member.user_id),
          }}
        >
          {member.avatar_url ? (
            <img src={member.avatar_url} alt="" className="ade-presence-face-img" />
          ) : (
            memberAvatarInitial(member.display_name, member.email)
          )}
        </span>
      ))}
      {overflowCount > 0 && <span className="ade-presence-overflow">+{overflowCount}</span>}
    </button>
  );
}

/** Exact port of Rust `app/agent_bench/{view.rs, place.rs}` 48px tucked banner tray. */
export function PlaceTray({ projectId, onSelectProject }: PlaceTrayProps) {
  const { t } = useAdeI18n();
  const { machines, activeMachine, getIdentity, getPresence, pool, dark, enterComputer, userId } = useAdeRuntime();
  const [menuOpen, setMenuOpen] = useState(false);
  const [presenceOpen, setPresenceOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  const closeMenu = useCallback(() => setMenuOpen(false), []);
  const closePresence = useCallback(() => setPresenceOpen(false), []);
  useAdeMenuDismiss({ rootRef: wrapRef, open: menuOpen, onDismiss: closeMenu });
  useAdeMenuDismiss({ rootRef: wrapRef, open: presenceOpen, onDismiss: closePresence, autoFocus: false });

  const machine = machines.find(m => m.id === projectId) ?? activeMachine;
  const effectiveId = machine?.id ?? projectId;
  const identity = getIdentity(effectiveId);
  const displayName = [identity.name || machine?.name || t('place.cloudComputer'), machine?.spaceLabel].filter(Boolean).join(' · ');
  const compute = pool.getComputeState(effectiveId);
  const presence = getPresence(effectiveId);
  const allMembers = presence?.members ?? [];
  const onlineMembers = allMembers.filter(m => m.here);
  const awayCount = Math.max(0, allMembers.length - onlineMembers.length);
  const style = resolveBannerStyle(identity.banner, dark, computerBannerSurfaceCss);

  return (
    <div ref={wrapRef} className="ade-place-tray-wrap">
      <div className="ade-place-tray-strip" style={{ background: style.stripBg }}>
        {identity.banner.kind === 'livery' && (
          <LiveryBanner
            family={identity.banner.family}
            seed={identity.banner.seed}
            members={presence?.starMembers}
            activityBuckets={presence?.activityBuckets}
            edgeScrim
          />
        )}

        <div className="ade-place-tray-row">
          <button
            type="button"
            className="ade-place-trigger"
            data-open={menuOpen ? 'true' : 'false'}
            style={{
              color: style.fgColor,
              fontWeight: style.isLivery ? 500 : 400,
              ['--ade-place-hover' as string]: style.hoverBg,
            }}
            onClick={() => {
              setPresenceOpen(false);
              setMenuOpen(o => !o);
            }}
          >
            <span
              key={`${effectiveId}:${identity.shape}:${identity.color}`}
              className="ade-place-mark-swap"
            >
              <ComputerMark
                shape={identity.shape}
                color={identity.color}
                size={16}
                dark={style.isDarkSurface}
                inkOverride={style.iconInk}
              />
            </span>
            <span className="ade-place-trigger-name">{displayName}</span>
            {compute.status === 'live' && <span className="ade-live-dot" title={t('place.running')} />}
            {compute.status === 'connecting' && (
              <span style={{ color: style.mutedColor, display: 'inline-flex' }}>
                <AdeSpinner size={11} ariaLabel={t('place.connecting')} />
              </span>
            )}
            <ChevronDown size={12} strokeWidth={1.9} style={{ color: style.mutedColor, flexShrink: 0 }} />
          </button>

          <PresenceBareFaces
            displayName={displayName}
            onlineMembers={onlineMembers}
            onClick={() => {
              setMenuOpen(false);
              setPresenceOpen(o => !o);
            }}
          />
        </div>
      </div>

      {menuOpen && (
        <PlacePickerMenu
          effectiveId={effectiveId}
          onSelectProject={onSelectProject}
          onClose={closeMenu}
        />
      )}

      {presenceOpen && (
        <PresencePopover
          displayName={displayName}
          currentUserId={userId}
          onlineMembers={onlineMembers}
          awayCount={awayCount}
          onCustomize={() => {
            setPresenceOpen(false);
            enterComputer(effectiveId, { openSurface: 'settings', settingsSubview: 'appearance' });
          }}
        />
      )}
    </div>
  );
}
