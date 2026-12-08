'use client';

import React, { useCallback, useRef, useState } from 'react';
import { PanelLeft, Plus } from 'lucide-react';
import { computeSubtreeMinSize, countLeaves } from '../store/paneTree';
import { useAdeRuntime } from '../store/adeRuntime';
import { ComputerMark } from '../computer/ComputerMark';
import { DrawerExpandIcon } from '../drawer/ContextDrawerHeader';
import { AdeLoadingArea } from '../loading/AdeLoadingMark';
import { AdePane } from './AdePane';
import type { AdeCard, PaneNode } from '../types';
import { useAdeI18n } from '../i18n';

const MIN_PANE_WIDTH = 280;
const MIN_PANE_HEIGHT = 260;

function SplitTreeView({
  card,
  node,
  path,
  paneCount,
  isTopLeft,
  isTopRight,
  leadingChrome,
  trailingChrome,
}: {
  card: AdeCard;
  node: PaneNode;
  path: readonly number[];
  paneCount: number;
  isTopLeft: boolean;
  isTopRight: boolean;
  leadingChrome?: React.ReactNode;
  trailingChrome?: React.ReactNode;
}) {
  const { library } = useAdeRuntime();
  const containerRef = useRef<HTMLDivElement>(null);
  const firstRef = useRef<HTMLDivElement>(null);
  const secondRef = useRef<HTMLDivElement>(null);
  const [draggingSash, setDraggingSash] = useState(false);

  const handleSashMouseDown = useCallback(
    (axis: 'horizontal' | 'vertical', event: React.MouseEvent) => {
      event.preventDefault();
      const el = containerRef.current;
      if (!el || node.kind !== 'split') return;
      setDraggingSash(true);
      const rect = el.getBoundingClientRect();
      const totalPx = axis === 'horizontal' ? Math.max(1, rect.width) : Math.max(1, rect.height);
      const firstMin = computeSubtreeMinSize(node.first, MIN_PANE_WIDTH, MIN_PANE_HEIGHT);
      const secondMin = computeSubtreeMinSize(node.second, MIN_PANE_WIDTH, MIN_PANE_HEIGHT);
      const minFirstPx = axis === 'horizontal' ? firstMin.width : firstMin.height;
      const minSecondPx = axis === 'horizontal' ? secondMin.width : secondMin.height;
      const rawMinRatio = Math.max(0.08, minFirstPx / totalPx);
      const rawMaxRatio = Math.min(0.92, 1 - minSecondPx / totalPx);
      const minRatio = rawMinRatio <= rawMaxRatio ? rawMinRatio : 0.45;
      const maxRatio = rawMinRatio <= rawMaxRatio ? rawMaxRatio : 0.55;
      const initialRatio = node.ratio;
      let latestRatio = initialRatio;
      let rafId = 0;

      const applyFlex = () => {
        rafId = 0;
        if (firstRef.current) firstRef.current.style.flex = `${latestRatio} 1 0%`;
        if (secondRef.current) secondRef.current.style.flex = `${1 - latestRatio} 1 0%`;
      };

      const cleanup = (commit: boolean) => {
        if (rafId) window.cancelAnimationFrame(rafId);
        setDraggingSash(false);
        window.removeEventListener('mousemove', onMove);
        window.removeEventListener('mouseup', onUp);
        window.removeEventListener('keydown', onKeyDown);
        if (commit) {
          library.setSplitRatio(card.id, path, latestRatio);
        } else {
          latestRatio = initialRatio;
          applyFlex();
        }
      };

      const onMove = (moveEvent: MouseEvent) => {
        const raw =
          axis === 'horizontal'
            ? (moveEvent.clientX - rect.left) / totalPx
            : (moveEvent.clientY - rect.top) / totalPx;
        latestRatio = Math.max(minRatio, Math.min(maxRatio, raw));
        if (!rafId) rafId = window.requestAnimationFrame(applyFlex);
      };
      const onUp = () => cleanup(true);
      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === 'Escape') cleanup(false);
      };
      window.addEventListener('mousemove', onMove);
      window.addEventListener('mouseup', onUp);
      window.addEventListener('keydown', onKeyDown);
    },
    [card.id, library, node, path],
  );

  if (node.kind === 'leaf') {
    const session = card.sessions.find(s => s.id === node.sessionId) ?? card.sessions[0];
    if (!session) return null;
    return (
      <AdePane
        card={card}
        session={session}
        paneCount={paneCount}
        focused={card.focusedSessionId === session.id}
        leadingChrome={isTopLeft ? leadingChrome : undefined}
        trailingChrome={isTopRight ? trailingChrome : undefined}
      />
    );
  }

  const isHorizontal = node.axis === 'horizontal';
  return (
    <div
      ref={containerRef}
      className="ade-split-container"
      data-axis={node.axis}
    >
      <div ref={firstRef} style={{ flex: `${node.ratio} 1 0%`, minWidth: 0, minHeight: 0, display: 'flex' }}>
        <SplitTreeView
          card={card}
          node={node.first}
          path={[...path, 0]}
          paneCount={paneCount}
          isTopLeft={isTopLeft}
          isTopRight={isHorizontal ? false : isTopRight}
          leadingChrome={leadingChrome}
          trailingChrome={trailingChrome}
        />
      </div>

      <div
        role="separator"
        aria-orientation={isHorizontal ? 'vertical' : 'horizontal'}
        className="ade-split-sash"
        data-axis={node.axis}
        data-dragging={draggingSash ? 'true' : 'false'}
        onMouseDown={e => handleSashMouseDown(node.axis, e)}
      />

      <div ref={secondRef} style={{ flex: `${1 - node.ratio} 1 0%`, minWidth: 0, minHeight: 0, display: 'flex' }}>
        <SplitTreeView
          card={card}
          node={node.second}
          path={[...path, 1]}
          paneCount={paneCount}
          isTopLeft={false}
          isTopRight={isHorizontal ? isTopRight : false}
          leadingChrome={leadingChrome}
          trailingChrome={trailingChrome}
        />
      </div>
    </div>
  );
}

/** Center column: renders active Card's binary split tree + collapsed rail toggles. */
export function AgentBench() {
  const { t } = useAdeI18n();
  const {
    library,
    libraryState,
    pool,
    dark,
    machines,
    machinesLoading,
    activeMachine,
    activeCard,
    getIdentity,
    getMachineSummary,
    setNewMachineOpen,
  } = useAdeRuntime();
  const [rightTriggerHovered, setRightTriggerHovered] = useState(false);

  const leadingChrome = libraryState.sidebarCollapsed ? (
    <button
      type="button"
      className="ade-chrome-toggle-btn ade-chrome-trigger-enter"
      aria-label={t('shell.showSidebar')}
      title={t('shell.showSidebar')}
      onClick={() => library.setSidebarCollapsed(false)}
    >
      <PanelLeft size={15} strokeWidth={1.7} />
    </button>
  ) : null;

  const activeIdentity = activeMachine ? getIdentity(activeMachine.id) : null;
  const activeCompute = activeMachine ? pool.getComputeState(activeMachine.id) : null;
  const activeSummary = activeMachine ? getMachineSummary(activeMachine.id) : null;
  const trailingChrome =
    !libraryState.drawer.open && activeMachine && activeIdentity ? (
      <button
        type="button"
        className="ade-drawer-expand-chip ade-chrome-trigger-enter"
        aria-label={t('shell.showRight')}
        title={t('shell.showRightShortcut')}
        data-hovered={rightTriggerHovered ? 'true' : 'false'}
        onMouseEnter={() => setRightTriggerHovered(true)}
        onMouseLeave={() => setRightTriggerHovered(false)}
        onClick={() => {
          setRightTriggerHovered(false);
          library.setDrawerOpen(true);
        }}
      >
        <span className="ade-expand-chip-layer" data-visible={rightTriggerHovered ? 'false' : 'true'}>
          <ComputerMark
            shape={activeIdentity.shape}
            color={activeIdentity.color}
            size={18}
            dark={dark}
            busy={Boolean(activeSummary && activeSummary.running > 0)}
          />
        </span>
        <span className="ade-expand-chip-layer" data-visible={rightTriggerHovered ? 'true' : 'false'}>
          <DrawerExpandIcon size={15} />
        </span>
        {activeCompute?.status === 'live' && (
          <span
            className="ade-expand-corner-dot"
            data-hidden={rightTriggerHovered ? 'true' : 'false'}
          />
        )}
      </button>
    ) : null;

  if (!activeCard) {
    return (
      <main className="ade-bench-main">
        <header className="ade-pane-header">
          {leadingChrome}
          <div className="ade-pane-header-spacer" />
          {trailingChrome}
        </header>
        <div className="ade-launcher-stage">
          {machinesLoading ? (
            <AdeLoadingArea label={t('shell.connecting')} size="md" />
          ) : (
            <>
              <div className="ade-launcher-spacer" />
              <div className="ade-empty-bench">
                <h1 className="ade-launcher-heading">{t('whatDoYouWant')}</h1>
                {machines.length === 0 && (
                  <button
                    type="button"
                    className="ade-btn ade-btn-primary"
                    onClick={() => setNewMachineOpen(true)}
                  >
                    <Plus size={14} strokeWidth={2} />
                    <span>{t('newCloudMachine')}</span>
                  </button>
                )}
              </div>
              <div className="ade-launcher-spacer" />
            </>
          )}
        </div>
      </main>
    );
  }

  return (
    <main className="ade-bench-main">
      <SplitTreeView
        card={activeCard}
        node={activeCard.layout}
        path={[]}
        paneCount={countLeaves(activeCard.layout)}
        isTopLeft
        isTopRight
        leadingChrome={leadingChrome}
        trailingChrome={trailingChrome}
      />
    </main>
  );
}
