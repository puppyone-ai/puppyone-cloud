// The PuppyOne Host on a cloud computer is kept running (ADR-025 decision A):
// started as the Agent user once its layer is installed, started again when it
// exits, and left alone while the Cloud has not handed the machine its
// deployment yet (the launcher says 75).
import assert from 'node:assert/strict';
import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { superviseHost } from './host-supervisor.mjs';

const until = async (what, done, ms = 10_000) => {
  const deadline = Date.now() + ms;
  while (!(await done())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await new Promise(resolve => setTimeout(resolve, 10));
  }
};
const lines = async path => (await readFile(path, 'utf8').catch(() => '')).split('\n').filter(Boolean);

test('the Host starts once its launcher exists and starts again when it exits', async () => {
  const root = await mkdtemp(join(tmpdir(), 'host-supervisor-'));
  const launcher = join(root, 'puppyone-host-start');
  const log = join(root, 'starts');
  const host = superviseHost({ launcher, user: null, lookAgainMs: 20, backoffMs: 20 });
  try {
    // No layer yet (an older image): nothing to start; it keeps looking.
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.deepEqual(await lines(log), []);
    await writeFile(launcher, `#!/bin/sh\necho started >> "${log}"\nexit 1\n`);
    await chmod(launcher, 0o755);
    await until('the Host is started again after it exits', async () => (await lines(log)).length >= 3);
  } finally {
    host.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('while the Cloud has not handed over its deployment the Host waits, then starts', async () => {
  const root = await mkdtemp(join(tmpdir(), 'host-supervisor-'));
  const launcher = join(root, 'puppyone-host-start');
  const deployment = join(root, 'deployment');
  const log = join(root, 'runs');
  await writeFile(launcher, [
    '#!/bin/sh',
    `[ -f "${deployment}" ] || { echo waiting >> "${log}"; exit 75; }`,
    `echo running >> "${log}"`,
    'exec sleep 30',
  ].join('\n'));
  await chmod(launcher, 0o755);
  const host = superviseHost({ launcher, user: null, lookAgainMs: 20, backoffMs: 20 });
  try {
    await until('it looks again while waiting', async () => (await lines(log)).filter(l => l === 'waiting').length >= 2);
    await writeFile(deployment, 'https://api.puppyone.ai/api/v1');
    await until('it runs once the deployment is there', async () => (await lines(log)).includes('running'));
    const runs = (await lines(log)).filter(l => l === 'running').length;
    await new Promise(resolve => setTimeout(resolve, 100));
    // A running Host is left running.
    assert.equal((await lines(log)).filter(l => l === 'running').length, runs);
  } finally {
    host.stop();
    await rm(root, { recursive: true, force: true });
  }
});

test('a spawn error without an exit event retries the repaired launcher', async () => {
  const root = await mkdtemp(join(tmpdir(), 'host-supervisor-'));
  const launcher = join(root, 'start');
  const log = join(root, 'runs');
  await writeFile(launcher, '#!/missing/puppyone-interpreter\n', { mode: 0o755 });
  const originalError = console.error;
  const errors = [];
  console.error = (...args) => errors.push(args.join(' '));
  const host = superviseHost({launcher, user: null, backoffMs: 30});
  try {
    await until('spawn error', () => errors.length > 0);
    await writeFile(launcher, '#!/bin/sh\necho started >> "' + log + '"\nexec sleep 15\n');
    await until('recovery without restarting the VM', async () => (await lines(log)).length > 0, 4000);
    assert.deepEqual(await lines(log), ['started']);
  } finally {
    console.error = originalError;
    host.stop();
    await rm(root, {recursive: true, force: true});
  }
});

test('stop while checking a launcher prevents any launch', async () => {
  const root = await mkdtemp(join(tmpdir(), 'host-stop-'));
  const launcher = join(root, 'start');
  const log = join(root, 'runs');
  try {
    await writeFile(launcher, '#!/bin/sh\necho started >> "' + log + '"\n', {mode: 0o755});
    const host = superviseHost({launcher, user: null});
    host.stop();
    await new Promise(resolve => setTimeout(resolve, 600));
    assert.deepEqual(await lines(log), []);
  } finally {
    await rm(root, {recursive: true, force: true});
  }
});

test('only personal computers with the Host feature supervise a Host', async () => {
  const { superviseComputerHost } = await import('./host-supervisor.mjs');
  const calls = [];
  const run = env => superviseComputerHost(env, () => calls.push('start'));
  const env = {PUPPYONE_WORKBENCH_KIND: 'personal_agent', PUPPYONE_SANDBOX_FEATURES: 'browser,puppyone_host'};
  run({...env, PUPPYONE_WORKBENCH_KIND:'project_host'});
  run({...env, PUPPYONE_WORKBENCH_KIND:'external_agent'});
  run({...env, PUPPYONE_SANDBOX_FEATURES:'browser'});
  run({});
  assert.deepEqual(calls, []);
  run(env);
  assert.deepEqual(calls, ['start']);
});

test('a layered Sprites v1 single computer keeps its Host', async () => {
  const {superviseComputerHost} = await import('./host-supervisor.mjs');
  const env = {
    PUPPYONE_SPRITES_API_VERSION: 'v1',
    PUPPYONE_WORKBENCH_KIND: 'project_host',
    PUPPYONE_SANDBOX_FEATURES: 'puppyone_host',
  };
  let starts = 0;
  superviseComputerHost(env, () => {starts++;});
  assert.equal(starts, 1);
});

test('Sprites and Docker boot through the same role-aware supervisor', async () => {
  for (const entry of ['sprites-init', 'workbench-machine']) {
    const source = await readFile(new URL('./' + entry + '.mjs', import.meta.url), 'utf8');
    assert.match(source, /from '\.\/host-supervisor\.mjs'/);
    assert.ok(source.indexOf('superviseComputerHost(') > source.indexOf('await superviseFiles()'));
  }
});

test('split image only admits a Host with a launcher, personal role, network and mount', async () => {
  const {prepareImageHost, markHostMounted, imageHostReady} = await import('./host-supervisor.mjs');
  const root = await mkdtemp(join(tmpdir(), 'po-host-boot-'));
  try {
    const env = {PUPPYONE_WORKBENCH_KIND:'personal_agent', PUPPYONE_TASK_INTERNET:'open',
      PUPPYONE_SANDBOX_FEATURES:'puppyone_host'};
    const mounted = [];
    const deps = {root, launcher: join(root,'launcher'), mount: async dir => mounted.push(dir)};
    assert.equal(await prepareImageHost(env, '/data/host', deps), false);
    await writeFile(deps.launcher, '#!/bin/sh\n', {mode:0o755});
    for (const overrides of [{PUPPYONE_TASK_INTERNET:'sealed'}, {PUPPYONE_WORKBENCH_KIND:'external_agent'},
      {PUPPYONE_WORKBENCH_KIND:'project_host'}, {PUPPYONE_SANDBOX_FEATURES:''}]) {
      assert.equal(await prepareImageHost({...env,...overrides}, '/data/host', deps), false);
    }
    assert.deepEqual(mounted, []);
    assert.equal(await markHostMounted(root), false);
    assert.equal(await prepareImageHost(env, '/data/host', deps), true);
    assert.deepEqual(mounted, ['/data/host']);
    assert.equal(await imageHostReady(root), false);
    assert.equal(await markHostMounted(root), true);
    assert.equal(await imageHostReady(root), true);
  } finally {
    await rm(root, {recursive:true,force:true});
  }
});

test('explicit roles override legacy hints and reject incompatible machine kinds', async () => {
  const {superviseComputerHost} = await import('./host-supervisor.mjs');
  const env = {PUPPYONE_WORKBENCH_KIND: 'project_host', PUPPYONE_SANDBOX_FEATURES: 'puppyone_host'};
  const run = extra => superviseComputerHost({...env, ...extra}, () => 'started');
  assert.equal(run({PUPPYONE_COMPUTER_ROLE: 'combined'}), 'started');
  assert.equal(run({PUPPYONE_COMPUTER_ROLE: 'files_only', PUPPYONE_SPRITES_API_VERSION: 'v1'}), null);
  assert.equal(run({PUPPYONE_COMPUTER_ROLE: 'personal_executor'}), null);
  assert.equal(run({PUPPYONE_COMPUTER_ROLE: 'files_only', PUPPYONE_WORKBENCH_KIND: 'personal_agent'}), null);
  assert.equal(run({PUPPYONE_COMPUTER_ROLE: 'combined', PUPPYONE_WORKBENCH_KIND: 'external_agent'}), null);
});

test('V2 combined mounts private Server identity without waiting for an export', async () => {
  const {prepareImageHost, superviseComputerHost, combinedHostReady, imageHostReady} = await import('./host-supervisor.mjs');
  const {mkdtemp, rm} = await import('node:fs/promises');
  const root = await mkdtemp('/tmp/po-combined-');
  const env = {
    PUPPYONE_WORKBENCH_KIND: 'project_host', PUPPYONE_COMPUTER_ROLE: 'combined',
    PUPPYONE_PERSIST_HOME: '1', PUPPYONE_WORKSPACE_MOUNT_MODE: 'local',
    PUPPYONE_TASK_INTERNET: 'open', PUPPYONE_SANDBOX_FEATURES: 'puppyone_host',
  };
  try {
    const mounts = [];
    const deps = {root, launcher: process.execPath, mount: async d => mounts.push(d)};
    assert.equal(await prepareImageHost(env, '/private', deps), true);
    assert.deepEqual(mounts, ['/private']);
    assert.equal(await combinedHostReady(root), true);
    assert.equal(await imageHostReady(root), true);
    assert.deepEqual(superviseComputerHost(env, options => options), {});
    assert.equal(await prepareImageHost({...env, PUPPYONE_WORKSPACE_MOUNT_MODE: 'remote'}, '/bad', deps), false);
    assert.deepEqual(mounts, ['/private']);
  } finally { await rm(root, {recursive:true,force:true}); }
});
