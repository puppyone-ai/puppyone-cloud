/** The Cloud Computer's desktop: one X display served over a private VNC socket.
 *
 * Xvnc listens only on a Unix socket (no TCP); the root-run desktop-relay
 * bridges it to an authenticated provider stream. The session runs as the
 * workspace user with PuppyOne's curated dark minimal XFCE4 defaults
 * (Grokbot-inspired single bottom panel, dark silk wallpaper, Arc-Dark +
 * Papirus-Dark, container-safe Chromium). A failing desktop never stops the
 * machine or its file service; each process restarts with backoff.
 */
import { execFile, spawn } from 'node:child_process';
import { access, chmod, chown, copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DESKTOP_RUN = '/run/puppyone-desktop';
export const VNC_SOCKET = `${DESKTOP_RUN}/vnc.sock`;
export const SUPERVISOR_PID = `${DESKTOP_RUN}/supervisor.pid`;
export const START_LOCK = '/run/puppyone-desktop.start.lock';
export const DEFAULT_DESKTOP_ASSETS = new URL('./desktop', import.meta.url).pathname;
const SUPERVISOR_SCRIPT = fileURLToPath(import.meta.url);
const USER = {uid: 1000, gid: 1000};
const DISPLAY = ':1';

export function desktopEnabled(features = process.env.PUPPYONE_SANDBOX_FEATURES) {
  return (features || '').split(',').map(item => item.trim()).includes('desktop');
}

/** Eager boot autostart is opt-in; by default the desktop stays idle (0 MB RAM)
 * until the first entitled Screen viewer or GUI task triggers lazy-start. */
export function desktopAutostart(env = process.env) {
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

function environment() {
  return {
    PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
    HOME: '/home/node', USER: 'node', LOGNAME: 'node', SHELL: '/bin/bash',
    LANG: 'C.UTF-8', DISPLAY, XDG_RUNTIME_DIR: `${DESKTOP_RUN}/xdg`,
    XDG_CONFIG_DIRS: '/etc/xdg',
    XDG_SESSION_TYPE: 'x11', XDG_CURRENT_DESKTOP: 'XFCE',
    GTK_THEME: 'Arc-Dark',
  };
}

async function exists(path) {
  try { await access(path); return true; } catch { return false; }
}

async function copyTree(source, target, owner) {
  await mkdir(target, {recursive: true});
  if (owner) await chown(target, owner.uid, owner.gid);
  for (const entry of await readdir(source, {withFileTypes: true})) {
    const from = join(source, entry.name);
    const to = join(target, entry.name);
    if (entry.isDirectory()) {
      await copyTree(from, to, owner);
    } else if (entry.isFile()) {
      await copyFile(from, to);
      if (entry.name.endsWith('.desktop')) {
        await chmod(to, 0o755);
      }
      if (owner) await chown(to, owner.uid, owner.gid);
    }
  }
}

/** Seed PuppyOne's dark minimal XFCE4 defaults into `homeDir/.config` once per
 * profile version so first boot has zero XFCE setup wizards while preserving
 * any later user customizations on the persistent `/data/home` disk. */
export async function ensureDesktopDefaults({
  homeDir = '/home/node',
  templateDir = DEFAULT_DESKTOP_ASSETS,
  owner = USER,
} = {}) {
  const profileFile = join(templateDir, 'profile.json');
  if (!(await exists(profileFile))) {
    return {applied: false, reason: 'no_template'};
  }
  const profile = JSON.parse(await readFile(profileFile, 'utf8'));
  const configDir = join(homeDir, '.config');
  const markerDir = join(configDir, 'puppyone');
  const markerFile = join(markerDir, 'desktop-profile.json');
  const panelConfig = join(configDir, 'xfce4', 'xfconf', 'xfce-perchannel-xml', 'xfce4-panel.xml');

  if ((await exists(markerFile)) && (await exists(panelConfig))) {
    try {
      const existing = JSON.parse(await readFile(markerFile, 'utf8'));
      if (existing.id === profile.id && existing.schema_version === profile.schema_version) {
        return {applied: false, reason: 'already_configured', profile};
      }
    } catch {}
  }

  await mkdir(configDir, {recursive: true});
  if (owner) await chown(configDir, owner.uid, owner.gid);

  for (const subdir of ['gtk-3.0', 'xfce4']) {
    const src = join(templateDir, subdir);
    if (await exists(src)) {
      await copyTree(src, join(configDir, subdir), owner);
    }
  }

  await mkdir(markerDir, {recursive: true});
  if (owner) await chown(markerDir, owner.uid, owner.gid);
  await writeFile(markerFile, JSON.stringify({
    id: profile.id,
    schema_version: profile.schema_version,
    applied_at: new Date().toISOString(),
  }, null, 2) + '\n');
  if (owner) await chown(markerFile, owner.uid, owner.gid);
  return {applied: true, profile};
}

function disableScreenBlanking() {
  return new Promise(resolve => {
    execFile('xset', ['-display', DISPLAY, 's', 'off', '-dpms', 's', 'noblank'], {
      ...USER, env: environment(), timeout: 3000,
    }, () => resolve());
  });
}

function keep(name, command, args, {after, beforeStart, cwd = '/home/node'} = {}) {
  let child, timer, failures = 0, stopping = false;
  const start = async () => {
    if (stopping) return;
    if (after && !(await after())) { timer = setTimeout(start, 250); return; }
    if (beforeStart) await beforeStart();
    if (stopping) return;
    const started = Date.now();
    child = spawn(command, args, {...USER, env: environment(), cwd,
      stdio: ['ignore', 'ignore', 'inherit'], detached: true});
    child.once('error', error => console.error(`Desktop ${name} failed to start:`, error.message));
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

/** Start the desktop and return without waiting: boot readiness never depends on it. */
export async function superviseDesktop() {
  await mkdir(`${DESKTOP_RUN}/xdg`, {recursive: true, mode: 0o700});
  await rm(VNC_SOCKET, {force: true});
  await chown(DESKTOP_RUN, USER.uid, USER.gid);
  await chown(`${DESKTOP_RUN}/xdg`, USER.uid, USER.gid);
  await writeFile(SUPERVISOR_PID, `${process.pid}\n`, {mode: 0o600});
  await ensureDesktopDefaults();
  const sessionCwd = (await exists('/workspace')) ? '/workspace' : '/home/node';
  const stops = [
    keep('display', 'Xvnc', [DISPLAY, '-geometry', '1440x900', '-depth', '24',
      '-rfbport', '-1', '-rfbunixpath', VNC_SOCKET, '-rfbunixmode', '0600',
      '-SecurityTypes', 'None', '-AlwaysShared', '-AcceptSetDesktopSize',
      '-nolisten', 'tcp', '-desktop', 'PuppyOne']),
    keep('session', 'dbus-launch', ['--exit-with-session', 'startxfce4'],
      {after: () => exists(VNC_SOCKET), beforeStart: disableScreenBlanking, cwd: sessionCwd}),
  ];
  const stop = () => {
    stops.forEach(item => item());
    void rm(SUPERVISOR_PID, {force: true}).catch(() => {});
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  return stop;
}

async function acquireStartLock(lockDir, staleMs = 30000) {
  await mkdir(dirname(lockDir), {recursive: true});
  try {
    await mkdir(lockDir, {mode: 0o700});
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    try {
      const info = await stat(lockDir);
      if (Date.now() - info.mtimeMs > staleMs) {
        await rm(lockDir, {recursive: true, force: true});
        await mkdir(lockDir, {mode: 0o700});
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

/** Lazily start the desktop supervisor if it is not running yet, then wait
 * until the private VNC socket is accepting connections. Safe under concurrent
 * callers and idempotent once running (~0ms fast path). */
export async function ensureDesktopRunning({
  socketPath = VNC_SOCKET,
  pidFile = SUPERVISOR_PID,
  lockDir = START_LOCK,
  timeoutMs = 20000,
  pollMs = 150,
  spawnSupervisor = spawnDetachedSupervisor,
} = {}) {
  if ((await exists(socketPath)) && (await isSupervisorRunning(pidFile))) {
    return {started: false, socketPath};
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
        await rm(lockDir, {recursive: true, force: true}).catch(() => {});
      }
    }
  }
  while (Date.now() <= deadline) {
    if (await exists(socketPath)) {
      return {started, socketPath};
    }
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  throw new Error('Desktop failed to become ready before timeout');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.argv.includes('--ensure')) {
    await ensureDesktopRunning();
  } else {
    await superviseDesktop();
  }
}
