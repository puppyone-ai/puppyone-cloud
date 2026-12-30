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
  assert.ok(!legacy.capabilities.includes('puppyone_cli'));
  await writeFile(join(bin, 'puppyone'), 'client-1');
  const first = await manifest();
  assert.ok(first.capabilities.includes('puppyone_cli'));
  assert.notEqual(first.build_id, legacy.build_id);
  assert.deepEqual(first, await manifest());
  await writeFile(join(bin, 'puppyone'), 'client-2');
  const second = await manifest();
  assert.notEqual(first.build_id, second.build_id);
  await writeFile(join(dir, 'image-recipe.sha256'), 'recipe-1');
  const recipe = await manifest();
  assert.notEqual(second.build_id, recipe.build_id);
  assert.deepEqual(recipe, await manifest());
  await writeFile(join(dir, 'image-recipe.sha256'), 'recipe-2');
  assert.notEqual(recipe.build_id, (await manifest()).build_id);
});
