/** Sprites Service: durable mounts, role-aware UID 1000 egress firewall, file service, and v1 layers helper. */
import { existsSync, writeFileSync } from 'node:fs';
import { chmod, lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { egressRules } from './sprites-egress.mjs';
import { superviseFiles } from './workbench-files-supervisor.mjs';
import { prepareImageHost, superviseComputerHost } from './host-supervisor.mjs';
import { screenAutostart, superviseScreen } from './screen/supervisor.mjs';

export const LAYERS_RUN_SCRIPT = fileURLToPath(new URL('./layers/run.mjs', import.meta.url));

export function shouldStartLayersHelper(env = process.env, { runScriptExists = existsSync(LAYERS_RUN_SCRIPT) } = {}) {
  return (env.PUPPYONE_SPRITES_API_VERSION || '').trim().toLowerCase() === 'v1' && Boolean(runScriptExists);
}

/** The helper is optional: a failure here must never keep the file service from
 * reporting ready, so it is loaded lazily and every error is only logged. */
export async function startLayersHelper({ load = () => import('./layers/helper.mjs') } = {}) {
  try {
    const { createLayersHelper } = await load();
    const helper = createLayersHelper();
    await helper.start();
    const stopHelper = () => {
      void helper.close().catch(() => {});
    };
    process.once('SIGTERM', stopHelper);
    process.once('SIGINT', stopHelper);
    return helper;
  } catch (error) {
    console.error('PuppyOne layers helper failed to start:', error?.message || error);
    return null;
  }
}

export const SPRITES_WORKSPACE_SRC = '/var/lib/puppyone/workspace';
export const SPRITES_CONTROL_SRC = '/var/lib/puppyone/control';
export const SPRITES_HOME_SRC = '/var/lib/puppyone/home';
// Written once the first boot has copied creation-time files into the persistent home.
export const SPRITES_HOME_SEEDED = '/var/lib/puppyone/.home-seeded';
export const SPRITES_READY_FILE = '/run/puppyone-sprites-ready';

/**
 * Render nftables UID 1000 egress rules for Sprites 2.
 *
 * Reuses ``sprites-egress.mjs`` so UID 1000 can always reach local model/Git relays
 * and Chromium CDP (127.0.0.1:9222), can NEVER reach root-only export ports
 * (127.0.0.1:{2049,2222,2223}) or RFC1918/CGNAT/link-local/ULA internal
 * networks (including Sprites internal mesh routes), and reaches public
 * internet only when ``PUPPYONE_TASK_INTERNET=open``.
 */
export function spritesEgressRules(internetMode, { tableExists = false } = {}) {
  const prefix = tableExists ? 'delete table inet puppyone_task_egress\n' : '';
  return prefix + egressRules(internetMode);
}

/**
 * Resolve durable bind-mount pairs for this Sprite boot.
 */
export function resolveSpritesLayout(env = process.env) {
  const mountMode = (env.PUPPYONE_WORKSPACE_MOUNT_MODE || 'local').trim();
  const persistHome =
    env.PUPPYONE_PERSIST_HOME === '1' ||
    (env.PUPPYONE_WORKBENCH_KIND || '').trim() === 'personal_agent';
  const mounts = [
    { source: SPRITES_WORKSPACE_SRC, target: '/workspace', mode: 0o755 },
    { source: SPRITES_CONTROL_SRC, target: '/run/puppyone-workbench', mode: 0o711 },
  ];
  if (persistHome) {
    mounts.push({
      source: SPRITES_HOME_SRC,
      target: '/home/node',
      mode: 0o755,
      owner: '1000:1000',
      seedMarker: SPRITES_HOME_SEEDED,
    });
  }
  return {
    mountMode,
    persistHome,
    prepareEmptyRepoMountpoint: mountMode === 'fly_host_export',
    mounts,
  };
}

/**
 * Files installed into /home/node before the first boot (the computer-use skills,
 * ~/.cua-driver) would be hidden by the bind mount of the persistent home.
 * Copy them into the mount source once, without overwriting anything there.
 */
export function seedMountSource(item, { run = execFileSync, exists = existsSync, write = writeFileSync } = {}) {
  if (exists(item.seedMarker)) return false;
  try {
    run('cp', ['-a', '-n', `${item.target}/.`, `${item.source}/`]);
  } catch (error) {
    console.error('Seeding the persistent home failed:', error?.message || error);
    return false;
  }
  write(item.seedMarker, '', { mode: 0o600 });
  return true;
}

async function placeholder(filePath, mode) {
  try {
    await writeFile(filePath, '', { flag: 'wx', mode });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  const info = await lstat(filePath);
  if (!info.isFile() || info.uid !== 0 || (info.mode & 0o777) !== mode) {
    throw new Error('Unsafe Sprites management mount target');
  }
  return info;
}

/**
 * Seal ``/.sprite/api.sock`` away from UID 1000 whenever the host runtime binds it.
 * Sprites 2 OCI images may omit ``/.sprite/api.sock``; skip cleanly when absent.
 */
async function sealManagementSocketIfPresent() {
  let socketStat;
  try {
    socketStat = await lstat('/.sprite/api.sock');
  } catch (error) {
    if (error.code === 'ENOENT') return;
    throw error;
  }
  const managementDirectory = await lstat('/.sprite');
  if (!managementDirectory.isDirectory() || managementDirectory.uid !== 0 || (managementDirectory.mode & 0o022)) {
    throw new Error('Sprites management directory must be root-owned and not user-writable');
  }
  const privateDirectory = '/run/puppyone-sprites';
  await mkdir(privateDirectory, { recursive: true, mode: 0o700 });
  const privateStat = await lstat(privateDirectory);
  if (!privateStat.isDirectory() || privateStat.uid !== 0 || (privateStat.mode & 0o077)) {
    throw new Error('Sprites private management directory must be root-only');
  }
  const managementSocket = `${privateDirectory}/api.sock`;
  if (spawnSync('mountpoint', ['-q', managementSocket]).status !== 0) {
    if (!socketStat.isSocket()) {
      throw new Error('Sprites management endpoint must be a Unix socket');
    }
    await placeholder(managementSocket, 0o600);
    execFileSync('mount', ['--bind', '/.sprite/api.sock', managementSocket]);
  }
  if (!(await lstat(managementSocket)).isSocket()) {
    throw new Error('Sprites private management endpoint must be a Unix socket');
  }
  const blocked = `${privateDirectory}/blocked`;
  const mask = await placeholder(blocked, 0o000);
  const exposed = await lstat('/.sprite/api.sock');
  if (exposed.dev !== mask.dev || exposed.ino !== mask.ino) {
    execFileSync('mount', ['--bind', blocked, '/.sprite/api.sock']);
  }
}

export function installTaskFirewall(env) {
  const tableExists = spawnSync('nft', ['list', 'table', 'inet', 'puppyone_task_egress']).status === 0;
  execFileSync('nft', ['-f', '-'], {
    input: spritesEgressRules(env.PUPPYONE_TASK_INTERNET, { tableExists }),
    stdio: ['pipe', 'inherit', 'inherit'],
  });
}

export async function bootSpritesInit(env = process.env) {
  if (process.getuid() !== 0) throw new Error('Sprites service requires root');

  if (env.PUPPYONE_SINGLE_IMAGE === '1' && env.PUPPYONE_COMPUTER_ROLE !== 'combined') {
    throw new Error('Single image requires the combined computer role');
  }
  await sealManagementSocketIfPresent();

  installTaskFirewall(env);

  const layout = resolveSpritesLayout(env);
  for (const item of layout.mounts) {
    await mkdir(item.source, { recursive: true });
    await chmod(item.source, item.mode);
    await mkdir(item.target, { recursive: true });
    if (item.owner) {
      execFileSync('chown', [item.owner, item.source]);
    }
    if (spawnSync('mountpoint', ['-q', item.target]).status !== 0) {
      if (item.seedMarker) seedMountSource(item);
      execFileSync('mount', ['--bind', item.source, item.target]);
    }
  }
  if (layout.prepareEmptyRepoMountpoint) {
    await mkdir('/workspace/repo', { recursive: true, mode: 0o755 });
  }
  await mkdir('/home/node', { recursive: true });
  execFileSync('chown', ['1000:1000', '/home/node']);

  const legacy = env.PUPPYONE_SPRITES_API_VERSION === 'v1';
  const hostReady = legacy || await prepareImageHost(env, '/var/lib/puppyone/host');
  if (!hostReady && env.PUPPYONE_COMPUTER_ROLE === 'combined') {
    throw new Error('Single requires a working Server launcher and private identity directory');
  }
  await superviseFiles();
  if (shouldStartLayersHelper(env)) await startLayersHelper();
  if (hostReady) superviseComputerHost(env);
  await writeFile(SPRITES_READY_FILE, await readFile('/proc/sys/kernel/random/boot_id'), {
    mode: 0o600,
  });

  // Interactive desktops start on demand, independently of file readiness.
  if (screenAutostart()) await superviseScreen();
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await bootSpritesInit(process.env);
}
