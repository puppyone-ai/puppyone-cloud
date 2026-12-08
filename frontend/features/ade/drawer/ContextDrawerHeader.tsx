'use client';

import React, { useEffect, useRef, useState } from 'react';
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
import { useAdeRuntime } from '../store/adeRuntime';
import type { AdeFilesViewMode } from '@/lib/workspacePreferences';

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
  return (
    <div className="ade-popover-menu ade-drawer-menu" role="menu">
      <button type="button" className="ade-menu-item" onClick={() => onSelectView('icons')}>
        <LayoutGrid size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">Icons</span>
        {filesView === 'icons' && <Check size={13} strokeWidth={2} />}
      </button>
      <button type="button" className="ade-menu-item" onClick={() => onSelectView('list')}>
        <List size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">List</span>
        {filesView === 'list' && <Check size={13} strokeWidth={2} />}
      </button>
      <button type="button" className="ade-menu-item" onClick={() => onSelectView('outline')}>
        <ListTree size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">Outline</span>
        {filesView === 'outline' && <Check size={13} strokeWidth={2} />}
      </button>
      <div className="ade-menu-divider" />
      <button type="button" className="ade-menu-item" onClick={() => onOpenSurface('history')}>
        <History size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">History</span>
        {historyActive && <Check size={13} strokeWidth={2} />}
      </button>
      <button type="button" className="ade-menu-item" onClick={() => onOpenSurface('access')}>
        <Shield size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">Access</span>
        {accessActive && <Check size={13} strokeWidth={2} />}
      </button>
      <button type="button" className="ade-menu-item" onClick={() => onOpenSurface('settings')}>
        <Settings size={14} strokeWidth={1.7} />
        <span className="ade-menu-item-label">Cloud Computer settings</span>
        {settingsActive && <Check size={13} strokeWidth={2} />}
      </button>
      {(screenNeedsActivate || canManage) && <div className="ade-menu-divider" />}
      {screenNeedsActivate && (
        <button type="button" className="ade-menu-item" onClick={() => onOpenSurface('screen')}>
          <Monitor size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">Activate Screen</span>
        </button>
      )}
      {canManage && (
        <button type="button" className="ade-menu-item" onClick={onOpenProjectSettings}>
          <SlidersHorizontal size={14} strokeWidth={1.7} />
          <span className="ade-menu-item-label">Project settings</span>
        </button>
      )}
      <div className="ade-menu-divider" />
      <button type="button" className="ade-menu-item" onClick={onCollapse}>
        <DrawerCollapseIcon size={14} />
        <span className="ade-menu-item-label">Hide right sidebar</span>
      </button>
    </div>
  );
}

/**
 * Exact port of Rust `right_sidebar/context_drawer/header.rs` (40px Row-1, 1px bottom divider):
 * `[ComputerMark 18px ↔ »] [ComputerName] [•]   Files  Screen         ···`
 */
export function ContextDrawerHeader({
  onOpenProjectSettings,
}: {
  onOpenProjectSettings: () => void;
}) {
  const {
    library,
    libraryState,
    pool,
    poolState,
    dark,
    activeMachine,
    getIdentity,
    getMachineSummary,
    pushNotice,
  } = useAdeRuntime();
  const [chipHovered, setChipHovered] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (event: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [menuOpen]);

  if (!activeMachine) return null;

  const identity = getIdentity(activeMachine.id);
  const displayName = identity.name || activeMachine.name;
  const compute = pool.getComputeState(activeMachine.id);
  const summary = getMachineSummary(activeMachine.id);
  const screenFeature =
    poolState.sandbox[activeMachine.id]?.features.find(f => f.id === 'screen_stream') ?? null;
  const screenNeedsActivate = Boolean(screenFeature && !screenFeature.installed);
  const { surface, filesView } = libraryState.drawer;

  const filesActive = surface === 'files' || surface === 'preview';
  const screenActive = surface === 'screen';
  const browserActive = surface === 'browser';
  const historyActive = surface === 'history';
  const accessActive = surface === 'access';
  const settingsActive = surface === 'settings';
  const secondaryActive = historyActive || accessActive || settingsActive;

  return (
    <header className="ade-drawer-header">
      <button
        type="button"
        className="ade-drawer-computer-chip"
        aria-label="Hide right sidebar"
        title="Hide right sidebar (⌘J)"
        onMouseEnter={() => setChipHovered(true)}
        onMouseLeave={() => setChipHovered(false)}
        onClick={() => {
          setChipHovered(false);
          library.setDrawerOpen(false);
        }}
      >
        <span className="ade-drawer-chip-icon">
          {chipHovered ? (
            <DrawerCollapseIcon size={15} />
          ) : (
            <ComputerMark
              shape={identity.shape}
              color={identity.color}
              size={18}
              dark={dark}
              busy={summary.running > 0}
            />
          )}
        </span>
        <span className="ade-drawer-chip-name">{displayName}</span>
        {compute.status === 'live' && <span className="ade-live-dot" title="Running" />}
      </button>

      <nav className="ade-drawer-tabs" aria-label="Computer surfaces">
        <button
          type="button"
          className="ade-drawer-tab"
          data-selected={filesActive ? 'true' : 'false'}
          onClick={() => library.openDrawerSurface('files')}
        >
          Files
        </button>
        <button
          type="button"
          className="ade-drawer-tab"
          data-selected={screenActive ? 'true' : 'false'}
          onClick={() => library.openDrawerSurface('screen')}
        >
          Screen
        </button>
        {libraryState.drawer.browserUrl && (
          <button
            type="button"
            className="ade-drawer-tab"
            data-selected={browserActive ? 'true' : 'false'}
            onClick={() => library.openDrawerSurface('browser')}
          >
            Browser
          </button>
        )}
      </nav>

      <div className="ade-drawer-header-spacer" />

      <div className="ade-drawer-menu-anchor" ref={menuRef}>
        <button
          type="button"
          className="ade-drawer-more-btn"
          data-active={menuOpen || secondaryActive ? 'true' : 'false'}
          aria-label="Computer actions"
          onClick={() => setMenuOpen(o => !o)}
        >
          <MoreHorizontal size={15} strokeWidth={1.7} />
        </button>

        {menuOpen && (
          <DrawerActionsMenu
            filesView={filesView}
            historyActive={historyActive}
            accessActive={accessActive}
            settingsActive={settingsActive}
            screenNeedsActivate={screenNeedsActivate}
            canManage={activeMachine.canManage}
            onSelectView={mode => {
              library.setFilesView(mode);
              library.openDrawerSurface('files');
              setMenuOpen(false);
            }}
            onOpenSurface={next => {
              if (next === 'screen' && screenNeedsActivate) {
                library.openDrawerSurface('screen');
                void pool
                  .updateSandboxSettings(activeMachine.id, {
                    desktop: true,
                    screen_stream: true,
                    apply_now: true,
                  })
                  .catch(err => {
                    pushNotice(
                      err instanceof Error ? err.message : 'Could not activate screen.',
                      'error',
                    );
                  });
              } else {
                library.openDrawerSurface(next);
              }
              setMenuOpen(false);
            }}
            onOpenProjectSettings={() => {
              setMenuOpen(false);
              onOpenProjectSettings();
            }}
            onCollapse={() => {
              setMenuOpen(false);
              library.setDrawerOpen(false);
            }}
          />
        )}
      </div>
    </header>
  );
}
