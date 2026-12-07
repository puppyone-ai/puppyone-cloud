import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { isChattrUnsupportedError, lockHead } from './workbench-head-lock.mjs';

test('isChattrUnsupportedError matches FlyFS/overlayfs and capability refusals', () => {
  assert.equal(isChattrUnsupportedError({ stderr: 'chattr: Operation not permitted while setting flags' }), true);
  assert.equal(isChattrUnsupportedError({ stderr: 'chattr: Inappropriate ioctl for device' }), true);
  assert.equal(isChattrUnsupportedError({ stderr: 'chattr: Operation not supported while reading flags' }), true);
  assert.equal(isChattrUnsupportedError({ code: 'ENOENT' }), true);
  assert.equal(isChattrUnsupportedError(new Error('unexpected failure')), false);
});

test('lockHead falls back to read-only bind-mount when chattr +i is rejected by filesystem', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'puppyone-head-lock-'));
  try {
    const gitDir = join(dir, '.git');
    const headPath = join(gitDir, 'HEAD');
    const backingPath = join(dir, 'locked-head');
    await mkdir(gitDir, { recursive: true });
    await writeFile(headPath, 'ref: refs/heads/workspace\n');

    let mounted = false;
    const calls = [];
    const execFn = async (cmd, args) => {
      calls.push([cmd, args]);
      if (cmd === 'mountpoint') {
        if (mounted) return { stdout: '' };
        throw new Error('not a mountpoint');
      }
      if (cmd === 'chattr') {
        const err = new Error('Command failed: chattr +i');
        err.stderr = 'chattr: Operation not permitted while setting flags on /workspace/repo/.git/HEAD';
        throw err;
      }
      if (cmd === 'mount' && args[0] === '--bind') {
        mounted = true;
        return { stdout: '' };
      }
      if (cmd === 'mount' && args[0] === '-o') {
        return { stdout: '' };
      }
      throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
    };

    const locked = await lockHead('refs/heads/workspace', {
      headPath,
      backingPath,
      execFn,
      allowNonRootForTest: true,
    });
    assert.equal(locked, true);
    assert.equal(await readFile(backingPath, 'utf8'), 'ref: refs/heads/workspace\n');
    assert.deepEqual(
      calls.map(([c, a]) => `${c} ${a[0]}`),
      ['mountpoint -q', 'chattr +i', 'mountpoint -q', 'mount --bind', 'mount -o', 'mountpoint -q'],
    );

    // Subsequent idempotent call sees existing mountpoint and skips chattr/mount.
    calls.length = 0;
    assert.equal(
      await lockHead('refs/heads/workspace', {
        headPath,
        backingPath,
        execFn,
        allowNonRootForTest: true,
      }),
      true,
    );
    assert.deepEqual(calls, [['mountpoint', ['-q', headPath]]]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
