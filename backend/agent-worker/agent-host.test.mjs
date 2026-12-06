import { EventEmitter } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  buildCliRunArgs,
  completeAgentAuth,
  discoverAgents,
  extractAuthChallenge,
  inspectAgent,
  installAgent,
  resolveAgentEnv,
  resolveSafeCwd,
  runAgentTurn,
  startAgentAuth,
  validateLoopbackCallbackUrl,
} from './agent-host.mjs';

test('resolveAgentEnv places user ~/.local/bin ahead of system /opt/puppyone/agents/bin and local caches', () => {
  const env = resolveAgentEnv({ PATH: '/usr/bin:/bin' }, '/home/alice');
  const parts = env.PATH.split(':');
  assert.equal(parts[0], '/home/alice/.local/bin');
  assert.equal(parts[1], '/opt/puppyone/agents/bin');
  assert.equal(env.HOME, '/home/alice');
  assert.equal(env.npm_config_cache, '/home/alice/.cache/npm');
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, '');
});

test('extractAuthChallenge parses PKCE loopback redirect_uri and falls back to code_paste', () => {
  const loopback = extractAuthChallenge(
    'Open this URL to sign in: https://claude.ai/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A43123%2Fcallback&state=xyz'
  );
  assert.equal(loopback.mode, 'loopback');
  assert.equal(loopback.callback_port, 43123);
  assert.ok(loopback.auth_url.startsWith('https://claude.ai/oauth/authorize'));

  const paste = extractAuthChallenge(
    'Visit https://chatgpt.com/codex/device-login and paste the code below:'
  );
  assert.equal(paste.mode, 'code_paste');
  assert.equal(paste.callback_port, null);
  assert.equal(paste.auth_url, 'https://chatgpt.com/codex/device-login');
});

test('validateLoopbackCallbackUrl strictly enforces loopback host and exact port', () => {
  assert.equal(
    validateLoopbackCallbackUrl('http://localhost:43123/callback?code=123&state=ok', 43123),
    'http://127.0.0.1:43123/callback?code=123&state=ok',
  );
  assert.throws(() => validateLoopbackCallbackUrl('http://127.0.0.1:9999/callback', 43123), /port mismatch/);
  assert.throws(() => validateLoopbackCallbackUrl('http://169.254.169.254:43123/latest', 43123), /loopback/);
  assert.throws(() => validateLoopbackCallbackUrl('https://127.0.0.1:43123/callback', 43123), /http/);
});

test('discoverAgents & inspectAgent report installed binaries, local override priority, and auth state without leaking tokens', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-host-'));
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    await mkdir(path.join(tmp, '.claude'), { recursive: true });

    const fakeClaude = path.join(localBin, 'claude');
    await writeFile(fakeClaude, '#!/bin/sh\necho "2.1.0 (Claude Code)"\n');
    await chmod(fakeClaude, 0o755);

    const fakeCodex = path.join(localBin, 'codex');
    await writeFile(fakeCodex, '#!/bin/sh\necho "codex-cli 0.99.0"\n');
    await chmod(fakeCodex, 0o755);

    await writeFile(path.join(tmp, '.claude', '.credentials.json'), JSON.stringify({ accessToken: 'fixture-local-oauth-placeholder' }));

    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const { agents } = await discoverAgents({ env });
    const claude = agents.find((a) => a.id === 'claude');
    const codex = agents.find((a) => a.id === 'codex');

    assert.equal(claude.installed, true);
    assert.equal(claude.binary_path, fakeClaude);
    assert.equal(claude.version, '2.1.0 (Claude Code)');
    assert.equal(claude.auth_state, 'logged_in');
    assert.ok(!JSON.stringify(claude).includes('fixture-local-oauth-placeholder'));

    assert.equal(codex.installed, true);
    assert.equal(codex.auth_state, 'needs_auth');

    // Logged-in CLI is queried live (never returning hardcoded stale models).
    // Rewrite fake claude to answer `control_request: initialize` with live models.
    await writeFile(
      fakeClaude,
      `#!${process.execPath}
const readline = require('node:readline');
if (process.argv[2] === '--version') {
  console.log('2.1.0 (Claude Code)');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request' && msg.request?.subtype === 'initialize') {
    process.stdout.write(JSON.stringify({
      type: 'control_response',
      response: {
        subtype: 'success',
        request_id: msg.request_id,
        response: {
          models: [{ value: 'claude-sonnet-4-6', displayName: 'Claude Sonnet 4.6', supportedEffortLevels: ['low', 'medium', 'high'] }],
        },
      },
    }) + '\\n');
  }
});
`,
    );
    await chmod(fakeClaude, 0o755);

    const inspected = await inspectAgent('claude', { env });
    assert.deepEqual(
      inspected.models.map((m) => m.id),
      ['claude-sonnet-4-6'],
    );
    assert.deepEqual(inspected.models[0].reasoning, ['low', 'medium', 'high']);

    // Logged-out codex must NEVER return hardcoded expired models (e.g. o4-mini).
    const inspectedCodex = await inspectAgent('codex', { env });
    assert.deepEqual(inspectedCodex.models, []);

    // Logged-in codex queries live `codex app-server` `model/list` and filters hidden models.
    await mkdir(path.join(tmp, '.codex'), { recursive: true });
    await writeFile(path.join(tmp, '.codex', 'auth.json'), JSON.stringify({ ok: true }));
    await writeFile(
      fakeCodex,
      `#!${process.execPath}
const readline = require('node:readline');
if (process.argv[2] === '--version') {
  console.log('codex-cli 0.100.0');
  process.exit(0);
}
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const rpc = JSON.parse(line);
  if (rpc.method === 'initialize') {
    process.stdout.write(JSON.stringify({ id: rpc.id, result: {} }) + '\\n');
  } else if (rpc.method === 'model/list') {
    process.stdout.write(JSON.stringify({
      id: rpc.id,
      result: {
        data: [
          {
            id: 'gpt-5.4',
            model: 'gpt-5.4',
            displayName: 'GPT-5.4',
            isDefault: true,
            supportedReasoningEfforts: [{ reasoningEffort: 'low' }, { reasoningEffort: 'high' }],
            defaultReasoningEffort: 'high',
          },
          { id: 'hidden-old', model: 'hidden-old', hidden: true },
        ],
      },
    }) + '\\n');
  }
});
`,
    );
    await chmod(fakeCodex, 0o755);
    const inspectedLoggedInCodex = await inspectAgent('codex', { env });
    assert.deepEqual(
      inspectedLoggedInCodex.models.map((m) => m.id),
      ['gpt-5.4'],
    );
    assert.equal(inspectedLoggedInCodex.models[0].default_reasoning, 'high');
    assert.equal(inspectedLoggedInCodex.models[0].is_default, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('startAgentAuth + completeAgentAuth relays loopback OAuth callback locally and persists login', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-oauth-'));
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });

    // A fake claude CLI that starts a real loopback HTTP server, prints the OAuth URL,
    // waits for the callback, writes .claude/.credentials.json, and exits 0.
    const fakeScript = path.join(localBin, 'claude');
    await writeFile(
      fakeScript,
      `#!${process.execPath}
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/callback' && url.searchParams.get('code') === 'pkce_code_42') {
    const credDir = path.join(process.env.HOME, '.claude');
    fs.mkdirSync(credDir, { recursive: true });
    fs.writeFileSync(path.join(credDir, '.credentials.json'), JSON.stringify({ ok: true }));
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    server.close(() => process.exit(0));
    return;
  }
  res.writeHead(400);
  res.end('bad');
});

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  const redirect = encodeURIComponent(\`http://127.0.0.1:\${port}/callback\`);
  console.log(\`Visit https://claude.ai/oauth/authorize?redirect_uri=\${redirect}&state=st1\`);
});
`,
    );
    await chmod(fakeScript, 0o755);

    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const started = await startAgentAuth('claude', { env, timeoutMs: 5000 });
    assert.equal(started.mode, 'loopback');
    assert.ok(started.callback_port > 0);
    assert.ok(started.auth_url.startsWith('https://claude.ai/oauth/authorize'));

    const completed = await completeAgentAuth({
      session_id: started.session_id,
      callback_url: `http://127.0.0.1:${started.callback_port}/callback?code=pkce_code_42&state=st1`,
    });
    assert.equal(completed.status, 'logged_in');
    assert.equal(completed.auth_state, 'logged_in');
    assert.equal(completed.exit_code, 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('resolveSafeCwd blocks directory traversal outside /workspace/repo and runAgentTurn executes CLI', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-run-'));
  try {
    const repoDir = path.join(tmp, 'repo');
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(repoDir, { recursive: true });
    await mkdir(localBin, { recursive: true });

    assert.equal(resolveSafeCwd(null, repoDir), repoDir);
    assert.equal(resolveSafeCwd('sub', repoDir), path.join(repoDir, 'sub'));
    assert.throws(() => resolveSafeCwd('../../etc', repoDir), /escapes/);

    const claudeArgs = buildCliRunArgs('claude', {
      prompt: 'hi',
      model: 'claude-sonnet-4-6',
      reasoningEffort: 'high',
    });
    assert.deepEqual(claudeArgs, [
      '-p', 'hi', '--output-format', 'stream-json', '--verbose',
      '--model', 'claude-sonnet-4-6', '--effort', 'high',
    ]);

    const fakeClaude = path.join(localBin, 'claude');
    await writeFile(
      fakeClaude,
      `#!${process.execPath}
console.log(JSON.stringify({ type: 'result', result: 'Hello from personal VM' }));
`,
    );
    await chmod(fakeClaude, 0o755);

    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const result = await runAgentTurn(
      { run_id: 'run-1', agent_id: 'claude', prompt: 'say hi', repoRoot: repoDir },
      { env },
    );
    assert.equal(result.status, 'succeeded');
    assert.equal(result.text, 'Hello from personal VM');
    assert.equal(result.events.length, 1);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('installAgent installs only the requested CLI into ~/.local, clears npm cache, and prunes duplicate opencode baseline', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-install-'));
  try {
    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const npmCalls = [];
    const fakeExec = async (cmd, args) => {
      if (cmd === 'npm') {
        npmCalls.push(args);
        const prefix = args[args.indexOf('--prefix') + 1];
        const binPath = path.join(prefix, 'bin', 'opencode');
        await mkdir(path.dirname(binPath), { recursive: true });
        await writeFile(binPath, '#!/bin/sh\necho "opencode 1.19.6"\n');
        await chmod(binPath, 0o755);
        const mods = path.join(prefix, 'lib', 'node_modules', 'opencode-ai', 'node_modules');
        await mkdir(path.join(mods, 'opencode-linux-x64'), { recursive: true });
        await mkdir(path.join(mods, 'opencode-linux-x64-baseline'), { recursive: true });
        await mkdir(env.npm_config_cache, { recursive: true });
        await writeFile(path.join(env.npm_config_cache, 'tarball.tgz'), 'cached');
        return { stdout: 'added 3 packages', stderr: '' };
      }
      return { stdout: 'opencode 1.19.6\n', stderr: '' };
    };

    const result = await installAgent('opencode', { env, execImpl: fakeExec });
    assert.equal(npmCalls.length, 1);
    assert.deepEqual(npmCalls[0], [
      'install', '--global', '--no-audit', '--no-fund',
      '--prefix', path.join(tmp, '.local'), 'opencode-ai',
    ]);
    assert.equal(result.id, 'opencode');
    assert.equal(result.installed, true);

    const mods = path.join(tmp, '.local', 'lib', 'node_modules', 'opencode-ai', 'node_modules');
    await assert.doesNotReject(() => stat(path.join(mods, 'opencode-linux-x64')));
    await assert.rejects(() => stat(path.join(mods, 'opencode-linux-x64-baseline')));
    await assert.rejects(() => stat(env.npm_config_cache));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});


test('resolveAgentEnv never uses /root as HOME for UID 1000 CLI processes', () => {
  const env = resolveAgentEnv({ HOME: '/root', PATH: '/usr/bin:/bin' });
  assert.equal(env.HOME, '/home/node');
  assert.equal(env.npm_config_cache, '/home/node/.cache/npm');
  assert.equal(env.PATH.split(':')[0], '/home/node/.local/bin');
});

test('startAgentAuth persists detached loopback session so completeAgentAuth succeeds from a fresh process', async () => {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const execFileAsync = promisify(execFile);
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-oauth-persist-'));
  const sessionDir = path.join(tmp, 'sessions');
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    const fakeCodex = path.join(localBin, 'codex');
    await writeFile(
      fakeCodex,
      `#!/usr/bin/env node
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const server = http.createServer((req, res) => {
  const credDir = path.join(process.env.HOME, '.codex');
  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'auth.json'), JSON.stringify({ access_token: 'tok-persisted' }));
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('ok');
  server.close(() => process.exit(0));
});
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  console.log('Open https://auth.openai.com/oauth/authorize?redirect_uri=' + encodeURIComponent('http://localhost:' + port + '/auth/callback') + '&state=xyz');
});
`,
    );
    await chmod(fakeCodex, 0o755);

    const env = resolveAgentEnv({ PATH: process.env.PATH }, tmp);
    const started = await startAgentAuth('codex', { env, sessionDir, timeoutMs: 5000 });
    assert.equal(started.mode, 'loopback');
    assert.ok(started.callback_port > 0);

    const sessionFile = path.join(sessionDir, `${started.session_id}.json`);
    await assert.doesNotReject(() => stat(sessionFile));

    // Complete auth from a brand-new Node process with an empty in-memory Map,
    // matching how two separate SSH workbench-lifecycle.mjs calls work in production.
    const hostModule = new URL('./agent-host.mjs', import.meta.url).href;
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { completeAgentAuth } from ${JSON.stringify(hostModule)};
         const res = await completeAgentAuth(
           { session_id: ${JSON.stringify(started.session_id)}, callback_url: ${JSON.stringify(`http://localhost:${started.callback_port}/auth/callback?code=abc&state=xyz`)} },
           { sessionDir: ${JSON.stringify(sessionDir)}, exitTimeoutMs: 5000 },
         );
         console.log(JSON.stringify(res));`,
      ],
      { env },
    );
    const completed = JSON.parse(stdout.trim());
    assert.equal(completed.status, 'logged_in');
    assert.equal(completed.auth_state, 'logged_in');
    await assert.rejects(() => stat(sessionFile));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('startAgentAuth supersedes an existing pending auth session for the same agent (avoids EADDRINUSE)', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-oauth-supersede-'));
  const sessionDir = path.join(tmp, 'sessions');
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    // Grab an available port first, then release it so both fake codex runs bind that exact port.
    const probe = http.createServer();
    await new Promise((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const fixedPort = probe.address().port;
    await new Promise((resolve) => probe.close(resolve));

    const fakeCodex = path.join(localBin, 'codex');
    await writeFile(
      fakeCodex,
      `#!/usr/bin/env node
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const server = http.createServer((req, res) => {
  const credDir = path.join(process.env.HOME, '.codex');
  fs.mkdirSync(credDir, { recursive: true });
  fs.writeFileSync(path.join(credDir, 'auth.json'), JSON.stringify({ access_token: 'tok-retry' }));
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('ok');
  server.close(() => process.exit(0));
});
server.listen(${fixedPort}, '127.0.0.1', () => {
  console.log('Open https://auth.openai.com/oauth/authorize?redirect_uri=' + encodeURIComponent('http://localhost:${fixedPort}/auth/callback') + '&state=retry');
});
`,
    );
    await chmod(fakeCodex, 0o755);

    const env = resolveAgentEnv({ PATH: process.env.PATH }, tmp);
    const first = await startAgentAuth('codex', { env, sessionDir, timeoutMs: 5000 });
    assert.equal(first.callback_port, fixedPort);

    // Retry while first detached session is still bound to fixedPort: must supersede cleanly.
    const second = await startAgentAuth('codex', { env, sessionDir, timeoutMs: 5000 });
    assert.equal(second.callback_port, fixedPort);
    assert.notEqual(second.session_id, first.session_id);

    const completed = await completeAgentAuth(
      {
        session_id: second.session_id,
        callback_url: `http://localhost:${fixedPort}/auth/callback?code=ok&state=retry`,
      },
      { sessionDir, exitTimeoutMs: 5000 },
    );
    assert.equal(completed.status, 'logged_in');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('runAgentTurn extracts codex exec --json item.completed agent_message text cleanly', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-codex-json-'));
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    const repoDir = path.join(tmp, 'repo');
    await mkdir(localBin, { recursive: true });
    await mkdir(repoDir, { recursive: true });
    const fakeCodex = path.join(localBin, 'codex');
    await writeFile(
      fakeCodex,
      `#!/usr/bin/env node
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }));
console.log(JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'Codex answer cleanly parsed' } }));
`,
    );
    await chmod(fakeCodex, 0o755);

    const env = resolveAgentEnv({ PATH: process.env.PATH }, tmp);
    const res = await runAgentTurn(
      { agent_id: 'codex', prompt: 'hi', repoRoot: repoDir },
      { env },
    );
    assert.equal(res.status, 'succeeded');
    assert.equal(res.text, 'Codex answer cleanly parsed');
    assert.equal(res.events.length, 2);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});


test('completeAgentAuth includes response body snippet on HTTP >= 400 and wraps fetch errors', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'agent-host-err-'));
  const binDir = path.join(tmp, 'bin');
  await mkdir(binDir, { recursive: true });
  const fakeCodex = path.join(binDir, 'codex');
  await writeFile(fakeCodex, '#!/bin/sh\necho "codex 1.0.0"\n', { mode: 0o755 });
  const env = { HOME: tmp, PATH: `${binDir}:${process.env.PATH}` };

  const makeChild = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = new EventEmitter();
    child.exitCode = null;
    child.kill = () => { child.exitCode = 1; child.emit('exit', 1); };
    return child;
  };

  // Case 1: CLI loopback server returns 400 with "State mismatch" body.
  const started1 = await startAgentAuth('codex', {
    env,
    spawnImpl: () => {
      const child = makeChild();
      setTimeout(() => {
        child.stdout.emit('data', 'https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=s1\n');
      }, 10);
      return child;
    },
  });
  await assert.rejects(
    completeAgentAuth(
      { session_id: started1.session_id, callback_url: 'http://127.0.0.1:1455/auth/callback?code=a&state=wrong' },
      { fetchImpl: async () => ({ status: 400, text: async () => 'State mismatch' }) },
    ),
    /HTTP 400: State mismatch/,
  );

  // Case 2: Loopback fetch throws ECONNREFUSED.
  const started2 = await startAgentAuth('codex', {
    env,
    spawnImpl: () => {
      const child = makeChild();
      setTimeout(() => {
        child.stdout.emit('data', 'https://auth.openai.com/oauth/authorize?redirect_uri=http%3A%2F%2F127.0.0.1%3A1455%2Fauth%2Fcallback&state=s2\n');
      }, 10);
      return child;
    },
  });
  await assert.rejects(
    completeAgentAuth(
      { session_id: started2.session_id, callback_url: 'http://127.0.0.1:1455/auth/callback?code=a&state=s2' },
      { fetchImpl: async () => { throw new Error('connect ECONNREFUSED 127.0.0.1:1455'); } },
    ),
    /Local CLI OAuth callback request failed: connect ECONNREFUSED/,
  );
});
