import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

test('Linux guest distinguishes a Host-only image from a CLI-enabled image', {
  skip: process.platform === 'win32',
}, async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'puppyone-manifest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ['write-runtime-manifest.mjs', 'sandbox-profiles.json']) {
    await copyFile(new URL(name, import.meta.url), join(dir, name));
  }
  const bin = join(dir, 'host/bin');
  await mkdir(bin, { recursive: true });
  await writeFile(join(bin, 'puppyone-host'), 'server');
  async function manifest() {
    execFileSync(process.execPath, ['write-runtime-manifest.mjs'], { cwd: dir });
    return JSON.parse(await readFile(join(dir, 'runtime-manifest.json'), 'utf8'));
  }
  const legacy = await manifest();
  assert.ok(legacy.capabilities.includes('puppyone_host'));
  assert.match(legacy.system_packages['puppyone-server'], /^[0-9a-f]{64}$/);
  assert.equal(legacy.system_packages['puppyone-cli'], undefined);
  assert.ok(!legacy.capabilities.includes('puppyone_cli'));
  await writeFile(join(bin, 'puppyone'), 'client-1');
  const first = await manifest();
  assert.ok(first.capabilities.includes('puppyone_cli'));
  assert.notEqual(first.build_id, legacy.build_id);
  assert.deepEqual(first, await manifest());
  await writeFile(join(bin, 'puppyone'), 'client-2');
  const second = await manifest();
  assert.notEqual(first.build_id, second.build_id);
  assert.notEqual(first.system_packages['puppyone-cli'], second.system_packages['puppyone-cli']);
  await writeFile(join(bin, 'puppyone'), '');
  await assert.rejects(manifest, /Empty system package puppyone-cli/);
});
