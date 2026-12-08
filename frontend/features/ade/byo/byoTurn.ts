/**
 * Runs one BYO CLI turn on the caller's Personal Agent VM — the web twin of
 * the desktop's `spawn_personal_byo_stream_turn`:
 * wake the VM when needed → single-use exec ticket (waking once more on 409)
 * → the CLI's own protocol over `execd`, streaming. A VM image without the
 * thin executor answers 503 `personal_agent_thin_executor_unsupported`; then
 * the turn falls back to the blocking `POST /runs`.
 */
import {
  getAgentComputeStatus,
  issueExecTicket,
  openAgentCompute,
  runLegacyTurn,
  stopLegacyRun,
  vmIsRunning,
  vmIsWaking,
  vmOperationError,
  type CliAgentId,
  type CliReasoningEffort,
  type ExecTicket,
  type PersonalAgentWorkbench,
} from './api';
import { runClaudeTurn } from './claudeTurn';
import { runCodexTurn } from './codexTurn';
import { runCopilotTurn } from './copilotTurn';
import { spawnExecProcess, type WebSocketFactory } from './execProcess';
import { sleep, type ByoTurnOutcome, type ByoUpdate, type CliTurnDriver, type CliTurnRequest } from './turnTypes';

export const WAKE_POLL_INTERVAL_MS = 2_000;
export const WAKE_TIMEOUT_MS = 180_000;

const DRIVERS: Record<CliAgentId, CliTurnDriver> = {
  codex: runCodexTurn,
  claude: runClaudeTurn,
  copilot: runCopilotTurn,
};

export type ByoTurnPhase = 'waking' | 'connecting' | 'running';

export interface ByoTurnHandle {
  stop(): void;
  readonly done: Promise<ByoTurnOutcome>;
}

const statusOf = (error: unknown) => (error as { status?: number } | null)?.status;
const codeOf = (error: unknown): string | null => {
  const err = error as { code?: unknown; detail?: { code?: unknown } } | null;
  if (typeof err?.detail?.code === 'string') return err.detail.code;
  return typeof err?.code === 'string' ? err.code : null;
};

const isTransient = (error: unknown) => [502, 503, 504].includes(statusOf(error) ?? 0) && !isThinExecutorMissing(error);
const isNotRunning = (error: unknown) => statusOf(error) === 409;
export const isThinExecutorMissing = (error: unknown) =>
  codeOf(error) === 'personal_agent_thin_executor_unsupported';

/** Opens the member's VM and waits until it runs (desktop `open_and_wait_until_running`). */
export async function wakeAgentCompute(
  projectId: string,
  signal?: AbortSignal,
  deps: { sleep?: (ms: number) => Promise<void>; now?: () => number } = {},
): Promise<PersonalAgentWorkbench> {
  const wait = deps.sleep ?? sleep;
  const now = deps.now ?? Date.now;
  let vm: PersonalAgentWorkbench | null = null;
  for (let attempt = 0; ; attempt++) {
    try {
      vm = await openAgentCompute(projectId);
      break;
    } catch (error) {
      if (!isTransient(error) || attempt >= 3) throw error;
      await wait(WAKE_POLL_INTERVAL_MS);
    }
  }
  const deadline = now() + WAKE_TIMEOUT_MS;
  while (vm && !vmIsRunning(vm)) {
    const failed = vmOperationError(vm);
    if (failed) throw new Error(failed);
    if (!vmIsWaking(vm) || now() >= deadline || signal?.aborted) break;
    await wait(WAKE_POLL_INTERVAL_MS);
    try {
      vm = (await getAgentComputeStatus(projectId)) ?? vm;
    } catch (error) {
      if (!isTransient(error)) throw error;
    }
  }
  if (!vm || !vmIsRunning(vm)) throw new Error('start_timed_out');
  return vm;
}

/** A ticket, waking the VM first when it is not known to run (one retry on 409). */
export async function issueTicketWithWake(
  projectId: string,
  vmKnownRunning: boolean,
  onPhase: (phase: ByoTurnPhase) => void,
  signal?: AbortSignal,
): Promise<ExecTicket> {
  if (!vmKnownRunning) {
    onPhase('waking');
    await wakeAgentCompute(projectId, signal);
  }
  onPhase('connecting');
  try {
    return await issueExecTicket(projectId);
  } catch (error) {
    if (!isNotRunning(error)) throw error;
    onPhase('waking');
    await wakeAgentCompute(projectId, signal);
    onPhase('connecting');
    return issueExecTicket(projectId);
  }
}

export interface StartByoTurnOptions {
  projectId: string;
  runId: string;
  request: CliTurnRequest;
  vmKnownRunning: boolean;
  onUpdate: (update: ByoUpdate) => void;
  onPhase?: (phase: ByoTurnPhase) => void;
  socketFactory?: WebSocketFactory;
}

export function startByoTurn(opts: StartByoTurnOptions): ByoTurnHandle {
  const stopController = new AbortController();
  let legacy = false;
  const onPhase = opts.onPhase ?? (() => {});

  const runLegacy = async (): Promise<ByoTurnOutcome> => {
    legacy = true;
    onPhase('running');
    const result = await runLegacyTurn(
      opts.projectId,
      {
        agent_id: opts.request.cli,
        prompt: opts.request.prompt,
        model: opts.request.model,
        reasoning_effort: (opts.request.effort as CliReasoningEffort | null) ?? null,
        session_id: null,
        run_id: opts.runId,
      },
      stopController.signal,
    );
    const text = result.text.trim() ? result.text : (result.stderr ?? '');
    if (text) opts.onUpdate({ kind: 'assistant_delta', text });
    if (['completed', 'succeeded', 'ok'].includes(result.status) || result.exitCode === 0) return { kind: 'completed' };
    if (['stopped', 'cancelled', 'canceled'].includes(result.status)) return { kind: 'stopped' };
    return { kind: 'failed', message: result.stderr || text || 'Personal Agent turn failed.' };
  };

  const done = (async (): Promise<ByoTurnOutcome> => {
    let firstTicket: ExecTicket;
    try {
      firstTicket = await issueTicketWithWake(opts.projectId, opts.vmKnownRunning, onPhase, stopController.signal);
    } catch (error) {
      if (stopController.signal.aborted) return { kind: 'stopped' };
      if (isThinExecutorMissing(error)) return runLegacy();
      return { kind: 'failed', message: error instanceof Error ? error.message : String(error) };
    }
    if (stopController.signal.aborted) return { kind: 'stopped' };
    let pending: ExecTicket | null = firstTicket;
    const spawn = async (binary: string, args: string[], onLine: (line: string) => void) => {
      const ticket = pending ?? (await issueExecTicket(opts.projectId));
      pending = null;
      const proc = await spawnExecProcess(opts.projectId, ticket, { binary, args, onLine }, opts.socketFactory);
      onPhase('running');
      return proc;
    };
    try {
      return await DRIVERS[opts.request.cli]({
        request: opts.request,
        spawn,
        emit: opts.onUpdate,
        stopSignal: stopController.signal,
      });
    } catch (error) {
      if (stopController.signal.aborted) return { kind: 'stopped' };
      return { kind: 'failed', message: error instanceof Error ? error.message : String(error) };
    }
  })();

  return {
    stop: () => {
      if (stopController.signal.aborted) return;
      stopController.abort();
      if (legacy) void stopLegacyRun(opts.projectId, opts.runId).catch(() => {});
    },
    done,
  };
}
