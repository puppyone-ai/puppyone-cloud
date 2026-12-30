/**
 * Keeps this cloud computer's PuppyOne Host running (ADR-025 decision A).
 *
 * The `host` layer installs `/usr/local/bin/puppyone-host-start`; until it is
 * there (an older image, or the layer is still installing) there is nothing
 * to start and this looks again. The launcher exits 75 while the Cloud has not
 * handed the machine its deployment (with the one-time enrollment code); any
 * other exit is a Host that stopped, started again with a growing pause. The
 * Host runs as the Agent user (UID 1000), never as root.
 */
import { execFileSync, spawn } from 'node:child_process';
import { join } from 'node:path';
import { access, constants, mkdir, chmod, chown, writeFile, rm } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const HOST_LAUNCHER = '/usr/local/bin/puppyone-host-start';
export const HOST_USER = { uid: 1000, gid: 1000, home: '/home/node' };
const WAITING = 75;

export function superviseHost({
  launcher = HOST_LAUNCHER,
  user = HOST_USER,
  lookAgainMs = 15_000,
  backoffMs = 250,
  ready = null,
} = {}) {
  let child = null;
  let timer = null;
  let stopping = false;
  let failures = 0;

  // Waiting holds nothing open: the machine's entrypoint lives on its own.
  const later = (ms) => {
    if (!stopping) timer = setTimeout(() => { void start(); }, ms).unref();
  };

  const start = async () => {
    if (stopping) return;
    try {
      if (ready && !await ready()) {
        later(1000);
        return;
      }
      await access(launcher, constants.X_OK);
    } catch {
      later(lookAgainMs);
      return;
    }
    if (stopping) return;
    const started = Date.now();
    const options = { stdio: ['ignore', 'inherit', 'inherit'] };
    if (user) {
      options.uid = user.uid;
      options.gid = user.gid;
      options.env = { ...process.env, HOME: user.home, USER: 'node' };
    }
    const restart = (code) => {
      child = null;
      if (stopping) return;
      if (code === WAITING) {
        failures = 0;
        later(lookAgainMs);
        return;
      }
      failures = Date.now() - started > 30_000 ? 0 : failures + 1;
      later(Math.min(30_000, backoffMs * 2 ** Math.min(failures, 7)));
    };
    try {
      const running = spawn(launcher, [], options);
      child = running;
      // Node emits close after exit *or* a failed spawn. One scheduling
      // point also prevents an error + exit pair from starting two Hosts.
      running.once('error', error => {
        console.error('PuppyOne Host could not start:', error.message);
      });
      running.once('close', restart);
    } catch (error) {
      console.error('PuppyOne Host could not start:', error.message);
      restart(null);
    }
  };

  void start();
  return {
    stop() {
      if (stopping) return;
      stopping = true;
      clearTimeout(timer);
      if (child) child.kill('SIGTERM');
    },
  };
}

// Only a split executor requires a separate workspace mount receipt.
// Keep device keys on its private volume, outside the shared project mount.
const BOOT_DIR = '/run/puppyone-host';
async function mountHostData(source) {
  const target = '/var/lib/puppyone-host';
  await mkdir(source, {recursive: true, mode: 0o700});
  await chmod(source, 0o700);
  await chown(source, HOST_USER.uid, HOST_USER.gid);
  await mkdir(target, {recursive: true, mode: 0o700});
  execFileSync('mount', ['--bind', source, target]);
}

async function hasReceipt(root, name) {
  try {
    await access(join(root, name));
    return true;
  } catch {
    return false;
  }
}

export async function prepareImageHost(env, source, {
  root = BOOT_DIR, launcher = HOST_LAUNCHER, mount = mountHostData,
} = {}) {
  const combined = env.PUPPYONE_WORKBENCH_KIND === 'project_host' &&
    env.PUPPYONE_COMPUTER_ROLE === 'combined' && env.PUPPYONE_WORKSPACE_MOUNT_MODE === 'local' &&
    env.PUPPYONE_PERSIST_HOME === '1';
  if ((!combined && env.PUPPYONE_WORKBENCH_KIND !== 'personal_agent') ||
      env.PUPPYONE_TASK_INTERNET !== 'open' || !hostEnabled(env)) return false;
  try {
    await access(launcher, constants.X_OK);
    await mkdir(root, {recursive: true, mode: 0o700});
    await rm(join(root, 'mounted'), {force: true});
    await rm(join(root, 'prepared'), {force: true});
    await rm(join(root, 'combined'), {force: true});
    await mount(source);
    await writeFile(join(root, 'prepared'), '', {mode: 0o600});
    if (combined) {
      await markHostMounted(root);
      await writeFile(join(root, 'combined'), '', {mode: 0o600});
    }
    return true;
  } catch (error) {
    // Older images and missing optional Host assets must not block files.
    console.warn('PuppyOne Host bootstrap unavailable', error.code);
    return false;
  }
}

export async function markHostMounted(root = BOOT_DIR) {
  if (!await hasReceipt(root, 'prepared')) return false;
  await writeFile(join(root, 'mounted'), '', {mode: 0o600});
  return true;
}

export async function imageHostReady(root = BOOT_DIR) {
  return await hasReceipt(root, 'prepared') && await hasReceipt(root, 'mounted');
}

export async function combinedHostReady(root = BOOT_DIR) {
  return await hasReceipt(root, 'combined') && await imageHostReady(root);
}

function hostEnabled(env) {
  return (env.PUPPYONE_SANDBOX_FEATURES || '').split(',').some(s => s.trim() === 'puppyone_host');
}

// A Sprites v1 project computer is also its owner's execution machine.
// In split deployments the project file server must never run an Agent.
export function superviseComputerHost(env = process.env, start = superviseHost) {
  const kind = env.PUPPYONE_WORKBENCH_KIND;
  // Old images may omit the role. Explicit roles always win.
  const role = env.PUPPYONE_COMPUTER_ROLE ??
    (kind === 'personal_agent' ? 'personal_executor' :
      env.PUPPYONE_SPRITES_API_VERSION === 'v1' ? 'combined' : 'files_only');
  const single = role === 'combined' && kind === 'project_host';
  const personal = role === 'personal_executor' && kind === 'personal_agent';
  if ((!single && !personal) || !hostEnabled(env)) return null;
  const host = start(single ? {} : {ready: imageHostReady});
  if (host?.stop) {
    process.once('SIGTERM', host.stop);
    process.once('SIGINT', host.stop);
  }
  return host;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = superviseHost();
  process.once('SIGTERM', () => host.stop());
  process.once('SIGINT', () => host.stop());
}
