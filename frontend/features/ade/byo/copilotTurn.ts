/**
 * One GitHub Copilot turn over ACP (`copilot --acp`), mirroring the desktop's
 * generic ACP adapter with `COPILOT_RUNTIME_DESCRIPTOR`: initialize →
 * session/load | session/new → (session/set_model) → session/prompt, stream
 * `session/update`, allow permission requests, `session/cancel` on Stop.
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
  type CliTurnDriver,
} from './turnTypes';
import { adeT } from '../i18n';

const ACP_PROTOCOL_VERSION = 1;
const TERMINAL_TOOL_STATES = new Set(['completed', 'failed']);

/** Picks the option that allows the call once (or always, if that is all). */
export function pickAllowOption(options: unknown): string | null {
  const list = Array.isArray(options) ? options.map(asRecord) : [];
  const byKind = (kind: string) => list.find(o => o.kind === kind && typeof o.optionId === 'string');
  const chosen = byKind('allow_once') ?? byKind('allow_always') ?? list.find(o => /allow|yes/i.test(String(o.optionId ?? o.name ?? '')));
  return chosen && typeof chosen.optionId === 'string' ? chosen.optionId : null;
}

function toolName(update: Record<string, unknown>): string {
  return textOf(update.title) ?? textOf(update.kind) ?? 'tool';
}

export const runCopilotTurn: CliTurnDriver = async ctx => {
  const { request, emit } = ctx;
  let sessionId: string | null = null;
  let prompting = false;
  const tools = new Map<string, string>();
  let lastError: string | null = null;

  const peer = new JsonRpcPeer({
    onNotification: ({ method, params }) => {
      if (method !== 'session/update' && method !== 'sessionUpdate') return;
      const p = asRecord(params);
      // `session/load` replays history first; only this turn's updates count.
      if (!prompting || (sessionId && p.sessionId !== sessionId)) return;
      const update = asRecord(p.update);
      switch (update.sessionUpdate) {
        case 'agent_message_chunk': {
          const content = asRecord(update.content);
          if (content.type === 'text' && typeof content.text === 'string' && content.text) {
            emit({ kind: 'assistant_delta', text: content.text });
          }
          break;
        }
        case 'tool_call': {
          const id = textOf(update.toolCallId);
          if (!id) break;
          const name = toolName(update);
          tools.set(id, name);
          emit({ kind: 'tool_started', callId: id, name, input: asRecord(update.rawInput) });
          if (TERMINAL_TOOL_STATES.has(String(update.status))) {
            emit({
              kind: 'tool_completed',
              callId: id,
              name,
              output: previewOutput(update.rawOutput ?? update.content),
              isError: update.status === 'failed',
            });
          }
          break;
        }
        case 'tool_call_update': {
          const id = textOf(update.toolCallId);
          if (!id || !TERMINAL_TOOL_STATES.has(String(update.status))) break;
          const name = tools.get(id) ?? toolName(update);
          if (!tools.has(id)) {
            tools.set(id, name);
            emit({ kind: 'tool_started', callId: id, name, input: asRecord(update.rawInput) });
          }
          emit({
            kind: 'tool_completed',
            callId: id,
            name,
            output: previewOutput(update.rawOutput ?? update.content),
            isError: update.status === 'failed',
          });
          break;
        }
        default:
          break;
      }
    },
    onRequest: (message: RpcRequestMessage) => {
      if (message.method === 'session/request_permission' || message.method === 'requestPermission') {
        const optionId = pickAllowOption(asRecord(message.params).options);
        return optionId ? { outcome: { outcome: 'selected', optionId } } : { outcome: { outcome: 'cancelled' } };
      }
      throw new Error(`Unsupported request: ${message.method}`);
    },
  });

  const proc = await ctx.spawn('copilot', ['--acp'], line => peer.handleLine(line));
  peer.attach(proc);

  try {
    const init = await peer.request<Record<string, unknown>>('initialize', {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientInfo: { name: 'puppyone_web', title: 'PuppyOne Web', version: '1.0.0' },
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    });
    const canLoad = asRecord(init.agentCapabilities).loadSession === true;
    if (request.providerSessionId && canLoad) {
      const loaded = await peer
        .request('session/load', { sessionId: request.providerSessionId, cwd: REMOTE_WORKSPACE_ROOT, mcpServers: [] })
        .then(() => true)
        .catch(() => false);
      if (loaded) sessionId = request.providerSessionId;
    }
    if (!sessionId) {
      const created = await peer.request<Record<string, unknown>>('session/new', {
        cwd: REMOTE_WORKSPACE_ROOT,
        mcpServers: [],
      });
      sessionId = textOf(created.sessionId);
    }
    if (!sessionId) throw new Error('GitHub Copilot did not open a session.');
    emit({ kind: 'session_ready', providerSessionId: sessionId });
    if (request.model) {
      await peer.request('session/set_model', { sessionId, modelId: request.model }).catch(() => {});
    }
  } catch (error) {
    proc.stop(true);
    proc.dispose();
    return { kind: 'failed', message: error instanceof Error ? error.message : String(error) };
  }

  prompting = true;
  const promptDone: Promise<ByoTurnOutcome> = peer
    .request<Record<string, unknown>>('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text: request.prompt }],
    })
    .then((result): ByoTurnOutcome => {
      const reason = String(asRecord(result).stopReason ?? 'end_turn');
      if (reason === 'cancelled') return { kind: 'stopped' };
      if (reason === 'refusal') return { kind: 'failed', message: adeT('run.copilotRefused') };
      return { kind: 'completed' };
    })
    .catch((error: unknown): ByoTurnOutcome => {
      lastError = error instanceof Error ? error.message : String(error);
      return { kind: 'failed', message: lastError || proc.stderrTail() || 'GitHub Copilot turn failed.' };
    });

  const outcome = await Promise.race([
    promptDone,
    whenAborted(ctx.stopSignal).then(async () => {
      peer.notify('session/cancel', { sessionId });
      return Promise.race([promptDone, sleep(INTERRUPT_GRACE_MS).then(() => ({ kind: 'stopped' }) as const)]);
    }),
  ]);
  proc.stop(outcome.kind !== 'completed');
  proc.dispose();
  return ctx.stopSignal.aborted && outcome.kind !== 'completed' ? { kind: 'stopped' } : outcome;
};
