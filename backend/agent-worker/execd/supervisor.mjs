/**
 * Lazy supervisor for the Personal Agent VM's thin resident `execd` daemon.
 * Mirrors `screen/supervisor.mjs`: 0 MB RAM until the first entitled exec
 * stream connects, then stays resident across short-lived SSH sessions.
 */

import { spawn } from 'node:child_process';
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXEC_PID_FILE, EXEC_RUN_DIR, EXEC_SOCKET } from './daemon.mjs';

const DAEMON_SCRIPT = fileURLToPath(new URL('./daemon.mjs', import.meta.url));

async function isSocketReady(socketPath) {
  try {
    const info = await stat(socketPath);
    if (!info.isSocket()) return false;
  } catch {
    return false;
  }
  return await new Promise((resolve) => {
    const sock = net.connect(socketPath);
    const done = (ok) => {
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(1000, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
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
  await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
  if (!(await isPidAliveFromFile(pidFile))) {
    const child = spawn(process.execPath, [DAEMON_SCRIPT], {
      cwd: EXEC_RUN_DIR,
      stdio: 'ignore',
      detached: true,
    });
    child.unref();
    if (Number.isInteger(child.pid)) {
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
