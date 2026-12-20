'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { ChevronLeft, ChevronRight, ArrowLeft } from 'lucide-react';
import { useAdeRuntime } from '../store/adeRuntime';
import { useAdeI18n } from '../i18n';
import { ComputerMark } from '../computer/ComputerMark';
import { SharedMachineScreen } from '../screen/DrawerScreenPane';
import { resolveFocusStripLayout } from './homeLayout';
import { HomeGlass } from './HomeGlass';

/**
 * Home zoomed monitor stage (Rust `overview/focus.rs`):
 * - Header bar with Back-to-grid button, focused computer identity, and Prev/Next step buttons.
 * - Top horizontal scrollable thumbnail strip of the OTHER N-1 computers (omitted when N <= 1).
 * - Lower stage mounting the exact shared `SharedMachineScreen` monitor component.
 */
export function HomeFocusView({
  projectId,
  inEndPane,
  onBackToGrid,
  onSelectComputer,
  onStepComputer,
  onRegisterGlass,
}: {
  projectId: string;
  inEndPane: boolean;
  onBackToGrid: () => void;
  onSelectComputer: (nextProjectId: string) => void;
  onStepComputer: (delta: number) => void;
  onRegisterGlass: (id: string, el: HTMLElement | null) => void;
}) {
  const { t } = useAdeI18n();
  const {
    dark,
    machines,
    machineRows,
    getIdentity,
    getMachineSummary,
    setNewMachineOpen,
  } = useAdeRuntime();

  const containerRef = useRef<HTMLDivElement>(null);
  const [panelWidth, setPanelWidth] = useState(720);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    const measure = () => {
      const w = el.getBoundingClientRect().width;
      if (w > 0) setPanelWidth(w);
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const focusedMachine = machines.find(m => m.id === projectId) ?? null;
  const others = useMemo(
    () =>
      machineRows.filter(
        row => row.kind === 'creation' || row.machine.id !== projectId,
      ),
    [machineRows, projectId],
  );

  const canStep = machines.length > 1;
  const stripLayout = useMemo(
    () => resolveFocusStripLayout(Math.max(120, panelWidth - 32), others.length),
    [others.length, panelWidth],
  );

  if (!focusedMachine) return null;

  const identity = getIdentity(focusedMachine.id);
  const summary = getMachineSummary(focusedMachine.id);
  const focusedName = identity.name || focusedMachine.name;

  return (
    <section
      ref={containerRef}
      className="ade-home-surface"
      data-home-view="focus"
      data-focused-machine={projectId}
      data-in-end={inEndPane ? 'true' : 'false'}
      aria-label={focusedName}
    >
      <header className="ade-home-header">
        <button
          type="button"
          className="ade-home-icon-btn ade-home-back-btn"
          data-home-back-grid="true"
          aria-label={t('home.backToGrid')}
          title={t('home.backToGrid')}
          onClick={onBackToGrid}
        >
          <ArrowLeft size={14} strokeWidth={1.85} />
        </button>

        <div className="ade-home-focus-identity">
          <ComputerMark
            shape={identity.shape}
            color={identity.color}
            size={16}
            dark={dark}
            busy={summary.running > 0}
          />
          <span className="ade-home-header-title">{focusedName}</span>
        </div>

        <div className="ade-home-header-spacer" />

        {canStep && (
          <div className="ade-home-step-group">
            <button
              type="button"
              className="ade-home-icon-btn"
              data-home-step="prev"
              aria-label={t('home.prevComputer')}
              title={t('home.prevComputer')}
              onClick={() => onStepComputer(-1)}
            >
              <ChevronLeft size={15} strokeWidth={1.8} />
            </button>
            <button
              type="button"
              className="ade-home-icon-btn"
              data-home-step="next"
              aria-label={t('home.nextComputer')}
              title={t('home.nextComputer')}
              onClick={() => onStepComputer(1)}
            >
              <ChevronRight size={15} strokeWidth={1.8} />
            </button>
          </div>
        )}
      </header>

      {others.length > 0 && (
        <div
          className="ade-home-strip"
          data-home-strip="true"
          style={{ minHeight: stripLayout.totalHeight }}
          role="list"
          aria-label={t('home.title')}
        >
          <div
            className="ade-home-strip-track"
            style={{
              gap: stripLayout.gap,
              paddingTop: stripLayout.paddingY,
              paddingBottom: stripLayout.paddingY,
            }}
          >
            {others.map(row => {
              if (row.kind === 'creation') {
                return (
                  <button
                    key={row.key}
                    type="button"
                    role="listitem"
                    className="ade-home-mini-tile"
                    style={{ width: stripLayout.tileWidth }}
                    title={row.creation.name}
                    aria-label={`${row.creation.name} · ${t('place.creating')}`}
                    onClick={() => setNewMachineOpen(true)}
                  >
                    <div
                      className="ade-home-mini-glass"
                      style={{ width: stripLayout.tileWidth, height: stripLayout.tileHeight }}
                    >
                      <HomeGlass projectId={null} creating creatingFailed={Boolean(row.creation.error)} mini />
                    </div>
                    <span className="ade-home-mini-name">{row.creation.name}</span>
                  </button>
                );
              }
              const otherId = row.machine.id;
              const otherIdentity = getIdentity(otherId);
              const otherTitle = otherIdentity.name || row.machine.name;
              const otherSummary = getMachineSummary(otherId);
              return (
                <button
                  key={row.key}
                  type="button"
                  role="listitem"
                  className="ade-home-mini-tile"
                  data-home-mini={otherId}
                  style={{ width: stripLayout.tileWidth }}
                  title={otherTitle}
                  aria-label={otherTitle}
                  onClick={() => onSelectComputer(otherId)}
                >
                  <div
                    ref={el => onRegisterGlass(otherId, el)}
                    className="ade-home-mini-glass"
                    style={{ width: stripLayout.tileWidth, height: stripLayout.tileHeight }}
                  >
                    <HomeGlass projectId={otherId} mini />
                    {otherSummary.waiting > 0 && (
                      <span className="ade-home-mini-waiting" aria-hidden="true" />
                    )}
                  </div>
                  <span className="ade-home-mini-name">{otherTitle}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div
        ref={el => onRegisterGlass(projectId, el)}
        className="ade-home-focus-stage"
        data-home-focus-stage={projectId}
      >
        <SharedMachineScreen projectId={projectId} hostKind="home" />
      </div>
    </section>
  );
}
