'use client';

import React, { useRef, useState } from 'react';
import {
  Check,
  History,
  LayoutGrid,
  List,
  ListTree,
  Monitor,
  MoreHorizontal,
  Settings,
  Shield,
  SlidersHorizontal,
} from 'lucide-react';
import { ComputerMark } from '../computer/ComputerMark';
import { computerPower } from '../computer/power';
import { useAdeRuntime } from '../store/adeRuntime';
import { updateWorkspacePreferences, useWorkspacePreferences, type AdeFilesViewMode } from '@/lib/workspacePreferences';
import { useAdeI18n } from '../i18n';
import { AdeMenu, useAdeMenuDismiss } from '../menu/AdeMenu';

/** Exact port of Rust `assets/icons/sidebar-drawer-collapse.svg` (»). */
export function DrawerCollapseIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ display: 'block', flexShrink: 0 }}
    >
      <path d="M6.75 7.25 11.5 12l-4.75 4.75" />
      <path d="M12.5 7.25 17.25 12l-4.75 4.75" />
    </svg>
  );
}

/** Exact port of Rust `assets/icons/sidebar-drawer-expand.svg` («). */
export function DrawerExpandIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.65}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ display: 'block', flexShrink: 0 }}
    >
      <path d="M11.5 7.25 6.75 12l4.75 4.75" />
      <path d="M17.25 7.25 12.5 12l4.75 4.75" />
    </svg>
  );
}

function DrawerActionsMenu({
  left,
  fileMenu,
  filesView,
  historyActive,
  accessActive,
  settingsActive,
  screenNeedsActivate,
  canManage,
  onSelectView,
  onOpenSurface,
  onOpenProjectSettings,
  onCollapse,
}: {
  left: number;
  fileMenu: boolean;
  filesView: AdeFilesViewMode;
  historyActive: boolean;
  accessActive: boolean;
  settingsActive: boolean;
  screenNeedsActivate: boolean;
  canManage: boolean;
  onSelectView: (mode: AdeFilesViewMode) => void;
  onOpenSurface: (surface: 'history' | 'access' | 'settings' | 'screen') => void;
  onOpenProjectSettings: () => void;
  onCollapse: () => void;
}) {
  const { t } = useAdeI18n();
  const { adeShowHiddenFiles } = useWorkspacePreferences();
  return (
    <AdeMenu
      className="ade-drawer-menu"
      label={t('dr.computerActions')}
      style={{ left: `min(${left}px, 100% - var(--ade-actions-width) - 8px)` }}
    >
      {fileMenu && (
        <>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={filesView === 'icons'}
            className="ade-menu-item"
            onClick={() => onSelectView('icons')}
          >
            <LayoutGrid size={14} strokeWidth={1.7} />
            <span className="ade-menu-item-label">{t('dr.icons')}</span>
            {filesView === 'icons' && <Check size={13} strokeWidth={2} />}
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={filesView === 'list'}
            className="ade-menu-item"
            onClick={() => onSelectView('list')}
          >
            <List size={14} strokeWidth={1.7} />
            <span className="ade-menu-item-label">{t('dr.list')}</span>
            {filesView === 'list' && <Check size={13} strokeWidth={2} />}
          </button>
          <button
            type="button"
            role="menuitemradio"
            aria-checked={filesView === 'outline'}
            className="ade-menu-item"
            onClick={() => onSelectView('outline')}
          >
            <ListTree size={14} strokeWidth={1.7} />
            <span className="ade-menu-item-label">{t('dr.outline')}</span>
            {filesView === 'outline' && <Check size={13} strokeWidth={2} />}
          </button>
          <button
            type="button"
            role="menuitemcheckbox"
            aria-checked={adeShowHiddenFiles}
            className="ade-menu-item"
            onClick={() => updateWorkspacePreferences({ adeShowHiddenFiles: !adeShowHiddenFiles })}
          >
            <span className="ade-menu-item-label">{t('dr.showHidden')}</span>
            {adeShowHiddenFiles && <Check size={13} strokeWidth={2} />}
          </button>
          <div className="ade-menu-divider" />
        </>
      )}
      <button type="button" role="menuitem" className="ade-menu-item" onClick={() => onOpenSurface('history')}>
        <History size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">{t('dr.history')}</span>
        {historyActive && <Check size={13} strokeWidth={2} />}
      </button>
      <button type="button" role="menuitem" className="ade-menu-item" onClick={() => onOpenSurface('access')}>
        <Shield size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">{t('dr.access')}</span>
        {accessActive && <Check size={13} strokeWidth={2} />}
      </button>
      <button type="button" role="menuitem" className="ade-menu-item" onClick={() => onOpenSurface('settings')}>
        <Settings size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">{t('dr.machineSettings')}</span>
        {settingsActive && <Check size={13} strokeWidth={2} />}
      </button>
      {(screenNeedsActivate || canManage) && <div className="ade-menu-divider" />}
      {screenNeedsActivate && (
        <button type="button" role="menuitem" className="ade-menu-item" onClick={() => onOpenSurface('screen')}>
          <Monitor size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">{t('dr.activateScreen')}</span>
        </button>
      )}
      {canManage && (
        <button type="button" role="menuitem" className="ade-menu-item" onClick={onOpenProjectSettings}>
          <SlidersHorizontal size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">{t('dr.projectSettings')}</span>
        </button>
      )}
      <div className="ade-menu-divider" />
      <button type="button" role="menuitem" className="ade-menu-item" onClick={onCollapse}>
        <DrawerCollapseIcon size={14} />
        <span className="ade-menu-item-label">{t('dr.hideRight')}</span>
      </button>
    </AdeMenu>
  );
}

/**
 * The closed drawer's toggle in the bench band: the computer's mark, which
 * turns into « on hover (desktop `agent_bench/header.rs`).
 */
export function DrawerToggleChip() {
  const { t } = useAdeI18n();
  const { library, pool, dark, activeMachine, getIdentity, getMachineSummary } = useAdeRuntime();
  const [hovered, setHovered] = useState(false);
  if (!activeMachine) return null;
  const identity = getIdentity(activeMachine.id);
  const summary = getMachineSummary(activeMachine.id);
  const live = pool.getComputeState(activeMachine.id).status === 'live';
  return (
    <button
      type="button"
      className="ade-drawer-expand-chip ade-chrome-trigger-enter"
      aria-label={t('shell.showRight')}
      title={t('shell.showRightShortcut')}
      data-hovered={hovered ? 'true' : 'false'}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onClick={() => {
        setHovered(false);
        library.setDrawerOpen(true);
      }}
    >
      <span className="ade-expand-chip-layer" data-visible={hovered ? 'false' : 'true'}>
        <ComputerMark
          shape={identity.shape}
          color={identity.color}
          size={18}
          dark={dark}
          busy={summary.running > 0}
        />
      </span>
      <span className="ade-expand-chip-layer" data-visible={hovered ? 'true' : 'false'}>
        <DrawerExpandIcon size={15} />
      </span>
      {live && <span className="ade-expand-corner-dot" data-hidden={hovered ? 'true' : 'false'} />}
    </button>
  );
}

/**
 * The computer's name chip that leads the drawer band; clicking it hides the
 * drawer, and hovering swaps the mark for » (desktop `context_drawer/header.rs`).
 */
function DrawerComputerChip() {
  const { t } = useAdeI18n();
  const { library, pool, dark, activeMachine, getIdentity, getMachineSummary } = useAdeRuntime();
  if (!activeMachine) return null;
  const identity = getIdentity(activeMachine.id);
  const summary = getMachineSummary(activeMachine.id);
  const power = computerPower(pool.getComputeState(activeMachine.id));
  const name = identity.name || activeMachine.name;
  const hint = `${name} · ${t(`pc.${power}`)} · ${t('dr.hideRightShortcut')}`;
  return (
    <button
      type="button"
      className="ade-drawer-computer-chip"
      aria-label={t('dr.hideRight')}
      title={hint}
      onClick={() => library.setDrawerOpen(false)}
    >
      <span className="ade-drawer-chip-icon">
        <span className="ade-drawer-chip-mark">
          <ComputerMark
            shape={identity.shape}
            color={identity.color}
            size={18}
            dark={dark}
            busy={summary.running > 0}
          />
        </span>
        <span className="ade-drawer-chip-collapse" aria-hidden="true">
          <DrawerCollapseIcon size={15} />
        </span>
      </span>
      <span className="ade-drawer-chip-name">{name}</span>
      {power === 'awake' && <span className="ade-live-dot" title={t('dr.running')} />}
    </button>
  );
}

// Rust context_drawer/header.rs keeps the computer and its actions together,
// with the resource tabs at the trailing edge.
export function ContextDrawerHeader({
  onOpenProjectSettings,
}: {
  onOpenProjectSettings: () => void;
}) {
  const { t } = useAdeI18n();
  const { library, libraryState, poolState, activeMachine } = useAdeRuntime();
  const [menuLeft, setMenuLeft] = useState<number | null>(null);
  const menuOpen = menuLeft !== null;
  const closeMenu = () => setMenuLeft(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useAdeMenuDismiss({ rootRef: menuRef, open: menuOpen, onDismiss: closeMenu });

  if (!activeMachine) return null;

  const screenFeature =
    poolState.sandbox[activeMachine.id]?.features.find(f => f.id === 'screen_stream') ?? null;
  const screenNeedsActivate = Boolean(screenFeature && !screenFeature.installed);
  const { surface, filesView } = libraryState.drawer;

  const filesActive = surface === 'files' || surface === 'preview' || surface === 'browser';
  const screenActive = surface === 'screen';
  const showScreen = screenActive || (activeMachine.canRun && screenFeature?.reason !== 'user_disabled');
  const historyActive = surface === 'history';
  const accessActive = surface === 'access';
  const settingsActive = surface === 'settings';
  const secondaryActive = historyActive || accessActive || settingsActive;

  return (
    <header className="ade-drawer-header">
      <DrawerComputerChip />

      <div className="ade-drawer-menu-anchor" ref={menuRef}>
        <button
          type="button"
          className="ade-drawer-more-btn"
          data-active={menuOpen || secondaryActive ? 'true' : 'false'}
          aria-label={t('dr.computerActions')}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          onClick={event => setMenuLeft(menuOpen ? null : event.currentTarget.offsetLeft)}
        >
          <MoreHorizontal size={15} strokeWidth={1.7} />
        </button>

        {menuOpen && (
          <DrawerActionsMenu
            left={menuLeft}
            fileMenu={surface === 'files'}
            filesView={filesView}
            historyActive={historyActive}
            accessActive={accessActive}
            settingsActive={settingsActive}
            screenNeedsActivate={showScreen && screenNeedsActivate && activeMachine.canRun}
            canManage={activeMachine.canManage}
            onSelectView={mode => {
              library.setFilesView(mode);
              library.openDrawerSurface('files');
              closeMenu();
            }}
            onOpenSurface={next => {
              // Activation belongs to the screen pane, after entitlement checks and confirmation.
              library.openDrawerSurface(next);
              closeMenu();
            }}
            onOpenProjectSettings={() => {
              closeMenu();
              onOpenProjectSettings();
            }}
            onCollapse={() => {
              closeMenu();
              library.setDrawerOpen(false);
            }}
          />
        )}
      </div>

      <nav className="ade-drawer-tabs" aria-label={t('dr.surfaces')}>
        {showScreen && (
          <button
            type="button"
            className="ade-drawer-tab"
            aria-pressed={screenActive}
            data-selected={screenActive ? 'true' : 'false'}
            onClick={() => library.openDrawerSurface('screen')}
          >
            {t('dr.screen')}
          </button>
        )}
        <button
          type="button"
          className="ade-drawer-tab"
          aria-pressed={filesActive}
          data-selected={filesActive ? 'true' : 'false'}
          onClick={() => library.openDrawerSurface('files')}
        >
          {t('dr.files')}
        </button>
      </nav>
    </header>
  );
}
