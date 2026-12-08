import type { LiveWorkspace } from '@/lib/workspaceFiles';
import type { AgentRun, SessionVisibility } from '@/features/agent/runtime/types';
import type {
  ComputeState,
  MachinePresence,
  TranscriptSessionState,
  WorkbenchSandboxInfo,
} from '../types';

export const TRANSCRIPT_LRU_MAX = 64;
export const TYPING_WAKE_DEBOUNCE_MS = 400;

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
  compute: Record<string, ComputeState>;
  workspaces: Record<string, LiveWorkspace | null>;
  sandbox: Record<string, WorkbenchSandboxInfo | null>;
  defaultAgentIds: Record<string, string | null>;
  presence: Record<string, MachinePresence>;
  transcripts: Record<string, TranscriptSessionState>;
  sessionsLoading: Record<string, boolean>;
  sessionsLoaded: Record<string, boolean>;
  revision: number;
}

export interface WorkbenchStatusPayload {
  workspace?: (LiveWorkspace & {
    operation?: { pending?: boolean; phase?: string } | null;
    sandbox?: WorkbenchSandboxInfo | null;
  }) | null;
  sandbox?: WorkbenchSandboxInfo | null;
}

export function getErrorStatus(error: unknown): number | undefined {
  return (error as { status?: number } | null)?.status;
}

export function getErrorCode(error: unknown): string | undefined {
  const err = error as { code?: unknown; data?: { code?: unknown; detail?: { code?: unknown } } } | null;
  if (typeof err?.code === 'string') return err.code;
  if (typeof err?.data?.code === 'string') return err.data.code;
  if (typeof err?.data?.detail?.code === 'string') return err.data.detail.code;
  return undefined;
}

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
  return [...runs].sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
}

export function mergeRun(runs: AgentRun[], next: AgentRun): AgentRun[] {
  const existing = runs.find(r => r.id === next.id);
  if (existing && existing.sequence > next.sequence) return runs;
  return sortRuns([...runs.filter(r => r.id !== next.id), next]);
}
