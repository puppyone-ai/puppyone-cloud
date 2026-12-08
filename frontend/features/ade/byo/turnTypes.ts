/**
 * Normalized updates of one streaming BYO CLI turn — the web twin of the
 * desktop's `RemoteByoUpdate` (`agent/runtimes/remote_byo_runner.rs`).
 */
import type { CliAgentId } from './api';
import type { ExecProcess } from './execProcess';

export type ByoUpdate =
  | { kind: 'session_ready'; providerSessionId: string }
  | { kind: 'assistant_delta'; text: string }
  | { kind: 'assistant_completed'; text: string }
  | { kind: 'tool_started'; callId: string; name: string; input: Record<string, unknown> }
  | { kind: 'tool_completed'; callId: string; name: string; output: string | null; isError: boolean };

export type ByoTurnOutcome =
  | { kind: 'completed' }
  | { kind: 'stopped' }
  | { kind: 'failed'; message: string };

export interface CliTurnRequest {
  cli: CliAgentId;
  prompt: string;
  model: string | null;
  effort: string | null;
  /** Native thread / session id to continue (Codex thread, Claude session, ACP session). */
  providerSessionId: string | null;
}

/** What a driver gets to run one turn. */
export interface CliTurnContext {
  request: CliTurnRequest;
  /** Spawns the CLI in the VM; every stdout line goes to `onLine`. */
  spawn(binary: string, args: string[], onLine: (line: string) => void): Promise<ExecProcess>;
  emit(update: ByoUpdate): void;
  /** Aborted when the person presses Stop. */
  stopSignal: AbortSignal;
}

export type CliTurnDriver = (ctx: CliTurnContext) => Promise<ByoTurnOutcome>;

/** The VM mounts the Project's files here (desktop `REMOTE_WORKSPACE_ROOT`). */
export const REMOTE_WORKSPACE_ROOT = '/workspace/repo';

/** Grace window for a CLI to confirm an interrupt before it is killed. */
export const INTERRUPT_GRACE_MS = 3_000;

export function textOf(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** Resolves when `signal` aborts (never rejects). */
export function whenAborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
}

export function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/** Stringifies a tool result for the transcript (bounded). */
export function previewOutput(value: unknown, max = 8_000): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.slice(0, max) || null;
  if (Array.isArray(value)) {
    const parts = value
      .map(part => {
        const rec = asRecord(part);
        if (typeof rec.text === 'string') return rec.text;
        const inner = asRecord(rec.content);
        if (typeof inner.text === 'string') return inner.text;
        return null;
      })
      .filter((p): p is string => Boolean(p));
    if (parts.length > 0) return parts.join('\n').slice(0, max);
  }
  try {
    return JSON.stringify(value).slice(0, max);
  } catch {
    return null;
  }
}
