import { makeRun } from '../agent/fixtures';

export const runtime: Record<string, unknown> = {};
export const useAdeRuntime = () => runtime;
export const apiRequest = () => { throw new Error('Unexpected request in ADE fixture'); };
const feeds = new Map<string, ReadableStreamDefaultController<Uint8Array>>();
const ids = new Map<string, number>();
export function apiStreamRequest(url: string, { signal }: { signal: AbortSignal }) {
  const sid = new URL(url, location.origin).searchParams.get('session_id');
  if (!sid) return apiRequest();
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      feeds.set(sid, controller);
      signal.addEventListener('abort', () => { feeds.delete(sid); controller.close(); }, { once: true });
    },
  });
  return new Response(body, { headers: { 'Content-Type': 'text/event-stream' } });
}
export function appendReply(sid: string, delta: string) {
  const seq = (ids.get(sid) ?? 0) + 1;
  ids.set(sid, seq);
  const feed = feeds.get(sid);
  if (!feed) throw new Error(`No live pane: ${sid}`);
  feed.enqueue(new TextEncoder().encode(`id: ${seq}\nevent: text\ndata: ${JSON.stringify({ delta })}\n\n`));
}
const answered = new Map<string, boolean>();
const calls = ['review-first', 'review-next'];
function approvalRun(sid: string, text: string) {
  const tools = calls.map(call_id => {
    const input = { command: `${call_id}\n` + 'review only\n'.repeat(20), cwd: 'workspace/' + 'long-name'.repeat(12) };
    const allowed = answered.get(call_id);
    const state = allowed ? 'approved' as const : 'rejected' as const;
    return { call_id, name: 'review', input, state: allowed === undefined ? 'waiting' as const : state };
  });
  return makeRun({ id: sid, session_id: sid, sequence: answered.size, prompt: 'Review', snapshot: { text },
    state: answered.size === calls.length ? 'running' : 'waiting_approval', tools });
}
export function apiRawRequest(url: string, options?: RequestInit) {
  if (url.endsWith('/workbench')) return { workspace: { id: 'mock', state: 'running', generation: '1' } };
  const history = url.match(/\/host\/sessions\/([^/]+)\/events/)?.[1];
  const sid = history ?? url.match(/\/host\/runs\/([^/?]+)/)?.[1];
  if (!sid) return apiRequest();
  const title = sid === 'session-1' ? 'Alpha' : 'Bravo';
  const text = [
    `## ${title}`,
    'Review this change. 请检查下面的修改。\n\n'.repeat(30),
    '| File | Description |\n|---|---|\n| README.md | ' + 'long'.repeat(80) + ' |',
    '```ts\nconst value = "' + 'x'.repeat(200) + '";\n```',
    `**${title} 完成**`,
  ].join('\n\n');
  const params = new URLSearchParams(location.search);
  if (params.has('approvals') && sid === 'session-1') {
    const call = url.match(/\/approvals\/([^/]+)$/)?.[1];
    if (call && options?.method === 'POST') {
      if (calls[answered.size] !== call) throw new Error('Duplicate or wrong approval');
      answered.set(call, JSON.parse(String(options.body)).allow);
      ids.set(sid, answered.size);
    }
    const run = approvalRun(sid, text);
    return history ? [run] : run;
  }
  const count = Math.min(1000, Number(params.get('history')));
  if (history && count > 0) return Array.from({ length: count }, (_, index) => makeRun({
    id: `run-${index}`, session_id: sid, prompt: `Question ${index}`, state: 'succeeded',
    snapshot: { text: `**Answer ${index}** — 你好 🌍` },
  }));
  const state = params.has('live') ? 'running' : 'succeeded';
  const run = makeRun({ id: sid, session_id: sid, state, prompt: title, snapshot: { text } });
  return history ? [run] : run;
}
