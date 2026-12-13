/** Root-owned Git control view. Only config is private; refs/index/objects remain native shared data. */
import { mkdir, writeFile, readFile, symlink, readlink } from 'node:fs/promises';
import path from 'node:path';
import { ROOT } from './git.mjs';
import { CONTROL_ROOT } from './workbench-state.mjs';
import {
  assertElevated,
  gitControlConfigLines,
  isWindows,
  setReadOnlyDirectory,
} from './platform/index.mjs';

export const GIT_CONTROL = path.join(CONTROL_ROOT, 'git');
export function gitControl(format) {
  if (!['sha1', 'sha256'].includes(format)) throw new Error('Invalid workbench object format');
  return path.join(GIT_CONTROL, format);
}

function normalizeLinkTarget(raw) {
  let value = String(raw || '');
  if (isWindows) {
    value = value.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '').toLowerCase();
  }
  return value;
}

export async function initializeGitControl(format) {
  assertElevated('Git control layout requires the lifecycle controller');
  const directory = gitControl(format);
  await mkdir(directory, { recursive: true, mode: 0o755 });
  const config = gitControlConfigLines(format);
  // Neutral command context, never a stored branch or display pointer. All
  // operations select their actual ref/OID explicitly and check the user HEAD.
  for (const [name, contents] of [['config', config], ['HEAD', 'ref: refs/puppyone-control/unborn\n']]) {
    const filePath = path.join(directory, name);
    try { await writeFile(filePath, contents, { flag: 'wx', mode: 0o444 }); }
    catch (error) {
      if (error.code !== 'EEXIST' || await readFile(filePath, 'utf8') !== contents) throw error;
    }
  }
  // These are aliases, not another ref database or copies of the worktree. Git
  // commands still run as the unprivileged task, never as this root controller.
  for (const name of ['refs', 'objects', 'packed-refs', 'logs']) {
    const target = path.join(ROOT, '.git', name);
    const linkPath = path.join(directory, name);
    const linkType = isWindows ? (name === 'packed-refs' ? 'file' : 'junction') : undefined;
    try { await symlink(target, linkPath, linkType); }
    catch (error) {
      if (error.code !== 'EEXIST' || normalizeLinkTarget(await readlink(linkPath)) !== normalizeLinkTarget(target)) {
        throw error;
      }
    }
  }
  await setReadOnlyDirectory(directory);
  await setReadOnlyDirectory(GIT_CONTROL);
}
