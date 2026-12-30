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
  async function manifest(...args) {
    execFileSync(process.execPath, ['write-runtime-manifest.mjs', ...args], { cwd: dir, stdio: 'pipe' });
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
  await writeFile(join(dir, 'image-recipe.sha256'), 'recipe-1');
  const recipe = await manifest();
  assert.notEqual(second.build_id, recipe.build_id);
  assert.deepEqual(recipe, await manifest());
  await writeFile(join(dir, 'image-recipe.sha256'), 'recipe-2');
  assert.notEqual(recipe.build_id, (await manifest()).build_id);
  assert.notEqual(first.system_packages['puppyone-cli'], second.system_packages['puppyone-cli']);
  const image = join(dir, 'image');
  const installed = join(image, 'usr/local/bin');
  await mkdir(installed, { recursive: true });
  const build = () => manifest('--installed-root', image);
  await writeFile(join(installed, 'puppyone'), 'client-1');
  await assert.rejects(build, /differs from the pinned artifact/);
  await writeFile(join(installed, 'puppyone'), 'client-2');
  for (const agent of ['.agents', '.claude']) {
    const skills = join(image, 'home/node', agent, 'skills/puppyone');
    await mkdir(skills, { recursive: true });
    await writeFile(join(skills, 'SKILL.md'), agent);
  }
  await assert.rejects(build, /Skill entries must agree/);
  await writeFile(join(image, 'home/node/.claude/skills/puppyone/SKILL.md'), '.agents');
  const verified = await build();
  assert.match(verified.system_packages['puppyone-skill'], /^[0-9a-f]{64}$/);
  assert.notEqual(second.build_id, verified.build_id);
  await writeFile(join(bin, 'puppyone'), '');
  await assert.rejects(manifest, /Empty system package puppyone-cli/);
});

test('guest delivery requires the native App grammar and matching offline guide', async () => {
  const { verifyHeadlessCli } = await import('./verify-headless-cli.mjs');
  const probe = (protocol, end = '1.2.3') => verifyHeadlessCli('/bin/test', (_, args, options) => {
    assert.equal(options.shell, false);
    switch (args.join(' ')) {
      case 'version --json': return JSON.stringify({cli: '1.2.3', distribution: 'native', apps_protocol: protocol});
      case '--help': return '-c COMPUTER apps ls\n-c COMPUTER run';
      case 'skill': return '[puppyone:skill] usage guide v1.2.3\napps ls --available\n[puppyone:skill] end of guide v' + end;
      default: assert.fail('unexpected network or credential command');
    }
  });
  assert.throws(() => probe(1));
  assert.throws(() => probe(2, '1.2.2'));
  assert.equal(probe(2).cli, '1.2.3');
});
