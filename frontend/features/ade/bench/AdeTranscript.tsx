'use client';

import React, { useMemo, useState } from 'react';
import { useCopyFeedback } from './useCopyFeedback';
import { slackMessage, type SlackOrigin } from '../chatApps/api';
import { useTranscriptScroll } from './useTranscriptScroll';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import remarkBreaks from 'remark-breaks';
import {
  ArrowDown,
  Check,
  CircleAlert,
  FileText,
  LockKeyhole,
  ShieldAlert,
  Users,
} from 'lucide-react';
import { AdeLoadingArea, AdeLoadingMark, AdeSpinner } from '../loading/AdeLoadingMark';
import { DisclosureReveal } from '../motion/motionPrimitives';
import {
  runActive,
  runCanApprove,
  pendingQuestion,
  replyStreaming,
  type QuestionResolution,
  type AgentRun,
  type AgentTool,
  type SessionVisibility,
} from '@/features/agent/runtime/types';
import { memberAvatarColor, memberAvatarInitial } from '../livery/liveryEngine';
import { useAdeRuntime } from '../store/adeRuntime';
import { replyParts } from '@/features/agent/runtime/replyParts';
import { QuestionDock } from '@/features/agent/components/QuestionDock';
import { HostArtifact } from './HostArtifact';
import { wakeProgress } from '../computer/power';
import { AdeFileChipCard } from './AdeArtifactCard';
import {
  AssistantCodeBlock,
  LiveThinkingTail,
  SemanticToolList,
  formatMessageTimestamp,
  looksLikeWorkspaceFilePath,
  stripLineAnchor,
} from './AdeTranscriptParts';
import {
  ThinkingBlock,
  TurnTimelineRibbon,
  WorkspaceMarkdownImage,
  WorkspaceMarkdownLink,
  extractReasoningFromRun,
} from './AdeTranscriptExtras';
import type { TranscriptSessionState } from '../types';
import { useAdeI18n, adeT } from '../i18n';

export interface AdeTranscriptProps {
  slack?: SlackOrigin;
  projectId: string;
  transcript: TranscriptSessionState;
  currentUserId: string | null;
  isTeamSpace: boolean;
  canRun?: boolean;
  ownerUserId: string | null;
  ownerName: string | null;
  visibility: SessionVisibility;
  footerComposer?: React.ReactNode;
  onLoadEarlier: () => void;
  onApprove: (runId: string, callId: string, allow: boolean) => void;
  onFork: () => void;
  onOpenFile: (path: string) => void;
  onOpenUrl?: (url: string) => void;
  onOpenHtmlArtifact: (html: string, title: string) => void;
  onResolveQuestion?: (run: string, request: string, body: QuestionResolution) => void;
  onRetry?: () => void;
  onDismissError: () => void;
}

function extractTouchedFiles(tools: readonly AgentTool[] | undefined): string[] {
  if (!tools?.length) return [];
  const paths = new Set<string>();
  for (const tool of tools) {
    const raw =
      (typeof tool.input?.path === 'string' && tool.input.path) ||
      (typeof tool.input?.file_path === 'string' && tool.input.file_path) ||
      (typeof tool.input?.target === 'string' && tool.input.target) ||
      null;
    if (raw && !raw.startsWith('.git/')) {
      paths.add(raw.replace(/^\/workspace\/repo\/?/, '').replace(/^\/+/, ''));
    }
  }
  return [...paths];
}

type TaskBarStatusKind = 'waking' | 'waiting' | 'working' | 'failed' | 'stopped' | 'done';

function resolveTaskStatus(
  transcript: TranscriptSessionState,
  lastRun: AgentRun | undefined,
  waitingTool: AgentTool | null,
): { kind: TaskBarStatusKind; label: string } {
  if (transcript.waking) return { kind: 'waking', label: adeT('tr.waking') };
  if (waitingTool) return { kind: 'waiting', label: adeT('tr.waitingApproval') };
  if (runActive(lastRun) || transcript.submitting) return { kind: 'working', label: adeT('tr.working') };
  if (lastRun?.state === 'conflict') return { kind: 'failed', label: adeT('tr.conflict') };
  if (lastRun?.state === 'outcome_unknown') return { kind: 'failed', label: adeT('tr.outcomeUnknown') };
  if (lastRun?.state === 'failed') return { kind: 'failed', label: adeT('tr.failed') };
  if (lastRun?.state === 'stopped') return { kind: 'stopped', label: adeT('tr.stopped') };
  return { kind: 'done', label: adeT('tr.done') };
}

function AssistantRunBlock({
  projectId,
  run,
  dark,
  onOpenFile,
  onOpenUrl,
  onOpenHtmlArtifact,
}: {
  projectId: string;
  run: AgentRun;
  dark: boolean;
  onOpenFile: (path: string) => void;
  onOpenUrl?: (url: string) => void;
  onOpenHtmlArtifact: (html: string, title: string) => void;
}) {
  const tools = useMemo(() => run.tools ?? [], [run.tools]);
  const touchedFiles = useMemo(() => extractTouchedFiles(tools), [tools]);
  const { reasoning, cleanText: text } = useMemo(() => extractReasoningFromRun(run), [run]);
  const parts = useMemo(() => replyParts(run.snapshot.text ?? '', text, tools), [run.snapshot.text, text, tools]);
  const copy = useCopyFeedback(text, 'tr.copyResponse');
  const active = runActive(run);
  const durationSec = Math.max(
    0,
    Math.round(((Date.parse(run.updated_at) || Date.now()) - (Date.parse(run.created_at) || Date.now())) / 1000),
  );

  return (
    <div className="ade-assistant-turn" data-copied={copy.copied ? 'true' : 'false'}>
      <TurnTimelineRibbon run={run} active={active} />
      {reasoning && <ThinkingBlock reasoning={reasoning} durationSec={durationSec} />}
      {parts.map((part, index) => 'tools' in part ? (
        <SemanticToolList key={`tools:${part.tools[0]?.call_id}`} tools={part.tools} active={active} onOpenFile={onOpenFile} />
      ) : (
        <div className="ade-assistant-prose" key={`prose:${index}`}>
          <ReactMarkdown
            remarkPlugins={[remarkGfm, remarkBreaks]}
            components={{
              pre({ children }) {
                return <>{children}</>;
              },
              a({ href, children }) {
                return (
                  <WorkspaceMarkdownLink
                    href={href}
                    onOpenFile={onOpenFile}
                    onOpenUrl={onOpenUrl}
                  >
                    {children}
                  </WorkspaceMarkdownLink>
                );
              },
              img({ src, alt }) {
                return (
                  <WorkspaceMarkdownImage
                    projectId={projectId}
                    src={typeof src === 'string' ? src : undefined}
                    alt={alt}
                    onOpenFile={onOpenFile}
                  />
                );
              },
              table({ children }) {
                return (
                  <div className="ade-md-table-wrap">
                    <table className="ade-md-table">{children}</table>
                  </div>
                );
              },
              code({ className, children, ...rest }) {
                const textVal = String(children ?? '');
                const isBlock = Boolean(className) || textVal.includes('\n');
                if (!isBlock) {
                  if (looksLikeWorkspaceFilePath(textVal)) {
                    const clean = stripLineAnchor(textVal);
                    return (
                      <button
                        type="button"
                        className="ade-inline-file-chip"
                        title={textVal.trim()}
                        onClick={() => onOpenFile(clean)}
                      >
                        <FileText size={11.5} strokeWidth={1.75} />
                        <span>{textVal.trim()}</span>
                      </button>
                    );
                  }
                  return (
                    <code className="ade-inline-code" {...rest}>
                      {children}
                    </code>
                  );
                }
                return (
                  <AssistantCodeBlock
                    className={className}
                    dark={dark}
                    streaming={replyStreaming(run) && index === parts.length - 1}
                    onOpenHtmlArtifact={onOpenHtmlArtifact}
                  >
                    {children}
                  </AssistantCodeBlock>
                );
              },
            }}
          >
            {part.text}
          </ReactMarkdown>
        </div>
      ))}
      {run.state === 'failed' && (
        <div role="alert" className="ade-status-card" data-tone="danger">{run.snapshot.error_message || adeT('tr.failed')}</div>
      )}
      {!!run.artifacts?.length && (
        <div className="ade-artifact-strip">
          {run.artifacts.map(artifact => <HostArtifact key={`${artifact.id}:${artifact.contentRevision ?? ''}`}
            artifact={artifact} dark={dark} onOpenFile={onOpenFile} onOpenUrl={onOpenUrl} onOpenHtmlArtifact={onOpenHtmlArtifact} />)}
        </div>
      )}

      {active && !pendingQuestion(run) && (
        <LiveThinkingTail startedAtIso={run.created_at} hasTools={tools.length > 0} />
      )}

      {touchedFiles.length > 0 && !run.artifacts?.length && !active && (
        <div className="ade-artifact-strip">
          {touchedFiles.slice(0, 6).map(filePath => (
            <AdeFileChipCard key={filePath} path={filePath} dark={dark} onOpen={onOpenFile} />
          ))}
        </div>
      )}

      <div className="ade-msg-footer" data-visible={copy.visible ? 'true' : 'false'}>
        {!active && (
          <>
            {text && (
              <button
                type="button"
                className="ade-msg-copy-btn"
                {...copy.props}
              >
                {copy.icon(13)}
              </button>
            )}
            <span className="ade-msg-time">{formatMessageTimestamp(run.updated_at)}</span>
          </>
        )}
      </div>
    </div>
  );
}

function TranscriptTaskBar({
  statusKind,
  statusLabel,
  effectiveOwnerId,
  effectiveOwnerName,
  isOwner,
  visibility,
}: {
  statusKind: TaskBarStatusKind;
  statusLabel: string;
  effectiveOwnerId: string | null;
  effectiveOwnerName: string;
  isOwner: boolean;
  visibility: SessionVisibility;
}) {
  const { t } = useAdeI18n();
  return (
    <div className="ade-task-bar">
      <div className="ade-task-bar-inner">
        <span className="ade-task-status" data-kind={statusKind}>
          {(statusKind === 'working' || statusKind === 'waking') && (
            <AdeSpinner size={11} ariaLabel={t('tr.working')} />
          )}
          {statusKind === 'waiting' && <span className="ade-task-dot-accent" />}
          {statusKind === 'done' && <Check size={12} strokeWidth={2} />}
          {statusKind === 'failed' && <CircleAlert size={12} strokeWidth={1.9} />}
          <span>{statusLabel}</span>
        </span>
        <div className="ade-task-bar-right">
          {effectiveOwnerId && (
            <span className="ade-task-owner">
              <span
                className="ade-person-mark"
                style={{ backgroundColor: memberAvatarColor(effectiveOwnerId) }}
              >
                {memberAvatarInitial(effectiveOwnerName, null)}
              </span>
              <span>{isOwner ? t('tr.you') : effectiveOwnerName}</span>
            </span>
          )}
          <span className="ade-visibility-chip" aria-label={visibility === 'project' ? t('tr.teamVisible') : t('tr.onlyYou')}>
            {visibility === 'project' ? (
              <>
                <Users size={12} strokeWidth={1.8} />
                <span>{t('tr.teamVisible')}</span>
              </>
            ) : (
              <>
                <LockKeyhole size={12} strokeWidth={1.8} />
                <span>{t('tr.onlyYou')}</span>
              </>
            )}
          </span>
        </div>
      </div>
    </div>
  );
}

function TranscriptApprovalDock({
  runId,
  waitingTools,
  resolving,
  onApprove,
}: {
  runId: string;
  waitingTools: readonly AgentTool[];
  resolving: string | null;
  onApprove: (runId: string, callId: string, allow: boolean) => void;
}) {
  const { t } = useAdeI18n();
  const tool = waitingTools[0]!;
  const pendingCount = waitingTools.length;
  const isResolving = resolving !== null;
  const status = resolving === 'stop' ? t('composer.stopping') : t('tr.resolving');
  const cwd = typeof tool.input?.cwd === 'string' ? tool.input.cwd : null;
  const reason = typeof tool.input?.reason === 'string' ? tool.input.reason : null;
  const grantRoot = typeof tool.input?.grant_root === 'string' ? tool.input.grant_root : null;

  return (
    <div className="ade-approval-dock">
      <div className="ade-approval-header">
        <span className="ade-approval-icon-box">
          <ShieldAlert size={14} strokeWidth={1.7} style={{ color: 'var(--po-ade-blocking-icon)' }} />
        </span>
        <div className="ade-approval-title-group">
          <div className="ade-approval-title">
            {t('tr.approvalRequired')}
            {pendingCount > 1 && <span className="ade-approval-queue-badge">{t('tr.pending', { n: pendingCount })}</span>}
          </div>
          <div className="ade-approval-sub">
            {tool.name}
            {cwd ? ` · ${t('tr.cwd', { path: cwd })}` : ''}
            {grantRoot ? ` · ${t('tr.scope', { path: grantRoot })}` : ''}
          </div>
        </div>
        <span role="status" className="ade-approval-status">{isResolving ? status : t('tr.waiting')}</span>
      </div>
      {reason && <div className="ade-approval-reason">{reason}</div>}
      <pre className="ade-approval-preview">
        {typeof tool.input?.command === 'string'
          ? tool.input.command
          : JSON.stringify(tool.input, null, 2)}
      </pre>
      <div className="ade-approval-actions">
        <button
          type="button"
          className="ade-btn ade-btn-quiet"
          disabled={isResolving}
          onClick={() => onApprove(runId, tool.call_id, false)}
        >
          {t('tr.deny')}
        </button>
        <button
          type="button"
          className="ade-btn ade-btn-primary"
          disabled={isResolving}
          onClick={() => onApprove(runId, tool.call_id, true)}
        >
          {t('tr.allowOnce')}
        </button>
      </div>
    </div>
  );
}

function TranscriptReadOnlyDock({
  ownerId,
  ownerName,
  onFork,
}: {
  ownerId: string | null;
  ownerName: string;
  onFork: () => void;
}) {
  const { t } = useAdeI18n();

  return (
    <div className="ade-readonly-dock">
      <div className="ade-readonly-meta">
        <span
          className="ade-person-mark ade-person-mark-18"
          style={{ backgroundColor: memberAvatarColor(ownerId ?? 'teammate') }}
        >
          {memberAvatarInitial(ownerName, null)}
        </span>
        <span>
          {t('tr.readOnlyTask', { owner: ownerName })}
        </span>
      </div>
      <div className="ade-readonly-actions">
        <button type="button" className="ade-btn ade-btn-secondary" onClick={onFork}>
          {t('tr.startOwn')}
        </button>
      </div>
    </div>
  );
}

function TranscriptStatusBand({
  transcript,
  onRetry,
  onDismissError,
}: {
  transcript: TranscriptSessionState;
  onRetry?: () => void;
  onDismissError: () => void;
}) {
  const { t } = useAdeI18n();
  const [showDiag, setShowDiag] = useState(false);
  const wakingHere = transcript.waking && !transcript.pending;
  if (!wakingHere && !transcript.reconnecting && !transcript.error) return null;
  return (
    <div className="ade-status-band">
      <div className="ade-status-band-inner">
        {wakingHere && (
          <div className="ade-status-card" data-tone="neutral">
            <AdeLoadingMark layout="inline" size="xs" ariaHidden />
            <span>{t('tr.wakingBeforeTask')}</span>
          </div>
        )}
        {transcript.reconnecting && (
          <div className="ade-reconnecting-notice">
            <AdeLoadingMark layout="inline" size="xs" ariaHidden />
            <span>{t('tr.reconnecting')}</span>
          </div>
        )}
        {transcript.error && (
          <div className="ade-status-card ade-status-card-col" data-tone="danger">
            <div className="ade-status-card-row">
              <CircleAlert
                size={14}
                strokeWidth={1.8}
                style={{ color: 'var(--po-danger)', marginTop: 2, flexShrink: 0 }}
              />
              <span className="ade-status-card-text">{transcript.error}</span>
              <div className="ade-status-card-actions">
                <button
                  type="button"
                  className="ade-inline-link"
                  onClick={() => setShowDiag(prev => !prev)}
                >
                  {showDiag ? t('tr.hideDetails') : t('tr.details')}
                </button>
                {onRetry && (
                  <button type="button" className="ade-inline-link" onClick={onRetry}>
                    {t('retry')}
                  </button>
                )}
                <button type="button" className="ade-inline-link" onClick={onDismissError}>
                  {t('tr.dismiss')}
                </button>
              </div>
            </div>
            <DisclosureReveal open={showDiag}>
              <pre className="ade-status-diag">
                {`Session: ${transcript.sessionId ?? 'new'}\nError: ${transcript.error}`}
              </pre>
            </DisclosureReveal>
          </div>
        )}
      </div>
    </div>
  );
}

function TranscriptTurnPair({
  asker,
  projectId,
  run,
  handoffBy,
  dark,
  currentUserId,
  onOpenFile,
  onOpenUrl,
  onOpenHtmlArtifact,
}: {
  projectId: string;
  run: AgentRun;
  asker?: string;
  handoffBy: string | null;
  dark: boolean;
  currentUserId: string | null;
  onOpenFile: (path: string) => void;
  onOpenUrl?: (url: string) => void;
  onOpenHtmlArtifact: (html: string, title: string) => void;
}) {
  const { t } = useAdeI18n();
  const prompt = asker ? slackMessage(run.prompt) : run.prompt;
  const copy = useCopyFeedback(prompt, 'tr.copyMessage');
  const isOwnMsg = !run.user_id || run.user_id === currentUserId;

  return (
    <div className="ade-turn-pair">
      {handoffBy && (
        <div className="ade-handoff-divider" role="separator">
          <span>{handoffBy} took over this task</span>
        </div>
      )}
      <div className="ade-user-turn" data-copied={copy.copied ? 'true' : 'false'}>
        {asker && <div className="ade-user-speaker">{asker}</div>}
        {!asker && !isOwnMsg && (
          <div className="ade-user-speaker">
            <span
              className="ade-person-mark"
              style={{ backgroundColor: memberAvatarColor(run.user_id ?? 'teammate') }}
            >
              {memberAvatarInitial(run.sender_name, null)}
            </span>
            <span>{run.sender_name || t('tr.teammate')}</span>
          </div>
        )}
        <div className="ade-user-row">
          <div className="ade-user-bubble" data-teammate={isOwnMsg ? 'false' : 'true'}>
            {run.attachments && run.attachments.length > 0 && (
              <div className="ade-user-attachments">
                {run.attachments.map((att, idx) => (
                  <img
                    key={`${att.name}-${idx}`}
                    src={`data:${att.mime_type};base64,${att.data_base64}`}
                    alt={att.name}
                    className="ade-user-attachment-thumb"
                  />
                ))}
              </div>
            )}
            <div className="ade-user-text">{prompt}</div>
          </div>
        </div>
        <div className="ade-msg-footer ade-msg-footer-user" data-visible={copy.visible ? 'true' : 'false'}>
          <span className="ade-msg-time">{formatMessageTimestamp(run.created_at)}</span>
          <button
            type="button"
            className="ade-msg-copy-btn"
            {...copy.props}
          >
            {copy.icon(13)}
          </button>
        </div>
      </div>

      <AssistantRunBlock
        projectId={projectId}
        run={run}
        dark={dark}
        onOpenFile={onOpenFile}
        onOpenUrl={onOpenUrl}
        onOpenHtmlArtifact={onOpenHtmlArtifact}
      />
    </div>
  );
}

function deriveTranscriptMeta(
  transcript: TranscriptSessionState,
  currentUserId: string | null,
  ownerUserId: string | null,
  ownerName: string | null,
  visibility: SessionVisibility,
) {
  const lastRun = transcript.runs.at(-1);
  const waitingTools = runCanApprove(lastRun)
    ? (lastRun?.tools ?? []).filter(t => t.state === 'waiting')
    : [];
  const waitingTool = waitingTools[0] ?? null;
  const effectiveOwnerId = lastRun?.session_owner_user_id ?? ownerUserId;
  const effectiveOwnerName = lastRun?.session_owner_name ?? ownerName ?? adeT('tr.teammate');
  const isOwner = !effectiveOwnerId || effectiveOwnerId === currentUserId;
  const effectiveVis: SessionVisibility = lastRun?.session_visibility ?? visibility;
  const status = resolveTaskStatus(transcript, lastRun, waitingTool);
  return {
    lastRun,
    waitingTools,
    waitingTool,
    effectiveOwnerId,
    effectiveOwnerName,
    isOwner,
    effectiveVis,
    statusKind: status.kind,
    statusLabel: status.label,
    hasRuns: transcript.runs.length > 0,
  };
}

/**
 * Exact port of Rust `chat_session/shell.rs` 4-band pinned layout:
 * 1. Fixed TaskBar
 * 2. Fixed StatusBand (waking / reconnecting / errors)
 * 3. Scrollable Transcript + 18px top scroll-fade + 32px JumpLatest button
 * 4. Fixed Bottom Dock (ApprovalDock + ReadOnlyTaskDock / Composer)
 */
function resolveTurnHandoff(
  prevRun: AgentRun | null,
  run: AgentRun,
  currentUserId: string | null,
): string | null {
  if (!prevRun?.user_id || !run.user_id || prevRun.user_id === run.user_id) return null;
  if (run.user_id === currentUserId) return adeT('tr.you');
  return run.sender_name || adeT('tr.teammate');
}

// A keystroke changes the composer, not every historical Markdown tree.
// During streaming only the replaced run (or a changed handoff) needs to paint.
const StableTurn = React.memo(TranscriptTurnPair);
/** The message just sent, shown at once; under it, the computer waking up or taking the task. */
function PendingTurn({ projectId, pending, waking }: {
  projectId: string;
  pending: NonNullable<TranscriptSessionState['pending']>;
  waking: boolean;
}) {
  const { t } = useAdeI18n();
  const { pool, getIdentity, machines } = useAdeRuntime();
  const progress = wakeProgress(pool.getComputeState(projectId));
  const name = getIdentity(projectId).name || machines.find(m => m.id === projectId)?.name || '';
  return (
    <div className="ade-turn-pair ade-turn-pending">
      <div className="ade-user-turn">
        <div className="ade-user-row">
          <div className="ade-user-bubble" data-teammate="false">
            <div className="ade-user-text">{pending.prompt}</div>
          </div>
        </div>
      </div>
      <div className="ade-assistant-turn">
        {waking ? (
          <div className="ade-wake-card" role="status">
            <div className="ade-wake-row">
              <AdeLoadingMark layout="inline" size="xs" ariaHidden />
              <span>{t('pc.wakingTitle', { computer: name })}</span>
            </div>
            <div className="ade-wake-bar" aria-hidden="true">
              <i style={{ transform: `scaleX(${Math.max(0.04, progress)})` }} />
            </div>
            <div className="ade-wake-sub">{t('pc.wakingSub')}</div>
          </div>
        ) : (
          <div className="ade-status-card ade-pending-status" data-tone="neutral" role="status">
            <AdeLoadingMark layout="inline" size="xs" ariaHidden />
            <span>{t('tr.working')}</span>
          </div>
        )}
      </div>
    </div>
  );
}

const TranscriptHistory = React.memo(function TranscriptHistory({ runs, slack, ...props }: Pick<AdeTranscriptProps,
  'slack' | 'projectId' | 'currentUserId' | 'onOpenFile' | 'onOpenUrl' | 'onOpenHtmlArtifact'> & {
    runs: readonly AgentRun[]; dark: boolean;
  }) {
  return runs.map((run, idx) => (
    <StableTurn key={run.id} {...props} run={run}
      // Channel 1 records its run ID as submissionId; history projects that as request_id.
      asker={slack?.askers.get(run.id) ?? slack?.askers.get(run.request_id)}
      handoffBy={resolveTurnHandoff(idx > 0 ? runs[idx - 1] : null, run, props.currentUserId)} />
  ));
});

function TranscriptBottomDock({
  meta,
  resolving,
  footerComposer,
  onApprove,
  onResolveQuestion,
  onFork,
}: {
  onResolveQuestion?: AdeTranscriptProps['onResolveQuestion'];
  meta: ReturnType<typeof deriveTranscriptMeta>;
  resolving: string | null;
  footerComposer?: React.ReactNode;
  onApprove: (runId: string, callId: string, allow: boolean) => void;
  onFork: () => void;
}) {
  const { t } = useAdeI18n();
  const showApprovals = meta.isOwner && Boolean(meta.lastRun && meta.waitingTools.length > 0);
  const showReadOnly = !meta.isOwner && meta.hasRuns;
  const question = meta.isOwner && onResolveQuestion ? pendingQuestion(meta.lastRun) : undefined;
  if (!question && !showApprovals && !showReadOnly && !footerComposer) return null;

  return (
    <div className="ade-chat-dock">
      <div className="ade-chat-dock-inner">
        {showApprovals && meta.lastRun && (
          <TranscriptApprovalDock
            key={JSON.stringify([meta.lastRun.id, meta.waitingTools[0]!.call_id])}
            runId={meta.lastRun.id}
            waitingTools={meta.waitingTools}
            resolving={resolving}
            onApprove={onApprove}
          />
        )}

        {!showApprovals && question && meta.lastRun && onResolveQuestion && (
          <QuestionDock key={JSON.stringify([meta.lastRun.id, question.requestId, question.sequence, question.questions])}
            className="ade-approval-dock" labels={{ custom: t('run.custom'), skip: t('run.skip'), answer: t('run.answer') }}
            question={question} busy={resolving !== null}
            onResolve={body => onResolveQuestion(meta.lastRun!.id, question.requestId, body)} />
        )}
        {showReadOnly ? (
          <TranscriptReadOnlyDock
            ownerId={meta.effectiveOwnerId}
            ownerName={meta.effectiveOwnerName}
            onFork={onFork}
          />
        ) : (
          footerComposer
        )}
      </div>
    </div>
  );
}

export function AdeTranscript({
  slack,
  projectId,
  transcript,
  currentUserId,
  isTeamSpace,
  canRun = true,
  ownerUserId,
  ownerName,
  visibility,
  footerComposer,
  onLoadEarlier,
  onApprove,
  onResolveQuestion,
  onFork,
  onOpenFile,
  onOpenUrl,
  onOpenHtmlArtifact,
  onRetry,
  onDismissError,
}: AdeTranscriptProps) {
  const { t } = useAdeI18n();
  const { dark } = useAdeRuntime();

  const meta = deriveTranscriptMeta(transcript, currentUserId, ownerUserId, ownerName, visibility);
  const tail = meta.lastRun;
  const { scrollRef, handleScroll, scrollToBottom, atBottom, unreadWhileScrolled, fadeOpacity } = useTranscriptScroll(tail);

  return (
    <div className="ade-transcript-host">
      {isTeamSpace && meta.hasRuns && (
        <TranscriptTaskBar
          statusKind={meta.statusKind}
          statusLabel={meta.statusLabel}
          effectiveOwnerId={meta.effectiveOwnerId}
          effectiveOwnerName={meta.effectiveOwnerName}
          isOwner={meta.isOwner}
          visibility={meta.effectiveVis}
        />
      )}

      {!isTeamSpace && (tail?.state === 'conflict' || tail?.state === 'outcome_unknown') && (
        <div role="status" className="ade-status-card" data-tone="danger">{meta.statusLabel}</div>
      )}
      <TranscriptStatusBand
        key={transcript.error ?? ''}
        transcript={transcript}
        onRetry={onRetry}
        onDismissError={onDismissError}
      />

      <div className="ade-transcript-viewport-wrap">
        <div
          className="ade-transcript-top-fade"
          style={{ opacity: fadeOpacity }}
          aria-hidden="true"
        />
        <div ref={scrollRef} className="ade-transcript-scroll" onScroll={handleScroll}>
          <div className="ade-transcript-column">
            {transcript.hasEarlier && (
              <button
                type="button"
                className="ade-load-earlier-btn"
                disabled={transcript.loading}
                onClick={onLoadEarlier}
              >
                {transcript.loading ? t('tr.loadingEarlier') : t('tr.loadEarlier')}
              </button>
            )}

            {transcript.loading && !meta.hasRuns && (
              <div className="ade-transcript-loading">
                <AdeLoadingArea label={t('tr.loadingConversation')} size="md" />
              </div>
            )}

            <TranscriptHistory
              slack={slack}
              projectId={projectId}
              runs={transcript.runs}
              dark={dark}
              currentUserId={currentUserId}
              onOpenFile={onOpenFile}
              onOpenUrl={onOpenUrl}
              onOpenHtmlArtifact={onOpenHtmlArtifact}
            />
            {transcript.pending && <PendingTurn projectId={projectId} pending={transcript.pending} waking={transcript.waking} />}
          </div>
        </div>

        <button
          type="button"
          className="ade-jump-latest"
          data-visible={!atBottom ? 'true' : 'false'}
          aria-label={t('tr.jumpLatest')}
          aria-hidden={atBottom}
          tabIndex={atBottom ? -1 : 0}
          onClick={() => scrollToBottom(true)}
        >
          <ArrowDown size={14} strokeWidth={1.8} />
          {unreadWhileScrolled && <span className="ade-jump-unread-dot" aria-hidden="true" />}
        </button>
      </div>

      <TranscriptBottomDock
        meta={canRun ? meta : { ...meta, waitingTools: [] }}
        resolving={transcript.resolving}
        footerComposer={footerComposer}
        onApprove={onApprove}
        onResolveQuestion={canRun ? onResolveQuestion : undefined}
        onFork={onFork}
      />
    </div>
  );
}
