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
