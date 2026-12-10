/**
 * One Claude Code turn over its stream-json control protocol, mirroring the
 * desktop's `ClaudeAgentSdkAdapter` (`claude_agent_sdk/process_transport.rs`
 * `build_args`): initialize → one user message → stream events until
 * `result`; `can_use_tool` is allowed (the VM is the member's own sandbox);
 * Stop sends an `interrupt` control request.
 */
import {
  INTERRUPT_GRACE_MS,
  asRecord,
  previewOutput,
  sleep,
  textOf,
  whenAborted,
  type ByoTurnOutcome,
  type ByoUpdate,
  type CliTurnContext,
  type CliTurnDriver,
} from './turnTypes';

/** Same flags as the desktop for a remote turn. */
export function claudeArgs(opts: {
  model: string | null;
  effort: string | null;
  resume: string | null;
  sessionId: string | null;
}): string[] {
  const args = ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json'];
  if (opts.effort) args.push('--effort', opts.effort);
  if (opts.model) args.push('--model', opts.model);
  args.push('--permission-prompt-tool', 'stdio');
  if (opts.resume) args.push('--resume', opts.resume);
  args.push('--setting-sources=user');
  args.push('--permission-mode', 'default');
  args.push('--include-partial-messages');
  if (!opts.resume && opts.sessionId) args.push('--session-id', opts.sessionId);
  return args;
}

const MISSING_SESSION = /no conversation found|session .* not found|could not find session/i;

type ClaudeOutcome = ByoTurnOutcome & { missingSession?: boolean };

interface ClaudeTurnState {
  resume: string | null;
  toolNames: Map<string, string>;
  wroteText: boolean;
  messageBoundary: boolean;
  sawDelta: boolean;
  initSeen: boolean;
  emit: (update: ByoUpdate) => void;
  write: (frame: Record<string, unknown>) => void;
  finish: (outcome: ClaudeOutcome) => void;
}

function emitText(state: ClaudeTurnState, text: string) {
  if (!text) return;
  const prefix = state.messageBoundary && state.wroteText ? '\n\n' : '';
  state.messageBoundary = false;
  state.wroteText = true;
  state.emit({ kind: 'assistant_delta', text: prefix + text });
}

function contentBlocks(msg: Record<string, unknown>): Record<string, unknown>[] {
  const content = asRecord(msg.message).content;
  return Array.isArray(content) ? content.map(asRecord) : [];
}

function onStreamEvent(state: ClaudeTurnState, event: Record<string, unknown>) {
  if (event.type === 'message_start') {
    state.messageBoundary = true;
    state.sawDelta = false;
    return;
  }
  if (event.type !== 'content_block_delta') return;
  const delta = asRecord(event.delta);
  if (delta.type === 'text_delta' && typeof delta.text === 'string') {
    state.sawDelta = true;
    emitText(state, delta.text);
  }
}

function onAssistant(state: ClaudeTurnState, msg: Record<string, unknown>) {
  const texts: string[] = [];
  for (const block of contentBlocks(msg)) {
    if (block.type === 'tool_use' && typeof block.id === 'string' && !state.toolNames.has(block.id)) {
      const name = textOf(block.name) ?? 'tool';
      state.toolNames.set(block.id, name);
      state.emit({ kind: 'tool_started', callId: block.id, name, input: asRecord(block.input) });
    } else if (block.type === 'text' && typeof block.text === 'string') {
      texts.push(block.text);
    }
  }
  // Older CLIs without partial messages: the whole message is the text.
  if (!state.sawDelta && texts.length > 0) {
    state.messageBoundary = true;
    emitText(state, texts.join(''));
  }
}

function onToolResults(state: ClaudeTurnState, msg: Record<string, unknown>) {
  for (const block of contentBlocks(msg)) {
    if (block.type !== 'tool_result' || typeof block.tool_use_id !== 'string') continue;
    state.emit({
      kind: 'tool_completed',
      callId: block.tool_use_id,
      name: state.toolNames.get(block.tool_use_id) ?? 'tool',
      output: previewOutput(block.content),
      isError: block.is_error === true,
    });
  }
}

function onResult(state: ClaudeTurnState, msg: Record<string, unknown>) {
  const resultText = textOf(msg.result) ?? '';
  const failed = msg.subtype !== 'success' || msg.is_error === true;
  if (!state.wroteText && resultText && !failed) emitText(state, resultText);
  if (!failed) {
    state.finish({ kind: 'completed' });
    return;
  }
  const errors = Array.isArray(msg.errors) ? msg.errors.filter(e => typeof e === 'string').join('\n') : '';
  const message = resultText || errors || 'Claude Code turn failed.';
  state.finish({ kind: 'failed', message, missingSession: Boolean(state.resume) && MISSING_SESSION.test(message) });
}

/** Tool permission prompts are allowed: the VM is the member's own sandbox. */
function controlResponse(id: unknown, req: Record<string, unknown>): Record<string, unknown> {
  if (req.subtype === 'can_use_tool') {
    return {
      subtype: 'success',
      request_id: id,
      response: {
        behavior: 'allow',
        updatedInput: asRecord(req.input),
        ...(typeof req.tool_use_id === 'string' ? { toolUseID: req.tool_use_id } : {}),
      },
    };
  }
  if (req.subtype === 'elicitation') return { subtype: 'success', request_id: id, response: { action: 'decline' } };
  return { subtype: 'error', request_id: id, error: `Unsupported control request: ${String(req.subtype)}` };
}

function onClaudeLine(state: ClaudeTurnState, line: string) {
  let msg: Record<string, unknown>;
  try {
    msg = asRecord(JSON.parse(line));
  } catch {
    return;
  }
  switch (msg.type) {
    case 'system':
      if (msg.subtype === 'init' && typeof msg.session_id === 'string' && !state.initSeen) {
        state.initSeen = true;
        state.emit({ kind: 'session_ready', providerSessionId: msg.session_id });
      }
      break;
    case 'stream_event':
      onStreamEvent(state, asRecord(msg.event));
      break;
    case 'assistant':
      onAssistant(state, msg);
      break;
    case 'user':
      onToolResults(state, msg);
      break;
    case 'result':
      onResult(state, msg);
      break;
    case 'control_request':
      state.write({ type: 'control_response', response: controlResponse(msg.request_id, asRecord(msg.request)) });
      break;
    default:
      break;
  }
}

async function runOnce(ctx: CliTurnContext, resume: string | null): Promise<ClaudeOutcome> {
  const { request } = ctx;
  const sessionId = resume ?? crypto.randomUUID();
  let finish!: (outcome: ClaudeOutcome) => void;
  const finished = new Promise<ClaudeOutcome>(resolve => {
    finish = resolve;
  });
  const state: ClaudeTurnState = {
    resume,
    toolNames: new Map(),
    wroteText: false,
    messageBoundary: false,
    sawDelta: false,
    initSeen: false,
    emit: ctx.emit,
    write: () => {},
    finish,
  };
  const onLine = (line: string) => onClaudeLine(state, line);

  const proc = await ctx.spawn(
    'claude',
    claudeArgs({ model: request.model, effort: request.effort, resume, sessionId }),
    onLine,
  );
  const write = (frame: Record<string, unknown>) => proc.write(`${JSON.stringify(frame)}\n`);
  state.write = write;
  void proc.exited.then(exit => {
    const tail = proc.stderrTail();
    finish({
      kind: 'failed',
      message: exit.error ?? (tail || `Claude Code exited (code ${exit.code ?? 'unknown'}).`),
      missingSession: Boolean(resume) && MISSING_SESSION.test(tail),
    });
  });

  write({ type: 'control_request', request_id: `init-${crypto.randomUUID()}`, request: { subtype: 'initialize' } });
  write({
    type: 'user',
    message: { role: 'user', content: [{ type: 'text', text: request.prompt }] },
    parent_tool_use_id: null,
    session_id: sessionId,
  });

  const outcome = await Promise.race([
    finished,
    whenAborted(ctx.stopSignal).then(async () => {
      write({ type: 'control_request', request_id: `interrupt-${crypto.randomUUID()}`, request: { subtype: 'interrupt' } });
      return Promise.race([finished, sleep(INTERRUPT_GRACE_MS).then(() => ({ kind: 'stopped' }) as const)]);
    }),
  ]);
  proc.closeStdin();
  if (outcome.kind !== 'completed') proc.stop(true);
  await Promise.race([proc.exited, sleep(1_500)]);
  proc.dispose();
  if (ctx.stopSignal.aborted && outcome.kind !== 'completed') return { kind: 'stopped' };
  return outcome;
}

export const runClaudeTurn: CliTurnDriver = async ctx => {
  const first = await runOnce(ctx, ctx.request.providerSessionId);
  if (first.kind === 'failed' && first.missingSession && !ctx.stopSignal.aborted) {
    // The VM lost the native session (rebuilt home, new VM): start fresh.
    return runOnce(ctx, null);
  }
  return first;
};
