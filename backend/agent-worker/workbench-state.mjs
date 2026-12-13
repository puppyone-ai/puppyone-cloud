/** Platform control state must not sit under a directory owned by the file user. */
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { controlRoot, controlStateDir, ensureControlState } from './platform/index.mjs';
export const CONTROL_ROOT = controlRoot;
export const STATE = controlStateDir;
export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/**
 * The identity a Workspace gives the processes of one command or Agent run: the
 * GID they run under and are stopped by. 20000-59999 first, then 100000 onward,
 * so no command ever shares a group the image already has (nogroup is 65534).
 * Two billion lasts a machine decades at a command a second.
 */
export const TASK_UID_RANGES = [[20000, 59999], [100000, 2000000000]];
export function validTaskUid(value) {
  return Number.isSafeInteger(value) && TASK_UID_RANGES.some(([low, high]) => value >= low && value <= high);
}

export async function initializeControlState() {
  await ensureControlState();
}

export async function requireWorkspace(binding) {
  let saved;
  try { saved = JSON.parse(await readFile(path.join(STATE, 'binding.json'), 'utf8')); }
  catch (error) { if (error.code === 'ENOENT') throw new Error('Workbench not initialized'); throw error; }
  if (saved.workbench !== binding.workbench || saved.generation !== binding.generation)
    throw new Error('Workbench generation mismatch');
}
