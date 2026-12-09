/**
 * Lazy supervisor for the Personal Agent VM's thin resident `execd` daemon.
 * Mirrors `screen/supervisor.mjs`: 0 MB RAM until the first entitled exec
 * stream connects, then stays resident across short-lived SSH sessions.
 */

import { spawn } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXEC_PID_FILE, EXEC_RUN_DIR, EXEC_SOCKET } from './daemon.mjs';
import { prepareIpcParent, probeIpcEndpoint } from '../platform/index.mjs';

const DAEMON_SCRIPT = fileURLToPath(new URL('./daemon.mjs', import.meta.url));

async function isSocketReady(socketPath) {
  return probeIpcEndpoint(socketPath, 1000);
}

async function isPidAliveFromFile(pidFile) {
  try {
    const pid = Number((await readFile(pidFile, 'utf8')).trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export async function ensureExecdRunning({
  socketPath = EXEC_SOCKET,
  pidFile = EXEC_PID_FILE,
  timeoutMs = 10_000,
} = {}) {
  if (await isSocketReady(socketPath)) {
    return;
  }
  await prepareIpcParent(socketPath, 0o700);
  await mkdir(EXEC_RUN_DIR, { recursive: true, mode: 0o700 });
  if (!(await isPidAliveFromFile(pidFile))) {
    const child = spawn(process.execPath, [DAEMON_SCRIPT], {
      cwd: EXEC_RUN_DIR,
      stdio: 'ignore',
      detached: true,
      windowsHide: true,
    });
    child.unref();
    if (Number.isInteger(child.pid)) {
      await mkdir(path.dirname(pidFile), { recursive: true, mode: 0o700 }).catch(() => {});
      await writeFile(pidFile, `${child.pid}\n`, { mode: 0o600 }).catch(() => {});
    }
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await isSocketReady(socketPath)) return;
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error('Timed out waiting for execd socket');
}

export { EXEC_SOCKET };
