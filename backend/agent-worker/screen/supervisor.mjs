/** Unprivileged virtual display (Xvnc + XFCE4) supervisor for Cloud Computer Screen.
 *
 * Xvnc listens only on a private Unix socket (no TCP); the root-run screen relay
 * connects to it after backend authorization. The display stays idle at boot
 * (0 MB RAM) and lazy-starts on first entitled Screen viewer or GUI task.
 */
import { execFile, spawn } from 'node:child_process';
import { access, chown, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_SCREEN_ASSETS,
  DEFAULT_SCREEN_DIR,
  ensureScreenProfile,
} from './profile.mjs';

// Runtime path kept stable for rolling upgrades across existing VMs.
export const SCREEN_RUN = '/run/puppyone-desktop';
export const VNC_SOCKET = `${SCREEN_RUN}/vnc.sock`;
export const SUPERVISOR_PID = `${SCREEN_RUN}/supervisor.pid`;
export const START_LOCK = `${SCREEN_RUN}/starting.lock`;

const SUPERVISOR_SCRIPT = fileURLToPath(import.meta.url);
const USER = { uid: 1000, gid: 1000 };
const DISPLAY = ':1';

export { DEFAULT_SCREEN_ASSETS, DEFAULT_SCREEN_DIR, ensureScreenProfile };

export function screenEnabled(features = process.env.PUPPYONE_SANDBOX_FEATURES) {
  return (features || '').split(',').map(item => item.trim()).includes('desktop');
}

/** Eager boot autostart is opt-in; by default the virtual display stays idle
 * (0 MB RAM) until the first entitled Screen viewer or GUI task wakes it. */
export function screenAutostart(env = process.env) {
  const flag = (env?.PUPPYONE_DESKTOP_AUTOSTART || '').trim().toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes';
}

export async function isSupervisorRunning(pidFile = SUPERVISOR_PID) {
  try {
    const pid = Number((await readFile(pidFile, 'utf8')).trim());
    if (!Number.isInteger(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export function screenEnvironment({ display = DISPLAY, runDir = SCREEN_RUN, homeDir = '/home/node' } = {}) {
  return {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: homeDir, USER: 'node', LOGNAME: 'node', SHELL: '/bin/bash',
    LANG: 'C.UTF-8', DISPLAY: display, XDG_RUNTIME_DIR: `${runDir}/xdg`,
    XDG_CONFIG_DIRS: '/etc/xdg',
    XDG_SESSION_TYPE: 'x11', XDG_CURRENT_DESKTOP: 'XFCE',
    GTK_THEME: 'Arc-Dark',
  };
}

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function disableScreenBlanking(env) {
  return new Promise(resolve => {
    execFile('xset', ['-display', env.DISPLAY, 's', 'off', '-dpms', 's', 'noblank'], {
      ...USER, env, timeout: 3000,
    }, () => resolve());
  });
}

function keep(name, command, args, { after, beforeStart, cwd = '/home/node', env } = {}) {
  let child, timer, failures = 0, stopping = false;
  const start = async () => {
    if (stopping) return;
    if (after && !(await after())) { timer = setTimeout(start, 250); return; }
    if (beforeStart) await beforeStart();
    if (stopping) return;
    const started = Date.now();
    child = spawn(command, args, {
      ...USER, env, cwd,
      stdio: ['ignore', 'ignore', 'inherit'], detached: true,
    });
    child.once('error', error => console.error(`Screen ${name} failed to start:`, error.message));
    child.once('exit', () => {
      if (stopping) return;
      failures = Date.now() - started > 30000 ? 0 : failures + 1;
      timer = setTimeout(start, Math.min(30000, 250 * 2 ** Math.min(failures, 7)));
    });
  };
  void start();
  return () => {
    stopping = true;
    clearTimeout(timer);
    // The session leads a process group: stop its applications with it.
    if (child?.pid) try { process.kill(-child.pid, 'SIGTERM'); } catch {}
  };
}

/** Start the virtual display and XFCE4 session without blocking boot readiness. */
export async function superviseScreen({
  runDir = SCREEN_RUN,
  socketPath = VNC_SOCKET,
  pidFile = SUPERVISOR_PID,
  homeDir = '/home/node',
  display = DISPLAY,
  registerSignals = true,
} = {}) {
  await mkdir(`${runDir}/xdg`, { recursive: true, mode: 0o700 });
  await rm(socketPath, { force: true });
  await chown(runDir, USER.uid, USER.gid);
  await chown(`${runDir}/xdg`, USER.uid, USER.gid);
  await writeFile(pidFile, `${process.pid}\n`, { mode: 0o600 });
  await ensureScreenProfile({ homeDir, owner: USER });
  const env = screenEnvironment({ display, runDir, homeDir });
  const sessionCwd = (await exists('/workspace')) ? '/workspace' : homeDir;
  const stops = [
    keep('display', 'Xvnc', [display, '-geometry', '1440x900', '-depth', '24',
      '-rfbport', '-1', '-rfbunixpath', socketPath, '-rfbunixmode', '0600',
      '-SecurityTypes', 'None', '-AlwaysShared', '-AcceptSetDesktopSize',
      '-nolisten', 'tcp', '-desktop', 'PuppyOne'], { env, cwd: sessionCwd }),
    keep('session', 'dbus-launch', ['--exit-with-session', 'startxfce4'],
      { after: () => exists(socketPath), beforeStart: () => disableScreenBlanking(env), cwd: sessionCwd, env }),
  ];
  const stop = () => {
    stops.forEach(item => item());
    void rm(pidFile, { force: true }).catch(() => {});
  };
  if (registerSignals) {
    process.once('SIGTERM', stop);
    process.once('SIGINT', stop);
  }
  return stop;
}

async function acquireStartLock(lockDir, staleMs = 30000) {
  await mkdir(dirname(lockDir), { recursive: true });
  try {
    await mkdir(lockDir, { mode: 0o700 });
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try {
      const info = await stat(lockDir);
      if (Date.now() - info.mtimeMs > staleMs) {
        await rm(lockDir, { recursive: true, force: true });
        await mkdir(lockDir, { mode: 0o700 });
        return true;
      }
    } catch {}
    return false;
  }
}

function spawnDetachedSupervisor() {
  const child = spawn(process.execPath, [SUPERVISOR_SCRIPT], {
    detached: true,
    stdio: 'ignore',
    env: process.env,
  });
  child.unref();
  return child;
}

/** Lazily start the screen supervisor if it is not running yet, then wait
 * until the private VNC socket is accepting connections. Safe under concurrent
 * callers and idempotent once running (~0ms fast path). */
export async function ensureScreenRunning({
  socketPath = VNC_SOCKET,
  pidFile = SUPERVISOR_PID,
  lockDir = START_LOCK,
  timeoutMs = 20000,
  pollMs = 150,
  spawnSupervisor = spawnDetachedSupervisor,
} = {}) {
  if ((await exists(socketPath)) && (await isSupervisorRunning(pidFile))) {
    return { started: false, socketPath };
  }
  const deadline = Date.now() + timeoutMs;
  let started = false;
  if (!(await isSupervisorRunning(pidFile))) {
    const locked = await acquireStartLock(lockDir);
    if (locked) {
      try {
        if (!(await isSupervisorRunning(pidFile))) {
          await spawnSupervisor();
          started = true;
        }
      } finally {
        await rm(lockDir, { recursive: true, force: true }).catch(() => {});
      }
    }
  }
  while (Date.now() <= deadline) {
    if (await exists(socketPath)) {
      return { started, socketPath };
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  throw new Error('Screen failed to become ready before timeout');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--ensure')) {
    await ensureScreenRunning();
  } else {
    await superviseScreen();
  }
}
