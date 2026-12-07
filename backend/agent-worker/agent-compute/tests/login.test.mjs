import { EventEmitter } from 'node:events';
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, readdir, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { discoverAgents, resolveAgentEnv } from '../status.mjs';
import {
  completeAgentAuth,
  extractAuthChallenge,
  logoutAgent,
  pollAgentAuth,
  startAgentAuth,
  validateLoopbackCallbackUrl,
} from '../login.mjs';

test('extractAuthChallenge parses PKCE loopback redirect_uri and marks link-only output as manual', () => {
  const loopback = extractAuthChallenge(
    'Open this URL to sign in: https://claude.ai/oauth/authorize?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1%3A43123%2Fcallback&state=xyz',
  );
  assert.equal(loopback.mode, 'loopback');
  assert.equal(loopback.callback_port, 43123);
  assert.ok(loopback.auth_url.startsWith('https://claude.ai/oauth/authorize'));

  const paste = extractAuthChallenge(
    'Visit https://chatgpt.com/codex/device-login and paste the code below:',
  );
  assert.equal(paste.mode, 'manual');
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

test('startAgentAuth + completeAgentAuth relays loopback OAuth callback locally and persists login', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-oauth-'));
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    const fakeScript = path.join(localBin, 'claude');
    await writeFile(
      fakeScript,
      `#!${process.execPath}
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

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
  const redirect = encodeURIComponent('http://127.0.0.1:' + port + '/callback');
  console.log('Visit https://claude.ai/oauth/authorize?redirect_uri=' + redirect + '&state=st1');
});
`,
    );
    await chmod(fakeScript, 0o755);

    const env = resolveAgentEnv({ PATH: '/nonexistent' }, tmp);
    const sessionDir = path.join(tmp, 'sessions');
    const started = await startAgentAuth('claude', { env, sessionDir, timeoutMs: 15000 });
    assert.equal(started.mode, 'loopback');
    assert.ok(started.callback_port > 0);
    assert.ok(started.auth_url.startsWith('https://claude.ai/oauth/authorize'));

    const completed = await completeAgentAuth(
      {
        session_id: started.session_id,
        callback_url: `http://127.0.0.1:${started.callback_port}/callback?code=pkce_code_42&state=st1`,
      },
      { sessionDir },
    );
    assert.equal(completed.status, 'logged_in');
    assert.equal(completed.auth_state, 'logged_in');
    assert.equal(completed.exit_code, 0);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

const FAKE_CLAUDE_BROWSER_ONLY = `#!/usr/bin/env node
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const credPath = path.join(process.env.HOME, '.claude', '.credentials.json');
if (process.argv[2] === 'auth' && process.argv[3] === 'status') {
  console.log(JSON.stringify({ loggedIn: fs.existsSync(credPath) }));
  process.exit(0);
}
const server = http.createServer((req, res) => {
  fs.mkdirSync(path.dirname(credPath), { recursive: true });
  fs.writeFileSync(credPath, JSON.stringify({ ok: true }));
  res.end('ok');
  server.close(() => process.exit(0));
});
server.listen(0, '127.0.0.1', () => {
  const redirect = encodeURIComponent('http://localhost:' + server.address().port + '/callback');
  // Like Claude Code 2.1: the link that comes back on its own goes to $BROWSER only;
  // stdout gets an opaque manual link and a paste prompt.
  if (process.env.FAKE_SKIP_BROWSER !== '1') {
    execFileSync(process.env.BROWSER, ['https://claude.com/cai/oauth/authorize?code=true&redirect_uri=' + redirect + '&state=st9']);
  }
  console.log('If the browser did not open, visit:');
  console.log('https://claude.ai/oauth/authorize?opaque-manual-blob');
  process.stdout.write('Paste code here if prompted > ');
});
`;

test('Claude Code sign-in uses the link it hands to $BROWSER, not its printed manual link', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-claude-browser-'));
  const sessionDir = path.join(tmp, 'sessions');
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    await writeFile(path.join(localBin, 'claude'), FAKE_CLAUDE_BROWSER_ONLY);
    await chmod(path.join(localBin, 'claude'), 0o755);
    const env = resolveAgentEnv({ PATH: process.env.PATH }, tmp);

    const started = await startAgentAuth('claude', { env, sessionDir, timeoutMs: 8000 });
    assert.equal(started.mode, 'loopback');
    assert.ok(started.auth_url.startsWith('https://claude.com/cai/oauth/authorize'));
    assert.ok(started.callback_port > 0);
    // The captured links are dropped once the sign-in link is known.
    const captured = await readdir(path.join(tmp, '.cache', 'puppyone', 'auth'));
    assert.deepEqual(captured, ['open-browser.sh']);

    const completed = await completeAgentAuth(
      {
        session_id: started.session_id,
        callback_url: `http://localhost:${started.callback_port}/callback?code=c1&state=st9`,
      },
      { sessionDir, exitTimeoutMs: 5000 },
    );
    assert.equal(completed.status, 'logged_in');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('a loopback sign-in that only prints a manual link fails with a clear message', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-claude-manual-'));
  const sessionDir = path.join(tmp, 'sessions');
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    await writeFile(path.join(localBin, 'claude'), FAKE_CLAUDE_BROWSER_ONLY);
    await chmod(path.join(localBin, 'claude'), 0o755);
    const env = { ...resolveAgentEnv({ PATH: process.env.PATH }, tmp), FAKE_SKIP_BROWSER: '1' };
    await assert.rejects(
      startAgentAuth('claude', { env, sessionDir, timeoutMs: 1500 }),
      /Timed out waiting for agent CLI sign-in link/,
    );
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

const FAKE_COPILOT_LOGIN = `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const home = process.env.HOME;
const signedIn = path.join(home, 'signed-in');
if (process.argv[2] === 'login') {
  if (process.argv[3] !== '--device-code') process.exit(3);
  console.log('To authenticate, visit https://github.com/login/device and enter code 54A3-4CAF');
  console.log('Waiting for authorization...');
  const timer = setInterval(() => {
    if (fs.existsSync(path.join(home, 'approved'))) {
      fs.writeFileSync(signedIn, '1');
      console.log('Signed in successfully as octo-cat!');
      clearInterval(timer);
      process.exit(0);
    }
  }, 50);
} else if (process.argv[2] === '--acp') {
  const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
  readline.createInterface({ input: process.stdin }).on('line', (line) => {
    const m = JSON.parse(line);
    if (m.method === 'initialize') out({ id: m.id, result: { protocolVersion: 1 } });
    else if (m.method === 'session/new') {
      if (fs.existsSync(signedIn)) out({ id: m.id, result: { sessionId: 's1' } });
      else out({ id: m.id, error: { code: -32000, message: 'Authentication required' } });
    }
  });
} else {
  console.log('GitHub Copilot CLI 1.0.122.');
}
`;

test('GitHub Copilot signs in with a device code by default and is signed in once approved', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-copilot-login-'));
  const sessionDir = path.join(tmp, 'sessions');
  try {
    const localBin = path.join(tmp, '.local', 'bin');
    await mkdir(localBin, { recursive: true });
    await writeFile(path.join(localBin, 'copilot'), FAKE_COPILOT_LOGIN);
    await chmod(path.join(localBin, 'copilot'), 0o755);
    const env = resolveAgentEnv({ PATH: process.env.PATH }, tmp);

    const started = await startAgentAuth('copilot', { env, sessionDir, timeoutMs: 8000 });
    assert.equal(started.mode, 'device_code');
    assert.equal(started.user_code, '54A3-4CAF');
    assert.equal(started.auth_url, 'https://github.com/login/device');

    const pending = await pollAgentAuth({ session_id: started.session_id }, { env, sessionDir });
    assert.equal(pending.status, 'pending');
    assert.equal(pending.user_code, '54A3-4CAF');

    await writeFile(path.join(tmp, 'approved'), '1');
    let result = pending;
    for (let i = 0; i < 60 && result.status === 'pending'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      result = await pollAgentAuth({ session_id: started.session_id }, { env, sessionDir });
    }
    assert.equal(result.status, 'logged_in');
    assert.equal(result.auth_state, 'logged_in');
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
});

test('Copilot has no browser sign-in to ask for', async () => {
  await assert.rejects(
    startAgentAuth('copilot', { method: 'loopback', env: { HOME: os.tmpdir(), PATH: '/nonexistent' } }),
    /Unsupported auth method for copilot: loopback/,
  );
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

    const loginModule = new URL('../login.mjs', import.meta.url).href;
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { completeAgentAuth } from ${JSON.stringify(loginModule)};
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
if (args[0] === '--version') { console.log('codex-cli 0.174.0'); process.exit(0); }
if (args[0] === 'login' && args[1] === 'status') {
  if (fs.existsSync(authPath)) {
    const parsed = JSON.parse(fs.readFileSync(authPath, 'utf8'));
    if (parsed.expired) { console.log('Not logged in'); process.exit(1); }
    console.log('Logged in using ChatGPT');
    process.exit(0);
  }
  console.log('Not logged in');
  process.exit(1);
}
if (args[0] === 'logout') { fs.rmSync(authPath, { force: true }); process.exit(0); }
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
    const started = await startAgentAuth('codex', { method: 'device_code', env, sessionDir, timeoutMs: 5000 });
    assert.equal(started.mode, 'device_code');
    assert.equal(started.auth_url, 'https://auth.openai.com/codex/device');
    assert.equal(started.user_code, 'QWER-98765');
    assert.equal(started.callback_port, null);

    const pending = await pollAgentAuth({ session_id: started.session_id }, { env, sessionDir });
    assert.equal(pending.status, 'pending');
    assert.equal(pending.user_code, 'QWER-98765');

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

    const serialized = JSON.stringify(finalPoll);
    assert.ok(!serialized.includes(secretAccess));
    assert.ok(!serialized.includes(secretRefresh));
    assert.ok(!serialized.includes(fakeIdToken));

    const discovered = await discoverAgents({ env });
    const codex = discovered.agents.find((a) => a.id === 'codex');
    assert.equal(codex.auth_state, 'logged_in');
    assert.equal(codex.account.email, 'alice@puppyone.dev');
    assert.deepEqual(codex.auth_methods, ['device_code', 'loopback']);
    assert.ok(!JSON.stringify(discovered).includes(secretAccess));

    await writeFile(path.join(tmp, '.codex', 'auth.json'), JSON.stringify({ expired: true }));
    const expiredDiscovered = await discoverAgents({ env });
    assert.equal(expiredDiscovered.agents.find((a) => a.id === 'codex').auth_state, 'expired');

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
    const started = await startAgentAuth('codex', { method: 'device_code', env, sessionDir, timeoutMs: 5000 });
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
