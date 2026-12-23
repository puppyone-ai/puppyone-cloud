'use client';

import React, { useEffect, useRef, useState } from 'react';
import { CircleAlert, Columns2, GripVertical, Rows2, X } from 'lucide-react';
import { runActive, runStopping } from '@/features/agent/runtime/types';
import { MAX_CARD_PANES, type DropEdge } from '../store/paneTree';
import { extractFileMentions } from './fileMentions';
import { useAdeRuntime } from '../store/adeRuntime';
import { PlaceTray } from './PlaceTray';
import { AdeComposer } from './AdeComposer';
import { AdeTranscript } from './AdeTranscript';
import { slackMessage } from '../chatApps/api';
import type { AdeCard, AdeSessionRef } from '../types';
import { useAdeI18n } from '../i18n';
import { isComposingKey } from '../keys';
import { parseCliAgentId, type CliAgentId } from '../byo/api';
import { useByoStore, useByoProject } from '../byo/byoStore';
import { cliReadiness } from '../byo/readiness';
import { AgentMonoMark } from '../agentMarks';
import { providerOf, type CardProvider } from '../sidebar/sidebarHelpers';

const MIN_SPLIT_RIGHT_WIDTH = 561;
const MIN_SPLIT_DOWN_HEIGHT = 521;

export interface AdePaneProps {
  card: AdeCard;
  session: AdeSessionRef;
  paneCount: number;
  focused: boolean;
  trailingChrome?: React.ReactNode;
}

function detectDropEdge(rect: DOMRect, clientX: number, clientY: number): DropEdge {
  const rx = (clientX - rect.left) / Math.max(1, rect.width);
  const ry = (clientY - rect.top) / Math.max(1, rect.height);
  const distLeft = rx;
  const distRight = 1 - rx;
  const distTop = ry;
  const distBottom = 1 - ry;
  const min = Math.min(distLeft, distRight, distTop, distBottom);
  if (min === distLeft) return 'left';
  if (min === distRight) return 'right';
  if (min === distTop) return 'top';
  return 'bottom';
}

function PaneHeaderBar({
  cardId,
  sessionId,
  paneTitle,
  slackChannel,
  isBlank,
  paneCount,
  canSplitRight,
  canSplitDown,
  brand,
  trailingChrome,
  onRequestClose,
}: {
  cardId: string;
  sessionId: string;
  paneTitle: string;
  slackChannel?: string;
  isBlank: boolean;
  paneCount: number;
  canSplitRight: boolean;
  canSplitDown: boolean;
  brand: CardProvider;
  trailingChrome?: React.ReactNode;
  onRequestClose: () => void;
}) {
  const { t } = useAdeI18n();
  const { library } = useAdeRuntime();

  return (
    <header
      className="ade-pane-header"
      data-has-trailing={trailingChrome ? 'true' : 'false'}
      data-multi-pane={paneCount > 1 ? 'true' : 'false'}
    >
      {!isBlank && (
        <div className="ade-pane-identity">
          <div
            className="ade-pane-grip"
            draggable
            title={t('pane.drag')}
            onDragStart={e => {
              e.dataTransfer.effectAllowed = 'move';
              e.dataTransfer.setData(
                'application/x-puppyone-ade-pane',
                JSON.stringify({ cardId, sessionId }),
              );
            }}
          >
            <span className="ade-pane-mark-rest">
              <AgentMonoMark brand={brand} />
            </span>
            <GripVertical size={14} strokeWidth={1.8} className="ade-pane-mark-hover" />
          </div>
          <span className="ade-pane-title">{slackChannel ? slackMessage(paneTitle) : paneTitle}</span>
          {slackChannel && <span className="ade-slack-channel" title={`Slack · ${slackChannel}`}>{slackChannel}</span>}
        </div>
      )}

      <div className="ade-pane-header-spacer" />

      <div className="ade-pane-actions" data-has-trailing={trailingChrome ? 'true' : 'false'}>
        {!isBlank && (
          <>
            <button
              type="button"
              className="ade-pane-action-btn"
              title={t('pane.splitRight')}
              aria-label={t('pane.splitRight')}
              disabled={!canSplitRight}
              onClick={() => library.splitSession(cardId, sessionId, 'horizontal')}
            >
              <Columns2 size={14} strokeWidth={1.75} />
            </button>
            <button
              type="button"
              className="ade-pane-action-btn"
              title={t('pane.splitDown')}
              aria-label={t('pane.splitDown')}
              disabled={!canSplitDown}
              onClick={() => library.splitSession(cardId, sessionId, 'vertical')}
            >
              <Rows2 size={14} strokeWidth={1.75} />
            </button>
          </>
        )}
        {(paneCount > 1 || !isBlank) && (
          <button
            type="button"
            className="ade-pane-action-btn"
            aria-label={t('pane.close')}
            onClick={onRequestClose}
          >
            <X size={14} strokeWidth={1.8} />
          </button>
        )}
      </div>

      {trailingChrome}
    </header>
  );
}

function usePaneDimensions(paneRef: React.RefObject<HTMLElement>) {
  const [size, setSize] = useState<{ w: number; h: number }>({ w: 900, h: 720 });
  useEffect(() => {
    const el = paneRef.current;
    if (!el) return;
    const measure = () => {
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        const w = Math.round(r.width);
        const h = Math.round(r.height);
        setSize(prev => (prev.w === w && prev.h === h ? prev : { w, h }));
      }
    };
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const obs = new ResizeObserver(measure);
    obs.observe(el);
    return () => obs.disconnect();
  }, [paneRef]);
  return size;
}

/** What this pane talks to: the asker's own computer, named, before the first message. */
function LauncherHeading({ projectId }: { projectId: string }) {
  const { t } = useAdeI18n();
  const { getIdentity, machines } = useAdeRuntime();
  const name = getIdentity(projectId).name || machines.find(m => m.id === projectId)?.name || '';
  return (
    <div className="ade-launcher-intro">
      <h1 className="ade-launcher-heading">{t('whatDoYouWant')}</h1>
      {name && <p className="ade-launcher-sub">{t('pc.intro', { computer: name })}</p>}
    </div>
  );
}

function PaneLauncherStage({
  projectId,
  isTeamSpace,
  visibility,
  error,
  notice,
  composerProps,
  onSelectProject,
  onNoticeChange,
  sessionId,
  focused,
}: {
  projectId: string;
  /** The focused pane's composer takes the caret when it appears (Desktop `focus_active`). */
  sessionId: string;
  focused: boolean;
  isTeamSpace: boolean;
  visibility: React.ComponentProps<typeof AdeComposer>['visibility'];
  error: string | null;
  notice: string | null;
  composerProps: Omit<
    React.ComponentProps<typeof AdeComposer>,
    'isEmptyTeamDraft' | 'visibility' | 'tucked' | 'hideInlineNotice' | 'onNoticeChange'
  >;
  onSelectProject: (nextId: string) => void;
  onNoticeChange: (next: string | null) => void;
}) {
  const { t } = useAdeI18n();
  return (
    <div className="ade-launcher-stage">
      <div className="ade-launcher-spacer" />
      <div className="ade-launcher-column">
        <LauncherHeading projectId={projectId} />
        <PlaceTray projectId={projectId} onSelectProject={onSelectProject} />
        <AdeComposer
          {...composerProps}
          focusKey={focused ? sessionId : null}
          isEmptyTeamDraft={isTeamSpace}
          visibility={visibility}
          tucked
          hideInlineNotice
          onNoticeChange={onNoticeChange}
        />
      </div>
      {/* Lower flex-1 spacer holds notices/errors so optical center NEVER shifts (Rust view.rs:784-810) */}
      <div className="ade-launcher-spacer ade-launcher-spacer-bottom">
        <div className="ade-launcher-below">
          {notice && <div className="ade-composer-notice">{notice}</div>}
          {error && (
            <div className="ade-launcher-error">
              <CircleAlert size={13} strokeWidth={1.85} style={{ color: 'var(--po-danger)', flexShrink: 0 }} />
              <span>{error}</span>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

/** The chat's Agent, as its sidebar row names it; a CLI picked in the composer wins. */
function paneBrandOf(
  session: AdeSessionRef,
  transcript: ReturnType<ReturnType<typeof useAdeRuntime>['pool']['getTranscript']>,
): CardProvider {
  const cli = transcript.providerKind === 'byo' ? parseCliAgentId(transcript.personalAgentId) : null;
  return cli ?? providerOf(session.agentId, session.providerId);
}

function derivePaneSessionFlags(
  session: AdeSessionRef,
  transcript: ReturnType<ReturnType<typeof useAdeRuntime>['pool']['getTranscript']>,
  userId: string | null,
) {
  // A message on its way already belongs to a conversation, even before its receipt.
  const isBlank = session.remoteSessionId === null && transcript.runs.length === 0 && !transcript.pending;
  const lastRun = transcript.runs.at(-1);
  const isRunning = runActive(lastRun);
  const isBusy = transcript.submitting || transcript.waking || transcript.loading || Boolean(transcript.resolving);
  const isStopping = runStopping(lastRun, transcript.resolving);
  const effectiveOwnerId = lastRun?.session_owner_user_id ?? session.ownerUserId;
  const isTeammateOwned = !isBlank && Boolean(effectiveOwnerId) && effectiveOwnerId !== userId;
  const canRetry = !isBusy && !isTeammateOwned && transcript.retryable !== false;
  const verified = transcript.binding === 'verified' && !transcript.reconnecting;
  return { isBlank, lastRun, isRunning, isBusy, isStopping, isTeammateOwned, canRetry, verified };
}

function computePaneDropState(
  e: React.DragEvent<HTMLElement>,
  paneCount: number,
): { edge: DropEdge; refused: boolean } | null {
  const types = Array.from(e.dataTransfer.types);
  const isPaneDrag = types.includes('application/x-puppyone-ade-pane');
  const isCardDrag = types.includes('application/x-puppyone-ade-card');
  if (!isPaneDrag && !isCardDrag) return null;
  const rect = e.currentTarget.getBoundingClientRect();
  const edge = detectDropEdge(rect, e.clientX, e.clientY);
  const fitsSize =
    edge === 'left' || edge === 'right'
      ? rect.width >= MIN_SPLIT_RIGHT_WIDTH
      : rect.height >= MIN_SPLIT_DOWN_HEIGHT;
  return { edge, refused: !(fitsSize && (isPaneDrag || paneCount < MAX_CARD_PANES)) };
}

function applyPaneOrCardDrop(params: {
  event: React.DragEvent<HTMLElement>;
  cardId: string;
  sessionId: string;
  library: ReturnType<typeof useAdeRuntime>['library'];
}) {
  const { event, cardId, sessionId, library } = params;
  const paneRaw = event.dataTransfer.getData('application/x-puppyone-ade-pane');
  const cardRaw = event.dataTransfer.getData('application/x-puppyone-ade-card');
  if (!paneRaw && !cardRaw) return;
  event.preventDefault();
  const edge = detectDropEdge(event.currentTarget.getBoundingClientRect(), event.clientX, event.clientY);
  try {
    if (paneRaw) {
      const payload = JSON.parse(paneRaw) as { cardId: string; sessionId: string };
      if (payload.cardId === cardId && payload.sessionId !== sessionId) {
        library.movePane(cardId, payload.sessionId, sessionId, edge);
      }
      return;
    }
    if (cardRaw) {
      const payload = JSON.parse(cardRaw) as { cardId: string };
      if (payload.cardId && payload.cardId !== cardId) {
        library.combineCards(cardId, payload.cardId, sessionId, edge);
      }
    }
  } catch {
    // Ignore malformed drop payloads.
  }
}

function useCloseConfirmation(running: boolean, run: { id: string } | undefined, focused: boolean) {
  const [closingRun, setClosingRun] = useState<string | null>(null);
  const confirmCloseOpen = running && closingRun === run?.id;
  useEffect(() => {
    if (!confirmCloseOpen || !focused) return;
    const cancel = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || isComposingKey(e)) return;
      e.preventDefault();
      setClosingRun(null);
    };
    window.addEventListener('keydown', cancel);
    return () => window.removeEventListener('keydown', cancel);
  }, [confirmCloseOpen, focused]);
  return { confirmCloseOpen, setClosingRun };
}

function PaneCloseConfirmBar({
  onKeepOpen,
  onConfirmClose,
}: {
  onKeepOpen: () => void;
  onConfirmClose: () => void;
}) {
  const { t } = useAdeI18n();
  return (
    <div className="ade-pane-close-confirm" role="alertdialog" aria-label={t('pane.confirmClose')}>
      <span>{t('pane.stillRunning')}</span>
      <div className="ade-pane-close-confirm-actions">
        <button type="button" className="ade-btn ade-btn-secondary" onClick={onKeepOpen}>
          {t('pane.keepOpen')}
        </button>
        <button type="button" className="ade-btn ade-btn-danger" onClick={onConfirmClose}>
          {t('pane.close')}
        </button>
      </div>
    </div>
  );
}

function useLoadRemoteSessionOnce(
  pool: ReturnType<typeof useAdeRuntime>['pool'],
  session: AdeSessionRef,
  fromSlack: boolean,
) {
  // Binding a newly submitted launcher already populated the transcript. Do not replace
  // its live stream with an eventually consistent (often empty) history response.
  const loadedRemoteKeyRef = useRef<string | null>(null);
  const launcher = useRef<string | null>(null);
  useEffect(() => {
    if (!session.remoteSessionId) {
      launcher.current = session.id;
      loadedRemoteKeyRef.current = null;
      void pool.restoreSubmission(session);
      return;
    }
    // Incoming Slack turns change the read-only catalog while a pane stays open.
    const key = JSON.stringify([session.id, session.remoteSessionId, session.providerId, session.agentId, session.updatedAt, fromSlack]);
    if (loadedRemoteKeyRef.current === key) return;
    loadedRemoteKeyRef.current = key;
    if (launcher.current === session.id && pool.getTranscript(session.id).sessionId === session.remoteSessionId) {
      launcher.current = null;
      return;
    }
    void pool.loadSession(session.id, session.projectId, session.remoteSessionId).then(() => pool.restoreSubmission(session));
  }, [pool, session, fromSlack]);
}

function buildPaneComposerProps(opts: {
  session: AdeSessionRef;
  transcript: ReturnType<ReturnType<typeof useAdeRuntime>['pool']['getTranscript']>;
  pool: ReturnType<typeof useAdeRuntime>['pool'];
  dark: boolean;
  isRunning: boolean;
  isStopping: boolean;
  isBusy: boolean;
  effectiveAgentId: string | null;
  lastRunId: string | null;
  computerName: string | null;
  byoQueued: boolean;
  onDismissByoQueued: () => void;
  onSelectAgentOverride: (agentId: string | null) => void;
  onSubmit: () => void;
}) {
  const {
    session,
    transcript,
    pool,
    dark,
    isRunning,
    isStopping,
    isBusy,
    effectiveAgentId,
    lastRunId,
    computerName,
    byoQueued,
    onDismissByoQueued,
    onSelectAgentOverride,
    onSubmit,
  } = opts;
  // The sent text is shown as a message; the composer does not repeat it while it is on its way.
  const sending = transcript.pending && transcript.draft === transcript.pending.draft;
  return {
    projectId: session.projectId,
    draft: sending ? '' : transcript.draft,
    attachments: transcript.attachments,
    dark,
    isRunning,
    isStopping,
    isBusy,
    sendBlocked: !!session.remoteSessionId && transcript.binding !== 'verified',
    selectedAgentId: effectiveAgentId,
    providerKind: transcript.providerKind ?? ('hosted' as const),
    selectedPersonalAgentId: parseCliAgentId(transcript.personalAgentId),
    selectedModel: transcript.model ?? null,
    reasoningEffort: transcript.reasoningEffort ?? null,
    computerName,
    byoQueued,
    onDismissByoQueued,
    onSelectHostedAgent: (agentId: string | null) => {
      if (session.remoteSessionId) return pool.explainBinding(session.id);
      onSelectAgentOverride(agentId);
      pool.setSessionProvider(session.id, 'hosted', null);
    },
    onSelectByoAgent: (cli: CliAgentId) => {
      if (session.remoteSessionId) return pool.explainBinding(session.id);
      pool.setSessionProvider(session.id, 'byo', cli);
    },
    onSelectModel: (model: string | null) => pool.setSessionModel(session.id, model),
    onSelectReasoningEffort: (effort: string) => pool.setSessionReasoningEffort(session.id, effort),
    onDraftChange: (val: string) => pool.setDraft(session.id, session.projectId, val),
    onVisibilityChange: (vis: typeof transcript.draftVisibility) =>
      pool.setDraftVisibility(session.id, vis),
    onAddAttachments: (files: Parameters<typeof pool.addAttachments>[1]) =>
      pool.addAttachments(session.id, files),
    onRemoveAttachment: (id: string) => pool.removeAttachment(session.id, id),
    onSubmit,
    onStop: () => {
      if (lastRunId) void pool.stopRun(session.id, session.projectId, lastRunId);
    },
  };
}

const machineName = (machine: { name: string } | null | undefined) => machine?.name ?? null;

/**
 * Whether the picked cloud CLI can take a message now; a message sent before
 * that waits (desktop "Your message sends when it's ready").
 */
function useByoSendQueue(
  projectId: string,
  transcript: ReturnType<ReturnType<typeof useAdeRuntime>['pool']['getTranscript']>,
  send: () => void,
  canRun: boolean,
) {
  const cli = transcript.providerKind === 'byo' ? parseCliAgentId(transcript.personalAgentId) : null;
  const byoStore = useByoStore();
  const project = useByoProject(cli ? projectId : null, Boolean(cli));
  const ready = !cli || cliReadiness(project, cli).kind === 'ready';
  // Only the exact inputs confirmed by Enter may auto-send. In particular,
  // editing a queued prompt must not silently authorize the replacement.
  const { draft, attachments, draftVisibility, model, reasoningEffort, sessionId } = transcript;
  const target = JSON.stringify([projectId, sessionId, cli, model, reasoningEffort, draftVisibility]);
  const [queued, setQueued] = useState<{ target: string; draft: string; attachments: typeof attachments; store: typeof byoStore } | null>(null);
  const confirmed = canRun && queued?.store === byoStore && queued.target === target && queued.draft === draft && queued.attachments === attachments;
  useEffect(() => {
    if (!queued || (confirmed && !ready)) return;
    setQueued(null);
    if (confirmed) send();
  }, [queued, confirmed, ready, send]);
  return {
    byoQueued: confirmed,
    dismissByoQueued: () => setQueued(null),
    submit: () => {
      if (!canRun || confirmed || (sessionId && transcript.binding !== 'verified')) return;
      if (ready) return send();
      setQueued({ target, draft, attachments, store: byoStore });
      void byoStore.refresh(projectId, { force: true, wake: true });
    },
  };
}

function paneContext({ session, paneCount, width, height }: {
  session: AdeSessionRef; paneCount: number; width: number; height: number;
}, { poolState, machines }: ReturnType<typeof useAdeRuntime>) {
  const origin = session.remoteSessionId ? poolState?.slackOrigins?.[session.projectId]?.get(session.remoteSessionId) : undefined;
  const machine = machines.find(m => m.id === session.projectId);
  const canSplit = paneCount < MAX_CARD_PANES;
  return { origin, machine, canRun: Boolean(machine?.canRun), isTeamSpace: Boolean(machine?.isTeamSpace),
    canSplitRight: canSplit && width >= MIN_SPLIT_RIGHT_WIDTH, canSplitDown: canSplit && height >= MIN_SPLIT_DOWN_HEIGHT };
}

function forkCardWithDraft(
  card: AdeCard,
  session: AdeSessionRef,
  openNewChat: ReturnType<typeof useAdeRuntime>['openNewChat'],
  pool: ReturnType<typeof useAdeRuntime>['pool'],
  t: ReturnType<typeof useAdeI18n>['t'],
) {
  const created = openNewChat(session.projectId, card.spaceId);
  if (!created) return;
  const personal = pool.getTranscript(created.focusedSessionId);
  if (!personal.draft && !personal.attachments.length && !personal.error) {
    const label = t('pane.continuing', { owner: session.ownerName || t('pane.teammate'), title: session.title || t('pane.thisChat') });
    pool.setDraftVisibility(created.focusedSessionId, 'private');
    pool.setDraft(created.focusedSessionId, session.projectId, label);
  }
}

function buildPaneNavigation(
  cardId: string,
  projectId: string,
  library: ReturnType<typeof useAdeRuntime>['library'],
  openResource: ReturnType<typeof useAdeRuntime>['openChatResource'] | undefined,
) {
  return {
    onOpenFile: (path: string) => {
      const target = { projectId, path, name: path.split('/').pop() || path };
      if (openResource) openResource({ kind: 'preview', projectId, cardId, target });
      else library.openPreview(target);
    },
    onOpenUrl: (url: string) => {
      if (openResource) openResource({ kind: 'browser', projectId, cardId, url });
      else library.openBrowserUrl(url);
    },
    onOpenHtmlArtifact: (html: string, title: string) => {
      const target = { projectId, path: `${title}.html`, name: title, inlineHtml: html };
      if (openResource) openResource({ kind: 'preview', projectId, cardId, target });
      else library.openPreview(target);
    },
  };
}

function PaneFooterComposer({
  canRun,
  isTeammateOwned,
  origin,
  isTeamSpace,
  hasRuns,
  visibility,
  composerCommon,
}: {
  canRun: boolean;
  isTeammateOwned: boolean;
  origin: ReturnType<typeof paneContext>['origin'];
  isTeamSpace: boolean;
  hasRuns: boolean;
  visibility: AdeSessionRef['visibility'];
  composerCommon: ReturnType<typeof buildPaneComposerProps>;
}) {
  const { t } = useAdeI18n();
  if (!canRun || isTeammateOwned) return null;
  return (
    <>
      <AdeComposer
        {...composerCommon}
        isEmptyTeamDraft={!origin && isTeamSpace && !hasRuns}
        visibility={visibility}
      />
      {origin && <div className="ade-slack-private">{t('chat.privateSlack')}</div>}
    </>
  );
}

/** Exact port of Rust `features/agent_bench/pane.rs` + `app/agent_bench/view.rs`. */
export function AdePane({
  card,
  session,
  paneCount,
  focused,
  trailingChrome,
}: AdePaneProps) {
  const { t } = useAdeI18n();
  const runtime = useAdeRuntime();
  const { library, pool, dark, userId } = runtime;
  const paneRef = useRef<HTMLElement>(null);
  const paneSize = usePaneDimensions(paneRef);
  const [dropState, setDropState] = useState<{ edge: DropEdge; refused: boolean } | null>(null);
  const [launcherNotice, setLauncherNotice] = useState<string | null>(null);
  const [selectedAgentOverride, setSelectedAgentOverride] = useState<string | null>(null);
  const transcript = pool.getTranscript(session.id);
  const { origin, machine, canRun, isTeamSpace, canSplitRight, canSplitDown } =
    paneContext({ session, paneCount, width: paneSize.w, height: paneSize.h }, runtime);
  const { isBlank, lastRun, isRunning, isBusy, isStopping, isTeammateOwned, canRetry, verified } =
    derivePaneSessionFlags(session, transcript, userId);

  useLoadRemoteSessionOnce(pool, session, Boolean(origin));
  const { confirmCloseOpen, setClosingRun } = useCloseConfirmation(isRunning, lastRun, focused);

  const effectiveAgentId = selectedAgentOverride ?? session.agentId;
  const paneBrand = paneBrandOf(session, transcript);

  const sendPrompt = (prompt: string, agentId: string | null) => {
    if (!canRun) return;
    void pool.sendMessage({
      cardId: card.id,
      localSessionId: session.id,
      projectId: session.projectId,
      remoteSessionId: session.remoteSessionId,
      agentId,
      prompt,
      isTeamProject: isTeamSpace,
    });
  };

  const {
    byoQueued,
    dismissByoQueued,
    submit: submitOrQueue,
  } = useByoSendQueue(session.projectId, transcript, () => sendPrompt(transcript.draft, effectiveAgentId), canRun);

  const handleDragOver = (e: React.DragEvent<HTMLElement>) => {
    const next = computePaneDropState(e, paneCount);
    if (!next) return;
    e.preventDefault();
    setDropState(next);
  };

  const handleDrop = (event: React.DragEvent<HTMLElement>) => {
    const wasRefused = dropState?.refused ?? false;
    setDropState(null);
    if (!wasRefused) applyPaneOrCardDrop({ event, cardId: card.id, sessionId: session.id, library });
  };

  const handleRequestClose = () => {
    if (isRunning && lastRun) setClosingRun(lastRun.id);
    else library.closeSessionPane(card.id, session.id);
  };

  const handleFork = () => forkCardWithDraft(card, session, runtime.openNewChat, pool, t);
  const moveDraft = (nextId: string) => {
    if (nextId === session.projectId) return;
    if (extractFileMentions(transcript.draft).length) {
      setLauncherNotice(t('composer.removeReferences'));
      return;
    }
    if (!runtime.moveDraft(card.id, session.id, nextId)) {
      setLauncherNotice(t('composer.cannotMove'));
      return;
    }
    setSelectedAgentOverride(null);
    setLauncherNotice(null);
    paneRef.current?.querySelector('textarea')?.focus();
  };

  const handleRetry = () => void pool.retry(session);
  const openResource = runtime.openChatResource;
  const navigation = React.useMemo(
    () => buildPaneNavigation(card.id, session.projectId, library, openResource),
    [card.id, library, openResource, session.projectId],
  );

  const composerCommon = buildPaneComposerProps({
    session,
    transcript,
    pool,
    dark,
    isRunning,
    isStopping,
    isBusy,
    effectiveAgentId,
    lastRunId: lastRun?.id ?? null,
    computerName: machineName(machine),
    byoQueued,
    onDismissByoQueued: dismissByoQueued,
    onSelectAgentOverride: setSelectedAgentOverride,
    // A message for a cloud CLI that isn't ready waits and goes out by itself.
    onSubmit: submitOrQueue,
  });

  return (
    <section
      ref={paneRef}
      className="ade-pane"
      data-focused={focused ? 'true' : 'false'}
      data-blank={isBlank ? 'true' : 'false'}
      onMouseDown={() => library.focusSessionPane(card.id, session.id)}
      onDragOver={handleDragOver}
      onDragLeave={() => setDropState(null)}
      onDrop={handleDrop}
    >
      <PaneHeaderBar
        cardId={card.id}
        sessionId={session.id}
        paneTitle={session.title || t('newChat')}
        slackChannel={origin?.channel}
        isBlank={isBlank}
        paneCount={paneCount}
        canSplitRight={canSplitRight}
        canSplitDown={canSplitDown}
        brand={paneBrand}
        trailingChrome={trailingChrome}
        onRequestClose={handleRequestClose}
      />

      {confirmCloseOpen && (
        <PaneCloseConfirmBar
          onKeepOpen={() => setClosingRun(null)}
          onConfirmClose={() => {
            setClosingRun(null);
            library.closeSessionPane(card.id, session.id);
          }}
        />
      )}

      {isBlank ? (
        <PaneLauncherStage
          projectId={session.projectId}
          isTeamSpace={isTeamSpace}
          visibility={transcript.draftVisibility}
          error={transcript.error}
          notice={launcherNotice}
          composerProps={{ ...composerCommon, disabled: !canRun }}
          sessionId={session.id}
          focused={focused}
          onSelectProject={moveDraft}
          onNoticeChange={setLauncherNotice}
        />
      ) : (
        <div className="ade-conversation-stage">
          {transcript.pending && session.remoteSessionId === null && (
            <PlaceTray
              projectId={session.projectId}
              onSelectProject={moveDraft}
            />
          )}
          <AdeTranscript
            projectId={session.projectId}
            transcript={transcript}
            slack={origin}
            currentUserId={userId}
            canRun={canRun && verified}
            isTeamSpace={isTeamSpace}
            ownerUserId={session.ownerUserId}
            ownerName={session.ownerName}
            visibility={session.visibility}
            onLoadEarlier={() => {
              if (session.remoteSessionId) {
                void pool.loadEarlierRuns(session.id, session.projectId, session.remoteSessionId);
              }
            }}
            onApprove={(runId, callId, allow) =>
              void pool.approveTool(session.id, session.projectId, runId, callId, allow)
            }
            onResolveQuestion={(run, request, body) => void pool.answerQuestion(session.id, session.projectId, run, request, body)}
            onFork={handleFork}
            {...navigation}
            onDismissError={() => pool.clearError(session.id)}
            onRetry={canRetry && canRun ? handleRetry : undefined}
            footerComposer={
              <PaneFooterComposer
                canRun={canRun}
                isTeammateOwned={isTeammateOwned}
                origin={origin}
                isTeamSpace={isTeamSpace}
                hasRuns={transcript.runs.length > 0}
                visibility={session.visibility}
                composerCommon={composerCommon}
              />
            }
          />
        </div>
      )}

      {dropState && (
        <div
          className="ade-drop-overlay"
          data-edge={dropState.edge}
          data-refused={dropState.refused ? 'true' : 'false'}
        />
      )}
    </section>
  );
}
