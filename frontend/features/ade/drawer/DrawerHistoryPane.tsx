'use client';

import React, { useCallback, useEffect, useMemo, useState } from 'react';
import useSWR from 'swr';
import {
  AlertTriangle,
  ChevronLeft,
  GitCommitHorizontal,
  RefreshCw,
  RotateCcw,
} from 'lucide-react';
import { AdeHistorySkeleton } from '../loading/AdeLoadingMark';
import {
  getProjectHistory,
  rollbackToVersion,
  type VersionCommitInfo,
} from '@/lib/contentTreeApi';
import { workspaceKeys } from '@/lib/queryKeys';
import { useCommitUpdates } from '@/contexts/VersionWebSocketContext';
import { CommitDetail } from '@/features/history/components/CommitDetail';
import { formatOperatorLabel, parseOperator } from '@/features/history/historyPresentation';
import { useAdeRuntime } from '../store/adeRuntime';
import { useAdeI18n } from '../i18n';

function formatRelative(iso?: string | null): string {
  if (!iso) return '';
  const ts = Date.parse(iso);
  if (!Number.isFinite(ts)) return '';
  const diffMin = Math.round((Date.now() - ts) / 60_000);
  if (diffMin < 1) return 'just now';
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.round(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(ts).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function HistoryCommitDetailView({
  projectId,
  selectedCommit,
  parentCommitId,
  canRestore,
  isLatest,
  onBack,
  onRestored,
}: {
  projectId: string;
  selectedCommit: VersionCommitInfo;
  parentCommitId: string | null;
  canRestore: boolean;
  isLatest: boolean;
  onBack: () => void;
  onRestored: () => Promise<void>;
}) {
  const { t } = useAdeI18n();
  const { pushNotice } = useAdeRuntime();
  const [confirmRestore, setConfirmRestore] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [restoreError, setRestoreError] = useState<string | null>(null);

  const handleRestore = async () => {
    if (restoring) return;
    setRestoring(true);
    setRestoreError(null);
    try {
      await rollbackToVersion(selectedCommit.commit_id, projectId);
      setConfirmRestore(false);
      pushNotice(t('dr.restoredTo', { commit: selectedCommit.commit_id.slice(0, 7) }), 'success');
      await onRestored();
    } catch (err) {
      setRestoreError(err instanceof Error ? err.message : t('dr.restoreFailed'));
    } finally {
      setRestoring(false);
    }
  };

  return (
    <div className="ade-history-pane ade-subview-push">
      <div className="ade-drawer-subbar">
        <button type="button" className="ade-subbar-back-label" onClick={onBack}>
          <ChevronLeft size={15} strokeWidth={1.6} />
          <span>{t('dr.history')}</span>
        </button>
        <span className="ade-crumb-sep">/</span>
        <span className="ade-crumb" data-current="true">
          {selectedCommit.commit_id.slice(0, 7)}
        </span>
        <div className="ade-drawer-header-spacer" />
        {canRestore && !isLatest && (
          <button type="button" className="ade-save-chip" onClick={() => setConfirmRestore(true)}>
            <RotateCcw size={12} strokeWidth={1.8} />
            <span>{t('dr.restore')}</span>
          </button>
        )}
      </div>

      {confirmRestore && (
        <div className="ade-history-restore-bar" role="alertdialog">
          <span>
            Restore entire workspace to {selectedCommit.commit_id.slice(0, 7)}? (Creates a new
            forward commit.)
          </span>
          <div className="ade-history-restore-actions">
            <button
              type="button"
              className="ade-btn ade-btn-secondary"
              disabled={restoring}
              onClick={() => setConfirmRestore(false)}
            >
              Cancel
            </button>
            <button
              type="button"
              className="ade-btn ade-btn-primary"
              disabled={restoring}
              onClick={() => void handleRestore()}
            >
              {restoring ? t('dr.restoring') : t('dr.confirmRestore')}
            </button>
          </div>
        </div>
      )}

      {restoreError && <div className="ade-drawer-error-bar">{restoreError}</div>}

      <div className="ade-history-detail-scroll">
        <CommitDetail
          projectId={projectId}
          commit={selectedCommit}
          parentCommitId={parentCommitId}
        />
      </div>
    </div>
  );
}

function HistoryCommitRow({
  commit,
  onSelect,
}: {
  commit: VersionCommitInfo;
  onSelect: (commitId: string) => void;
}) {
  const { t } = useAdeI18n();
  const op = parseOperator(commit.who);
  const who = op.id
    ? `${formatOperatorLabel(op.type)} · ${op.id.slice(0, 8)}`
    : formatOperatorLabel(op.type);
  return (
    <button
      type="button"
      className="ade-history-row"
      onClick={() => onSelect(commit.commit_id)}
    >
      <div className="ade-history-row-top">
        <span className="ade-history-msg">{commit.message || t('dr.untitledChange')}</span>
        <span className="ade-history-time">{formatRelative(commit.created_at)}</span>
      </div>
      <div className="ade-history-row-meta">
        <span>{who}</span>
        <span>·</span>
        <span className="ade-history-sha">{commit.commit_id.slice(0, 7)}</span>
        {commit.conflicts.length > 0 && (
          <span className="ade-history-conflict-pill">
            {commit.conflicts.length} conflict{commit.conflicts.length === 1 ? '' : 's'}
          </span>
        )}
      </div>
    </button>
  );
}

function HistoryListEmptyStates({
  isLoading,
  error,
  count,
}: {
  isLoading: boolean;
  error: unknown;
  count: number;
}) {
  const { t } = useAdeI18n();
  if (isLoading && count === 0) {
    return <AdeHistorySkeleton />;
  }
  if (error) {
    return (
      <div className="ade-drawer-empty">
        <span style={{ color: 'var(--po-danger)' }}>{t('dr.historyFailed')}</span>
      </div>
    );
  }
  if (!isLoading && count === 0) {
    return (
      <div className="ade-drawer-empty">
        <GitCommitHorizontal size={18} strokeWidth={1.5} style={{ color: 'var(--po-text-subtle)' }} />
        <span>{t('dr.noCommits')}</span>
      </div>
    );
  }
  return null;
}

/** Stacked drawer-native Cloud History viewer with live WebSocket updates, restore & pagination. */
export function DrawerHistoryPane({
  projectId,
  canRestore = false,
}: {
  projectId: string;
  canRestore?: boolean;
}) {
  const { t } = useAdeI18n();
  const { pool } = useAdeRuntime();
  const [limit, setLimit] = useState(50);
  const { data, error, isLoading, mutate } = useSWR(
    [...workspaceKeys.history(projectId), limit],
    () => getProjectHistory(projectId, limit),
    { revalidateOnFocus: false },
  );
  const [selectedCommitId, setSelectedCommitId] = useState<string | null>(null);
  const [returnedFromDetail, setReturnedFromDetail] = useState(false);

  const refreshHistory = useCallback(() => {
    void mutate();
  }, [mutate]);

  useCommitUpdates(refreshHistory);
  useEffect(() => {
    return pool.onPublicationCommitted(committedProjectId => {
      if (committedProjectId === projectId) refreshHistory();
    });
  }, [pool, projectId, refreshHistory]);

  const commits = useMemo<VersionCommitInfo[]>(
    () => [...(data?.commits ?? [])].reverse(),
    [data?.commits],
  );
  const selectedIndex = selectedCommitId
    ? commits.findIndex(c => c.commit_id === selectedCommitId)
    : -1;
  const selectedCommit = selectedIndex >= 0 ? commits[selectedIndex] : null;
  const parentCommitId = selectedIndex >= 0 ? (commits[selectedIndex + 1]?.commit_id ?? null) : null;
  const remaining = data ? Math.max(0, data.total - commits.length) : 0;
  const latestConflicts = commits[0]?.conflicts ?? [];

  if (selectedCommit) {
    return (
      <HistoryCommitDetailView
        projectId={projectId}
        selectedCommit={selectedCommit}
        parentCommitId={parentCommitId}
        canRestore={canRestore}
        isLatest={selectedIndex === 0}
        onBack={() => {
          setReturnedFromDetail(true);
          setSelectedCommitId(null);
        }}
        onRestored={async () => {
          setReturnedFromDetail(true);
          setSelectedCommitId(null);
          await mutate();
        }}
      />
    );
  }

  return (
    <div className={returnedFromDetail ? 'ade-history-pane ade-subview-pop' : 'ade-history-pane'}>
      <div className="ade-drawer-subbar">
        <span className="ade-subbar-heading">{t('dr.commitHistory')}</span>
        <div className="ade-drawer-header-spacer" />
        <button
          type="button"
          className="ade-subbar-icon-btn"
          aria-label={t('dr.refreshHistory')}
          onClick={refreshHistory}
        >
          <RefreshCw size={13} strokeWidth={1.6} />
        </button>
      </div>

      {latestConflicts.length > 0 && (
        <div className="ade-files-fallback-bar" role="status">
          <AlertTriangle size={12} style={{ color: 'var(--po-warning)', flexShrink: 0 }} />
          <span>
            Latest commit recorded {latestConflicts.length}{' '}
            {latestConflicts.length === 1 ? 'conflict' : 'conflicts'}.
          </span>
        </div>
      )}

      <div className="ade-history-list-scroll">
        <HistoryListEmptyStates isLoading={isLoading} error={error} count={commits.length} />

        {commits.map(commit => (
          <HistoryCommitRow
            key={commit.commit_id}
            commit={commit}
            onSelect={setSelectedCommitId}
          />
        ))}

        {remaining > 0 && (
          <div className="ade-history-load-more">
            <button
              type="button"
              className="ade-btn ade-btn-secondary"
              disabled={isLoading}
              onClick={() => setLimit(prev => prev + 50)}
            >
              {isLoading ? t('dr.loading') : t('dr.loadMore', { n: remaining })}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
