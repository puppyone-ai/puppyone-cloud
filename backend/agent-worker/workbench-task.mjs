/** Trusted per-execution identity. No task owns VM pause, snapshot or deletion. */
import { readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { CONTROL_ROOT, STATE, UUID, requireWorkspace, validTaskUid } from './workbench-state.mjs';
import {
  cleanupTaskIdentity,
  ensureTaskIdentity,
  runSharedGitHelper,
  shellHomeDir,
  signalTask as platformSignalTask,
  withControlLock,
} from './platform/index.mjs';
export { CONTROL_ROOT, STATE } from './workbench-state.mjs';

export function taskBinding(args) {
  const [uid, workbench, generation, execution] = args;
  if (args.length !== 4 || !/^\d+$/.test(uid) || !validTaskUid(Number(uid)) ||
      ![workbench, generation, execution].every(value => UUID.test(value)))
    throw new Error('Invalid admitted workbench task');
  return { uid: Number(uid), workbench, generation, execution };
}

/** Where every SSH command on a machine lives: one person or Agent, one home. */
export const SHELL_HOME = shellHomeDir();

export async function initializeTask(task, { sharedHome = false } = {}) {
  // Tasks cannot initialize the workspace or its platform control roots.
  await requireWorkspace(task);
  const { home } = await ensureTaskIdentity(task, { sharedHome });
  const name = path.join(STATE, `task-${task.uid}.json`);
  try { await writeFile(name, JSON.stringify(task), { flag: 'wx', mode: 0o600 }); }
  catch (error) {
    if (error.code !== 'EEXIST') throw error;
    if (await readFile(name, 'utf8') !== JSON.stringify(task)) throw new Error('Task identity is already owned');
  }
  return home;
}

/**
 * After a confirmed stop: no process of this identity runs, and the database never
 * hands it out again, so what it left goes; a machine that lives long would fill up.
 * On Linux the file user empties the home; on Windows the elevated helper terminates
 * the task's Job Object, removes the home safely without traversing reparse points,
 * and deletes the temporary local Windows account. Best effort: the stop has already
 * succeeded and must still be acknowledged.
 */
export async function forgetTask(task, home = null) {
  await cleanupTaskIdentity(task, home);
  for (const name of [`task-${task.uid}.json`, `task-${task.uid}.started`, `task-${task.uid}.revoked`,
    `stop-${task.uid}.lock`])
    await rm(path.join(STATE, name), { force: true }).catch(() => undefined);
}

export function withWorkbenchGitLock(operation) {
  // Only service Git metadata commands serialize. Tool/user filesystem writes do not.
  return withControlLock('git.lock', operation);
}

export function withTaskControlLock(task, operation) {
  return withControlLock(`stop-${task.uid}.lock`, operation);
}

export function workbenchGit(task, action, config, value, relay) {
  return sharedGitCommand(task.uid, action, config, value, relay);
}

export async function sharedGitCommand(uid, action, config, value, relay) {
  return runSharedGitHelper(uid, { action, config, value, remote: relay?.url }, relay);
}

export async function signalTask(task, signal) {
  return platformSignalTask(task, signal);
}
