/**
 * A fake PuppyOne backend for the first-run prototype. The ADE components are
 * the real ones; only this file pretends to be the server.
 */
export interface ApiRequestOptions extends RequestInit { timeoutMs?: number }
export class ApiNetworkError extends Error { status = 0; code = 'NETWORK_ERROR'; isNetworkError = true; }

const PROJECT = 'bondi';
const NOW = new Date().toISOString();
const params = new URLSearchParams(location.search);
/** ?fresh=1 is a brand-new account: no cloud computer yet. */
const FRESH = params.get('fresh') === '1';

export const projects: any[] = FRESH ? [] : [{
  id: PROJECT, org_id: 'org-1', name: 'Bondi', description: '', visibility: 'private', updated_at: NOW,
  effective_role: 'admin', grant_source: 'org_owner',
  capabilities: ['project.read', 'content.write', 'agent.run', 'project.settings.manage', 'project.delete'],
  appearance: { version: 1, shape: 'imacg3', color: '#5d7d9c' },
}];

type Entry = { name: string; path: string; type: string; size_bytes: number; children_count: number | null };
const tree: Record<string, Entry[]> = {
  '': [
    dir('Agent Output', 1), dir('Context', 3), dir('Learn more', 2), file('Agent task.md', 692), file('README.md', 1002),
  ],
  'Agent Output': [file('Agent Output/README.md', 257)],
  Context: [file('Context/product-brief.md', 953), file('Context/sample-data.json', 700), file('Context/user-notes.md', 678)],
  'Learn more': [file('Learn more/connect-your-own-data.md', 639), file('Learn more/version-history.md', 542)],
};
function dir(path: string, n: number): Entry { return { name: path.split('/').pop()!, path, type: 'folder', size_bytes: 0, children_count: n }; }
function file(path: string, size: number): Entry {
  const name = path.split('/').pop()!;
  let type = 'file';
  if (name.endsWith('.json')) type = 'json';
  if (name.endsWith('.md')) type = 'markdown';
  return { name, path, type, size_bytes: size, children_count: null };
}

/* The computer: cold until something asks for it. */
let wb: { startedAt: number } | null = null;
const BOOT_MS = Number(params.get('boot') || 9000);
function bootPhase(t: number) {
  if (t < BOOT_MS * .3) return 'allocating';
  if (t < BOOT_MS * .6) return 'initializing';
  if (t < BOOT_MS * .85) return 'checking_files';
  return 'connecting';
}

function workspace() {
  if (!wb) return { workspace: null };
  const t = Date.now() - wb.startedAt;
  const phase = bootPhase(t);
  const running = t >= BOOT_MS;
  return {
    workspace: { id: 'wb-1', generation: '1', project_id: PROJECT, state: running ? 'running' : 'allocating', target_ref: 'main',
      operation: running ? null : { pending: true, phase } },
    sandbox: { features: [] },
  };
}

let run: any = null;
const sleep = (ms: number, signal?: AbortSignal | null) => new Promise<void>((res, rej) => {
  const t = setTimeout(res, ms);
  signal?.addEventListener('abort', () => { clearTimeout(t); rej(new DOMException('Aborted', 'AbortError')); });
});
const notFound = () => Object.assign(new Error('Not Found'), { status: 404 });

function contentResponse(operation: string, q: URLSearchParams) {
  const p = q.get('path') || '';
  if (operation === 'ls') return { entries: tree[p] ?? [] };
  if (operation === 'tree') return { entries: Object.values(tree).flat() };
  if (operation === 'cat') return { path: p, content: '# Start here\n\nThis computer comes with a small playground for your first loop.\n', content_hash: 'x' };
  return { path: p, type: tree[p] ? 'folder' : 'file' };
}

async function workbenchResponse(suffix: string | undefined, q: URLSearchParams, method: string, init: RequestInit) {
  if (suffix === '/files') {
    const p = q.get('path') || '';
    const ns = String(Date.now() * 1_000_000);
    return { entries: (tree[p] ?? []).map(e => ({ name: e.name, kind: e.type === 'folder' ? 'directory' : 'file', size: e.size_bytes, modified_ns: ns })) };
  }
  if (suffix) throw notFound();
  if (method === 'POST') { wb ??= { startedAt: Date.now() }; return workspace(); }
  const wait = Number(q.get('wait_seconds') || 0);
  if (wait && wb) await sleep(Math.min(1200, wait * 1000), init.signal);
  return workspace();
}

async function route(endpoint: string, init: RequestInit = {}): Promise<any> {
  const [path, query = ''] = endpoint.split('?');
  const q = new URLSearchParams(query);
  const method = (init.method || 'GET').toUpperCase();

  if (/^\/api\/v1\/projects\/?$/.test(path) && method === 'GET') return projects;
  if (/^\/api\/v1\/organizations/.test(path)) return [];
  if (path.startsWith('/api/v1/agent-config')) return { code: 0, data: [{ id: 'agent-default', name: 'PuppyOne Agent', is_default: true }] };

  const content = path.match(/^\/api\/v1\/content\/[^/]+\/(ls|tree|stat|cat)$/);
  if (content) return contentResponse(content[1], q);

  const wbm = path.match(/^\/api\/v1\/projects\/[^/]+\/workbench(\/.*)?$/);
  if (wbm) return workbenchResponse(wbm[1], q, method, init);

  if (/\/host\/sessions(\/[^/]+)?$/.test(path)) {
    if (path.endsWith('/sessions')) return [];
    return run ? [run] : [];
  }
  if (/\/host\/turns$/.test(path) && method === 'POST') {
    const body = JSON.parse(String(init.body || '{}'));
    run = {
      id: 'run-1', project_id: PROJECT, agent_id: 'agent-default', session_id: 'session-1', request_id: body.request_id,
      prompt: body.prompt, state: 'succeeded', sequence: 3, stop_requested: false, publication: null,
      snapshot: { text: `Done. I made a small to-do app in \`todo-app/\` on Bondi and started it. Open Bondi's screen to try it.` },
      tools: [
        { name: 'bash', call_id: 't1', state: 'completed', input: { command: 'npm create vite@latest todo-app -- --template react' } },
        { name: 'bash', call_id: 't2', state: 'completed', input: { command: 'cd todo-app && npm install && npm run dev' } },
      ],
      created_at: NOW, updated_at: NOW,
    };
    tree[''].unshift(dir('todo-app', 6));
    return run;
  }
  if (/\/host\/runs\/[^/]+$/.test(path)) return run;
  throw notFound();
}

async function call(endpoint: string, init?: ApiRequestOptions) {
  try {
    const result = await route(endpoint, init);
    console.debug('[fake api]', init?.method || 'GET', endpoint);
    return result;
  } catch (error) {
    if ((error as { status?: number }).status === 404) console.info('[fake api] 404', init?.method || 'GET', endpoint);
    throw error;
  }
}

export const apiRequest = <T>(endpoint: string, options?: ApiRequestOptions): Promise<T> => call(endpoint, options);
export const apiRawRequest = <T>(endpoint: string, options?: ApiRequestOptions): Promise<T> => call(endpoint, options);
export async function apiStreamRequest(endpoint: string): Promise<Response> {
  console.info('[fake api] stream', endpoint);
  return new Response(new ReadableStream({ start(c) { c.close(); } }), { headers: { 'Content-Type': 'text/event-stream' } });
}
export async function getApiAccessToken() { return 'prototype'; }
export const getAccessToken = getApiAccessToken;
export const get = <T>(e: string, o?: ApiRequestOptions) => apiRequest<T>(e, o);
export const post = <T>(e: string, body?: unknown) => apiRequest<T>(e, { method: 'POST', body: JSON.stringify(body ?? {}) });
export const put = <T>(e: string, body?: unknown) => apiRequest<T>(e, { method: 'PUT', body: JSON.stringify(body ?? {}) });
export const del = <T>(e: string) => apiRequest<T>(e, { method: 'DELETE' });
export const patch = <T>(e: string, body?: unknown) => apiRequest<T>(e, { method: 'PATCH', body: JSON.stringify(body ?? {}) });
