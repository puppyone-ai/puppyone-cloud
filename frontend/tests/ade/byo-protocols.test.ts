import { describe, expect, it, vi } from 'vitest';
import { LineDecoder, spawnExecProcess } from '@/features/ade/byo/execProcess';
import { runCodexTurn, codexToolOf } from '@/features/ade/byo/codexTurn';
import { claudeArgs, runClaudeTurn } from '@/features/ade/byo/claudeTurn';
import { pickAllowOption, runCopilotTurn } from '@/features/ade/byo/copilotTurn';
import type { ExecExit, ExecProcess } from '@/features/ade/byo/execProcess';
import type { ByoUpdate, CliTurnRequest } from '@/features/ade/byo/turnTypes';

type Msg = Record<string, any>;

/**
 * A CLI on the far side of execd: answers each stdin frame through `respond`.
 * Every spawn is a fresh process, like execd.
 */
function fakeCli(respond: (msg: Msg, send: (frame: Msg) => void) => void) {
  const writes: Msg[] = [];
  const spawn = vi.fn(async (_binary: string, _args: string[], onLine: (line: string) => void) => {
    let resolveExit!: (exit: ExecExit) => void;
    const exited = new Promise<ExecExit>(resolve => {
      resolveExit = resolve;
    });
    const send = (frame: Msg) => onLine(JSON.stringify(frame));
    const proc: ExecProcess = {
      write(text) {
        for (const line of text.split('\n').filter(Boolean)) {
          const msg = JSON.parse(line) as Msg;
          writes.push(msg);
          queueMicrotask(() => respond(msg, send));
        }
      },
      closeStdin: () => resolveExit({ code: 0, signal: null, error: null }),
      stop: () => resolveExit({ code: null, signal: 'SIGTERM', error: null }),
      exited,
      stderrTail: () => '',
      dispose: () => {},
    };
    return proc;
  });
  return { spawn, writes };
}

function request(overrides: Partial<CliTurnRequest> = {}): CliTurnRequest {
  return { cli: 'codex', prompt: 'hi', model: null, effort: null, providerSessionId: null, ...overrides };
}

function context(spawn: ReturnType<typeof fakeCli>['spawn'], req: CliTurnRequest, signal = new AbortController().signal) {
  const updates: ByoUpdate[] = [];
  return { updates, ctx: { request: req, spawn, emit: (u: ByoUpdate) => updates.push(u), stopSignal: signal } };
}

const text = (updates: ByoUpdate[]) =>
  updates
    .filter((u): u is Extract<ByoUpdate, { kind: 'assistant_delta' }> => u.kind === 'assistant_delta')
    .map(u => u.text)
    .join('');

describe('LineDecoder', () => {
  it('splits UTF-8 lines across base64 chunk boundaries', () => {
    const lines: string[] = [];
    const decoder = new LineDecoder(line => lines.push(line));
    const bytes = new TextEncoder().encode('{"a":"你好"}\n{"b":1}\r\n{"c"');
    const b64 = (part: Uint8Array) => btoa(String.fromCharCode(...part));
    decoder.pushBase64(b64(bytes.subarray(0, 8)));
    decoder.pushBase64(b64(bytes.subarray(8)));
    expect(lines).toEqual(['{"a":"你好"}', '{"b":1}']);
    decoder.pushText(':2}');
    decoder.flush();
    expect(lines.at(-1)).toBe('{"c":2}');
  });
});

describe('spawnExecProcess', () => {
  it('sends the ticket as subprotocols, spawns, streams stdout and reports the exit', async () => {
    const sent: Msg[] = [];
    let socket!: Msg;
    const factory = vi.fn((url: string, protocols: string[]) => {
      socket = {
        url,
        protocols,
        readyState: 1,
        send: (data: string) => sent.push(JSON.parse(data)),
        close: vi.fn(),
        onopen: null,
        onmessage: null,
        onclose: null,
        onerror: null,
      };
      return socket as unknown as WebSocket;
    });
    const lines: string[] = [];
    const pending = spawnExecProcess(
      'p1',
      { ticket: 'T', protocol: 'puppyone.agent-exec.v1', ticketProtocolPrefix: 'puppyone.agent-exec.ticket.', expiresAt: 0 },
      { binary: 'codex', args: ['app-server'], onLine: line => lines.push(line) },
      factory,
    );
    expect(factory.mock.calls[0][0]).toContain('/api/v1/projects/p1/agent-compute/exec/stream');
    expect(factory.mock.calls[0][1]).toEqual(['puppyone.agent-exec.v1', 'puppyone.agent-exec.ticket.T']);
    socket.onopen?.({});
    const spawnFrame = sent.find(f => f.type === 'proc.spawn')!;
    expect(spawnFrame).toMatchObject({ binary: 'codex', args: ['app-server'] });
    const deliver = (frame: Msg) => socket.onmessage?.({ data: `${JSON.stringify(frame)}\n` });
    deliver({ type: 'proc.spawned', req_id: spawnFrame.req_id, proc_id: spawnFrame.proc_id });
    const proc = await pending;
    deliver({ type: 'proc.stdout', proc_id: spawnFrame.proc_id, seq: 1, data: btoa('hello\n') });
    expect(lines).toEqual(['hello']);
    proc.write('x\n');
    expect(sent.at(-1)).toMatchObject({ type: 'proc.stdin', proc_id: spawnFrame.proc_id, data: btoa('x\n') });
    deliver({ type: 'proc.exit', proc_id: spawnFrame.proc_id, code: 0, signal: null });
    await expect(proc.exited).resolves.toMatchObject({ code: 0 });
  });
});

describe('Codex app-server turn', () => {
  it('starts a thread, streams the answer and tools, and auto-accepts approvals', async () => {
    const cli = fakeCli((msg, send) => {
      if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: {} });
      if (msg.method === 'thread/start') send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-1' } } });
      if (msg.method === 'turn/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 'tu-1' } } });
        send({ jsonrpc: '2.0', id: 99, method: 'item/commandExecution/requestApproval', params: { threadId: 'th-1' } });
      }
      if (msg.id === 99) {
        const item = { id: 'c1', type: 'commandExecution', command: 'ls', status: 'completed', exitCode: 0, aggregatedOutput: 'a.txt' };
        send({ jsonrpc: '2.0', method: 'item/started', params: { threadId: 'th-1', item } });
        send({ jsonrpc: '2.0', method: 'item/completed', params: { threadId: 'th-1', item } });
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'th-1', delta: 'Hel' } });
        send({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { threadId: 'th-1', delta: 'lo' } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-1', turn: { id: 'tu-1', status: 'completed' } } });
      }
    });
    const { ctx, updates } = context(cli.spawn, request({ model: 'gpt-5.1-codex', effort: 'high' }));
    const outcome = await runCodexTurn(ctx);
    expect(outcome).toEqual({ kind: 'completed' });
    expect(cli.spawn.mock.calls[0][0]).toBe('codex');
    expect(cli.spawn.mock.calls[0][1]).toEqual(['app-server', '--listen', 'stdio://']);
    const turnStart = cli.writes.find(w => w.method === 'turn/start')!;
    expect(turnStart.params).toMatchObject({ threadId: 'th-1', cwd: '/workspace/repo', model: 'gpt-5.1-codex', effort: 'high' });
    expect(cli.writes.find(w => w.id === 99)?.result).toEqual({ decision: 'accept' });
    expect(updates[0]).toEqual({ kind: 'session_ready', providerSessionId: 'th-1' });
    expect(updates).toContainEqual({ kind: 'tool_started', callId: 'c1', name: 'bash', input: { command: 'ls' } });
    expect(updates).toContainEqual({ kind: 'tool_completed', callId: 'c1', name: 'bash', output: 'a.txt', isError: false });
    expect(text(updates)).toBe('Hello');
  });

  it('resumes the saved thread and falls back to a new one when it is gone', async () => {
    const cli = fakeCli((msg, send) => {
      if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: {} });
      if (msg.method === 'thread/resume') send({ jsonrpc: '2.0', id: msg.id, error: { code: -1, message: 'no thread' } });
      if (msg.method === 'thread/start') send({ jsonrpc: '2.0', id: msg.id, result: { thread: { id: 'th-new' } } });
      if (msg.method === 'turn/start') {
        send({ jsonrpc: '2.0', id: msg.id, result: { turn: { id: 't' } } });
        send({ jsonrpc: '2.0', method: 'turn/completed', params: { threadId: 'th-new', turn: { status: 'failed', error: { message: 'quota' } } } });
      }
    });
    const { ctx, updates } = context(cli.spawn, request({ providerSessionId: 'th-old' }));
    await expect(runCodexTurn(ctx)).resolves.toEqual({ kind: 'failed', message: 'quota' });
    expect(cli.writes.map(w => w.method)).toContain('thread/resume');
    expect(updates[0]).toEqual({ kind: 'session_ready', providerSessionId: 'th-new' });
  });

  it('maps thread items to transcript tools', () => {
    expect(codexToolOf({ type: 'fileChange', changes: [{ path: 'a.ts', diff: '+1' }] })).toEqual({
      name: 'edit',
      input: { path: 'a.ts', diff: '+1' },
    });
    expect(codexToolOf({ type: 'mcpToolCall', server: 'gh', tool: 'search', arguments: { q: 1 } })).toEqual({
      name: 'gh.search',
      input: { q: 1 },
    });
  });
});

describe('Claude Code stream-json turn', () => {
  it('builds the desktop argument list', () => {
    expect(claudeArgs({ model: 'opus', effort: 'high', resume: null, sessionId: 's1' })).toEqual([
      '--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json',
      '--effort', 'high', '--model', 'opus', '--permission-prompt-tool', 'stdio',
      '--setting-sources=user', '--permission-mode', 'default', '--include-partial-messages',
      '--session-id', 's1',
    ]);
    expect(claudeArgs({ model: null, effort: null, resume: 'old', sessionId: 'old' })).toContain('--resume');
  });

  it('streams text deltas, tool calls, allows tools and finishes on result', async () => {
    const cli = fakeCli((msg, send) => {
      if (msg.type !== 'user') return;
      send({ type: 'system', subtype: 'init', session_id: 'sess-1' });
      send({ type: 'stream_event', event: { type: 'message_start' } });
      send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Look' } } });
      send({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } });
      send({ type: 'control_request', request_id: 'r1', request: { subtype: 'can_use_tool', input: { command: 'ls' }, tool_use_id: 't1' } });
      send({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt' }] } });
      send({ type: 'stream_event', event: { type: 'message_start' } });
      send({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'Done' } } });
      send({ type: 'result', subtype: 'success', result: 'Done' });
    });
    const { ctx, updates } = context(cli.spawn, request({ cli: 'claude' }));
    await expect(runClaudeTurn(ctx)).resolves.toEqual({ kind: 'completed' });
    expect(updates[0]).toEqual({ kind: 'session_ready', providerSessionId: 'sess-1' });
    expect(text(updates)).toBe('Look\n\nDone');
    expect(updates).toContainEqual({ kind: 'tool_completed', callId: 't1', name: 'Bash', output: 'a.txt', isError: false });
    const allow = cli.writes.find(w => w.type === 'control_response');
    expect(allow?.response).toMatchObject({ request_id: 'r1', response: { behavior: 'allow', toolUseID: 't1' } });
  });

  it('starts fresh when the saved session is gone', async () => {
    let call = 0;
    const cli = fakeCli((msg, send) => {
      if (msg.type !== 'user') return;
      call += 1;
      if (call === 1) send({ type: 'result', subtype: 'error', is_error: true, result: 'No conversation found with session ID: old' });
      else send({ type: 'result', subtype: 'success', result: 'fresh' });
    });
    const { ctx, updates } = context(cli.spawn, request({ cli: 'claude', providerSessionId: 'old' }));
    await expect(runClaudeTurn(ctx)).resolves.toEqual({ kind: 'completed' });
    expect(cli.spawn).toHaveBeenCalledTimes(2);
    expect(cli.spawn.mock.calls[1][1]).not.toContain('--resume');
    expect(text(updates)).toBe('fresh');
  });
});

describe('GitHub Copilot ACP turn', () => {
  it('opens a session, ignores replayed history, streams chunks and tools', async () => {
    const cli = fakeCli((msg, send) => {
      if (msg.method === 'initialize') {
        send({ jsonrpc: '2.0', id: msg.id, result: { agentCapabilities: { loadSession: true } } });
      }
      if (msg.method === 'session/load') {
        // History replay arrives before the prompt and must not show up.
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'OLD' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: {} });
      }
      if (msg.method === 'session/set_model') send({ jsonrpc: '2.0', id: msg.id, result: {} });
      if (msg.method === 'session/prompt') {
        send({ jsonrpc: '2.0', id: 7, method: 'session/request_permission', params: { options: [{ optionId: 'no', kind: 'reject_once' }, { optionId: 'yes', kind: 'allow_once' }] } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-1', update: { sessionUpdate: 'tool_call', toolCallId: 'k1', title: 'Read file', status: 'pending' } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-1', update: { sessionUpdate: 'tool_call_update', toolCallId: 'k1', status: 'completed', rawOutput: 'ok' } } });
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'New' } } } });
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } });
      }
    });
    const { ctx, updates } = context(cli.spawn, request({ cli: 'copilot', providerSessionId: 'acp-1', model: 'gpt-5' }));
    await expect(runCopilotTurn(ctx)).resolves.toEqual({ kind: 'completed' });
    expect(cli.spawn.mock.calls[0].slice(0, 2)).toEqual(['copilot', ['--acp']]);
    expect(text(updates)).toBe('New');
    expect(updates).toContainEqual({ kind: 'tool_completed', callId: 'k1', name: 'Read file', output: 'ok', isError: false });
    expect(cli.writes.find(w => w.id === 7)?.result).toEqual({ outcome: { outcome: 'selected', optionId: 'yes' } });
    expect(cli.writes.find(w => w.method === 'session/set_model')?.params).toEqual({ sessionId: 'acp-1', modelId: 'gpt-5' });
  });

  it('picks the allow-once option', () => {
    expect(pickAllowOption([{ optionId: 'a', kind: 'allow_always' }, { optionId: 'b', kind: 'allow_once' }])).toBe('b');
    expect(pickAllowOption([{ optionId: 'x', kind: 'reject_once' }])).toBeNull();
  });
});
