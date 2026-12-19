'use client';

import React, { useCallback, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import { computeSubtreeMinSize, countLeaves } from '../store/paneTree';
import { useAdeRuntime } from '../store/adeRuntime';
import { DrawerToggleChip } from '../drawer/ContextDrawerHeader';
import { AdePane } from './AdePane';
import type { AdeCard, PaneNode } from '../types';
import { useAdeI18n } from '../i18n';
import { isComposingKey } from '../keys';

const MIN_PANE_WIDTH = 280;
const MIN_PANE_HEIGHT = 260;

function SplitTreeView({
  card,
  node,
  path,
  paneCount,
  isTopRight,
  trailingChrome,
}: {
  card: AdeCard;
  node: PaneNode;
  path: readonly number[];
  paneCount: number;
  isTopRight: boolean;
  trailingChrome?: React.ReactNode;
}) {
  const { library } = useAdeRuntime();
  const containerRef = useRef<HTMLDivElement>(null);
  const firstRef = useRef<HTMLDivElement>(null);
  const secondRef = useRef<HTMLDivElement>(null);
  const [draggingSash, setDraggingSash] = useState(false);
  const cancelDrag = useRef<(() => void) | null>(null);
  React.useLayoutEffect(() => () => { cancelDrag.current?.(); }, [card.id, node]);

  const handleSashMouseDown = useCallback(
    (axis: 'horizontal' | 'vertical', event: React.MouseEvent) => {
      if (event.button !== 0) return;
      event.preventDefault();
      cancelDrag.current?.();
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
        window.removeEventListener('blur', cancel);
        cancelDrag.current = null;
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
      const cancel = () => cleanup(false);
      const onKeyDown = (keyEvent: KeyboardEvent) => {
        if (keyEvent.key === 'Escape' && !keyEvent.defaultPrevented && !isComposingKey(keyEvent)) cancel();
      };
      cancelDrag.current = cancel;
      window.addEventListener('blur', cancel);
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
        key={session.id}
        card={card}
        session={session}
        paneCount={paneCount}
        focused={card.focusedSessionId === session.id}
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
          isTopRight={isHorizontal ? false : isTopRight}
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
          isTopRight={isHorizontal ? isTopRight : false}
          trailingChrome={trailingChrome}
        />
      </div>
    </div>
  );
}

/** Center column: renders the active Card's binary split tree + the drawer toggle. */
export function AgentBench() {
  const { t } = useAdeI18n();
  const runtime = useAdeRuntime();
  const { libraryState, machineRows, machinesLoading, activeMachine, activeCard, setNewMachineOpen } = runtime;
  const inHome = runtime.homeState?.view === 'home';
  // In Home view, the chat header carries only Hide chat (no screen controls or drawer toggle).
  // In single-computer view, the bench band holds only the drawer's toggle.
  let trailingChrome: React.ReactNode = null;
  if (inHome) {
    trailingChrome = (
      <button
        type="button"
        className="ade-home-close-chat-btn"
        data-home-close-chat="true"
        aria-label={t('home.closeChat')}
        title={t('home.closeChat')}
        onClick={() => runtime.home?.closeChat()}
      >
        <X size={14} strokeWidth={1.85} />
      </button>
    );
  } else if (!libraryState.drawer.open && activeMachine) {
    trailingChrome = <DrawerToggleChip />;
  }

  if (!activeCard) {
    return (
      <main className="ade-bench-main">
        <header className="ade-pane-header" data-has-trailing={trailingChrome ? 'true' : 'false'}>
          <div className="ade-pane-header-spacer" />
          {trailingChrome}
        </header>
        <div className="ade-launcher-stage">
          {/* Desktop's launcher leads with its headline at once; the computer list loading
              behind it is not a connection, so nothing here says "Connecting". */}
          <div className="ade-launcher-spacer" />
          <div className="ade-empty-bench">
            <h1 className="ade-launcher-heading">{t('whatDoYouWant')}</h1>
            {!machinesLoading && machineRows.length === 0 && (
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
        isTopRight
        trailingChrome={trailingChrome}
      />
    </main>
  );
}
