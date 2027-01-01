import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  SPRITES_CONTROL_SRC,
  SPRITES_HOME_SRC,
  SPRITES_WORKSPACE_SRC,
  SPRITES_HOME_SEEDED,
  resolveSpritesLayout,
  seedMountSource,
  spritesEgressRules,
  startLayersHelper,
} from './sprites-init.mjs';

test('spritesEgressRules seals loopback export ports and private CIDRs in open mode', () => {
  const openRules = spritesEgressRules('open');
  assert.match(openRules, /meta skuid 1000 ip daddr 127\.0\.0\.0\/8 tcp dport \{ 2049, 2222, 2223 \} counter reject/);
  assert.match(openRules, /meta skuid 1000 ip6 daddr ::1\/128 tcp dport \{ 2049, 2222, 2223 \} counter reject/);
  assert.match(openRules, /10\.0\.0\.0\/8/);
  assert.match(openRules, /100\.64\.0\.0\/10/);
  assert.match(openRules, /169\.254\.0\.0\/16/);
  assert.match(openRules, /fc00::\/7/);
  assert.doesNotMatch(openRules, /^delete table inet puppyone_task_egress/);

  const replaced = spritesEgressRules('open', { tableExists: true });
  assert.match(replaced, /^delete table inet puppyone_task_egress\n/);
});

test('spritesEgressRules rejects all non-loopback traffic for restricted Host Sprites', () => {
  const restricted = spritesEgressRules('restricted');
  assert.match(restricted, /meta skuid 1000 ip daddr 127\.0\.0\.0\/8 accept/);
  assert.match(restricted, /meta skuid 1000 counter reject with icmpx type admin-prohibited/);
});

test('resolveSpritesLayout separates thin Project Host from persistent Personal Agent layout', () => {
  const hostLayout = resolveSpritesLayout({
    PUPPYONE_WORKBENCH_KIND: 'project_host',
    PUPPYONE_WORKSPACE_MOUNT_MODE: 'local',
  });
  assert.equal(hostLayout.persistHome, false);
  assert.equal(hostLayout.prepareEmptyRepoMountpoint, false);
  assert.deepEqual(
    hostLayout.mounts.map(m => [m.source, m.target]),
    [
      [SPRITES_WORKSPACE_SRC, '/workspace'],
      [SPRITES_CONTROL_SRC, '/run/puppyone-workbench'],
    ],
  );

  const agentLayout = resolveSpritesLayout({
    PUPPYONE_WORKBENCH_KIND: 'personal_agent',
    PUPPYONE_WORKSPACE_MOUNT_MODE: 'fly_host_export',
    PUPPYONE_PERSIST_HOME: '1',
  });
  assert.equal(agentLayout.persistHome, true);
  assert.equal(agentLayout.prepareEmptyRepoMountpoint, true);
  assert.deepEqual(
    agentLayout.mounts.map(m => [m.source, m.target]),
    [
      [SPRITES_WORKSPACE_SRC, '/workspace'],
      [SPRITES_CONTROL_SRC, '/run/puppyone-workbench'],
      [SPRITES_HOME_SRC, '/home/node'],
    ],
  );
});

test('startLayersHelper never throws when the optional helper cannot load or start', async () => {
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(' '));
  try {
    assert.equal(await startLayersHelper({ load: async () => { throw new Error('missing module'); } }), null);
    assert.equal(
      await startLayersHelper({
        load: async () => ({
          createLayersHelper: () => ({ start: async () => { throw new Error('EADDRINUSE'); } }),
        }),
      }),
      null,
    );
  } finally {
    console.error = originalError;
  }
  assert.equal(logged.length, 2);
  assert.match(logged[0], /missing module/);
  assert.match(logged[1], /EADDRINUSE/);
});

test('the persistent home is seeded once with files installed before the first boot', () => {
  const layout = resolveSpritesLayout({ PUPPYONE_PERSIST_HOME: '1' });
  const home = layout.mounts.find((m) => m.target === '/home/node');
  assert.equal(home.seedMarker, SPRITES_HOME_SEEDED);

  const calls = [];
  const markers = new Set();
  const deps = {
    run: (cmd, args) => calls.push([cmd, ...args]),
    exists: (path) => markers.has(path),
    write: (path) => markers.add(path),
  };
  assert.equal(seedMountSource(home, deps), true);
  assert.deepEqual(calls, [['cp', '-a', '-n', '/home/node/.', `${SPRITES_HOME_SRC}/`]]);
  // Later boots never copy again, so files the user deleted stay deleted.
  assert.equal(seedMountSource(home, deps), false);
  assert.equal(calls.length, 1);

  // A failed copy is logged and retried on the next boot instead of being marked done.
  const originalError = console.error;
  console.error = () => {};
  try {
    const failing = { ...deps, run: () => { throw new Error('cp failed'); }, exists: () => false };
    assert.equal(seedMountSource(home, failing), false);
  } finally {
    console.error = originalError;
  }
});

test('Single boot graph loads without the Isolated workspace modules', async t => {
  const {cp, mkdtemp, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {basename, join} = await import('node:path');
  const {pathToFileURL} = await import('node:url');
  const root = await mkdtemp(join(tmpdir(), 'po-single-worker-'));
  t.after(() => rm(root, {recursive: true, force: true}));
  await cp(new URL('.', import.meta.url), root, {
    recursive: true,
    filter: path => !['workbench-host-export.mjs', 'sprites-mount.mjs', 'node_modules',
      'target', 'bin'].includes(basename(path)),
  });
  const worker = await import(pathToFileURL(join(root, 'sprites-init.mjs')).href);
  const layout = worker.resolveSpritesLayout({
    PUPPYONE_WORKBENCH_KIND: 'project_host', PUPPYONE_COMPUTER_ROLE: 'combined',
    PUPPYONE_WORKSPACE_MOUNT_MODE: 'local', PUPPYONE_PERSIST_HOME: '1',
  });
  assert.equal(layout.prepareEmptyRepoMountpoint, false);
  assert.ok(layout.mounts.some(item => item.target === '/home/node'));
  assert.ok(layout.mounts.some(item => item.target === '/workspace'));
});
