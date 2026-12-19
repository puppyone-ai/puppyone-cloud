import type { LiveWorkspace } from '@/lib/workspaceFiles';
import { getErrorCode, getErrorStatus } from '@/features/agent/runtime/errors';
import { runActive, type AgentRun, type CloudImageAttachment, type SessionVisibility } from '@/features/agent/runtime/types';
import type {
  ComputeState,
  MachinePresence,
  TranscriptSessionState,
  WorkbenchSandboxInfo,
} from '../types';

export interface SendMessage {
  cardId: string;
  localSessionId: string;
  projectId: string;
  remoteSessionId: string | null;
  agentId: string | null;
  prompt: string;
  isTeamProject: boolean;
}

// Keep the request inputs, never a reference to a whole conversation or its prior errors.
export type SubmissionAttempt = SendMessage & {
  requestId: string;
  state: Pick<TranscriptSessionState,
    'draft' | 'attachments' | 'draftVisibility' | 'model' | 'providerKind' | 'personalAgentId' | 'reasoningEffort'>;
};

export function submissionAttempt(
  params: SendMessage,
  state: TranscriptSessionState,
  last?: SubmissionAttempt,
): SubmissionAttempt {
  const { draft, attachments, draftVisibility, model, providerKind, personalAgentId, reasoningEffort } = state;
  if (last && last.projectId === params.projectId && last.remoteSessionId === params.remoteSessionId &&
      last.prompt === params.prompt && last.agentId === params.agentId && last.state.attachments === attachments &&
      last.state.personalAgentId === personalAgentId && last.state.model === model &&
      last.state.reasoningEffort === reasoningEffort && last.state.providerKind === providerKind &&
      last.state.draftVisibility === draftVisibility) return last;
  return {
    ...params,
    requestId: crypto.randomUUID(),
    state: { draft, attachments, draftVisibility, model, providerKind, personalAgentId, reasoningEffort },
  };
}

export function turnPayload(params: SubmissionAttempt, prompt: string, wbId: string | null) {
  const { state } = params;
  const attachments: CloudImageAttachment[] = state.attachments.map(a => ({
    kind: 'image', name: a.name, mime_type: a.mimeType, data_base64: a.dataBase64,
  }));
  const cli = state.providerKind === 'byo' ? state.personalAgentId : null;
  const provider = cli === 'copilot' ? 'github-copilot' : cli;
  const agent = provider ?? params.agentId;
  return {
    request_id: params.requestId, prompt, provider_id: provider ?? 'puppyone-agent',
    ...(params.remoteSessionId ? { session_id: params.remoteSessionId } : {}),
    ...(agent ? { agent_id: agent } : {}),
    ...(wbId ? { workbench_id: wbId } : {}),
    ...(state.model ? { model: state.model } : {}),
    ...(state.reasoningEffort ? { reasoning_effort: state.reasoningEffort } : {}),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

export type SubmissionTarget = Pick<SendMessage, 'localSessionId' | 'projectId' | 'remoteSessionId'>;
export type SentDraft = Pick<SubmissionAttempt['state'], 'draft' | 'attachments' | 'draftVisibility'>;

export function remainingDraft(latest: TranscriptSessionState, sent: SentDraft) {
  const sentIds = new Set(sent.attachments.map(att => att.id));
  for (const att of latest.attachments) {
    if (sentIds.has(att.id) && att.previewUrl.startsWith('blob:')) URL.revokeObjectURL(att.previewUrl);
  }
  return {
    draft: latest.draft === sent.draft ? '' : latest.draft,
    attachments: latest.attachments.filter(att => !sentIds.has(att.id)),
  };
}

export const TRANSCRIPT_LRU_MAX = 64;

const SWR_STORAGE_KEY = 'puppyone_ade_transcript_swr_v1';
const DRAFT_STORAGE_KEY = 'puppyone_ade_composer_drafts_v1';
const MODEL_PREFS_KEY = 'puppyone_ade_model_prefs_v1';
const MAX_PERSISTED_SESSIONS = 16;
const MAX_PERSISTED_DRAFTS = 32;

export interface AdeModelPrefs {
  model: string | null;
  reasoningEffort: 'none' | 'low' | 'medium' | 'high' | 'max';
}

const BYO_PREFS_KEY = 'puppyone_ade_byo_prefs_v1';

/** Last model + effort picked per CLI (desktop keeps them per installation). */
export interface ByoCliPrefs {
  model: string | null;
  effort: string | null;
}

export function loadByoPrefs(cli: string): ByoCliPrefs {
  if (typeof window === 'undefined') return { model: null, effort: null };
  try {
    const all = JSON.parse(window.localStorage.getItem(BYO_PREFS_KEY) ?? '{}') as Record<string, ByoCliPrefs>;
    const entry = all[cli];
    return {
      model: typeof entry?.model === 'string' ? entry.model : null,
      effort: typeof entry?.effort === 'string' ? entry.effort : null,
    };
  } catch {
    return { model: null, effort: null };
  }
}

export function saveByoPrefs(cli: string, prefs: ByoCliPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    const all = JSON.parse(window.localStorage.getItem(BYO_PREFS_KEY) ?? '{}') as Record<string, ByoCliPrefs>;
    all[cli] = prefs;
    window.localStorage.setItem(BYO_PREFS_KEY, JSON.stringify(all));
  } catch {
    // Ignore storage quota errors.
  }
}

export function loadModelPrefs(): AdeModelPrefs {
  if (typeof window === 'undefined') return { model: null, reasoningEffort: 'medium' };
  try {
    const raw = window.localStorage.getItem(MODEL_PREFS_KEY);
    if (!raw) return { model: null, reasoningEffort: 'medium' };
    const parsed = JSON.parse(raw) as Partial<AdeModelPrefs>;
    const effort =
      parsed.reasoningEffort === 'none' ||
      parsed.reasoningEffort === 'low' ||
      parsed.reasoningEffort === 'medium' ||
      parsed.reasoningEffort === 'high' ||
      parsed.reasoningEffort === 'max'
        ? parsed.reasoningEffort
        : 'medium';
    return { model: typeof parsed.model === 'string' ? parsed.model : null, reasoningEffort: effort };
  } catch {
    return { model: null, reasoningEffort: 'medium' };
  }
}

export function saveModelPrefs(prefs: AdeModelPrefs): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(MODEL_PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // Ignore storage quota errors.
  }
}

export function loadPersistedSwrCache(): Map<string, AgentRun[]> {
  const map = new Map<string, AgentRun[]>();
  if (typeof window === 'undefined') return map;
  try {
    const raw = window.sessionStorage.getItem(SWR_STORAGE_KEY);
    if (!raw) return map;
    const entries = JSON.parse(raw) as [string, AgentRun[]][];
    if (!Array.isArray(entries)) return map;
    for (const [key, runs] of entries.slice(-MAX_PERSISTED_SESSIONS)) {
      if (typeof key === 'string' && Array.isArray(runs)) map.set(key, runs);
    }
  } catch {
    // Ignore corrupt cache.
  }
  return map;
}

export function savePersistedSwrCache(cache: ReadonlyMap<string, AgentRun[]>): void {
  if (typeof window === 'undefined') return;
  try {
    const recent = [...cache.entries()].slice(-MAX_PERSISTED_SESSIONS).map(([id, runs]) => [
      id,
      runs.slice(-20),
    ]);
    window.sessionStorage.setItem(SWR_STORAGE_KEY, JSON.stringify(recent));
  } catch {
    // Ignore quota errors.
  }
}

export function loadPersistedDrafts(): Record<string, string> {
  if (typeof window === 'undefined') return {};
  try {
    const raw = window.sessionStorage.getItem(DRAFT_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object') return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.length > 0) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

export function savePersistedDraft(localSessionId: string, draft: string): void {
  if (typeof window === 'undefined') return;
  try {
    const current = loadPersistedDrafts();
    if (draft.trim().length > 0) {
      current[localSessionId] = draft.slice(0, 20_000);
    } else {
      delete current[localSessionId];
    }
    const keys = Object.keys(current).slice(-MAX_PERSISTED_DRAFTS);
    const trimmed: Record<string, string> = {};
    for (const k of keys) trimmed[k] = current[k];
    window.sessionStorage.setItem(DRAFT_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore quota errors.
  }
}

const STALE_WORKBENCH_CODES = new Set([
  'workbench_not_found',
  'workbench_not_running',
  'workbench_generation_changed',
  'interactive_workspace_required',
]);

export function createEmptyTranscript(visibility: SessionVisibility = 'private'): TranscriptSessionState {
  const prefs = loadModelPrefs();
  return {
    sessionId: null,
    runs: [],
    loading: false,
    submitting: false,
    waking: false,
    resolving: null,
    reconnecting: false,
    hasEarlier: false,
    error: null,
    draft: '',
    draftVisibility: visibility,
    attachments: [],
    model: prefs.model,
    reasoningEffort: prefs.reasoningEffort,
    providerKind: 'hosted',
    personalAgentId: null,
  };
}

export interface MachinePoolSnapshot {
  slackOrigins?: Record<string, Map<string, import('../chatApps/api').SlackOrigin>>;
  compute: Record<string, ComputeState>;
  agentCompute?: Record<string, ComputeState>;
  workspaces: Record<string, WorkbenchStatusPayload['workspace']>;
  sandbox: Record<string, WorkbenchSandboxInfo | null>;
  defaultAgentIds: Record<string, string | null>;
  presence: Record<string, MachinePresence>;
  transcripts: Record<string, TranscriptSessionState>;
  sessionsLoading: Record<string, boolean>;
  sessionsLoaded: Record<string, boolean>;
  sessionsError?: Record<string, boolean>;
  revision: number;
}

/** Deduplicated FIFO concurrency limiter for passive multi-machine session listing (P01). */
export class BoundedProjectQueue<T> {
  private active = 0;
  private readonly inFlight = new Map<string, Promise<T>>();
  private readonly pending: Array<() => void> = [];

  constructor(private readonly maxConcurrent = 4) {}

  run(key: string, task: () => Promise<T>): Promise<T> {
    const existing = this.inFlight.get(key);
    if (existing) return existing;
    const promise = (async () => {
      if (this.active >= this.maxConcurrent) {
        await new Promise<void>(resolve => this.pending.push(resolve));
      }
      this.active += 1;
      try {
        return await task();
      } finally {
        this.active -= 1;
        this.inFlight.delete(key);
        this.pending.shift()?.();
      }
    })();
    this.inFlight.set(key, promise);
    return promise;
  }

  clear() {
    this.inFlight.clear();
    while (this.pending.length > 0) this.pending.shift()?.();
  }
}

export interface WorkbenchStatusPayload {
  workspace?: (LiveWorkspace & {
    operation?: import('../byo/api').PersonalAgentOperation | null;
    sandbox?: WorkbenchSandboxInfo | null;
  }) | null;
  sandbox?: WorkbenchSandboxInfo | null;
}

export { getErrorCode, getErrorStatus };

export function isWorkbenchStaleError(error: unknown): boolean {
  const status = getErrorStatus(error);
  const code = getErrorCode(error);
  return (status === 404 || status === 409) && Boolean(code && STALE_WORKBENCH_CODES.has(code));
}

export function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function delay(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

export function sortRuns(runs: AgentRun[]): AgentRun[] {
  // Equal timestamps retain Host order. Random run IDs do not encode chronology.
  return [...runs].sort((a, b) => a.created_at.localeCompare(b.created_at));
}

export function mergeRun(runs: AgentRun[], next: AgentRun): AgentRun[] {
  const existing = runs.find(r => r.id === next.id);
  if (existing && (existing.sequence > next.sequence || (!runActive(existing) && runActive(next)))) return runs;
  return sortRuns([...runs.filter(r => r.id !== next.id), next]);
}
