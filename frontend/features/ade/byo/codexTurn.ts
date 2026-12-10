/**
 * One Codex turn over `codex app-server` JSON-RPC, mirroring the desktop's
 * `CodexAppServerAdapter` as used by `run_remote_byo_turn_local`:
 * initialize → thread/start | thread/resume → turn/start, stream
 * `item/*` notifications, auto-accept approvals (the VM is the member's own
 * isolated sandbox), `turn/interrupt` on Stop.
 */
import { JsonRpcPeer, type RpcRequestMessage } from './jsonRpc';
import {
  INTERRUPT_GRACE_MS,
  REMOTE_WORKSPACE_ROOT,
  asRecord,
  previewOutput,
  sleep,
  textOf,
  whenAborted,
  type ByoTurnOutcome,
  type ByoUpdate,
  type CliTurnDriver,
} from './turnTypes';

const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
]);
const LEGACY_APPROVAL_METHODS = new Set(['execCommandApproval', 'applyPatchApproval']);
const QUIET_ITEMS = new Set(['agentMessage', 'reasoning', 'userMessage', 'plan']);

function commandText(item: Record<string, unknown>): string | null {
  const command = item.command;
  if (typeof command === 'string') return command;
  if (Array.isArray(command)) return command.filter(p => typeof p === 'string').join(' ');
  return null;
}

/** Maps a Codex thread item to the transcript's tool name + input. */
export function codexToolOf(item: Record<string, unknown>): { name: string; input: Record<string, unknown> } {
  const type = String(item.type ?? '');
  switch (type) {
    case 'commandExecution':
      return { name: 'bash', input: { command: commandText(item) ?? '' } };
    case 'fileChange': {
      const changes = Array.isArray(item.changes) ? item.changes.map(asRecord) : [];
      const first = changes[0];
      return {
        name: 'edit',
        input: {
          ...(first && typeof first.path === 'string' ? { path: first.path } : {}),
          ...(first && typeof first.diff === 'string' ? { diff: first.diff } : {}),
          ...(changes.length > 1 ? { files: changes.length } : {}),
        },
      };
    }
    case 'mcpToolCall':
      return {
        name: [item.server, item.tool].filter(v => typeof v === 'string' && v).join('.') || 'mcp',
        input: asRecord(item.arguments),
      };
    case 'webSearch':
      return { name: 'web_search', input: { query: item.query ?? '' } };
    case 'imageView':
      return { name: 'view_image', input: { path: item.path ?? '' } };
    default:
      return { name: type || 'tool', input: {} };
  }
}

function codexToolResult(item: Record<string, unknown>): { output: string | null; isError: boolean } {
  const status = String(item.status ?? '');
  const exitCode = typeof item.exitCode === 'number' ? item.exitCode : null;
  const error = asRecord(item.error);
  const output =
    textOf(item.aggregatedOutput) ??
    previewOutput(asRecord(item.result).content ?? item.result) ??
    textOf(error.message);
  return {
    output,
    isError: status === 'failed' || status === 'declined' || (exitCode !== null && exitCode !== 0),
  };
}

interface CodexTurnState {
  threadId: string | null;
  turnId: string | null;
  lastError: string | null;
  wroteText: boolean;
  emit: (update: ByoUpdate) => void;
  finish: (outcome: ByoTurnOutcome) => void;
}

function onItemStarted(state: CodexTurnState, item: Record<string, unknown>) {
  // A later answer in the same turn starts a new paragraph.
  if (item.type === 'agentMessage' && state.wroteText) state.emit({ kind: 'assistant_delta', text: '\n\n' });
  if (QUIET_ITEMS.has(String(item.type)) || typeof item.id !== 'string') return;
  state.emit({ kind: 'tool_started', callId: item.id, ...codexToolOf(item) });
}

function onItemCompleted(state: CodexTurnState, item: Record<string, unknown>) {
  if (item.type === 'agentMessage') {
    const text = textOf(item.text);
    if (text) state.emit({ kind: 'assistant_completed', text });
    return;
  }
  if (QUIET_ITEMS.has(String(item.type)) || typeof item.id !== 'string') return;
  const tool = codexToolOf(item);
  state.emit({ kind: 'tool_completed', callId: item.id, name: tool.name, ...codexToolResult(item) });
}

function onTurnCompleted(state: CodexTurnState, turn: Record<string, unknown>) {
  const status = String(turn.status ?? 'completed');
  if (status === 'interrupted') state.finish({ kind: 'stopped' });
  else if (status === 'failed') {
    const message = textOf(asRecord(turn.error).message) ?? state.lastError ?? 'Codex turn failed.';
    state.finish({ kind: 'failed', message });
  } else state.finish({ kind: 'completed' });
}

function onCodexNotification(state: CodexTurnState, method: string, p: Record<string, unknown>) {
  if (state.threadId && typeof p.threadId === 'string' && p.threadId !== state.threadId) return;
  switch (method) {
    case 'item/agentMessage/delta': {
      const delta = textOf(p.delta);
      if (delta) {
        state.wroteText = true;
        state.emit({ kind: 'assistant_delta', text: delta });
      }
      break;
    }
    case 'item/started':
      onItemStarted(state, asRecord(p.item));
      break;
    case 'item/completed':
      onItemCompleted(state, asRecord(p.item));
      break;
    case 'turn/started':
      state.turnId = textOf(asRecord(p.turn).id) ?? state.turnId;
      break;
    case 'turn/completed':
      onTurnCompleted(state, asRecord(p.turn));
      break;
    case 'error':
      if (p.willRetry !== true) state.lastError = textOf(asRecord(p.error).message) ?? state.lastError;
      break;
    default:
      break;
  }
}

export const runCodexTurn: CliTurnDriver = async ctx => {
  const { request, emit } = ctx;
  let finish!: (outcome: ByoTurnOutcome) => void;
  const finished = new Promise<ByoTurnOutcome>(resolve => {
    finish = resolve;
  });
  const state: CodexTurnState = { threadId: null, turnId: null, lastError: null, wroteText: false, emit, finish };

  const peer = new JsonRpcPeer({
    onNotification: ({ method, params }) => onCodexNotification(state, method, asRecord(params)),
    onRequest: (message: RpcRequestMessage) => {
      if (APPROVAL_METHODS.has(message.method)) return { decision: 'accept' };
      if (LEGACY_APPROVAL_METHODS.has(message.method)) return { decision: 'approved' };
      if (message.method === 'item/tool/requestUserInput') return { answers: {} };
      throw new Error(`Unsupported request: ${message.method}`);
    },
  });

  const proc = await ctx.spawn('codex', ['app-server', '--listen', 'stdio://'], line => peer.handleLine(line));
  peer.attach(proc);
  void proc.exited.then(exit => {
    finish({
      kind: 'failed',
      message: state.lastError ?? exit.error ?? (proc.stderrTail() || 'Codex exited unexpectedly.'),
    });
  });

  try {
    await peer.request('initialize', {
      clientInfo: { name: 'puppyone_web', title: 'PuppyOne Web', version: '1.0.0' },
      capabilities: { experimentalApi: false, requestAttestation: false },
    });
    peer.notify('initialized');

    const threadParams = {
      cwd: REMOTE_WORKSPACE_ROOT,
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write',
      ...(request.model ? { model: request.model } : {}),
    };
    let thread: Record<string, unknown> | null = null;
    if (request.providerSessionId) {
      thread = await peer
        .request<Record<string, unknown>>('thread/resume', { ...threadParams, threadId: request.providerSessionId })
        .catch(() => null);
    }
    if (!thread) {
      thread = await peer.request<Record<string, unknown>>('thread/start', {
        ...threadParams,
        ephemeral: false,
        threadSource: 'puppyone-web',
      });
    }
    const threadId = textOf(asRecord(thread.thread).id);
    if (!threadId) throw new Error('Codex did not return a thread.');
    state.threadId = threadId;
    emit({ kind: 'session_ready', providerSessionId: threadId });

    const started = await peer.request<Record<string, unknown>>('turn/start', {
      threadId,
      clientUserMessageId: crypto.randomUUID(),
      input: [{ type: 'text', text: request.prompt, text_elements: [] }],
      cwd: REMOTE_WORKSPACE_ROOT,
      approvalPolicy: 'on-request',
      ...(request.model ? { model: request.model } : {}),
      ...(request.effort ? { effort: request.effort } : {}),
    });
    state.turnId = textOf(asRecord(started.turn).id) ?? state.turnId;
  } catch (error) {
    proc.stop(true);
    return { kind: 'failed', message: error instanceof Error ? error.message : String(error) };
  }

  const outcome = await Promise.race([
    finished,
    whenAborted(ctx.stopSignal).then(async (): Promise<ByoTurnOutcome> => {
      if (state.threadId && state.turnId) {
        void peer.request('turn/interrupt', { threadId: state.threadId, turnId: state.turnId }).catch(() => {});
      }
      return Promise.race([finished, sleep(INTERRUPT_GRACE_MS).then(() => ({ kind: 'stopped' }) as const)]);
    }),
  ]);
  proc.stop(outcome.kind !== 'completed');
  proc.dispose();
  return outcome.kind === 'failed' && ctx.stopSignal.aborted ? { kind: 'stopped' } : outcome;
};
