/**
 * POSIX (Linux / macOS) guest platform adapter.
 *
 * Preserves every existing Linux path, UID/GID drop (`setpriv`), Unix socket,
 * `flock`, `chattr`/`mount` HEAD lock, and `/proc` + `pidfd` process control
 * verbatim so existing Linux Cloud Computers experience zero behavior change.
 */
import { execFile, spawn } from 'node:child_process';
import { constants, readFileSync } from 'node:fs';
import {
  access,
  chmod,
  chown,
  lstat,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const family = process.platform === 'darwin' ? 'macos' : 'linux';
export const isWindows = false;
export const nodeBin = 'node';
export const agentRoot = '/opt/puppyone-agent';
export const repoRoot = '/workspace/repo';
export const controlRoot = '/run/puppyone-workbench';
export const controlStateDir = `${controlRoot}/control`;
export const filesIpcEndpoint = `${controlRoot}/files.sock`;
export const execRunDir = controlRoot;
export const execIpcEndpoint = `${execRunDir}/exec.sock`;
export const execPidFile = `${execRunDir}/execd.pid`;
export const layersStateDir = '/opt/puppyone/layers';
export const layersLogDir = '/var/log/puppyone/layers';
export const layersLockFile = '/run/puppyone-layers/install.lock';
export const layersHelperIpcEndpoint = '/run/puppyone-layers/helper.sock';
export const defaultAgentHome = '/home/node';
export const systemAgentsBin = '/opt/puppyone/agents/bin';
export const gitBin = '/usr/bin/git';
export const nullDevice = '/dev/null';
export const pathDelimiter = ':';

export function agentPath(...parts) {
  return path.posix.join(agentRoot, ...parts);
}

export function defaultAgentTempDir() {
  return '/tmp/puppyone-agent';
}

export function defaultCargoTargetDir() {
  return '/tmp/cargo-target';
}

export function isElevated() {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

export function assertElevated(message = 'Operation requires platform control') {
  if (!isElevated()) {
    throw new Error(message);
  }
}

export function applyUmask(mask = 0o002) {
  if (typeof process.umask === 'function') {
    process.umask(mask);
  }
}

export function isNamedPipe() {
  return false;
}

export function currentBootIdSync(bootIdFile = '/proc/sys/kernel/random/boot_id') {
  try {
    return readFileSync(bootIdFile, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

export async function currentBootId() {
  return (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim();
}

export async function atomicRename(src, dst) {
  await rename(src, dst);
}

export function normalizePathForCompare(p) {
  return path.resolve(p);
}

export function isPathInside(candidate, root) {
  const base = path.resolve(root);
  const resolved = path.resolve(candidate);
  return resolved === base || resolved.startsWith(base + path.sep);
}

export async function prepareIpcParent(endpoint, mode = 0o700) {
  await mkdir(path.dirname(endpoint), { recursive: true, mode });
}

export async function cleanupIpcEndpoint(endpoint) {
  await unlink(endpoint).catch((err) => {
    if (err?.code !== 'ENOENT') throw err;
  });
}

export async function finalizeIpcEndpoint(endpoint, mode = 0o600) {
  await chmod(endpoint, mode);
}

export async function probeIpcEndpoint(endpoint, timeoutMs = 1000) {
  try {
    const info = await stat(endpoint);
    if (!info.isSocket()) return false;
  } catch {
    return false;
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

export async function ensureControlState() {
  assertElevated('Workspace lifecycle requires platform control');
  const parent = await lstat('/run');
  if (!parent.isDirectory() || parent.uid !== 0 || parent.mode & 0o022) {
    throw new Error('Unprotected workspace control parent');
  }
  for (const [directory, mode] of [[controlRoot, 0o711], [controlStateDir, 0o700]]) {
    try {
      await mkdir(directory, { mode });
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
    const info = await lstat(directory);
    if (!info.isDirectory() || info.isSymbolicLink() || info.uid !== 0) {
      throw new Error('Unprotected workspace control state');
    }
    await chmod(directory, mode);
  }
}

export async function ensureRepoDirectory(root = repoRoot) {
  await mkdir(root, { recursive: true });
  const handle = await open(root, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try {
    await handle.chown(1000, 1000);
    await handle.chmod(0o2770);
  } finally {
    await handle.close();
  }
}

export async function ensureLegacyRepoOwnership(root = repoRoot) {
  await mkdir(root, { recursive: true });
  await chown(root, 1000, 1000);
}

export function shellHomeDir() {
  return `${controlRoot}/homes/shell`;
}

export async function ensureTaskIdentity(task, { sharedHome = false } = {}) {
  const homes = `${controlRoot}/homes`;
  const home = sharedHome ? shellHomeDir() : `${homes}/${task.uid}`;
  await mkdir(homes, { recursive: true });
  await chmod(homes, 0o711);
  await mkdir(home, { recursive: true });
  await chown(home, 1000, sharedHome ? 1000 : task.uid);
  await chmod(home, 0o700);
  return { home, username: null };
}

export async function cleanupTaskIdentity(task, home = null) {
  const asFileUser = (command, args) =>
    new Promise((resolve) =>
      execFile(
        command,
        args,
        { uid: 1000, gid: task.uid, timeout: 60000, env: { PATH: '/usr/bin:/bin' } },
        () => resolve(),
      ),
    );
  if (home) {
    await asFileUser('chmod', ['-R', 'u+rwX', '--', home]);
    await asFileUser('find', [home, '-mindepth', '1', '-delete']);
    await rmdir(home).catch(() => undefined);
  }
}

export async function withControlLock(name, operation) {
  const lock = spawn(
    'flock',
    ['-x', '-w', '120', `${controlStateDir}/${name}`, 'node', '-e', 'process.stdout.write("ready\\n"); process.stdin.resume()'],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  try {
    await new Promise((resolve, reject) => {
      lock.once('error', reject);
      lock.once('exit', () => reject(new Error('Workbench Git lock unavailable')));
      lock.stdout.once('data', resolve);
    });
    return await operation();
  } finally {
    lock.stdin.end();
    if (lock.exitCode === null) await new Promise((resolve) => lock.once('exit', resolve));
  }
}

export function spawnTaskWorker(task, { home, env }) {
  return spawn(
    'setpriv',
    ['--no-new-privs', '--inh-caps=-all', '--ambient-caps=-all', 'node', agentPath('worker.mjs')],
    {
      cwd: repoRoot,
      uid: 1000,
      gid: task.uid,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    },
  );
}

export function spawnLegacyWorker({ env }) {
  return spawn('node', [agentPath('worker.mjs')], {
    cwd: repoRoot,
    uid: 1000,
    gid: 1000,
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
}

export function spawnTaskShell(task, value, { home, env }) {
  return spawn(
    'setpriv',
    [
      '--no-new-privs',
      '--inh-caps=-all',
      '--ambient-caps=-all',
      'python3',
      '-u',
      agentPath('workbench-shell.py'),
      Buffer.from(JSON.stringify(value)).toString('base64'),
    ],
    {
      cwd: repoRoot,
      uid: 1000,
      gid: task.uid,
      stdio: ['pipe', 'pipe', 'pipe'],
      env,
    },
  );
}

export function spawnFileHelper() {
  return spawn('python3', ['-u', agentPath('workbench-files.py'), '--stream'], {
    uid: 1000,
    gid: 1000,
    cwd: repoRoot,
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
  });
}

export async function runSharedGitHelper(uid, payload, relay) {
  return await new Promise((resolve, reject) => {
    const child = execFile(
      'node',
      [agentPath('workbench-git.mjs')],
      {
        uid: 1000,
        gid: uid,
        timeout: 120000,
        maxBuffer: 1024 * 1024,
        env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: '/home/node', ...relay?.transport },
      },
      (error, stdout) => {
        if (error) reject(new Error(`Workbench Git ${payload.action} failed`));
        else {
          try {
            resolve(JSON.parse(stdout));
          } catch (cause) {
            reject(cause);
          }
        }
      },
    );
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function signalTask(task, signal) {
  if (!['SIGKILL', 'SIGSTOP', 'SIGCONT'].includes(signal)) {
    throw new Error('Invalid task signal');
  }
  await execFileAsync('python3', [agentPath('workbench-signals.py'), String(task.uid), signal], {
    uid: 0,
    gid: 0,
    timeout: 15000,
    maxBuffer: 8192,
    env: { PATH: '/usr/local/bin:/usr/bin:/bin' },
  });
}

export async function signalLegacyProcesses(signal, { keepPid = null } = {}) {
  for (let attempt = 0; attempt < 8; attempt++) {
    let found = false;
    for (const name of await readdir('/proc')) {
      if (!/^\d+$/.test(name)) continue;
      if (keepPid && Number(name) === keepPid) continue;
      try {
        const status = await readFile(`/proc/${name}/status`, 'utf8');
        if (!/^Uid:\s+1000\s/m.test(status) || /^State:\s+[Zt]\b/m.test(status)) continue;
        if (signal === 'SIGSTOP' && /^State:\s+T\b/m.test(status)) continue;
        process.kill(Number(name), signal);
        found = true;
      } catch (error) {
        if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error;
      }
    }
    if (!found || signal === 'SIGCONT') return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  if (signal === 'SIGSTOP') throw new Error('Could not freeze workspace writers');
}

export function killProcessGroup(pid, force = false) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const sig = force ? 'SIGKILL' : 'SIGTERM';
  let signaled = false;
  try { process.kill(-pid, sig); signaled = true; } catch {}
  try { process.kill(pid, sig); signaled = true; } catch {}
  return signaled;
}

export function terminateChild(child, force = false) {
  if (!child) return;
  try {
    child.kill(force ? 'SIGKILL' : 'SIGTERM');
  } catch {}
}

export function gitSafetyArgs(root) {
  return [
    '-c', `safe.directory=${root}`,
    '-c', `core.hooksPath=${nullDevice}`,
    '-c', 'core.fsmonitor=false',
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
    `[core]\nrepositoryformatversion = ${format === 'sha256' ? 1 : 0}\nfilemode = true\nbare = false\n` +
    (format === 'sha256' ? '[extensions]\nobjectformat = sha256\n' : '') +
    '[user]\nname = Puppyone Agent\nemail = agent@puppyone.invalid\n'
  );
}

export function gitControlConfigLines(format) {
  return (
    `[core]\nrepositoryformatversion=${format === 'sha256' ? 1 : 0}\nbare=false\nfilemode=true\n` +
    (format === 'sha256' ? '[extensions]\nobjectformat=sha256\n' : '') +
    '[user]\nname=Puppyone Agent\nemail=agent@puppyone.invalid\n'
  );
}

export function buildGitEnv(transport = {}) {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/home/node',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_OPTIONAL_LOCKS: '0',
    ...transport,
  };
}

export function gitSpawnIdentity() {
  return isElevated() ? { uid: 1000, gid: 1000 } : {};
}

export async function chownIfElevated(filePath) {
  if (isElevated()) {
    await chown(filePath, 1000, 1000);
  }
}

export function buildWorkerEnv({ home, extra = {} }) {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    NODE_ENV: 'production',
    PUPPYONE_AGENT_DIR: `${home}/pi`,
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: repoRoot,
    ...extra,
  };
}

export function buildLegacyWorkerEnv() {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: '/home/node',
    NODE_ENV: 'production',
  };
}

export function buildShellEnv({ home, term, extra = {} }) {
  return {
    PATH: '/usr/local/bin:/usr/bin:/bin',
    HOME: home,
    TERM: term || 'dumb',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'safe.directory',
    GIT_CONFIG_VALUE_0: repoRoot,
    ...extra,
  };
}

export function defaultAllowedBinRoots(homeDir = defaultAgentHome) {
  return [
    path.join(homeDir, '.local', 'bin'),
    systemAgentsBin,
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
}

export async function isExecutableFile(filePath) {
  try {
    await access(filePath, constants.X_OK);
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

export async function resolveAllowedBinary(binary, allowedBinRoots) {
  for (const dir of allowedBinRoots) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    if (await isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

export function prepareSpawnInvocation(resolvedBinary, args) {
  return { command: resolvedBinary, args };
}

export function assertUnprivilegedGitIdentity(validTaskUidFn) {
  if (process.getuid() !== 1000 && !validTaskUidFn(process.getuid())) {
    throw new Error('Invalid workbench Git file identity');
  }
}

export async function setReadOnlyDirectory(dirPath) {
  await chmod(dirPath, 0o555);
}

export function desktopEnvFlags(cuaSocket) {
  return {
    DISPLAY: ':1',
    PUPPYONE_DESKTOP_ENABLED: '1',
    PUPPYONE_DESKTOP: '1',
    PUPPYONE_CUA_SOCKET: cuaSocket,
    CUA_DRIVER_TELEMETRY: '0',
    DO_NOT_TRACK: '1',
  };
}

export function tempRootDir() {
  return '/tmp';
}

export function resolveRealGit() {
  return gitBin;
}

export function childIdentityForAgent() {
  return isElevated() ? { uid: 1000, gid: 1000 } : {};
}

export async function ensureReadOnlyMetadataLock() {
  return false; // POSIX uses chattr/bind-mount in workbench-head-lock.mjs
}
