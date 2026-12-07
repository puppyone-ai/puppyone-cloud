import { EventEmitter } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_CATALOG,
  AUTH_PROBE_TIMEOUT_MS,
  AUTH_STATES,
  agentReceiptPath,
  buildCliRunArgs,
  completeAgentAuth,
  computeSha512Integrity,
  discoverAgents,
  extractAuthChallenge,
  inspectAgent,
  inspectAuthDetails,
  installAgent,
  loadAgentCatalog,
  logoutAgent,
  pollAgentAuth,
  readInstalledReceipt,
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
    await writeFile(
      fakeClaude,
      `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  echo '{"loggedIn":true,"email":"alice@example.com","subscriptionType":"pro","authMethod":"claudeai"}'
  exit 0
fi
echo "2.1.0 (Claude Code)"
`,
    );
    await chmod(fakeClaude, 0o755);

    const fakeCodex = path.join(localBin, 'codex');
    await writeFile(
      fakeCodex,
      `#!/bin/sh
if [ "$1" = "login" ] && [ "$2" = "status" ]; then
  echo "Not logged in"
  exit 1
fi
echo "codex-cli 0.99.0"
`,
    );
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
if (process.argv[2] === 'auth' && process.argv[3] === 'status') {
  console.log(JSON.stringify({ loggedIn: true, email: 'alice@example.com', subscriptionType: 'pro' }));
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
if (process.argv[2] === 'login' && process.argv[3] === 'status') {
  console.log('Logged in using ChatGPT');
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

if (process.argv[2] === 'auth' && process.argv[3] === 'status') {
  const credPath = path.join(process.env.HOME, '.claude', '.credentials.json');
  const loggedIn = fs.existsSync(credPath);
  console.log(JSON.stringify({ loggedIn }));
  process.exit(loggedIn ? 0 : 1);
}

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

test('installAgent installs only the requested pinned CLI into ~/.local after sha512 verification, writes receipt, clears npm cache, and prunes duplicate opencode baseline', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-install-'));
  try {
    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const fakeTarball = Buffer.from('fake-opencode-tarball-bytes-v1.19.6');
    const customCatalog = {
      ...AGENT_CATALOG,
      opencode: {
        ...AGENT_CATALOG.opencode,
        integrity: computeSha512Integrity(fakeTarball),
      },
    };
    const npmCalls = [];
    const fakeExec = async (cmd, args) => {
      if (cmd === 'npm') {
        npmCalls.push(args);
        if (args[0] === 'pack') {
          const stageDir = args[args.indexOf('--pack-destination') + 1];
          const tgzName = `opencode-ai-${customCatalog.opencode.version}.tgz`;
          await writeFile(path.join(stageDir, tgzName), fakeTarball);
          return { stdout: `${tgzName}\n`, stderr: '' };
        }
        const prefix = args[args.indexOf('--prefix') + 1];
        const binPath = path.join(prefix, 'bin', 'opencode');
        await mkdir(path.dirname(binPath), { recursive: true });
        await writeFile(binPath, '#!/bin/sh\nif [ "$1" = "auth" ] && [ "$2" = "list" ]; then echo "0 credentials"; exit 0; fi\necho "opencode 1.19.6"\n');
        await chmod(binPath, 0o755);
        const mods = path.join(prefix, 'lib', 'node_modules', 'opencode-ai', 'node_modules');
        await mkdir(path.join(mods, 'opencode-linux-x64'), { recursive: true });
        await mkdir(path.join(mods, 'opencode-linux-x64-baseline'), { recursive: true });
        await mkdir(env.npm_config_cache, { recursive: true });
        await writeFile(path.join(env.npm_config_cache, 'tarball.tgz'), 'cached');
        return { stdout: 'added 3 packages', stderr: '' };
      }
      if (args[0] === 'auth' && args[1] === 'list') {
        return { stdout: '0 credentials\n', stderr: '' };
      }
      return { stdout: `opencode ${customCatalog.opencode.version}\n`, stderr: '' };
    };

    const result = await installAgent('opencode', {
      env,
      execImpl: fakeExec,
      catalog: customCatalog,
    });
    assert.equal(npmCalls.length, 2);
    assert.equal(npmCalls[0][0], 'pack');
    assert.equal(npmCalls[0][1], `opencode-ai@${customCatalog.opencode.version}`);
    assert.equal(npmCalls[1][0], 'install');
    assert.equal(npmCalls[1][1], '--global');
    assert.equal(npmCalls[1][argsIndex(npmCalls[1], '--prefix') + 1], path.join(tmp, '.local'));
    assert.ok(npmCalls[1].at(-1).endsWith('.tgz'));

    assert.equal(result.id, 'opencode');
    assert.equal(result.installed, true);
    assert.equal(result.installed_version, customCatalog.opencode.version);
    assert.equal(result.wanted_version, customCatalog.opencode.version);
    assert.equal(result.needs_update, false);

    const receipt = await readInstalledReceipt(tmp, 'opencode');
    assert.equal(receipt.version, customCatalog.opencode.version);
    assert.equal(receipt.package, 'opencode-ai');

    const mods = path.join(tmp, '.local', 'lib', 'node_modules', 'opencode-ai', 'node_modules');
    await assert.doesNotReject(() => stat(path.join(mods, 'opencode-linux-x64')));
    await assert.rejects(() => stat(path.join(mods, 'opencode-linux-x64-baseline')));
    await assert.rejects(() => stat(env.npm_config_cache));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

function argsIndex(args, flag) {
  return args.indexOf(flag);
}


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
if (process.argv[2] === 'login' && process.argv[3] === 'status') {
  const authPath = path.join(process.env.HOME, '.codex', 'auth.json');
  if (fs.existsSync(authPath)) {
    console.log('Logged in using ChatGPT');
    process.exit(0);
  }
  console.log('Not logged in');
  process.exit(1);
}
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
if (process.argv[2] === 'login' && process.argv[3] === 'status') {
  const authPath = path.join(process.env.HOME, '.codex', 'auth.json');
  if (fs.existsSync(authPath)) {
    console.log('Logged in using ChatGPT');
    process.exit(0);
  }
  console.log('Not logged in');
  process.exit(1);
}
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
  await rm(tmp, { recursive: true, force: true });
});

test('extractAuthChallenge parses ANSI-colored codex device-code authorization challenge', () => {
  const output = [
    '\u001b[1mWelcome to Codex [v0.174.0]\u001b[0m',
    'Follow these steps to sign in with ChatGPT using device code authorization:',
    '1. Open this link in your browser and sign in to your account',
    '   \u001b[36mhttps://auth.openai.com/codex/device\u001b[0m',
    '2. Enter this one-time code (expires in 15 minutes)',
    '   \u001b[1;32mN0MH-PGNC8\u001b[0m',
  ].join('\n');
  const parsed = extractAuthChallenge(output);
  assert.equal(parsed.mode, 'device_code');
  assert.equal(parsed.auth_url, 'https://auth.openai.com/codex/device');
  assert.equal(parsed.user_code, 'N0MH-PGNC8');
  assert.equal(parsed.callback_port, null);
});

test('device-code OAuth polls pending -> logged_in with non-secret account summary and logout wipes credentials', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-device-'));
  const sessionDir = path.join(tmp, 'sessions');
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    const triggerFile = path.join(tmp, 'approve-now');

    // Build an unsigned test JWT payload containing OIDC profile claims ONLY.
    const jwtHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const jwtBody = Buffer.from(
      JSON.stringify({
        email: 'alice@puppyone.dev',
        'https://api.openai.com/auth': { chatgpt_plan_type: 'plus' },
      }),
    ).toString('base64url');
    const fakeIdToken = `${jwtHeader}.${jwtBody}.sig`;
    const secretAccess = 'secret-cloud-oauth-access-token-xyz';
    const secretRefresh = 'secret-cloud-oauth-refresh-token-xyz';

    const fakeCodex = path.join(localBin, 'codex');
    await writeFile(
      fakeCodex,
      `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const authPath = path.join(process.env.HOME, '.codex', 'auth.json');
if (args[0] === '--version') {
  console.log('codex-cli 0.174.0');
  process.exit(0);
}
if (args[0] === 'login' && args[1] === 'status') {
  if (fs.existsSync(authPath)) {
    const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    if (parsed.expired) {
      console.log('Not logged in');
      process.exit(1);
    }
    console.log('Logged in using ChatGPT');
    process.exit(0);
  }
  console.log('Not logged in');
  process.exit(1);
}
if (args[0] === 'logout') {
  fs.rmSync(authPath, { force: true });
  process.exit(0);
}
if (args[0] === 'login' && args[1] === '--device-auth') {
  console.log('Follow these steps to sign in with ChatGPT using device code authorization:');
  console.log('1. Open this link in your browser');
  console.log('   https://auth.openai.com/codex/device');
  console.log('2. Enter this one-time code');
  console.log('   QWER-98765');
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(triggerFile)})) {
      clearInterval(timer);
      fs.mkdirSync(path.dirname(authPath), { recursive: true });
      fs.writeFileSync(authPath, JSON.stringify({
        auth_mode: 'chatgpt',
        tokens: {
          id_token: ${JSON.stringify(fakeIdToken)},
          access_token: ${JSON.stringify(secretAccess)},
          refresh_token: ${JSON.stringify(secretRefresh)},
        },
      }));
      process.exit(0);
    }
  }, 40);
  return;
}
process.exit(1);
`,
    );
    await chmod(fakeCodex, 0o755);

    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const started = await startAgentAuth('codex', {
      method: 'device_code',
      env,
      sessionDir,
      timeoutMs: 5000,
    });
    assert.equal(started.mode, 'device_code');
    assert.equal(started.auth_url, 'https://auth.openai.com/codex/device');
    assert.equal(started.user_code, 'QWER-98765');
    assert.equal(started.callback_port, null);

    // 1. Before user approves in browser: poll returns pending.
    const pending = await pollAgentAuth({ session_id: started.session_id }, { env, sessionDir });
    assert.equal(pending.status, 'pending');
    assert.equal(pending.user_code, 'QWER-98765');

    // 2. Simulate user completing ChatGPT device-code approval.
    await writeFile(triggerFile, 'approved');
    let finalPoll = null;
    for (let i = 0; i < 40; i++) {
      finalPoll = await pollAgentAuth({ session_id: started.session_id }, { env, sessionDir });
      if (finalPoll.status !== 'pending') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    assert.equal(finalPoll.status, 'logged_in');
    assert.equal(finalPoll.auth_state, 'logged_in');
    assert.equal(finalPoll.account.email, 'alice@puppyone.dev');
    assert.equal(finalPoll.account.plan, 'plus');
    assert.equal(finalPoll.account.label, 'alice@puppyone.dev (Plus)');

    // Security invariant: raw tokens NEVER leave the VM over control responses.
    const serialized = JSON.stringify(finalPoll);
    assert.ok(!serialized.includes(secretAccess));
    assert.ok(!serialized.includes(secretRefresh));
    assert.ok(!serialized.includes(fakeIdToken));

    // 3. discoverAgents surfaces account metadata + supported auth methods without leaking secrets.
    const discovered = await discoverAgents({ env });
    const codex = discovered.agents.find((a) => a.id === 'codex');
    assert.equal(codex.auth_state, 'logged_in');
    assert.equal(codex.account.email, 'alice@puppyone.dev');
    assert.deepEqual(codex.auth_methods, ['device_code', 'loopback']);
    assert.ok(!JSON.stringify(discovered).includes(secretAccess));

    // 4. Expired / revoked session detected via `codex login status`.
    await writeFile(path.join(tmp, '.codex', 'auth.json'), JSON.stringify({ expired: true }));
    const expiredDiscovered = await discoverAgents({ env });
    assert.equal(expiredDiscovered.agents.find((a) => a.id === 'codex').auth_state, 'expired');

    // 5. Logout runs `codex logout`, wipes auth.json, and returns needs_auth.
    const loggedOut = await logoutAgent('codex', { env, sessionDir });
    assert.equal(loggedOut.status, 'logged_out');
    assert.equal(loggedOut.auth_state, 'needs_auth');
    const afterLogout = await discoverAgents({ env });
    assert.equal(afterLogout.agents.find((a) => a.id === 'codex').auth_state, 'needs_auth');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('pollAgentAuth reports sanitized error when device-code login exits with failure', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-device-fail-'));
  const sessionDir = path.join(tmp, 'sessions');
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    const fakeCodex = path.join(localBin, 'codex');
    await writeFile(
      fakeCodex,
      `#!${process.execPath}
console.log('Open https://auth.openai.com/codex/device');
console.log('ABCD-12345');
setTimeout(() => {
  console.error('Device code authorization is disabled in ChatGPT security settings (Bearer tok_should_be_redacted)');
  process.exit(1);
}, 150);
`,
    );
    await chmod(fakeCodex, 0o755);

    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const started = await startAgentAuth('codex', {
      method: 'device_code',
      env,
      sessionDir,
      timeoutMs: 5000,
    });
    let outcome = null;
    for (let i = 0; i < 30; i++) {
      outcome = await pollAgentAuth({ session_id: started.session_id }, { env, sessionDir });
      if (outcome.status !== 'pending') break;
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.equal(outcome.status, 'failed');
    assert.match(outcome.error, /Device code authorization is disabled/);
    assert.ok(!outcome.error.includes('tok_should_be_redacted'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('auth catalog omits all config files from credentialPaths and uses 10s probe timeout', () => {
  assert.equal(AUTH_PROBE_TIMEOUT_MS, 10_000);
  assert.deepEqual(AUTH_STATES, ['not_installed', 'needs_auth', 'logged_in', 'expired', 'unknown']);
  assert.ok(!AGENT_CATALOG.claude.credentialPaths.includes('.claude.json'));
  assert.ok(!AGENT_CATALOG.opencode.credentialPaths.includes('.config/opencode/opencode.json'));
  assert.ok(!AGENT_CATALOG.pi.credentialPaths.includes('.pi/settings.json'));
});

test('T1: claude status probe timeout with ~/.claude.json present returns unknown, not logged_in', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-t1-claude-timeout-'));
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    await writeFile(path.join(tmp, '.claude.json'), JSON.stringify({ hasCompletedOnboarding: true }));

    const slowClaude = path.join(localBin, 'claude');
    await writeFile(
      slowClaude,
      `#!${process.execPath}
if (process.argv[2] === '--version') { console.log('2.1.337 (Claude Code)'); process.exit(0); }
setTimeout(() => {}, 30000);
`,
    );
    await chmod(slowClaude, 0o755);

    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const details = await inspectAuthDetails(AGENT_CATALOG.claude, tmp, true, {
      binaryPath: slowClaude,
      env,
      probeTimeoutMs: 120,
    });
    assert.equal(details.authState, 'unknown');
    assert.equal(details.account, null);

    const { agents } = await discoverAgents({ env, probeTimeoutMs: 120 });
    assert.equal(agents.find((a) => a.id === 'claude').auth_state, 'unknown');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T2: claude auth status loggedIn=false with credential file present returns expired (and needs_auth when absent)', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-t2-claude-expired-'));
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    const fakeClaude = path.join(localBin, 'claude');
    await writeFile(
      fakeClaude,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.337 (Claude Code)"; exit 0; fi
echo '{"loggedIn":false,"authMethod":"none"}'
exit 1
`,
    );
    await chmod(fakeClaude, 0o755);
    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);

    // Only ~/.claude.json (config file) -> needs_auth, NOT expired and NOT logged_in.
    await writeFile(path.join(tmp, '.claude.json'), JSON.stringify({ theme: 'dark' }));
    const configOnly = await inspectAuthDetails(AGENT_CATALOG.claude, tmp, true, {
      binaryPath: fakeClaude,
      env,
    });
    assert.equal(configOnly.authState, 'needs_auth');

    // Actual credential file present -> expired.
    await mkdir(path.join(tmp, '.claude'), { recursive: true });
    await writeFile(
      path.join(tmp, '.claude', '.credentials.json'),
      JSON.stringify({ claudeAiOauth: { accessToken: 'sk-ant-oat01-fake-secret-t2' } }),
    );
    const expired = await inspectAuthDetails(AGENT_CATALOG.claude, tmp, true, {
      binaryPath: fakeClaude,
      env,
    });
    assert.equal(expired.authState, 'expired');
    assert.equal(expired.account, null);
    assert.ok(!JSON.stringify(expired).includes('sk-ant-oat01-fake-secret-t2'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T3: claude auth status loggedIn=true returns logged_in with non-secret account summary', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-t3-claude-ok-'));
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    const fakeClaude = path.join(localBin, 'claude');
    await writeFile(
      fakeClaude,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.337 (Claude Code)"; exit 0; fi
echo '{"loggedIn":true,"email":"dev@puppyone.ai","subscriptionType":"max","authMethod":"claudeai"}'
exit 0
`,
    );
    await chmod(fakeClaude, 0o755);
    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const details = await inspectAuthDetails(AGENT_CATALOG.claude, tmp, true, {
      binaryPath: fakeClaude,
      env,
    });
    assert.equal(details.authState, 'logged_in');
    assert.equal(details.account.email, 'dev@puppyone.ai');
    assert.equal(details.account.plan, 'max');
    assert.equal(details.account.auth_method, 'claudeai');
    assert.equal(details.account.label, 'dev@puppyone.ai (Max)');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T4: codex login status "Not logged in" returns expired when auth.json exists, needs_auth when absent, and unknown on probe timeout', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-t4-codex-status-'));
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    const fakeCodex = path.join(localBin, 'codex');
    await writeFile(
      fakeCodex,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
echo "Not logged in"
exit 1
`,
    );
    await chmod(fakeCodex, 0o755);
    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);

    // Without auth.json -> needs_auth
    const noFile = await inspectAuthDetails(AGENT_CATALOG.codex, tmp, true, {
      binaryPath: fakeCodex,
      env,
    });
    assert.equal(noFile.authState, 'needs_auth');

    // With auth.json -> expired (T4)
    await mkdir(path.join(tmp, '.codex'), { recursive: true });
    await writeFile(
      path.join(tmp, '.codex', 'auth.json'),
      JSON.stringify({ tokens: { access_token: 'codex-secret-token-t4' } }),
    );
    const expired = await inspectAuthDetails(AGENT_CATALOG.codex, tmp, true, {
      binaryPath: fakeCodex,
      env,
    });
    assert.equal(expired.authState, 'expired');
    assert.ok(!JSON.stringify(expired).includes('codex-secret-token-t4'));

    // Timeout even when auth.json exists -> unknown, NOT logged_in
    const timeoutRes = await inspectAuthDetails(AGENT_CATALOG.codex, tmp, true, {
      binaryPath: fakeCodex,
      env,
      execImpl: async () => {
        const err = new Error('Command timed out');
        err.killed = true;
        err.code = 'ETIMEDOUT';
        throw err;
      },
    });
    assert.equal(timeoutRes.authState, 'unknown');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T5: opencode.json and pi settings.json config files never produce logged_in', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-t5-config-only-'));
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    await mkdir(path.join(tmp, '.config', 'opencode'), { recursive: true });
    await writeFile(
      path.join(tmp, '.config', 'opencode', 'opencode.json'),
      JSON.stringify({ model: 'openai/gpt-5' }),
    );
    await mkdir(path.join(tmp, '.pi'), { recursive: true });
    await writeFile(
      path.join(tmp, '.pi', 'settings.json'),
      JSON.stringify({ theme: 'dark' }),
    );

    const fakeOpenCode = path.join(localBin, 'opencode');
    await writeFile(
      fakeOpenCode,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "1.19.6"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "list" ]; then
  echo "┌  Credentials ~/.local/share/opencode/auth.json"
  echo "└  0 credentials"
  exit 0
fi
exit 1
`,
    );
    await chmod(fakeOpenCode, 0o755);

    const fakePi = path.join(localBin, 'pi');
    await writeFile(
      fakePi,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "0.73.1"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "check" ]; then
  echo '{"status":"not_ready","provider":"anthropic","reason":"credentials_not_configured"}'
  exit 1
fi
exit 1
`,
    );
    await chmod(fakePi, 0o755);

    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const { agents } = await discoverAgents({ env });
    const oc = agents.find((a) => a.id === 'opencode');
    const pi = agents.find((a) => a.id === 'pi');
    assert.notEqual(oc.auth_state, 'logged_in');
    assert.equal(oc.auth_state, 'needs_auth');
    assert.notEqual(pi.auth_state, 'logged_in');
    assert.equal(pi.auth_state, 'needs_auth');

    // When opencode/pi status commands confirm ready/credentials -> logged_in
    await writeFile(
      fakeOpenCode,
      `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "list" ]; then
  echo "●  Anthropic api"
  echo "└  1 credentials"
  exit 0
fi
echo "1.19.6"
`,
    );
    await chmod(fakeOpenCode, 0o755);
    await mkdir(path.join(tmp, '.pi', 'agent'), { recursive: true });
    await writeFile(
      path.join(tmp, '.pi', 'agent', 'auth.json'),
      JSON.stringify({ anthropic: { type: 'api_key', key: 'pi-secret-token-t5' } }),
    );
    await writeFile(
      fakePi,
      `#!/bin/sh
if [ "$1" = "auth" ] && [ "$2" = "check" ]; then
  echo '{"status":"ready","provider":"anthropic","authType":"api_key"}'
  exit 0
fi
echo "0.73.1"
`,
    );
    await chmod(fakePi, 0o755);

    const ready = await discoverAgents({ env });
    assert.equal(ready.agents.find((a) => a.id === 'opencode').auth_state, 'logged_in');
    assert.equal(ready.agents.find((a) => a.id === 'pi').auth_state, 'logged_in');
    assert.ok(!JSON.stringify(ready).includes('pi-secret-token-t5'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T9: discoverAgents, inspectAgent, errors, and status responses never leak credential token strings', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-t9-no-secret-leak-'));
  const sentinelToken = 'sk-ant-oat01-SENTINEL-DO-NOT-LEAK-99887766';
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    await mkdir(path.join(tmp, '.claude'), { recursive: true });
    await writeFile(
      path.join(tmp, '.claude', '.credentials.json'),
      JSON.stringify({ access_token: sentinelToken, refresh_token: sentinelToken }),
    );
    const fakeClaude = path.join(localBin, 'claude');
    await writeFile(
      fakeClaude,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "2.1.337 (Claude Code)"; exit 0; fi
if [ "$1" = "auth" ] && [ "$2" = "status" ]; then
  echo '{"loggedIn":true,"email":"safe@puppyone.ai","subscriptionType":"pro"}'
  exit 0
fi
if [ "$1" = "auth" ] && [ "$2" = "login" ]; then
  echo "Auth failed with Bearer ${sentinelToken}" >&2
  exit 1
fi
exit 0
`,
    );
    await chmod(fakeClaude, 0o755);

    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const discovered = await discoverAgents({ env });
    assert.ok(!JSON.stringify(discovered).includes(sentinelToken));
    const inspected = await inspectAgent('claude', { env });
    assert.ok(!JSON.stringify(inspected).includes(sentinelToken));
    await assert.rejects(
      startAgentAuth('claude', { env, timeoutMs: 3000 }),
      (err) => {
        assert.ok(!String(err.message).includes(sentinelToken));
        return true;
      },
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T6: installAgent rejects integrity mismatch and leaves no CLI binary or receipt behind', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-t6-integrity-mismatch-'));
  try {
    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    let installCalled = false;
    const fakeExec = async (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'pack') {
        const stageDir = args[args.indexOf('--pack-destination') + 1];
        await writeFile(path.join(stageDir, 'tampered.tgz'), Buffer.from('tampered-tarball-content'));
        return { stdout: 'tampered.tgz\n', stderr: '' };
      }
      if (cmd === 'npm' && args[0] === 'install') {
        installCalled = true;
      }
      return { stdout: '', stderr: '' };
    };

    await assert.rejects(
      installAgent('codex', { env, execImpl: fakeExec }),
      /Integrity mismatch for @openai\/codex@/,
    );
    assert.equal(installCalled, false);
    await assert.rejects(() => stat(path.join(tmp, '.local', 'bin', 'codex')));
    await assert.rejects(() => stat(agentReceiptPath(tmp, 'codex')));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T7: version mismatch reports needs_update and reinstall upgrades CLI without touching credential file content or mtime', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-t7-upgrade-preserves-key-'));
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    const codexDir = path.join(tmp, '.codex');
    const receiptDir = path.dirname(agentReceiptPath(tmp, 'codex'));
    await mkdir(localBin, { recursive: true });
    await mkdir(codexDir, { recursive: true });
    await mkdir(receiptDir, { recursive: true });

    // Seed an older installed version receipt + existing credential file.
    const authFile = path.join(codexDir, 'auth.json');
    const authPayload = JSON.stringify({
      auth_mode: 'chatgpt',
      tokens: { access_token: 'keep-me-untouched-t7' },
    });
    await writeFile(authFile, authPayload);
    const { utimes, readFile } = await import('node:fs/promises');
    const fixedTime = new Date('2026-01-15T12:00:00.000Z');
    await utimes(authFile, fixedTime, fixedTime);
    const beforeStat = await stat(authFile);

    const fakeCodex = path.join(localBin, 'codex');
    await writeFile(
      fakeCodex,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.170.0"; exit 0; fi
if [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "Logged in using ChatGPT"; exit 0; fi
exit 0
`,
    );
    await chmod(fakeCodex, 0o755);
    await writeFile(
      agentReceiptPath(tmp, 'codex'),
      JSON.stringify({ id: 'codex', package: '@openai/codex', version: '0.170.0' }),
    );

    const newTarball = Buffer.from('verified-codex-tarball-0.174.0');
    const upgradeCatalog = {
      ...AGENT_CATALOG,
      codex: {
        ...AGENT_CATALOG.codex,
        version: '0.174.0',
        integrity: computeSha512Integrity(newTarball),
      },
    };
    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);

    // 1. Discover detects installed_version != wanted_version -> needs_update: true.
    const before = await discoverAgents({ env, catalog: upgradeCatalog });
    const codexBefore = before.agents.find((a) => a.id === 'codex');
    assert.equal(codexBefore.installed, true);
    assert.equal(codexBefore.auth_state, 'logged_in');
    assert.equal(codexBefore.installed_version, '0.170.0');
    assert.equal(codexBefore.wanted_version, '0.174.0');
    assert.equal(codexBefore.needs_update, true);

    // 2. Reinstall upgrades binary + receipt without touching ~/.codex/auth.json.
    const fakeExec = async (cmd, args) => {
      if (cmd === 'npm' && args[0] === 'pack') {
        const stageDir = args[args.indexOf('--pack-destination') + 1];
        await writeFile(path.join(stageDir, 'openai-codex-0.174.0.tgz'), newTarball);
        return { stdout: 'openai-codex-0.174.0.tgz\n', stderr: '' };
      }
      if (cmd === 'npm' && args[0] === 'install') {
        await writeFile(
          fakeCodex,
          `#!/bin/sh
if [ "$1" = "--version" ]; then echo "codex-cli 0.174.0"; exit 0; fi
if [ "$1" = "login" ] && [ "$2" = "status" ]; then echo "Logged in using ChatGPT"; exit 0; fi
exit 0
`,
        );
        await chmod(fakeCodex, 0o755);
        return { stdout: 'added 2 packages', stderr: '' };
      }
      if (args[0] === '--version') return { stdout: 'codex-cli 0.174.0\n', stderr: '' };
      if (args[0] === 'login' && args[1] === 'status') {
        return { stdout: 'Logged in using ChatGPT\n', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    };

    const after = await installAgent('codex', { env, execImpl: fakeExec, catalog: upgradeCatalog });
    assert.equal(after.installed_version, '0.174.0');
    assert.equal(after.wanted_version, '0.174.0');
    assert.equal(after.needs_update, false);
    assert.equal(after.auth_state, 'logged_in');
    assert.ok(!JSON.stringify(after).includes('keep-me-untouched-t7'));

    const afterStat = await stat(authFile);
    const afterContent = await readFile(authFile, 'utf8');
    assert.equal(afterContent, authPayload);
    assert.equal(afterStat.mtimeMs, beforeStat.mtimeMs);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('T8: catalog.json pins exact versions with sha512 integrity and install commands always include @version', async () => {
  const catalog = loadAgentCatalog();
  for (const id of ['claude', 'codex', 'opencode', 'pi']) {
    const spec = catalog[id];
    assert.ok(spec, `missing catalog entry for ${id}`);
    assert.match(spec.version, /^\d+\.\d+\.\d+/);
    assert.match(spec.integrity, /^sha512-[A-Za-z0-9+/]+=*$/);
    assert.ok(spec.package.length > 0);
    assert.ok(spec.binary.length > 0);
    assert.ok(Array.isArray(spec.authMethods) && spec.authMethods.length > 0);
    assert.ok(Array.isArray(spec.statusCommand) && spec.statusCommand.length > 0);
    assert.ok(Array.isArray(spec.loginArgs) && spec.loginArgs.length > 0);
    assert.ok(Array.isArray(spec.logoutArgs) && spec.logoutArgs.length > 0);

    const tmp = await mkdtemp(path.join(os.tmpdir(), `po-t8-${id}-`));
    try {
      const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
      const tarball = Buffer.from(`pkg-${id}-${spec.version}`);
      const patched = {
        ...catalog,
        [id]: { ...spec, integrity: computeSha512Integrity(tarball) },
      };
      const packArgs = [];
      await installAgent(id, {
        env,
        catalog: patched,
        execImpl: async (cmd, args) => {
          if (cmd === 'npm' && args[0] === 'pack') {
            packArgs.push(args[1]);
            const stageDir = args[args.indexOf('--pack-destination') + 1];
            const tgz = `${id}-${spec.version}.tgz`;
            await writeFile(path.join(stageDir, tgz), tarball);
            return { stdout: `${tgz}\n`, stderr: '' };
          }
          if (cmd === 'npm' && args[0] === 'install') {
            const prefix = args[args.indexOf('--prefix') + 1];
            const bin = path.join(prefix, 'bin', spec.binary);
            await mkdir(path.dirname(bin), { recursive: true });
            await writeFile(bin, '#!/bin/sh\necho "0.0.0"\n');
            await chmod(bin, 0o755);
            return { stdout: '', stderr: '' };
          }
          return { stdout: '', stderr: '' };
        },
      });
      assert.deepEqual(packArgs, [`${spec.package}@${spec.version}`]);
      assert.notEqual(packArgs[0], spec.package);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  }

  // Verify Dockerfile copies agent-compute/ and does NOT preinstall CLIs.
  const { readFile } = await import('node:fs/promises');
  const dockerfile = await readFile(new URL('./Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /COPY agent-compute\/ \/opt\/puppyone-agent\/agent-compute\//);
  assert.doesNotMatch(dockerfile, /npm install.*(?:claude-code|@openai\/codex|opencode-ai|pi-coding-agent)/);
});
