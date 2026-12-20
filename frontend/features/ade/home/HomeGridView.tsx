'use client';

import React, { useEffect, useMemo, useRef, useState } from 'react';
import { LayoutGrid, List, Maximize2, Plus } from 'lucide-react';
import { useAdeRuntime } from '../store/adeRuntime';
import { useAdeI18n } from '../i18n';
import { ComputerMark } from '../computer/ComputerMark';
import { AdeLoadingArea } from '../loading/AdeLoadingMark';
import { compactTime } from '../sidebar/sidebarHelpers';
import type { MachineRow } from '../store/machineCatalog';
import type { AdeCreatingMachine, CloudMachineCatalogItem } from '../types';
import { HOME_SCREEN_ASPECT, resolveHomeGridMetrics } from './homeLayout';
import { HomeGlass } from './HomeGlass';

const AGENT_GLYPH_MAP: Record<string, string> = {
  claude: 'C',
  codex: 'X',
  'github-copilot': 'G',
};

function AgentGlyphBadge({ agentKey }: { agentKey: string }) {
  const short = AGENT_GLYPH_MAP[agentKey] ?? 'P';
  return (
    <span className="ade-home-agent-glyph" data-agent={agentKey} aria-hidden="true">
      {short}
    </span>
  );
}

function resolveActivityMarkLabel(
  mark: 'waiting' | 'running' | 'failed' | 'unread' | null,
  t: ReturnType<typeof useAdeI18n>['t'],
): string {
  switch (mark) {
    case 'waiting':
      return t('sb.statusWaiting');
    case 'running':
      return t('sb.statusRunning');
    case 'failed':
      return t('sb.statusFailed');
    case 'unread':
      return t('sb.unread');
    default:
      return '';
  }
}

function CardActivityList({
  activities,
  fallbackTitle,
  onSelect,
}: {
  activities: ReturnType<ReturnType<typeof useAdeRuntime>['getMachineActivities']>['activities'];
  fallbackTitle: string;
  onSelect: (cardId: string, sessionId: string) => void;
}) {
  const { t } = useAdeI18n();
  if (activities.length === 0) return null;
  return (
    <div className="ade-home-card-activities">
      {activities.map(activity => {
        const markText = resolveActivityMarkLabel(activity.mark, t);
        const label = [activity.title || fallbackTitle, markText].filter(Boolean).join(' · ');
        return (
          <button
            key={`${activity.agentKey}:${activity.cardId}`}
            type="button"
            className="ade-home-activity-btn"
            data-mark={activity.mark ?? 'idle'}
            data-home-activity={activity.cardId}
            aria-label={label}
            title={label}
            onClick={e => {
              e.stopPropagation();
              onSelect(activity.cardId, activity.sessionId);
            }}
          >
            <AgentGlyphBadge agentKey={activity.agentKey} />
            {activity.mark && (
              <span className="ade-home-activity-dot" data-mark={activity.mark} aria-hidden="true" />
            )}
          </button>
        );
      })}
    </div>
  );
}

function CreatingHomeCard({
  creation,
  width,
  onOpenStatus,
}: {
  creation: AdeCreatingMachine;
  width: number;
  onOpenStatus: () => void;
}) {
  const { t } = useAdeI18n();
  const { dark } = useAdeRuntime();
  const badge = creation.error ? t('sb.failed') : t('place.creating');
  return (
    <article
      className="ade-home-card ade-home-card-creating"
      style={{ width }}
      data-creating="true"
    >
      <button
        type="button"
        className="ade-home-screen-btn"
        style={{ height: Math.round(width / HOME_SCREEN_ASPECT) }}
        aria-label={`${creation.name} · ${badge}`}
        onClick={onOpenStatus}
      >
        <HomeGlass projectId={null} creating creatingFailed={Boolean(creation.error)} />
      </button>
      <div className="ade-home-card-caption">
        <button type="button" className="ade-home-card-title-btn" onClick={onOpenStatus}>
          <ComputerMark shape={creation.shape} color={creation.color} size={15} dark={dark} />
          <span className="ade-home-card-name">{creation.name}</span>
        </button>
        <span className="ade-home-status-pill" data-tone={creation.error ? 'failed' : 'creating'}>
          {badge}
        </span>
      </div>
    </article>
  );
}

function MachineHomeCard({
  machine,
  width,
  inEndPane,
  onFocusScreen,
  onRegisterGlass,
}: {
  machine: CloudMachineCatalogItem;
  width: number;
  inEndPane: boolean;
  onFocusScreen: (projectId: string) => void;
  onRegisterGlass: (projectId: string, el: HTMLElement | null) => void;
}) {
  const { t, lang } = useAdeI18n();
  const {
    dark,
    homeState,
    getIdentity,
    getMachineSummary,
    getMachineActivities,
    openChatCard,
  } = useAdeRuntime();

  const identity = getIdentity(machine.id);
  const summary = getMachineSummary(machine.id);
  const narrowCard = inEndPane && width < 220;
  const { activities, latestActivityAt } = getMachineActivities(machine.id, { narrow: narrowCard });
  const title = identity.name || machine.name;
  const qualifiedTitle = [title, machine.spaceLabel].filter(Boolean).join(' · ');
  const chatOpen = Boolean(homeState.chat);
  const isChatOwner = chatOpen && homeState.chat?.projectId === machine.id;
  const isCursor = !chatOpen && homeState.cursorProjectId === machine.id;
  const waiting = summary.waiting > 0;
  const lastActiveMs = latestActivityAt ?? (machine.updatedAt ? Date.parse(machine.updatedAt) : null);
  const whenLabel =
    activities.length === 0 && !isChatOwner && !narrowCard && lastActiveMs && Number.isFinite(lastActiveMs)
      ? compactTime(lastActiveMs, lang, t)
      : null;

  return (
    <article
      className="ade-home-card"
      style={{ width }}
      data-home-card={machine.id}
      data-chat-owner={isChatOwner ? 'true' : 'false'}
      data-cursor={isCursor ? 'true' : 'false'}
    >
      <button
        ref={el => onRegisterGlass(machine.id, el)}
        type="button"
        className="ade-home-screen-btn"
        style={{ height: Math.round(width / HOME_SCREEN_ASPECT) }}
        data-home-screen={machine.id}
        data-selected={isChatOwner || isCursor ? 'true' : 'false'}
        aria-label={`${qualifiedTitle} — ${t('home.showScreen')}`}
        onClick={() => onFocusScreen(machine.id)}
      >
        <HomeGlass projectId={machine.id} />
        <span className="ade-home-screen-zoom-badge" aria-hidden="true">
          <Maximize2 size={12} strokeWidth={1.8} />
        </span>
      </button>

      <div className="ade-home-card-caption">
        <button
          type="button"
          className="ade-home-card-title-btn"
          data-home-name={machine.id}
          title={qualifiedTitle}
          aria-label={qualifiedTitle}
          onClick={() => onFocusScreen(machine.id)}
        >
          <ComputerMark
            shape={identity.shape}
            color={identity.color}
            size={15}
            dark={dark}
            busy={summary.running > 0}
          />
          <span className="ade-home-card-name" data-active={isChatOwner ? 'true' : 'false'}>
            {title}
          </span>
        </button>

        {waiting && (
          <span className="ade-home-status-pill" data-tone="waiting">
            <span className="ade-home-status-dot" aria-hidden="true" />
            <span>{t('home.statusWaiting')}</span>
          </span>
        )}

        <CardActivityList
          activities={activities}
          fallbackTitle={title}
          onSelect={(cardId, sessionId) => openChatCard(cardId, sessionId)}
        />

        {whenLabel && <span className="ade-home-card-time">{whenLabel}</span>}
      </div>
    </article>
  );
}

function HomeGridEmptyOrRows({
  machinesLoading,
  machinesError,
  catalogSettled,
  machineRows,
  rows,
  metrics,
  rowWidth,
  inEndPane,
  onRetry,
  onNewMachine,
  onFocusScreen,
  onRegisterGlass,
}: {
  machinesLoading: boolean;
  machinesError: string | null;
  catalogSettled: boolean;
  machineRows: readonly MachineRow[];
  rows: readonly (readonly MachineRow[])[];
  metrics: ReturnType<typeof resolveHomeGridMetrics>;
  rowWidth: number;
  inEndPane: boolean;
  onRetry: () => void;
  onNewMachine: () => void;
  onFocusScreen: (projectId: string) => void;
  onRegisterGlass: (projectId: string, el: HTMLElement | null) => void;
}) {
  const { t } = useAdeI18n();
  if (machinesLoading && machineRows.length === 0) {
    return (
      <div className="ade-home-center-state">
        <AdeLoadingArea size="md" />
      </div>
    );
  }
  if (!machinesLoading && machinesError && machineRows.length === 0) {
    return (
      <div className="ade-home-center-state">
        <p className="ade-home-empty-title">{t('sb.loadFailed')}</p>
        <button type="button" className="ade-btn ade-btn-secondary" onClick={onRetry}>
          {t('retry')}
        </button>
      </div>
    );
  }
  if (catalogSettled && machineRows.length === 0) {
    return (
      <div className="ade-home-center-state">
        <h2 className="ade-home-empty-title">{t('home.emptyTitle')}</h2>
        <p className="ade-home-empty-detail">{t('home.emptyDetail')}</p>
        <button type="button" className="ade-btn ade-btn-primary" onClick={onNewMachine}>
          <Plus size={14} strokeWidth={2} />
          <span>{t('newCloudMachine')}</span>
        </button>
      </div>
    );
  }
  return (
    <div
      className="ade-home-grid-rows"
      style={{
        paddingTop: 24,
        paddingBottom: 24,
        paddingLeft: metrics.inset,
        paddingRight: metrics.inset,
        gap: metrics.rowGap,
      }}
    >
      {rows.map((row, rowIdx) => (
        <div key={`row-${rowIdx}`} className="ade-home-grid-row" style={{ width: rowWidth, gap: metrics.gap }}>
          {row.map(item =>
            item.kind === 'creation' ? (
              <CreatingHomeCard
                key={item.key}
                creation={item.creation}
                width={metrics.cardWidth}
                onOpenStatus={onNewMachine}
              />
            ) : (
              <MachineHomeCard
                key={item.key}
                machine={item.machine}
                width={metrics.cardWidth}
                inEndPane={inEndPane}
                onFocusScreen={onFocusScreen}
                onRegisterGlass={onRegisterGlass}
              />
            ),
          )}
        </div>
      ))}
    </div>
  );
}

function HomeGridHeader({ showAddLabel }: { showAddLabel: boolean }) {
  const { t } = useAdeI18n();
  const { home, homeState, machines, setNewMachineOpen } = useAdeRuntime();
  const stack = homeState.layoutMode === 'stack';
  return (
    <header className="ade-home-header">
      <h1 className="ade-home-header-title">{t('home.title')}</h1>
      <div className="ade-home-header-actions">
        <button
          type="button"
          className="ade-home-add-btn"
          aria-label={t('home.addComputer')}
          title={showAddLabel ? undefined : t('home.addComputer')}
          onClick={() => setNewMachineOpen(true)}
        >
          <Plus size={15} strokeWidth={1.7} />
          {showAddLabel && <span>{t('home.addComputer')}</span>}
        </button>
        {machines.length > 1 && (
          <div className="ade-home-layout-toggle" role="group" aria-label={t('home.title')}>
            <button
              type="button"
              className="ade-home-icon-btn"
              aria-label={t('home.layoutGrid')}
              title={t('home.layoutGrid')}
              aria-pressed={!stack}
              onClick={() => home.setLayoutMode('auto')}
            >
              <LayoutGrid size={13} strokeWidth={1.7} />
            </button>
            <button
              type="button"
              className="ade-home-icon-btn"
              aria-label={t('home.layoutStack')}
              title={t('home.layoutStack')}
              aria-pressed={stack}
              onClick={() => home.setLayoutMode('stack')}
            >
              <List size={13} strokeWidth={1.7} />
            </button>
          </div>
        )}
      </div>
    </header>
  );
}

export function HomeGridView({
  inEndPane,
  onFocusScreen,
  onRegisterGlass,
  onColsChange,
}: {
  inEndPane: boolean;
  onFocusScreen: (projectId: string) => void;
  onRegisterGlass: (projectId: string, el: HTMLElement | null) => void;
  onColsChange?: (cols: number) => void;
}) {
  const { t } = useAdeI18n();
  const {
    home,
    homeState,
    machineRows,
    machinesLoading,
    catalogSettled,
    machinesError,
    refreshMachines,
    setNewMachineOpen,
  } = useAdeRuntime();

  const containerRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [panelWidth, setPanelWidth] = useState(960);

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

  const stack = homeState.layoutMode === 'stack';
  const metrics = useMemo(
    () =>
      resolveHomeGridMetrics({
        panelWidth,
        count: machineRows.length,
        inEndPane,
        stack,
        includeDivider: false,
      }),
    [inEndPane, machineRows.length, panelWidth, stack],
  );

  useEffect(() => {
    onColsChange?.(Math.max(1, metrics.cols));
  }, [metrics.cols, onColsChange]);

  // Restore scroll position on mount / view return, and reveal cursor card when requested.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (homeState.scrollTop > 0 && Math.abs(el.scrollTop - homeState.scrollTop) > 2) {
      el.scrollTop = homeState.scrollTop;
    }
  }, [homeState.scrollTop]);

  useEffect(() => {
    if (!homeState.cursorProjectId || !scrollRef.current) return;
    const raw = homeState.cursorProjectId;
    const escaped =
      typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(raw)
        : raw.replace(/["\\]/g, '\\$&');
    const target = scrollRef.current.querySelector<HTMLElement>(`[data-home-card="${escaped}"]`);
    target?.scrollIntoView?.({ block: 'nearest' });
  }, [homeState.cursorProjectId, homeState.revealTick]);

  const rows = useMemo(() => {
    if (metrics.cols <= 0) return [] as MachineRow[][];
    const out: MachineRow[][] = [];
    for (let i = 0; i < machineRows.length; i += metrics.cols) {
      out.push(machineRows.slice(i, i + metrics.cols));
    }
    return out;
  }, [machineRows, metrics.cols]);

  // On narrow browser windows leave enough room for the centered title.
  const showAddLabel = panelWidth >= (inEndPane ? 430 : 520);
  const rowWidth =
    metrics.cols > 0 ? (metrics.cardWidth + metrics.gap) * metrics.cols - metrics.gap : 0;

  return (
    <section
      ref={containerRef}
      className="ade-home-surface"
      data-home-view="grid"
      data-in-end={inEndPane ? 'true' : 'false'}
      aria-label={t('home.title')}
    >
      <HomeGridHeader showAddLabel={showAddLabel} />

      <div
        ref={scrollRef}
        className="ade-home-grid-scroll"
        data-cols={metrics.cols}
        onScroll={e => home.setScrollTop(e.currentTarget.scrollTop)}
      >
        <HomeGridEmptyOrRows
          machinesLoading={machinesLoading}
          machinesError={machinesError}
          catalogSettled={catalogSettled}
          machineRows={machineRows}
          rows={rows}
          metrics={metrics}
          rowWidth={rowWidth}
          inEndPane={inEndPane}
          onRetry={() => void refreshMachines()}
          onNewMachine={() => setNewMachineOpen(true)}
          onFocusScreen={onFocusScreen}
          onRegisterGlass={onRegisterGlass}
        />
      </div>
    </section>
  );
}
