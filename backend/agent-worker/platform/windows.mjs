/**
 * Windows guest platform adapter (`win32`).
 *
 * Aligns with `backend/src/platform/sandbox/platforms/windows.py` (D3):
 *   - agentRoot: C:\ProgramData\PuppyOne\agent
 *   - repoRoot:  C:\workspace\repo
 *   - nodeBin:   node.exe
 *   - IPC:       Named Pipes (\\.\pipe\puppyone-...)
 *   - Isolation: Per-task low-privilege local Windows accounts + Job Objects +
 *                protected NTFS DACLs managed by the elevated PuppyOneTaskHelper
 *                Windows Service (D4).
 */
import { execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import {
  access,
  constants,
  lstat,
  mkdir,
  open,
  readFile,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const family = 'windows';
export const isWindows = true;
export const nodeBin = 'node.exe';
export const agentRoot = process.env.PUPPYONE_AGENT_ROOT || 'C:\\ProgramData\\PuppyOne\\agent';
export const repoRoot = process.env.PUPPYONE_REPO_ROOT || 'C:\\workspace\\repo';
export const controlRoot =
  process.env.PUPPYONE_CONTROL_ROOT || 'C:\\ProgramData\\PuppyOne\\run\\workbench';
export const controlStateDir = path.win32.join(controlRoot, 'control');
export const filesIpcEndpoint =
  process.env.PUPPYONE_FILES_IPC || '\\\\.\\pipe\\puppyone-workbench-files';
export const layersStateDir =
  process.env.PUPPYONE_LAYERS_STATE_DIR || 'C:\\ProgramData\\PuppyOne\\layers';
export const layersLogDir =
  process.env.PUPPYONE_LAYERS_LOG_DIR || 'C:\\ProgramData\\PuppyOne\\logs\\layers';
export const layersLockFile =
  process.env.PUPPYONE_LAYERS_LOCK_FILE || 'C:\\ProgramData\\PuppyOne\\run\\layers\\install.lock';
export const layersHelperIpcEndpoint =
  process.env.PUPPYONE_LAYERS_HELPER_SOCK || '\\\\.\\pipe\\puppyone-layers-helper';
export const taskHelperPipe =
  process.env.PUPPYONE_TASK_HELPER_PIPE || '\\\\.\\pipe\\puppyone-task-helper';
export const defaultAgentHome =
  process.env.PUPPYONE_AGENT_HOME || 'C:\\ProgramData\\PuppyOne\\homes\\agent';
export const systemAgentsBin =
  process.env.PUPPYONE_SYSTEM_AGENTS_BIN || 'C:\\ProgramData\\PuppyOne\\agents\\bin';
export const puppyoneBinDir = process.env.PUPPYONE_BIN_DIR || 'C:\\ProgramData\\PuppyOne\\bin';
export const nullDevice = 'NUL';
export const pathDelimiter = ';';

export const WORKSPACE_FILE_ACCOUNT = 'po_ws_file';
export const WORKSPACE_FILE_TASK_KEY = 'workspace-file';
export const SCREEN_ACCOUNT = 'po_ws_screen';
export const LEGACY_WORKER_ACCOUNT = 'po_ws_worker';
export const LEGACY_WORKER_TASK_KEY = 'legacy-worker';

export function taskAccountName(uid) {
  if (uid === 1000) return WORKSPACE_FILE_ACCOUNT;
  return `po_t_${uid}`;
}

export function taskKeyFor(uid) {
  if (uid === 1000) return WORKSPACE_FILE_TASK_KEY;
  return `task-${uid}`;
}

export function agentPath(...parts) {
  return path.win32.join(agentRoot, ...parts);
}

export function defaultAgentTempDir() {
  return path.join(os.tmpdir(), 'puppyone-agent');
}

export function defaultCargoTargetDir() {
  return path.join(os.tmpdir(), 'cargo-target');
}

let cachedElevated = null;
export function isElevated() {
  if (process.platform !== 'win32') return false;
  if (cachedElevated !== null) return cachedElevated;
  // LocalSystem or elevated Administrator can query `net session` (or check token groups via whoami /groups).
  try {
    const out = execFileSync('whoami.exe', ['/groups'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 5000,
    });
    // S-1-5-18 = LocalSystem, S-1-5-32-544 = Builtin Administrators (Enabled), S-1-16-12288 = High Mandatory Level, S-1-16-16384 = System Mandatory Level.
    const isSystem = /S-1-5-18\b/i.test(out) || /S-1-16-16384\b/i.test(out);
    const hasHighIntegrity = /S-1-16-12288\b/i.test(out);
    const hasAdminGroup = /S-1-5-32-544\b/i.test(out);
    cachedElevated = isSystem || (hasAdminGroup && hasHighIntegrity);
  } catch {
    cachedElevated = false;
  }
  return cachedElevated;
}

export function assertElevated(message = 'Operation requires platform control') {
  if (!isElevated()) {
    throw new Error(message);
  }
}

export function applyUmask() {
  // Windows NTFS ACLs govern permissions; POSIX umask is not applicable.
}

export function isNamedPipe(endpoint) {
  return typeof endpoint === 'string' && endpoint.startsWith('\\\\.\\pipe\\');
}

let cachedRealGit = null;
export function resolveRealGit() {
  if (process.env.PUPPYONE_REAL_GIT) return process.env.PUPPYONE_REAL_GIT;
  if (cachedRealGit) return cachedRealGit;
  if (process.platform !== 'win32') return 'git.exe';
  const dataRoot = process.env.PUPPYONE_DATA_ROOT || 'C:\\ProgramData\\PuppyOne';
  const bootstrappedCandidates = [
    path.win32.join(dataRoot, 'tools', 'git', 'cmd', 'git.exe'),
    path.win32.join(dataRoot, 'tools', 'git', 'mingw64', 'bin', 'git.exe'),
  ];
  for (const candidate of bootstrappedCandidates) {
    if (existsSync(candidate)) {
      cachedRealGit = candidate;
      return cachedRealGit;
    }
  }
  try {
    const out = execFileSync('where.exe', ['git.exe'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      timeout: 5000,
    });
    for (const rawLine of out.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      // Never pick a hypothetical shim in PuppyOne\bin; allow bootstrapped PuppyOne\tools\git.
      if (line.toLowerCase().includes('puppyone\\bin\\')) continue;
      if (existsSync(line)) {
        cachedRealGit = line;
        return cachedRealGit;
      }
    }
  } catch {}
  const systemCandidates = [
    'C:\\Program Files\\Git\\cmd\\git.exe',
    'C:\\Program Files\\Git\\mingw64\\bin\\git.exe',
    'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
  ];
  for (const candidate of systemCandidates) {
    if (existsSync(candidate)) {
      cachedRealGit = candidate;
      return cachedRealGit;
    }
  }
  return 'git.exe';
}

export const gitBin = resolveRealGit();

function computeFallbackBootId() {
  const bootSec = Math.floor((Date.now() - os.uptime() * 1000) / 10000) * 10;
  const hash = createHash('sha256')
    .update(`${os.hostname()}:${bootSec}`)
    .digest();
  hash[6] = (hash[6] & 0x0f) | 0x40;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

let cachedBootId = null;

export function currentBootIdSync() {
  if (!cachedBootId) cachedBootId = computeFallbackBootId();
  return cachedBootId;
}

export async function currentBootId() {
  if (cachedBootId) return cachedBootId;
  try {
    const res = await helperRequest({ op: 'get_boot_id' }, { timeoutMs: 3000 });
    if (res?.bootId) {
      cachedBootId = res.bootId;
      return cachedBootId;
    }
  } catch {}
  cachedBootId = computeFallbackBootId();
  return cachedBootId;
}

export async function atomicRename(src, dst, retries = 8) {
  let lastError;
  for (let i = 0; i < retries; i++) {
    try {
      await rename(src, dst);
      return;
    } catch (error) {
      lastError = error;
      if (!['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error;
      await new Promise((r) => setTimeout(r, 25 * (i + 1)));
    }
  }
  throw lastError;
}

export function normalizePathForCompare(p) {
  return path.resolve(p).toLowerCase();
}

export function isPathInside(candidate, root) {
  const base = normalizePathForCompare(root).replace(/[\\/]+$/, '');
  const resolved = normalizePathForCompare(candidate);
  return resolved === base || resolved.startsWith(base + path.sep);
}

export async function prepareIpcParent(endpoint) {
  if (isNamedPipe(endpoint)) return;
  await mkdir(path.dirname(endpoint), { recursive: true });
}

export async function cleanupIpcEndpoint(endpoint) {
  if (isNamedPipe(endpoint)) return;
  await unlink(endpoint).catch((err) => {
    if (err?.code !== 'ENOENT') throw err;
  });
}

export async function finalizeIpcEndpoint() {
  // Named pipes use Pipe DACLs at creation; chmod is not applicable on Windows.
}

export async function probeIpcEndpoint(endpoint, timeoutMs = 1000) {
  if (!isNamedPipe(endpoint)) {
    try {
      await stat(endpoint);
    } catch {
      return false;
    }
  }
  return await new Promise((resolve) => {
    const sock = net.connect(endpoint);
    const done = (ok) => {
      try { sock.destroy(); } catch {}
      resolve(ok);
    };
    sock.setTimeout(timeoutMs, () => done(false));
    sock.once('connect', () => done(true));
    sock.once('error', () => done(false));
  });
}

/**
 * Connect to a Windows Named Pipe with brief retry on transient `ENOENT` / `EBUSY`
 * when the pipe server is rotating listener instances under burst load.
 */
function connectPipeWithRetry(pipePath, { maxAttempts = 25, delayMs = 40 } = {}) {
  return new Promise((resolve, reject) => {
    let attempt = 0;
    const tryOnce = () => {
      attempt++;
      const sock = net.connect(pipePath);
      const onConnect = () => {
        sock.removeListener('error', onError);
        resolve(sock);
      };
      const onError = (err) => {
        sock.removeListener('connect', onConnect);
        try { sock.destroy(); } catch {}
        if ((err?.code === 'ENOENT' || err?.code === 'EBUSY') && attempt < maxAttempts) {
          setTimeout(tryOnce, delayMs);
          return;
        }
        reject(err);
      };
      sock.once('connect', onConnect);
      sock.once('error', onError);
    };
    tryOnce();
  });
}

/**
 * Send one JSON request to the elevated PuppyOneTaskHelper service over its
 * Admin+SYSTEM-only Named Pipe (`\\.\pipe\puppyone-task-helper`).
 */
export function helperRequest(payload, { timeoutMs = 30000, pipePath = taskHelperPipe } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let buf = '';
    let sock = null;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { sock?.destroy(); } catch {}
      reject(new Error(`PuppyOneTaskHelper timed out on op=${payload.op}`));
    }, timeoutMs);

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { sock?.destroy(); } catch {}
      if (err) reject(err);
      else resolve(value);
    };

    connectPipeWithRetry(pipePath)
      .then((connected) => {
        if (settled) {
          try { connected.destroy(); } catch {}
          return;
        }
        sock = connected;
        sock.once('error', (err) =>
          finish(new Error(`PuppyOneTaskHelper unavailable (${pipePath}): ${err.message}`)),
        );
        sock.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          const nl = buf.indexOf('\n');
          if (nl < 0) return;
          const line = buf.slice(0, nl).trim();
          try {
            const parsed = JSON.parse(line);
            if (!parsed.ok) finish(new Error(parsed.error || `PuppyOneTaskHelper ${payload.op} failed`));
            else finish(null, parsed);
          } catch (err) {
            finish(err);
          }
        });
        sock.once('end', () => finish(new Error(`PuppyOneTaskHelper closed early on op=${payload.op}`)));
        sock.write(JSON.stringify(payload) + '\n');
      })
      .catch((err) => finish(new Error(`PuppyOneTaskHelper unavailable (${pipePath}): ${err.message}`)));
  });
}

/**
 * Spawn a process under a low-privilege local Windows account inside a named
 * Job Object via PuppyOneTaskHelper, returning a ChildProcess-compatible handle
 * (`stdin`, `stdout`, `stderr`, `pid`, `exitCode`, `kill()`, `on('exit'|'close'|'error')`).
 */
export function spawnViaHelper({ taskKey, username, executable, args = [], cwd = repoRoot, env = {}, desktopSession = false }) {
  const emitter = new EventEmitter();
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();

  emitter.stdin = stdin;
  emitter.stdout = stdout;
  emitter.stderr = stderr;
  emitter.pid = undefined;
  emitter.exitCode = null;
  emitter.killed = false;

  let ctrlSock = null;
  let inSock = null;
  let outSock = null;
  let errSock = null;
  let exited = false;
  let closePending = 3; // exit + stdout end + stderr end
  let finalCode = 1;

  const maybeClose = () => {
    closePending--;
    if (closePending <= 0) {
      emitter.emit('close', finalCode, null);
    }
  };

  let outEnded = false;
  let errEnded = false;
  const endStdout = () => {
    if (outEnded) return;
    outEnded = true;
    stdout.end();
    maybeClose();
  };
  const endStderr = () => {
    if (errEnded) return;
    errEnded = true;
    stderr.end();
    maybeClose();
  };

  const failEarly = (err) => {
    if (exited) return;
    exited = true;
    emitter.exitCode = 1;
    endStdout();
    endStderr();
    emitter.emit('error', err);
    emitter.emit('exit', 1, null);
    maybeClose();
  };

  emitter.kill = (signal = 'SIGKILL') => {
    emitter.killed = true;
    const mapped = signal === 'SIGSTOP' || signal === 'SIGCONT' ? signal : 'SIGKILL';
    void helperRequest({ op: 'signal', taskKey, signal: mapped }).catch(() => {});
    return true;
  };

  let ctrlBuf = '';

  connectPipeWithRetry(taskHelperPipe)
    .then((connected) => {
      ctrlSock = connected;
      ctrlSock.once('error', (err) => {
        failEarly(new Error(`PuppyOneTaskHelper spawn failed: ${err.message}`));
      });
      ctrlSock.on('data', (chunk) => {
        ctrlBuf += chunk.toString('utf8');
        while (true) {
          const nl = ctrlBuf.indexOf('\n');
          if (nl < 0) break;
          const line = ctrlBuf.slice(0, nl).trim();
          ctrlBuf = ctrlBuf.slice(nl + 1);
          if (!line) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (!msg.ok) {
            failEarly(new Error(msg.error || 'Helper spawn failed'));
            try { ctrlSock.destroy(); } catch {}
            return;
          }
          if (msg.event === 'spawned') {
            emitter.pid = msg.pid;
            Promise.all([
              connectPipeWithRetry(msg.stdinPipe, 5000),
              connectPipeWithRetry(msg.stdoutPipe, 5000),
              connectPipeWithRetry(msg.stderrPipe, 5000),
            ])
              .then(([inConn, outConn, errConn]) => {
                inSock = inConn;
                outSock = outConn;
                errSock = errConn;

                inSock.on('error', () => {});
                stdin.pipe(inSock);

                outSock.on('data', (d) => stdout.write(d));
                outSock.once('end', endStdout);
                outSock.once('error', endStdout);
                outSock.once('close', endStdout);

                errSock.on('data', (d) => stderr.write(d));
                errSock.once('end', endStderr);
                errSock.once('error', endStderr);
                errSock.once('close', endStderr);
              })
              .catch((err) => {
                failEarly(new Error(`PuppyOneTaskHelper IO pipe connect failed: ${err.message}`));
              });
          } else if (msg.event === 'exit') {
            if (!exited) {
              exited = true;
              finalCode = typeof msg.exitCode === 'number' ? msg.exitCode : 0;
              emitter.exitCode = finalCode;
              emitter.emit('exit', finalCode, null);
              maybeClose();
            }
            try { ctrlSock.destroy(); } catch {}
          }
        }
      });
      ctrlSock.once('close', () => {
        if (!exited) {
          exited = true;
          finalCode = 1;
          emitter.exitCode = 1;
          endStdout();
          endStderr();
          emitter.emit('exit', 1, null);
          maybeClose();
        }
      });
      ctrlSock.write(
        JSON.stringify({
          op: 'spawn',
          taskKey,
          username,
          executable,
          args,
          cwd,
          env,
          ...(desktopSession ? { desktopSession: true } : {}),
        }) + '\n',
      );
    })
    .catch((err) => {
      failEarly(new Error(`PuppyOneTaskHelper spawn failed: ${err.message}`));
    });

  return emitter;
}

export async function ensureControlState() {
  assertElevated('Workspace lifecycle requires platform control');
  const homesDir = path.win32.join(controlRoot, 'homes');
  await helperRequest({
    op: 'ensure_dirs',
    controlRoot,
    stateDir: controlStateDir,
    homesDir,
  });
}

export async function ensureRepoDirectory(root = repoRoot) {
  await helperRequest({
    op: 'ensure_dirs',
    repoRoot: root,
  });
  const info = await lstat(root);
  if (!info.isDirectory() || info.isSymbolicLink()) {
    throw new Error('Refusing symlink workspace root');
  }
}

export async function ensureLegacyRepoOwnership(root = repoRoot) {
  await ensureRepoDirectory(root);
  await helperRequest({
    op: 'create_account',
    taskKey: LEGACY_WORKER_TASK_KEY,
    username: LEGACY_WORKER_ACCOUNT,
    homeDir: path.win32.join(controlRoot, 'homes', 'legacy-worker'),
    sharedHome: false,
  });
}

export async function ensureWorkspaceFileAccount() {
  const homeDir = path.win32.join(controlRoot, 'homes', 'workspace');
  await helperRequest({
    op: 'create_account',
    taskKey: WORKSPACE_FILE_TASK_KEY,
    username: WORKSPACE_FILE_ACCOUNT,
    homeDir,
    sharedHome: false,
  });
  return { username: WORKSPACE_FILE_ACCOUNT, homeDir };
}

/** The streamer captures and controls the signed-in desktop, so it must run in that
 * session; the relay that starts it is SYSTEM in session 0, where there is no screen. */
export async function spawnScreenStreamer(executable, args) {
  const homeDir = path.win32.join(controlRoot, 'homes', 'screen');
  // One job per viewer: closing a screen must not end another viewer's stream.
  const taskKey = `workspace-screen-${process.pid}`;
  await helperRequest({
    op: 'create_account',
    taskKey,
    username: SCREEN_ACCOUNT,
    homeDir,
    sharedHome: false,
  });
  return spawnViaHelper({
    taskKey,
    username: SCREEN_ACCOUNT,
    executable,
    args,
    cwd: homeDir,
    env: windowsEssentialEnv(homeDir, SCREEN_ACCOUNT),
    desktopSession: true,
  });
}

export function shellHomeDir() {
  return path.win32.join(controlRoot, 'homes', 'shell');
}

export async function ensureTaskIdentity(task, { sharedHome = false } = {}) {
  const homes = path.win32.join(controlRoot, 'homes');
  const home = sharedHome ? shellHomeDir() : path.win32.join(homes, String(task.uid));
  const username = taskAccountName(task.uid);
  await helperRequest({
    op: 'create_account',
    taskKey: taskKeyFor(task.uid),
    username,
    homeDir: home,
    sharedHome,
  });
  return { home, username };
}

export async function cleanupTaskIdentity(task, home = null) {
  const username = taskAccountName(task.uid);
  await helperRequest({
    op: 'delete_account',
    taskKey: taskKeyFor(task.uid),
    username,
    homeDir: home || '',
  }).catch(() => {});
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export async function withControlLock(name, operation) {
  const lockFile = path.win32.join(controlStateDir, name);
  await mkdir(controlStateDir, { recursive: true });
  const deadline = Date.now() + 120_000;
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;
  const bootId = await currentBootId();

  while (true) {
    try {
      const fh = await open(lockFile, 'wx');
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, token, boot_id: bootId }) + '\n');
      } finally {
        await fh.close();
      }
      break;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let stale = false;
      try {
        const existing = JSON.parse(await readFile(lockFile, 'utf8'));
        if ((existing.boot_id && existing.boot_id !== bootId) || !isPidAlive(existing.pid)) {
          stale = true;
        }
      } catch {
        try {
          const info = await stat(lockFile);
          if (Date.now() - info.mtimeMs > 5000) stale = true;
        } catch {}
      }
      if (stale) {
        await unlink(lockFile).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('Workbench Git lock unavailable');
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  try {
    return await operation();
  } finally {
    try {
      const current = JSON.parse(await readFile(lockFile, 'utf8'));
      if (current?.token === token) await unlink(lockFile).catch(() => {});
    } catch {
      await unlink(lockFile).catch(() => {});
    }
  }
}

function windowsBasePath() {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const nodeDir = path.dirname(process.execPath);
  const gitDir = path.dirname(resolveRealGit());
  const parts = [
    puppyoneBinDir,
    nodeDir,
    gitDir,
    path.win32.join(systemRoot, 'System32'),
    systemRoot,
    path.win32.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
  ];
  return [...new Set(parts.filter(Boolean))].join(';');
}

export function windowsEssentialEnv(home, username = '') {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const temp = path.win32.join(home, 'tmp');
  return {
    SystemRoot: systemRoot,
    SYSTEMDRIVE: process.env.SystemDrive || 'C:',
    COMSPEC: process.env.ComSpec || path.win32.join(systemRoot, 'System32', 'cmd.exe'),
    PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC',
    ...(username ? { USERNAME: username } : {}),
    USERPROFILE: home,
    HOME: home,
    TEMP: temp,
    TMP: temp,
    APPDATA: path.win32.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.win32.join(home, 'AppData', 'Local'),
    Path: windowsBasePath(),
    PATH: windowsBasePath(),
  };
}

export function buildWorkerEnv({ home, extra = {}, username = '' }) {
  return {
    ...windowsEssentialEnv(home, username),
    NODE_ENV: 'production',
    PUPPYONE_AGENT_DIR: path.win32.join(home, 'pi'),
    PUPPYONE_AGENT_ROOT: agentRoot,
    PUPPYONE_REPO_ROOT: repoRoot,
    PUPPYONE_CONTROL_ROOT: controlRoot,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: repoRoot,
    ...extra,
  };
}

export function buildLegacyWorkerEnv() {
  const home = path.win32.join(controlRoot, 'homes', 'legacy-worker');
  return {
    ...windowsEssentialEnv(home, LEGACY_WORKER_ACCOUNT),
    NODE_ENV: 'production',
    PUPPYONE_AGENT_ROOT: agentRoot,
    PUPPYONE_REPO_ROOT: repoRoot,
    PUPPYONE_CONTROL_ROOT: controlRoot,
  };
}

export function buildShellEnv({ home, term, extra = {}, username = '' }) {
  return {
    ...windowsEssentialEnv(home, username),
    TERM: term || 'dumb',
    PUPPYONE_AGENT_ROOT: agentRoot,
    PUPPYONE_REPO_ROOT: repoRoot,
    PUPPYONE_CONTROL_ROOT: controlRoot,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: repoRoot,
    ...extra,
  };
}

export function spawnTaskWorker() {
  throw new Error('Cloud Pi worker has been retired; built-in Agents run inside PuppyOne Host');
}

export function spawnLegacyWorker() {
  throw new Error('Cloud Pi worker has been retired; built-in Agents run inside PuppyOne Host');
}

export function spawnTaskShell(task, value, { home, env }) {
  void mkdir(path.win32.join(home, 'tmp'), { recursive: true }).catch(() => {});
  const username = taskAccountName(task.uid);
  return spawnViaHelper({
    taskKey: taskKeyFor(task.uid),
    username,
    executable: process.execPath,
    args: [
      agentPath('workbench-shell-win.mjs'),
      Buffer.from(JSON.stringify(value)).toString('base64'),
    ],
    cwd: repoRoot,
    env: { USERNAME: username, ...env },
  });
}

export function spawnFileHelper() {
  // Ensure the low-privilege workspace file account exists synchronously before launch?
  // workbench-files.mjs awaits ensureWorkspaceFileAccount() before calling spawnFileHelper(),
  // or helper already has it created during initializeControlState / prepare.
  const home = path.win32.join(controlRoot, 'homes', 'workspace');
  return spawnViaHelper({
    taskKey: WORKSPACE_FILE_TASK_KEY,
    username: WORKSPACE_FILE_ACCOUNT,
    executable: process.execPath,
    args: [agentPath('workbench-files-win.mjs'), '--stream'],
    cwd: repoRoot,
    env: {
      ...windowsEssentialEnv(home, WORKSPACE_FILE_ACCOUNT),
      PUPPYONE_REPO_ROOT: repoRoot,
      PUPPYONE_AGENT_ROOT: agentRoot,
      PUPPYONE_CONTROL_ROOT: controlRoot,
    },
  });
}

export async function runSharedGitHelper(uid, payload, relay) {
  const username = taskAccountName(uid);
  const taskKey = taskKeyFor(uid);
  const home =
    uid === 1000
      ? path.win32.join(controlRoot, 'homes', 'workspace')
      : path.win32.join(controlRoot, 'homes', String(uid));
  if (uid === 1000) {
    await ensureWorkspaceFileAccount();
  }
  await mkdir(path.win32.join(home, 'tmp'), { recursive: true }).catch(() => {});

  const child = spawnViaHelper({
    taskKey,
    username,
    executable: process.execPath,
    args: [agentPath('workbench-git.mjs')],
    cwd: repoRoot,
    env: {
      ...windowsEssentialEnv(home),
      PUPPYONE_REPO_ROOT: repoRoot,
      PUPPYONE_AGENT_ROOT: agentRoot,
      PUPPYONE_CONTROL_ROOT: controlRoot,
      PUPPYONE_REAL_GIT: resolveRealGit(),
      ...relay?.transport,
    },
  });

  return await new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`Workbench Git ${payload.action} timed out`));
    }, 120000);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`Workbench Git ${payload.action} failed${stderr ? `: ${stderr.trim()}` : ''}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout));
      } catch (cause) {
        reject(cause);
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function signalTask(task, signal) {
  if (!['SIGKILL', 'SIGSTOP', 'SIGCONT'].includes(signal)) {
    throw new Error('Invalid task signal');
  }
  await helperRequest({
    op: 'signal',
    taskKey: taskKeyFor(task.uid),
    signal,
  });
}

export async function signalLegacyProcesses(signal) {
  await helperRequest({
    op: 'signal',
    taskKey: LEGACY_WORKER_TASK_KEY,
    signal,
  }).catch(() => {});
}

export function killProcessGroup(pid, force = false) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    execFileSync('taskkill.exe', ['/PID', String(pid), '/T', ...(force ? ['/F'] : [])], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 5000,
    });
    return true;
  } catch {
    try {
      process.kill(pid);
      return true;
    } catch {
      return false;
    }
  }
}

export function terminateChild(child, force = false) {
  if (!child) return;
  if (typeof child.kill === 'function' && child.pid) {
    killProcessGroup(child.pid, force);
  }
  try {
    child.kill();
  } catch {}
}

export function gitSafetyArgs(root) {
  return [
    '-c', `safe.directory=${root}`,
    '-c', `core.hooksPath=${nullDevice}`,
    '-c', 'core.fsmonitor=false',
    '-c', 'core.autocrlf=false',
    '-c', 'core.longpaths=true',
    '-c', 'core.filemode=false',
    '-c', 'commit.gpgSign=false',
    '-c', 'maintenance.auto=false',
    '-c', 'gc.auto=0',
    '-c', 'protocol.file.allow=never',
    '-c', 'protocol.ext.allow=never',
    '-c', 'http.followRedirects=false',
    '-c', 'credential.helper=',
  ];
}

export function gitConfigCoreLines(format) {
  return (
    `[core]\nrepositoryformatversion = ${format === 'sha256' ? 1 : 0}\nfilemode = false\nautocrlf = false\nlongpaths = true\nbare = false\n` +
    (format === 'sha256' ? '[extensions]\nobjectformat = sha256\n' : '') +
    '[user]\nname = Puppyone Agent\nemail = agent@puppyone.invalid\n'
  );
}

export function gitControlConfigLines(format) {
  return (
    `[core]\nrepositoryformatversion=${format === 'sha256' ? 1 : 0}\nbare=false\nfilemode=false\nautocrlf=false\nlongpaths=true\n` +
    (format === 'sha256' ? '[extensions]\nobjectformat=sha256\n' : '') +
    '[user]\nname=Puppyone Agent\nemail=agent@puppyone.invalid\n'
  );
}

export function buildGitEnv(transport = {}) {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const home = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const temp = process.env.TEMP || os.tmpdir();
  return {
    SystemRoot: systemRoot,
    SYSTEMDRIVE: process.env.SystemDrive || 'C:',
    PATH: process.env.PATH || process.env.Path || windowsBasePath(),
    Path: process.env.Path || process.env.PATH || windowsBasePath(),
    HOME: home,
    USERPROFILE: home,
    TEMP: temp,
    TMP: temp,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: 'NUL',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    ...transport,
  };
}

export function gitSpawnIdentity() {
  return {};
}

export async function chownIfElevated() {
  // NTFS inheritance from C:\workspace\repo governs file permissions.
}

export function defaultAllowedBinRoots(homeDir = defaultAgentHome) {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  return [
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.local'),
    systemAgentsBin,
    puppyoneBinDir,
    path.dirname(process.execPath),
    path.dirname(resolveRealGit()),
    path.win32.join(systemRoot, 'System32'),
  ];
}

export async function isExecutableFile(filePath) {
  try {
    await access(filePath, constants.R_OK);
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

export async function resolveAllowedBinary(binary, allowedBinRoots) {
  const hasExt = /\.[A-Za-z0-9]+$/.test(binary);
  const exts = hasExt ? [''] : ['.exe', '.cmd', '.bat', ''];
  for (const dir of allowedBinRoots) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, binary + ext);
      if (await isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Node 22 rejects spawning `.cmd`/`.bat` with `shell: false` (CVE-2024-27980).
 * For npm-generated `.cmd` shims, resolve the underlying JS entry and launch it
 * directly via `node.exe` so `shell: false` stays strictly enforced.
 */
export function prepareSpawnInvocation(resolvedBinary, args) {
  if (!/\.(cmd|bat)$/i.test(resolvedBinary)) {
    return { command: resolvedBinary, args };
  }
  try {
    const content = readFileSync(resolvedBinary, 'utf8');
    const match = content.match(/%~?dp0%?\\?([^"\r\n]+\.(?:m?js|cjs))/i);
    if (match) {
      const target = path.resolve(path.dirname(resolvedBinary), match[1]);
      if (existsSync(target)) {
        return { command: process.execPath, args: [target, ...args] };
      }
    }
  } catch {}
  return {
    command: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
    args: ['/d', '/s', '/c', resolvedBinary, ...args],
  };
}

export function assertUnprivilegedGitIdentity() {
  if (isElevated()) {
    throw new Error('Invalid workbench Git file identity: elevated token refused');
  }
}

export async function setReadOnlyDirectory(dirPath) {
  await helperRequest({ op: 'set_readonly_dir', path: dirPath });
}

export async function ensureReadOnlyMetadataLock(headPath) {
  await helperRequest({ op: 'lock_head', headPath });
  return true;
}

export function desktopEnvFlags(cuaSocket) {
  return {
    PUPPYONE_DESKTOP_ENABLED: '1',
    PUPPYONE_DESKTOP: '1',
    PUPPYONE_CUA_SOCKET: cuaSocket,
    CUA_DRIVER_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
  };
}

export function tempRootDir() {
  return os.tmpdir();
}

export function childIdentityForAgent() {
  return {};
}

export function compileTaskHelperBinary(outputPath) {
  const source = fileURLToPath(new URL('./win32/PuppyOneTaskHelper.cs', import.meta.url));
  const csc = path.win32.join(
    process.env.SystemRoot || 'C:\\Windows',
    'Microsoft.NET',
    'Framework64',
    'v4.0.30319',
    'csc.exe',
  );
  if (!existsSync(csc)) {
    throw new Error(`Windows .NET csc.exe not found at ${csc}`);
  }
  execFileSync(
    csc,
    [
      '/nologo',
      '/optimize+',
      '/target:exe',
      '/r:System.ServiceProcess.dll',
      '/r:System.Web.Extensions.dll',
      `/out:${outputPath}`,
      source,
    ],
    { stdio: 'pipe', encoding: 'utf8', windowsHide: true },
  );
  return outputPath;
}
