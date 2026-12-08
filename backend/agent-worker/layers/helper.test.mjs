import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  EXIT_FAILED,
  EXIT_NOT_ENABLED,
  EXIT_PREPARING,
  EXIT_READY,
  ensureCapability,
} from './ensure-client.mjs';
import { createLayersHelper } from './helper.mjs';
import { isWindows } from '../platform/index.mjs';

let pipeSeq = 0;
function testEndpoint(base, name) {
  if (isWindows) {
    pipeSeq += 1;
    return `\\\\.\\pipe\\puppyone-helper-test-${process.pid}-${pipeSeq}-${name}`;
  }
  return join(base, `${name}.sock`);
}

function sendRaw(socketPath, payload) {
  return new Promise((resolve, reject) => {
    const events = [];
    let buf = '';
    const sock = net.connect(socketPath);
    sock.once('error', reject);
    sock.once('connect', () => sock.write(`${JSON.stringify(payload)}\n`));
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl === -1) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) events.push(JSON.parse(line));
      }
    });
    sock.once('end', () => resolve(events));
  });
}

test('helper only allows desktop capability, handles status/pending/refused, and coalesces concurrent ensures', async () => {
  const base = await mkdtemp(join(tmpdir(), 'puppyone-helper-'));
  const stateDir = join(base, 'state');
  const sockPath = testEndpoint(base, 'helper');
  await mkdir(stateDir, { recursive: true });

  let installRuns = 0;
  let startRuns = 0;
  let releaseInstall;
  const installGate = new Promise((resolve) => { releaseInstall = resolve; });

  const helper = createLayersHelper({
    socketPath: sockPath,
    stateDir,
    runDesktopEnsure: async (onEvent) => {
      installRuns += 1;
      onEvent({ layer: 'desktop', event: 'start', message: 'Installing desktop v1' });
      await installGate;
      await writeFile(
        join(stateDir, 'desktop.json'),
        JSON.stringify({ id: 'desktop', version: 1, state: 'ready', finished_at: new Date().toISOString() }),
      );
      onEvent({ layer: 'desktop', event: 'done', message: 'Desktop v1 ready' });
      return { code: 0, lastEvent: { event: 'done' } };
    },
    startDesktop: async () => {
      startRuns += 1;
    },
  });

  await helper.start();
  try {
    // Unknown capability rejected
    const badCap = await sendRaw(sockPath, { op: 'ensure', capability: 'arbitrary-cmd' });
    assert.equal(badCap[0].event, 'error');
    assert.equal(badCap[0].reason, 'unsupported_capability');

    // Pending plan returns preparing (exit 75 via ensure-client)
    await writeFile(
      join(stateDir, 'plan.json'),
      JSON.stringify({ written_at: new Date().toISOString(), layers: { desktop: { version: 1, allowed: false, reason: 'pending' } } }),
    );
    const pendingLines = [];
    const rcPending = await ensureCapability('desktop', {
      socketPath: sockPath,
      waitSeconds: 5,
      stderr: (l) => pendingLines.push(l),
    });
    assert.equal(rcPending, EXIT_PREPARING);
    assert.match(pendingLines.at(-1), /still being prepared/);

    // Not entitled plan returns refused (exit 77) without running install
    await writeFile(
      join(stateDir, 'plan.json'),
      JSON.stringify({ written_at: new Date().toISOString(), layers: { desktop: { version: 1, allowed: false, reason: 'not_entitled' } } }),
    );
    const refusedLines = [];
    const rcRefused = await ensureCapability('desktop', {
      socketPath: sockPath,
      waitSeconds: 5,
      stderr: (l) => refusedLines.push(l),
    });
    assert.equal(rcRefused, EXIT_NOT_ENABLED);
    assert.match(refusedLines.at(-1), /not enabled/);
    assert.equal(installRuns, 0);

    // Entitled plan: two concurrent callers coalesce onto ONE install and both get exit 0
    await writeFile(
      join(stateDir, 'plan.json'),
      JSON.stringify({ written_at: new Date().toISOString(), layers: { desktop: { version: 1, allowed: true, reason: null } } }),
    );
    const p1 = ensureCapability('desktop', { socketPath: sockPath, waitSeconds: 10, stderr: () => {} });
    const p2 = ensureCapability('desktop', { socketPath: sockPath, waitSeconds: 10, stderr: () => {} });
    await new Promise((r) => setTimeout(r, 40));
    releaseInstall();
    const [rc1, rc2] = await Promise.all([p1, p2]);
    assert.equal(rc1, EXIT_READY);
    assert.equal(rc2, EXIT_READY);
    assert.equal(installRuns, 1);
    assert.equal(startRuns, 1);

    // Status reports ready
    const st = await sendRaw(sockPath, { op: 'status' });
    assert.equal(st[0].capability, 'desktop');
    assert.equal(st[0].state, 'ready');
  } finally {
    await helper.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('helper enforces 5-minute failure cooldown and retries cleanly after cooldown expires', async () => {
  const base = await mkdtemp(join(tmpdir(), 'puppyone-helper-cooldown-'));
  const stateDir = join(base, 'state');
  const sockPath = testEndpoint(base, 'helper');
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, 'plan.json'),
    JSON.stringify({ written_at: new Date().toISOString(), layers: { desktop: { version: 1, allowed: true, reason: null } } }),
  );

  let fakeNow = 1_700_000_000_000;
  let attempts = 0;

  const helper = createLayersHelper({
    socketPath: sockPath,
    stateDir,
    now: () => fakeNow,
    failureCooldownMs: 5 * 60 * 1000,
    runDesktopEnsure: async () => {
      attempts += 1;
      if (attempts === 1) {
        return { code: 1, lastEvent: { event: 'failed', reason: 'install_failed', message: 'apt mirror 503' } };
      }
      await writeFile(
        join(stateDir, 'desktop.json'),
        JSON.stringify({ id: 'desktop', version: 1, state: 'ready', finished_at: new Date(fakeNow).toISOString() }),
      );
      return { code: 0, lastEvent: { event: 'done' } };
    },
    startDesktop: async () => {},
  });

  await helper.start();
  try {
    const errs1 = [];
    assert.equal(
      await ensureCapability('desktop', { socketPath: sockPath, waitSeconds: 5, stderr: (l) => errs1.push(l) }),
      EXIT_FAILED,
    );
    assert.equal(attempts, 1);
    assert.match(errs1.at(-1), /Desktop setup failed: apt mirror 503/);

    // 2 minutes later: still within 5-minute cooldown, does NOT re-run installer
    fakeNow += 2 * 60 * 1000;
    assert.equal(
      await ensureCapability('desktop', { socketPath: sockPath, waitSeconds: 5, stderr: () => {} }),
      EXIT_FAILED,
    );
    assert.equal(attempts, 1);

    // 6 minutes after initial failure: cooldown expired, retry succeeds!
    fakeNow += 4 * 60 * 1000;
    assert.equal(
      await ensureCapability('desktop', { socketPath: sockPath, waitSeconds: 5, stderr: () => {} }),
      EXIT_READY,
    );
    assert.equal(attempts, 2);
  } finally {
    await helper.close();
    await rm(base, { recursive: true, force: true });
  }
});

test('ensure-client reports a needs_network failure as a failure, not as still preparing', async () => {
  const base = await mkdtemp(join(tmpdir(), 'puppyone-helper-timeout-'));
  const stateDir = join(base, 'state');
  const sockPath = testEndpoint(base, 'helper');
  await mkdir(stateDir, { recursive: true });
  await writeFile(
    join(stateDir, 'plan.json'),
    JSON.stringify({ written_at: new Date().toISOString(), layers: { desktop: { version: 1, allowed: true, reason: null } } }),
  );

  const helper = createLayersHelper({
    socketPath: sockPath,
    stateDir,
    runDesktopEnsure: async () => ({
      code: 1,
      lastEvent: { event: 'failed', reason: 'needs_network', message: 'egress blocked' },
    }),
    startDesktop: async () => {},
  });
  await helper.start();
  try {
    const lines = [];
    const rc = await ensureCapability('desktop', {
      socketPath: sockPath,
      waitSeconds: 5,
      stderr: (l) => lines.push(l),
    });
    assert.equal(rc, EXIT_FAILED);
    assert.match(lines.at(-1), /could not download its packages/);
  } finally {
    await helper.close();
    await rm(base, { recursive: true, force: true });
  }
});
