import type { AgentRun } from '@/features/agent/runtime/types';
import type { AdeSessionRef } from '../types';
import { loadPersistedDrafts, savePersistedDraft, type SubmissionAttempt } from './machinePoolHelpers';

interface Marker {
  id: string;
  project: string;
  remote: string | null;
  request?: string;
  provider?: string;
  decision?: { run: string; call: string; allow: boolean; token: string };
}

/** Per-account, per-tab hints, never a queue: reading a marker may only trigger GET.
 * Do not persist attachment bytes, the confirmed payload or credentials here. */
export class TabRecovery {
  private readonly entries = new Map<string, Marker>();
  private readonly key: string;
  private readonly drafts = loadPersistedDrafts();
  constructor(scope: string) {
    this.key = `${scope}:pending:v1`;
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(this.key) ?? '[]');
      if (!Array.isArray(saved)) return;
      for (const entry of saved.slice(-128)) {
        if (typeof entry?.id !== 'string' || !entry.id.startsWith('sess_') || typeof entry.project !== 'string') continue;
        if (entry.remote !== null && typeof entry.remote !== 'string') continue;
        if (entry.request != null && typeof entry.request !== 'string') continue;
        if (entry.provider != null && typeof entry.provider !== 'string') continue;
        this.entries.set(entry.id, entry);
      }
    } catch { /* Session storage may be unavailable. */ }
  }

  private store(id: string, entry?: Marker) {
    this.entries.delete(id);
    if (entry && (entry.request || entry.decision || (!entry.remote && this.draft(id)))) this.entries.set(id, entry);
    try {
      window.sessionStorage.setItem(this.key, JSON.stringify([...this.entries.values()].slice(-128)));
    } catch { /* The in-memory copy is still useful while this tab is open. */ }
  }

  draft(id: string) { return this.drafts[JSON.stringify([this.key, id])] ?? ''; }

  setDraft(id: string, value: string, ref?: AdeSessionRef) {
    const key = JSON.stringify([this.key, id]);
    this.drafts[key] = value;
    savePersistedDraft(key, value);
    if (ref && !ref.remoteSessionId) {
      this.store(id, { ...this.entries.get(id), id, project: ref.projectId, remote: null });
    }
  }

  launcher(project: string) {
    return [...this.entries.values()].reverse().find(e => e.project === project && !e.remote && (e.request || this.draft(e.id)))?.id;
  }

  remember(attempt: SubmissionAttempt) {
    const { localSessionId: id, projectId: project, remoteSessionId: remote, requestId: request } = attempt;
    const provider = attempt.state.providerKind === 'byo' ? attempt.state.personalAgentId ?? undefined : 'puppyone-agent';
    this.store(id, { id, project, remote, request, provider });
  }

  pending(ref: AdeSessionRef) {
    const entry = this.entries.get(ref.id);
    return entry?.project === ref.projectId && entry.remote === ref.remoteSessionId ? entry.request : undefined;
  }

  provider(ref: AdeSessionRef) {
    return this.pending(ref) ? this.entries.get(ref.id)?.provider : undefined;
  }

  decision(id: string, target: AgentRun, call: string, allow: boolean) {
    const { project_id: project, session_id: remote, id: run } = target;
    const entry = this.entries.get(id);
    const last = entry?.decision;
    if (entry?.project === project && entry.remote === remote && last?.run === run && last.call === call &&
        last.allow === allow && typeof last.token === 'string') return last.token;
    const token = crypto.randomUUID();
    this.store(id, { id, project, remote, decision: { run, call, allow, token } });
    return token;
  }

  missing(ref: AdeSessionRef) {
    this.store(ref.id, { id: ref.id, project: ref.projectId, remote: ref.remoteSessionId });
  }

  forget(id: string) { this.store(id); }
  remove(id: string) { this.setDraft(id, ''); this.forget(id); }
}
