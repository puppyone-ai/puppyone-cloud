import type {
  AgentRun,
  AgentTool,
  AgentToolContentPart,
  HostChatHistoryEventsResponse,
  HostChatRecordEvent,
  RunState,
} from './types';

const RUN_STATE_MAP: Record<string, RunState> = {
  queued: 'queued',
  running: 'running',
  in_progress: 'running',
  active: 'running',
  waiting_approval: 'waiting_approval',
  needs_approval: 'waiting_approval',
  publishing: 'publishing',
  completed: 'succeeded',
  finished: 'succeeded',
  succeeded: 'succeeded',
  done: 'succeeded',
  idle: 'succeeded',
  stopped: 'stopped',
  cancelled: 'stopped',
  canceled: 'stopped',
  interrupted: 'stopped',
  failed: 'failed',
  error: 'failed',
  conflict: 'conflict',
  outcome_unknown: 'outcome_unknown',
};

const COMPLETED_TOOL_STATES = new Set(['completed', 'succeeded', 'failed', 'error', 'done']);
const TERMINAL_EVENT_FALLBACKS: Record<string, RunState> = {
  'turn.completed': 'succeeded',
  'turn.failed': 'failed',
  'turn.stopped': 'stopped',
  'turn.cancelled': 'stopped',
  'turn.interrupted': 'stopped',
  'turn.conflict': 'conflict',
  'turn.outcome_unknown': 'outcome_unknown',
};

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function firstNonEmpty(...values: unknown[]): string {
  for (const value of values) {
    const text = asString(value);
    if (text) return text;
  }
  return '';
}

function firstNonEmptyRecord(
  fallback: Record<string, unknown>,
  ...candidates: unknown[]
): Record<string, unknown> {
  for (const candidate of candidates) {
    const rec = asRecord(candidate);
    if (Object.keys(rec).length > 0) return rec;
  }
  return fallback;
}

function mapRunState(raw: string | undefined | null, fallback: RunState = 'running'): RunState {
  const key = (raw ?? '').toLowerCase().replaceAll('-', '_');
  return Object.hasOwn(RUN_STATE_MAP, key) ? RUN_STATE_MAP[key]! : fallback;
}

function mapToolState(raw: string | undefined | null, kind: string): AgentTool['state'] {
  const lower = (raw ?? '').toLowerCase();
  if (lower === 'waiting' || lower === 'waiting_approval' || kind.includes('approval_requested')) {
    return 'waiting';
  }
  if (lower === 'approved') return 'approved';
  if (lower === 'rejected' || lower === 'declined') return 'rejected';
  if (COMPLETED_TOOL_STATES.has(lower) || kind.endsWith('.completed') || kind.endsWith('.failed')) {
    return 'completed';
  }
  return 'executing';
}

interface TurnBuilder {
  run: AgentRun;
  textSlots: Map<string, string>;
  textOrder: string[];
  reasoningSlots: Map<string, string>;
  reasoningOrder: string[];
  tools: Map<string, AgentTool>;
}

function upsertSlot(
  slots: Map<string, string>,
  order: string[],
  key: string,
  value: string,
  mode: 'append' | 'replace',
): string {
  if (!slots.has(key)) order.push(key);
  const next = mode === 'append' ? (slots.get(key) ?? '') + value : value;
  slots.set(key, next);
  return order.map(k => slots.get(k) ?? '').join('');
}

function extractPayload(event: HostChatRecordEvent): Record<string, unknown> {
  const envelope = asRecord(event.envelope);
  const payload = asRecord(envelope.payload);
  return Object.keys(payload).length > 0 ? payload : envelope;
}

function buildToolResult(
  src: Record<string, unknown>,
  kind: string,
  state: AgentTool['state'],
  existing: AgentTool | undefined,
): AgentTool['result'] {
  const outputText = firstNonEmpty(src.outputText, src.output_text, src.output, src.text, src.error);
  const isError = Boolean(src.isError ?? src.is_error ?? (kind.endsWith('.failed') || Boolean(src.error)));
  const content: AgentToolContentPart[] = outputText ? [{ type: 'text', text: outputText }] : [];
  if (content.length > 0 || isError || state === 'completed') {
    return { content: content.length > 0 ? content : existing?.result?.content ?? [], isError };
  }
  return existing?.result ?? null;
}

function upsertToolFromEvent(
  builder: TurnBuilder,
  event: HostChatRecordEvent,
  payload: Record<string, unknown>,
  kind: string,
): void {
  const src = firstNonEmptyRecord(payload, payload.tool);
  const callId = firstNonEmpty(src.callId, src.call_id, event.item_id) || `tool-${event.sequence}`;
  const existing = builder.tools.get(callId);
  const name = firstNonEmpty(src.name, src.toolName, src.tool, existing?.name) || 'tool';
  const input = firstNonEmptyRecord(existing?.input ?? {}, src.input, src.arguments);
  const state = mapToolState(firstNonEmpty(src.state, src.status), kind);
  const result = buildToolResult(src, kind, state, existing);

  const offset = src.textOffset ?? src.text_offset ?? existing?.text_offset;
  builder.tools.set(callId, { call_id: callId, name, input, state, result,
    ...(typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0 ? { text_offset: offset } : {}) });
  builder.run.tools = [...builder.tools.values()];
}

function applyTextEvent(
  builder: TurnBuilder,
  event: HostChatRecordEvent,
  payload: Record<string, unknown>,
  kind: string,
): boolean {
  if (kind === 'assistant.delta' || kind === 'text.delta' || kind === 'assistant.text_delta') {
    const delta = firstNonEmpty(payload.delta, payload.text);
    if (delta) {
      builder.run.snapshot.reply_phase = 'streaming';
      builder.run.snapshot.text = upsertSlot(
        builder.textSlots,
        builder.textOrder,
        event.item_id || 'assistant:default',
        delta,
        'append',
      );
    }
    return true;
  }
  if (kind === 'assistant.completed' || kind === 'assistant.message') {
    builder.run.snapshot.reply_phase = 'completed';
    const text = firstNonEmpty(payload.text, payload.content);
    if (text) {
      builder.run.snapshot.text = upsertSlot(
        builder.textSlots,
        builder.textOrder,
        event.item_id || 'assistant:default',
        text,
        'replace',
      );
    }
    return true;
  }
  return false;
}

function applyReasoningEvent(
  builder: TurnBuilder,
  event: HostChatRecordEvent,
  payload: Record<string, unknown>,
  kind: string,
): boolean {
  if (kind === 'reasoning.delta' || kind === 'thinking.delta') {
    const delta = firstNonEmpty(payload.delta, payload.text);
    if (delta) {
      builder.run.snapshot.reasoning = upsertSlot(
        builder.reasoningSlots,
        builder.reasoningOrder,
        event.item_id || 'reasoning:default',
        delta,
        'append',
      );
    }
    return true;
  }
  if (kind === 'reasoning.completed' || kind === 'thinking.completed') {
    const text = asString(payload.text);
    if (text) {
      builder.run.snapshot.reasoning = upsertSlot(
        builder.reasoningSlots,
        builder.reasoningOrder,
        event.item_id || 'reasoning:default',
        text,
        'replace',
      );
    }
    return true;
  }
  return false;
}

function reconcileLastState(last: AgentRun | undefined, state: string | undefined, finished: Set<string>) {
  if (!last || finished.has(last.id) || !state) return;
  const next = mapRunState(state, last.state);
  if (last.state === 'running' || !['queued', 'running', 'waiting_approval', 'publishing'].includes(next)) last.state = next;
}

function failureMessage(payload: Record<string, unknown>) {
  return firstNonEmpty(payload.errorMessage, payload.error_message, payload.message, payload.error,
    asRecord(payload.error).message).trim().slice(0, 2000);
}

function applyTurnEvent(
  builder: TurnBuilder,
  event: HostChatRecordEvent,
  payload: Record<string, unknown>,
  kind: string,
): void {
  if (kind === 'turn.started') {
    const prompt = asString(payload.prompt);
    if (prompt) builder.run.prompt = prompt;
    const reqId = firstNonEmpty(payload.submissionId, payload.requestId, payload.request_id);
    if (reqId) builder.run.request_id = reqId;
    builder.run.state = mapRunState(asString(payload.status), 'running');
    return;
  }
  if (applyTextEvent(builder, event, payload, kind)) return;
  if (applyReasoningEvent(builder, event, payload, kind)) return;
  if (kind.startsWith('tool.') || (kind.startsWith('item.') && Boolean(payload.tool || payload.toolName || payload.name))) {
    upsertToolFromEvent(builder, event, payload, kind);
    if (kind.includes('approval_requested')) builder.run.state = 'waiting_approval';
    return;
  }
  if (kind === 'turn.waiting_approval' || kind === 'approval.requested') {
    builder.run.state = 'waiting_approval';
    return;
  }
  const terminalFallback = TERMINAL_EVENT_FALLBACKS[kind];
  if (!terminalFallback) return;
  builder.run.state = mapRunState(asString(payload.status), terminalFallback);
  if (builder.run.state === 'stopped') builder.run.stop_requested = true;
  if (builder.run.state === 'succeeded') delete builder.run.snapshot.error_message;
  const code = firstNonEmpty(payload.errorCode, payload.error_code, payload.code);
  if (code) builder.run.snapshot.code = code;
}

/**
 * Projects read-only persisted ``host_chat_record_events`` into the ``AgentRun[]``
 * timeline consumed by Web Agent and Web ADE without waking the cloud computer.
 */
export function projectChatHistoryToRuns(
  projectId: string,
  agentId: string,
  history: HostChatHistoryEventsResponse,
): AgentRun[] {
  const { session } = history;
  const providerId = asString(session.provider_id).trim();
  const resolvedAgentId = agentId || providerId;
  const sorted = [...(history.events ?? [])].sort((a, b) => a.sequence - b.sequence);
  const turns = new Map<string, TurnBuilder>();
  const turnOrder: string[] = [];

  const ensureTurn = (turnId: string, event: HostChatRecordEvent, payload: Record<string, unknown>): TurnBuilder => {
    const existing = turns.get(turnId);
    if (existing) return existing;
    const requestId = firstNonEmpty(payload.submissionId, payload.requestId, payload.request_id) || turnId;
    const builder: TurnBuilder = {
      run: {
        id: turnId,
        project_id: projectId,
        agent_id: resolvedAgentId,
        provider_id: providerId,
        session_id: session.id,
        request_id: requestId,
        session_visibility: 'private',
        prompt: asString(payload.prompt),
        state: 'running',
        sequence: Math.max(0, event.sequence),
        stop_requested: false,
        snapshot: { text: '' },
        publication: null,
        tools: [],
        created_at: event.emitted_at || session.created_at,
        updated_at: event.emitted_at || session.updated_at,
      },
      textSlots: new Map(),
      textOrder: [],
      reasoningSlots: new Map(),
      reasoningOrder: [],
      tools: new Map(),
    };
    turns.set(turnId, builder);
    turnOrder.push(turnId);
    return builder;
  };

  const finished = new Set<string>();
  let previousSequence: number | undefined;
  for (const event of sorted) {
    if (event.sequence === previousSequence) continue;
    previousSequence = event.sequence;
    const envelope = asRecord(event.envelope);
    const payload = extractPayload(event);
    const kind = event.kind || asString(envelope.type);
    const turnId = firstNonEmpty(event.turn_id, envelope.turnId, payload.turnId);
    if (!turnId) continue;
    const closed = finished.has(turnId);
    if (closed && (kind.startsWith('turn.') || kind.includes('approval'))) continue;
    const builder = ensureTurn(turnId, event, payload);
    const priorState = builder.run.state;
    if (kind === 'provider.error' || kind === 'turn.failed') {
      const message = failureMessage(payload);
      if (message) builder.run.snapshot.error_message = message;
    }
    builder.run.sequence = Math.max(builder.run.sequence, event.sequence);
    if (event.emitted_at) builder.run.updated_at = event.emitted_at;
    applyTurnEvent(builder, event, payload, kind);
    if (closed) builder.run.state = priorState;
    else if (Object.hasOwn(TERMINAL_EVENT_FALLBACKS, kind)) finished.add(turnId);
  }

  const runs = turnOrder.map(id => turns.get(id)!.run);
  reconcileLastState(runs.at(-1), session.last_state, finished);
  return runs;
}
