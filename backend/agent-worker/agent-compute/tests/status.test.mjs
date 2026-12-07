import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_CATALOG,
  AUTH_PROBE_TIMEOUT_MS,
  AUTH_STATES,
  discoverAgents,
  inspectAgent,
  inspectAuthDetails,
  resolveAgentEnv,
} from '../status.mjs';
import { startAgentAuth } from '../login.mjs';

test('resolveAgentEnv places user ~/.local/bin ahead of system /opt/puppyone/agents/bin and local caches', () => {
  const env = resolveAgentEnv({ PATH: '/usr/bin:/bin' }, '/home/alice');
  const parts = env.PATH.split(':');
  assert.equal(parts[0], '/home/alice/.local/bin');
  assert.equal(parts[1], '/opt/puppyone/agents/bin');
  assert.equal(env.HOME, '/home/alice');
  assert.equal(env.npm_config_cache, '/home/alice/.cache/npm');
  assert.equal(env.DBUS_SESSION_BUS_ADDRESS, '');
});

test('resolveAgentEnv never uses /root as HOME for UID 1000 CLI processes', () => {
  const env = resolveAgentEnv({ HOME: '/root', PATH: '/usr/bin:/bin' });
  assert.equal(env.HOME, '/home/node');
  assert.equal(env.npm_config_cache, '/home/node/.cache/npm');
  assert.equal(env.PATH.split(':')[0], '/home/node/.local/bin');
});

test('auth catalog omits all config files from credentialPaths and uses 10s probe timeout', () => {
  assert.equal(AUTH_PROBE_TIMEOUT_MS, 10_000);
  assert.deepEqual(AUTH_STATES, ['not_installed', 'needs_auth', 'logged_in', 'expired', 'unknown']);
  assert.ok(!AGENT_CATALOG.claude.credentialPaths.includes('.claude.json'));
  assert.ok(!AGENT_CATALOG.opencode.credentialPaths.includes('.config/opencode/opencode.json'));
  assert.ok(!AGENT_CATALOG.pi.credentialPaths.includes('.pi/settings.json'));
});

test('discoverAgents & inspectAgent report installed binaries, local override priority, and auth state without leaking tokens', async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'po-agent-status-'));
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
    }) + String.fromCharCode(10));
  }
});
`,
    );
    await chmod(fakeClaude, 0o755);

    const inspected = await inspectAgent('claude', { env });
    assert.deepEqual(inspected.models.map((m) => m.id), ['claude-sonnet-4-6']);
    assert.deepEqual(inspected.models[0].reasoning, ['low', 'medium', 'high']);

    const inspectedCodex = await inspectAgent('codex', { env });
    assert.deepEqual(inspectedCodex.models, []);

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
    process.stdout.write(JSON.stringify({ id: rpc.id, result: {} }) + String.fromCharCode(10));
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
    }) + String.fromCharCode(10));
  }
});
`,
    );
    await chmod(fakeCodex, 0o755);
    const inspectedLoggedInCodex = await inspectAgent('codex', { env });
    assert.deepEqual(inspectedLoggedInCodex.models.map((m) => m.id), ['gpt-5.4']);
    assert.equal(inspectedLoggedInCodex.models[0].default_reasoning, 'high');
    assert.equal(inspectedLoggedInCodex.models[0].is_default, true);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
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

    await writeFile(path.join(tmp, '.claude.json'), JSON.stringify({ theme: 'dark' }));
    const configOnly = await inspectAuthDetails(AGENT_CATALOG.claude, tmp, true, {
      binaryPath: fakeClaude,
      env,
    });
    assert.equal(configOnly.authState, 'needs_auth');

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

    const noFile = await inspectAuthDetails(AGENT_CATALOG.codex, tmp, true, {
      binaryPath: fakeCodex,
      env,
    });
    assert.equal(noFile.authState, 'needs_auth');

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
    await writeFile(path.join(tmp, '.pi', 'settings.json'), JSON.stringify({ theme: 'dark' }));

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
    assert.equal(agents.find((a) => a.id === 'opencode').auth_state, 'needs_auth');
    assert.equal(agents.find((a) => a.id === 'pi').auth_state, 'needs_auth');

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
