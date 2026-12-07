import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createMountSupervisor, readMountSpec } from './sprites-mount.mjs';

test('readMountSpec returns null on missing or incomplete spec and parses valid spec', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'sprites-mount-'));
  try {
    assert.equal(await readMountSpec(join(dir, 'missing.json')), null);

    const incomplete = join(dir, 'incomplete.json');
    await writeFile(incomplete, JSON.stringify({ workbench: 'a' }));
    assert.equal(await readMountSpec(incomplete), null);

    const valid = join(dir, 'valid.json');
    const spec = {
      workbench: '11111111-1111-1111-1111-111111111111',
      generation: '22222222-2222-2222-2222-222222222222',
      transport: 'sprites_internal',
      protocol: 'nfs_ganesha',
      host_ip: 'workspace--pw-0123456789abcdef0123456789abcdef.sprite.internal',
      port: 2222,
      host_public_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOV/sharedagentkeyAsharedagentkeyAshareda',
    };
    await writeFile(valid, JSON.stringify(spec));
    assert.deepEqual(await readMountSpec(valid), spec);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('createMountSupervisor waits for spec, mounts when present, and cleanly unmounts on stop', async () => {
  let spec = null;
  const mountedCalls = [];
  let unmounted = 0;
  const supervisor = createMountSupervisor({
    readSpec: async () => spec,
    mountFn: async payload => {
      mountedCalls.push(payload);
      return { mounted: true, reused: false };
    },
    unmountFn: async () => {
      unmounted += 1;
      return { unmounted: true };
    },
  });

  assert.deepEqual(await supervisor.tick(), { status: 'waiting_for_spec' });
  assert.equal(mountedCalls.length, 0);

  spec = {
    workbench: '11111111-1111-1111-1111-111111111111',
    generation: '22222222-2222-2222-2222-222222222222',
    host_ip: 'workspace--pw-0123456789abcdef0123456789abcdef.sprite.internal',
    host_public_key: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOV/sharedagentkeyAsharedagentkeyAshareda',
  };
  const tickRes = await supervisor.tick();
  assert.equal(tickRes.status, 'mounted');
  assert.equal(mountedCalls.length, 1);

  await supervisor.stop();
  assert.equal(unmounted, 1);
  assert.deepEqual(await supervisor.tick(), { status: 'stopping' });
});
