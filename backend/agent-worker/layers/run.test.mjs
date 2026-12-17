import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { computeLayerLock, DEFAULT_LAYERS_DIR, LOCK_FILENAME } from './lock.mjs';
import {
  EXIT_FAILED,
  EXIT_OK,
  EXIT_REFUSED,
  EXIT_USAGE_OR_AUTH,
  acquireInstallLock,
  ensureLayers,
  readStatus,
  resolveOrder,
  startKeepAwake,
  writePlan,
} from './run.mjs';
import { normalizeReceipt } from './state.mjs';

async function makeFixtureLayer(root, id, { version = 1, needs = [], installBody, checkBody, timeoutSeconds = 10 }) {
  const dir = join(root, id);
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, 'layer.json'),
    JSON.stringify({ id, version, needs, feature: null, when: 'create', network: [], timeout_seconds: timeoutSeconds }, null, 2),
  );
  await writeFile(join(dir, 'install.sh'), `#!/bin/sh\nset -eu\n${installBody}\n`);
  await writeFile(join(dir, 'check.sh'), `#!/bin/sh\nset -eu\n${checkBody}\n`);
  await chmod(join(dir, 'install.sh'), 0o755);
  await chmod(join(dir, 'check.sh'), 0o755);
}

test('real layers/versions.lock.json matches current layer files', async () => {
  const locked = JSON.parse(await readFile(join(DEFAULT_LAYERS_DIR, LOCK_FILENAME), 'utf8'));
  const computed = await computeLayerLock(DEFAULT_LAYERS_DIR);
  assert.deepEqual(locked, computed);
  assert.deepEqual(Object.keys(computed).sort(), [
    'computer-use',
    'desktop',
    'host',
    'system-base',
    'windows-computer-use',
    'windows-desktop',
    'windows-host',
    'windows-system-base',
  ]);
});

test('resolveOrder sorts dependencies topologically and rejects cycles and unknown layers', () => {
  const layers = {
    a: { id: 'a', needs: [] },
    b: { id: 'b', needs: ['a'] },
    c: { id: 'c', needs: ['b', 'a'] },
  };
  assert.deepEqual(resolveOrder(['c'], layers), ['a', 'b', 'c']);
  assert.throws(() => resolveOrder(['missing'], layers), /Unknown layer/);
  assert.throws(
    () => resolveOrder(['x'], { x: { id: 'x', needs: ['y'] }, y: { id: 'y', needs: ['x'] } }),
    /Dependency cycle/,
  );
});

test('ensureLayers installs in topological order, skips verified layers, and respects global lock', async () => {
  const base = await mkdtemp(join(tmpdir(), 'puppyone-layers-run-'));
  const layersDir = join(base, 'layers');
  const stateDir = join(base, 'state');
  const logDir = join(base, 'logs');
  const lockFile = join(base, 'run/install.lock');
  const markerDir = join(base, 'markers');
  await mkdir(markerDir, { recursive: true });

  try {
    await makeFixtureLayer(layersDir, 'a', {
      installBody: `echo a >> "${markerDir}/order.log"; touch "${markerDir}/a"`,
      checkBody: `[ -f "${markerDir}/a" ]`,
    });
    await makeFixtureLayer(layersDir, 'b', {
      needs: ['a'],
      installBody: `sleep 0.2; echo b >> "${markerDir}/order.log"; touch "${markerDir}/b"`,
      checkBody: `[ -f "${markerDir}/b" ]`,
    });

    // Run two concurrent ensures for b: global lock must serialize them so b only installs once!
    const events1 = [];
    const events2 = [];
    const [rc1, rc2] = await Promise.all([
      ensureLayers(['b'], { layersDir, stateDir, logDir, lockFile, emit: (e) => events1.push(e) }),
      ensureLayers(['b'], { layersDir, stateDir, logDir, lockFile, emit: (e) => events2.push(e) }),
    ]);
    assert.equal(rc1, EXIT_OK);
    assert.equal(rc2, EXIT_OK);

    const orderLines = (await readFile(join(markerDir, 'order.log'), 'utf8')).trim().split('\n');
    assert.deepEqual(orderLines, ['a', 'b']);

    // One caller installed, the second skipped both after acquiring the lock.
    const allEvents = [...events1, ...events2];
    assert.equal(allEvents.filter((e) => e.event === 'done').length, 2);
    assert.equal(allEvents.filter((e) => e.event === 'skip').length, 2);

    const status = await readStatus({ layersDir, stateDir });
    assert.equal(status.layers.a.state, 'ready');
    assert.equal(status.layers.a.installed, 1);
    assert.equal(status.layers.b.state, 'ready');
    assert.equal(status.layers.b.installed, 1);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('ensureLayers honors --respect-plan refusal, outdated skip, timeout, and secret redaction', async () => {
  const base = await mkdtemp(join(tmpdir(), 'puppyone-layers-plan-'));
  const layersDir = join(base, 'layers');
  const stateDir = join(base, 'state');
  const logDir = join(base, 'logs');
  const lockFile = join(base, 'run/install.lock');

  try {
    await makeFixtureLayer(layersDir, 'denied', {
      installBody: 'exit 0',
      checkBody: 'exit 0',
    });
    await makeFixtureLayer(layersDir, 'old', {
      version: 1,
      installBody: 'echo should-not-run >&2; exit 1',
      checkBody: 'exit 1',
    });
    await makeFixtureLayer(layersDir, 'secret-fail', {
      installBody: 'echo "Authorization: Bearer super-secret-value" >&2\necho "normal failure line" >&2\nexit 1',
      checkBody: 'exit 1',
    });
    await makeFixtureLayer(layersDir, 'slow', {
      timeoutSeconds: 1,
      installBody: 'sleep 5',
      checkBody: 'exit 0',
    });
    await makeFixtureLayer(layersDir, 'netfail', {
      installBody: 'echo "curl: (6) Could not resolve host: dl.google.com" >&2; exit 6',
      checkBody: 'exit 1',
    });

    await writePlan(
      {
        written_at: '2026-12-08T10:00:00Z',
        layers: {
          denied: { version: 1, allowed: false, reason: 'not_entitled' },
          old: { version: 2, allowed: true, reason: null },
          'secret-fail': { version: 1, allowed: true, reason: null },
          slow: { version: 1, allowed: true, reason: null },
          netfail: { version: 1, allowed: true, reason: null },
        },
      },
      { stateDir },
    );

    // 1. --respect-plan refuses denied layer with exit code 2
    const deniedEvents = [];
    const rcDenied = await ensureLayers(['denied'], {
      respectPlan: true,
      layersDir,
      stateDir,
      logDir,
      lockFile,
      emit: (e) => deniedEvents.push(e),
    });
    assert.equal(rcDenied, EXIT_REFUSED);
    assert.equal(deniedEvents[0].event, 'refused');
    assert.equal(deniedEvents[0].reason, 'not_entitled');

    // 2. Outdated script version skips without loop-reinstalling and reports outdated in status
    const oldEvents = [];
    const rcOld = await ensureLayers(['old'], {
      respectPlan: true,
      layersDir,
      stateDir,
      logDir,
      lockFile,
      emit: (e) => oldEvents.push(e),
    });
    assert.equal(rcOld, EXIT_OK);
    assert.equal(oldEvents[0].event, 'skip');
    assert.equal(oldEvents[0].reason, 'outdated');

    // 3. Failure strips secret-looking lines from receipt error
    const rcFail = await ensureLayers(['secret-fail'], {
      layersDir,
      stateDir,
      logDir,
      lockFile,
      emit: () => {},
    });
    assert.equal(rcFail, EXIT_FAILED);
    const failReceipt = JSON.parse(await readFile(join(stateDir, 'secret-fail.json'), 'utf8'));
    assert.equal(failReceipt.state, 'failed');
    assert.doesNotMatch(failReceipt.error, /super-secret-value/i);
    assert.match(failReceipt.error, /normal failure line/);

    // 4. Timeout terminates process group and records failed receipt
    const rcTimeout = await ensureLayers(['slow'], {
      layersDir,
      stateDir,
      logDir,
      lockFile,
      emit: () => {},
    });
    assert.equal(rcTimeout, EXIT_FAILED);
    const slowReceipt = JSON.parse(await readFile(join(stateDir, 'slow.json'), 'utf8'));
    assert.equal(slowReceipt.state, 'failed');
    assert.equal(slowReceipt.reason, 'timeout');

    // 5. Network failure classifies as needs_network
    const netEvents = [];
    const rcNet = await ensureLayers(['netfail'], {
      layersDir,
      stateDir,
      logDir,
      lockFile,
      emit: (e) => netEvents.push(e),
    });
    assert.equal(rcNet, EXIT_FAILED);
    assert.equal(netEvents.at(-1).reason, 'needs_network');

    const status = await readStatus({ layersDir, stateDir });
    assert.equal(status.layers.old.state, 'outdated');
    assert.equal(status.layers.old.outdated, true);
    assert.equal(status.plan_written_at, '2026-12-08T10:00:00Z');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('ensureLayers holds the Sprite awake only while installing and records the install child', async () => {
  const base = await mkdtemp(join(tmpdir(), 'puppyone-layers-awake-'));
  const layersDir = join(base, 'layers');
  const stateDir = join(base, 'state');
  const logDir = join(base, 'logs');
  const lockFile = join(base, 'run/install.lock');
  const seenDuringInstall = join(base, 'seen.json');
  try {
    // install.sh copies the lock and receipt it can see, proving the child pid is recorded before it finishes.
    await makeFixtureLayer(layersDir, 'quick', {
      installBody: `sleep 0.3; cat "${lockFile}" > "${seenDuringInstall}.lock"; cat "${stateDir}/quick.json" > "${seenDuringInstall}"`,
      checkBody: `test -f "${seenDuringInstall}"`,
    });
    const calls = [];
    const keepAwake = async () => {
      calls.push('hold');
      return async () => {
        calls.push('release');
      };
    };
    const rc = await ensureLayers(['quick'], { layersDir, stateDir, logDir, lockFile, emit: () => {}, keepAwake });
    assert.equal(rc, EXIT_OK);
    assert.deepEqual(calls, ['hold', 'release']);

    const lockSeen = JSON.parse(await readFile(`${seenDuringInstall}.lock`, 'utf8'));
    const receiptSeen = JSON.parse(await readFile(seenDuringInstall, 'utf8'));
    assert.ok(Number.isInteger(lockSeen.child_pid));
    assert.equal(receiptSeen.state, 'installing');
    assert.equal(receiptSeen.child_pid, lockSeen.child_pid);

    // The final receipt is never overwritten by the late "installing" write.
    const finalReceipt = JSON.parse(await readFile(join(stateDir, 'quick.json'), 'utf8'));
    assert.equal(finalReceipt.state, 'ready');

    // A verified layer is skipped without holding the Sprite.
    calls.length = 0;
    assert.equal(await ensureLayers(['quick'], { layersDir, stateDir, logDir, lockFile, emit: () => {}, keepAwake }), EXIT_OK);
    assert.deepEqual(calls, []);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('startKeepAwake renews a Tasks API hold and deletes it; no socket means no hold', async () => {
  const base = await mkdtemp(join(tmpdir(), 'puppyone-layers-hold-'));
  try {
    const requests = [];
    const request = async (socketPath, method, body) => {
      requests.push([method, body?.expire ?? null]);
      return 200;
    };
    const absent = await startKeepAwake({ socketPath: join(base, 'missing.sock'), request });
    await absent();
    assert.deepEqual(requests, []);

    const socketPath = join(base, 'api.sock');
    await writeFile(socketPath, '');
    const stop = await startKeepAwake({ socketPath, request, refreshMs: 20 });
    await new Promise((resolve) => setTimeout(resolve, 70));
    await stop();
    assert.deepEqual(requests[0], ['PUT', '5m']);
    assert.ok(requests.filter(([method]) => method === 'PUT').length >= 2);
    assert.deepEqual(requests.at(-1), ['DELETE', null]);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('install lock stays held while install.sh outlives its runner', async () => {
  const base = await mkdtemp(join(tmpdir(), 'puppyone-layers-lock-'));
  const lockFile = join(base, 'install.lock');
  try {
    // A dead runner pid with a live child (this test process) is not stale.
    await writeFile(lockFile, JSON.stringify({ pid: 999999, child_pid: process.pid, token: 'other' }));
    await assert.rejects(acquireInstallLock(lockFile, { timeoutMs: 300, pollMs: 50 }), /Timed out/);
    // Once both are gone the lock is taken over.
    await writeFile(lockFile, JSON.stringify({ pid: 999999, child_pid: 999998, token: 'other' }));
    const release = await acquireInstallLock(lockFile, { timeoutMs: 300, pollMs: 50 });
    await release();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('an installing receipt from an earlier boot is treated as interrupted', () => {
  const receipt = { state: 'installing', pid: process.pid, child_pid: null, boot_id: 'boot-a', started_at: '2026-12-08T00:00:00Z' };
  assert.equal(normalizeReceipt(receipt, { bootId: 'boot-a' }).state, 'installing');
  assert.equal(normalizeReceipt(receipt, { bootId: 'boot-b' }).state, 'failed');
  // The runner died but install.sh is still running: still installing.
  const orphan = { ...receipt, pid: 999999, child_pid: process.pid };
  assert.equal(normalizeReceipt(orphan, { bootId: 'boot-a' }).state, 'installing');
});

test('D10 never-reinstall: bumping a completed layer version reports outdated and never re-runs install', async () => {
  const base = await mkdtemp(join(tmpdir(), 'puppyone-layers-d10-'));
  const layersDir = join(base, 'layers');
  const stateDir = join(base, 'state');
  const logDir = join(base, 'logs');
  const lockFile = join(base, 'run/install.lock');
  const countFile = join(base, 'runs.txt');

  try {
    await makeFixtureLayer(layersDir, 'app', {
      version: 1,
      installBody: `echo run >> "${countFile}"`,
      checkBody: `[ -f "${countFile}" ]`,
    });
    const rc1 = await ensureLayers(['app'], { layersDir, stateDir, logDir, lockFile, emit: () => {} });
    assert.equal(rc1, EXIT_OK);
    assert.equal((await readFile(countFile, 'utf8')).trim().split('\n').length, 1);

    // Ship version 2 of the layer and plan: already-installed computer must NOT reinstall.
    await makeFixtureLayer(layersDir, 'app', {
      version: 2,
      installBody: `echo run-v2 >> "${countFile}"`,
      checkBody: `[ -f "${countFile}" ]`,
    });
    await writePlan(
      {
        written_at: '2026-12-09T00:00:00Z',
        layers: { app: { version: 2, allowed: true, reason: null } },
      },
      { stateDir },
    );

    const status = await readStatus({ layersDir, stateDir });
    assert.equal(status.layers.app.state, 'outdated');
    assert.equal(status.layers.app.outdated, true);
    assert.equal(status.layers.app.installed, 1);
    assert.equal(status.layers.app.available, 2);

    const events = [];
    const rc2 = await ensureLayers(['app'], {
      respectPlan: true,
      layersDir,
      stateDir,
      logDir,
      lockFile,
      emit: (e) => events.push(e),
    });
    assert.equal(rc2, EXIT_OK);
    assert.equal(events.length, 1);
    assert.equal(events[0].event, 'skip');
    assert.equal(events[0].reason, 'outdated');
    assert.equal((await readFile(countFile, 'utf8')).trim().split('\n').length, 1);
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('run.mjs CLI exits 3 when invoked as non-root', { skip: typeof process.getuid === 'function' && process.getuid() === 0 }, () => {
  let code = 0;
  try {
    execFileSync(process.execPath, [join(DEFAULT_LAYERS_DIR, 'run.mjs'), 'status'], { stdio: 'pipe' });
  } catch (err) {
    code = err.status;
  }
  assert.equal(code, EXIT_USAGE_OR_AUTH);
});
