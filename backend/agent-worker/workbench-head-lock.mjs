/**
 * Root's half of "one Workspace, one branch": the file user cannot move HEAD.
 *
 * On ext4 (Fly Machines, Docker volumes), root sets the immutable attribute via
 * ``chattr +i`` so UID 1000 cannot overwrite or rename over ``.git/HEAD``.
 * On filesystems that reject ``FS_IOC_SETFLAGS`` (such as FlyFS / overlayfs on
 * Fly Sprites, or containers without ``CAP_LINUX_IMMUTABLE``), root falls back
 * to a read-only file bind mount from ``/run/puppyone-workbench/locked-head``
 * over ``.git/HEAD``: the Linux VFS rejects writes with ``EROFS`` and rejects
 * ``unlink`` / ``rename`` over an active mountpoint with ``EBUSY`` even when
 * ``.git`` is owned by UID 1000, while normal commits on the pinned branch
 * continue updating ``refs/heads/<branch>`` untouched.
 *
 * It backs the Git gate rather than replacing it: Git changes files before it
 * writes HEAD, so only the gate can refuse without leaving the directory half
 * switched.
 */
import { execFile } from 'node:child_process';
import { chmod, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import path, { dirname } from 'node:path';
import { promisify } from 'node:util';
import { ROOT } from './git.mjs';
import { CONTROL_ROOT, STATE } from './workbench-state.mjs';
import { ensureReadOnlyMetadataLock, isElevated, isWindows } from './platform/index.mjs';

const run = promisify(execFile);
const HEAD = path.join(ROOT, '.git', 'HEAD');
const LOCKED_HEAD_BACKING = path.join(CONTROL_ROOT, 'locked-head');

const CHATTR_UNSUPPORTED_RE =
  /operation not permitted|inappropriate ioctl|operation not supported|not supported|read-only file system|enoent/i;

export function isChattrUnsupportedError(error) {
  if (!error) return false;
  if (error.code === 'ENOENT') return true;
  const detail = `${error.stderr || ''}\n${error.message || ''}`;
  return CHATTR_UNSUPPORTED_RE.test(detail);
}

async function plainHead(headPath = HEAD) {
  const gitDir = dirname(headPath);
  try {
    return (await lstat(gitDir)).isDirectory() && (await lstat(headPath)).isFile();
  } catch (error) {
    if (error.code === 'ENOENT') return false;
    throw error;
  }
}

async function isMountpoint(path, execFn = run) {
  try {
    await execFn('mountpoint', ['-q', path]);
    return true;
  } catch {
    return false;
  }
}

async function bindLockHead(target, { headPath = HEAD, backingPath = LOCKED_HEAD_BACKING, execFn = run } = {}) {
  if (await isMountpoint(headPath, execFn)) {
    const current = (await readFile(headPath, 'utf8')).trimEnd();
    if (current !== `ref: ${target}`) throw new Error('Mounted Workspace HEAD does not match target');
    return true;
  }
  await mkdir(dirname(backingPath), { recursive: true, mode: 0o711 });
  // Write a fresh root-owned read-only backing file (replace safely via temp or rewrite).
  await chmod(backingPath, 0o644).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
  await writeFile(backingPath, `ref: ${target}\n`, { mode: 0o444 });
  await chmod(backingPath, 0o444);
  await execFn('mount', ['--bind', backingPath, headPath]);
  try {
    await execFn('mount', ['-o', 'remount,ro,bind', headPath]);
    if (!(await isMountpoint(headPath, execFn))) {
      throw new Error('Workspace HEAD bind-mount did not lock');
    }
  } catch (error) {
    await execFn('umount', [headPath]).catch(() => undefined);
    throw error;
  }
  return true;
}

/** False when HEAD is not on the Workspace's branch; failing to lock always throws. */
export async function lockHead(target, opts = {}) {
  const headPath = opts.headPath || HEAD;
  const backingPath = opts.backingPath || LOCKED_HEAD_BACKING;
  const execFn = opts.execFn || run;
  if (!isElevated() && !opts.allowNonRootForTest) {
    throw new Error('Locking HEAD requires platform control');
  }
  if (!(await plainHead(headPath))) return false;
  if ((await readFile(headPath, 'utf8')).trimEnd() !== `ref: ${target}`) return false;

  if (isWindows && !opts.execFn) {
    return await ensureReadOnlyMetadataLock(headPath);
  }

  // Already bind-locked on this boot (for example during idempotent initialize retry).
  if (await isMountpoint(headPath, execFn)) return true;

  try {
    await execFn('chattr', ['+i', headPath]);
    const { stdout } = await execFn('lsattr', ['-d', headPath]);
    if (!stdout.trim().split(/\s+/)[0].includes('i')) {
      throw new Error('Workspace HEAD did not lock');
    }
    return true;
  } catch (error) {
    if (!isChattrUnsupportedError(error)) throw error;
    return bindLockHead(target, { headPath, backingPath, execFn });
  }
}

/**
 * Every boot, before anything can connect. A machine whose HEAD already left
 * its branch must still start, so its owner can reach the work; it stays unlocked.
 */
export async function relockHead() {
  let intent;
  try {
    await lstat(path.join(STATE, 'binding.json'));
    intent = JSON.parse(await readFile(path.join(STATE, 'initialization.json'), 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return; // Not initialized yet: initialization locks it.
    throw error;
  }
  if (!(await lockHead(intent.target))) console.warn('workspace_head_unlocked');
}
