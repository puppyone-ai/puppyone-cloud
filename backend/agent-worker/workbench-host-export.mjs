/**
 * Tier 2 (fly_host_export): Project Host VM exporter & Agent VM kernel-NFSv4/SSHFS mounter.
 *
 * Security invariants:
 * - Only root (via backend-authenticated workbench-lifecycle.mjs) invokes these actions.
 * - On the Project Host VM, nfs-ganesha binds strictly to 127.0.0.1:2049 (never 6pn/public).
 * - Host sshd listens strictly on the Fly 6pn private IPv6 (fdaa::/16) and accepts ONLY
 *   per-Agent Ed25519 keys restricted to `permitopen="127.0.0.1:2049"` + `ForceCommand /bin/false`
 *   (or `internal-sftp -d /workspace/repo` when protocol === 'sshfs').
 * - On the Agent VM, the client Ed25519 private key is generated in root-only 0700 storage and
 *   never leaves the VM; the Host VM's exact Ed25519 host key is pinned via StrictHostKeyChecking=yes.
 * - fly-egress.mjs blocks UID 1000 from reaching both fc00::/7 and 127.0.0.1:{2049,2222,2223}.
 */

import { execFile, spawn } from 'node:child_process';
import { constants as fsConstants } from 'node:fs';
import {
  chmod,
  lstat,
  mkdir,
  readFile,
  rename,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { ROOT } from './git.mjs';
import { STATE, UUID, initializeControlState } from './workbench-state.mjs';

const execFileAsync = promisify(execFile);

export const EXPORT_ROOT = '/run/puppyone-workbench/export';
export const EXPORT_KEYS_DIR = `${EXPORT_ROOT}/keys`;
export const NFS_PORT = 2049;
export const TUNNEL_SSH_PORT = 2223;
export const SFTP_SSH_PORT = 2222;
export const TUNNEL_SSH_USER = 'puppyone-export';
export const SFTP_SSH_USER = 'node';
export const EXPORT_PSEUDO = '/repo';
export const SUPPORTED_PROTOCOLS = Object.freeze(['nfs_ganesha', 'sshfs']);
export const SUPPORTED_TRANSPORTS = Object.freeze(['fly_6pn', 'sprites_internal']);

const ED25519_PUB_RE = /^ssh-ed25519 [A-Za-z0-9+/]{32,128}={0,2}(?: [^\r\n]{1,128})?$/;
const SAFE_AGENT_ID_RE = /^[a-zA-Z0-9._-]{1,128}$/;
const SPRITES_INTERNAL_HOST_RE =
  /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?--[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:--[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)?\.sprite\.internal$/;

export function isFlyPrivateIpv6(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim().toLowerCase();
  if (!trimmed.startsWith('fdaa:')) return false;
  return net.isIPv6(trimmed);
}

export function isSpritesInternalHost(value) {
  if (typeof value !== 'string') return false;
  return SPRITES_INTERNAL_HOST_RE.test(value.trim().toLowerCase());
}

export function validateTransport(transport) {
  const value = (transport || 'fly_6pn').trim();
  if (!SUPPORTED_TRANSPORTS.includes(value)) {
    throw new Error(`Unsupported host export transport: ${value}`);
  }
  return value;
}

export function validateProtocol(protocol) {
  const value = (protocol || 'nfs_ganesha').trim();
  if (!SUPPORTED_PROTOCOLS.includes(value)) {
    throw new Error(`Unsupported fly_host_export protocol: ${value}`);
  }
  return value;
}

export function validateEd25519PublicKey(key) {
  if (typeof key !== 'string') throw new Error('Invalid Ed25519 public key');
  const trimmed = key.trim();
  if (/[\r\n]/.test(trimmed) || !ED25519_PUB_RE.test(trimmed)) {
    throw new Error('Invalid Ed25519 public key');
  }
  return trimmed.split(/[ \t]+/).slice(0, 2).join(' ');
}

export function validateAgentId(agentId) {
  if (typeof agentId !== 'string' || !SAFE_AGENT_ID_RE.test(agentId)) {
    throw new Error('Invalid agent_id');
  }
  return agentId;
}

export function detectFlyPrivateIpv6(interfaces = os.networkInterfaces()) {
  for (const entries of Object.values(interfaces || {})) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv6' && !entry.internal && isFlyPrivateIpv6(entry.address)) {
        return entry.address;
      }
    }
  }
  return null;
}

export function renderGaneshaConfig({ exportPath = ROOT, pseudo = EXPORT_PSEUDO, port = NFS_PORT } = {}) {
  return `NFS_Core_Param {
    NFS_Port = ${port};
    Bind_addr = 127.0.0.1;
    NFS_Protocols = 4;
    Enable_NLM = false;
    Enable_RQUOTA = false;
    Enable_UDP = false;
}
NFSV4 {
    Graceless = true;
    Minor_Versions = 1, 2;
}
EXPORT {
    Export_Id = 10;
    Path = "${exportPath}";
    Pseudo = "${pseudo}";
    Access_Type = RW;
    Squash = All_Squash;
    Anonymous_uid = 1000;
    Anonymous_gid = 1000;
    Transports = TCP;
    Protocols = 4;
    SecType = sys;
    FSAL {
        Name = VFS;
    }
}
`;
}

export function renderSshdConfig({
  protocol,
  transport = 'fly_6pn',
  hostIp,
  port,
  hostKeyPath,
  authorizedKeysPath,
  pidFile,
  exportPath = ROOT,
}) {
  const mode = validateTransport(transport);
  let listenDirective;
  if (mode === 'sprites_internal') {
    listenDirective = 'ListenAddress 0.0.0.0\nListenAddress ::';
  } else {
    if (!isFlyPrivateIpv6(hostIp)) throw new Error('Host export requires a Fly 6pn fdaa:: IPv6');
    listenDirective = `ListenAddress [${hostIp}]`;
  }
  const proto = validateProtocol(protocol);
  // nfs_ganesha uses a dedicated unprivileged system account (UID != 1000) so
  // egress firewall keeps loopback port 2049 sealed against untrusted UID 1000
  // tasks while sshd's tunnel user forwards strictly to 127.0.0.1:2049.
  const sshUser = proto === 'sshfs' ? SFTP_SSH_USER : TUNNEL_SSH_USER;
  const matchBlock =
    proto === 'sshfs'
      ? `Subsystem sftp internal-sftp
Match User ${sshUser}
  ForceCommand internal-sftp -d ${exportPath}
  AllowTcpForwarding no
  X11Forwarding no
  AllowAgentForwarding no
  PermitTTY no`
      : `Match User ${sshUser}
  AllowTcpForwarding local
  PermitOpen 127.0.0.1:${NFS_PORT}
  X11Forwarding no
  AllowAgentForwarding no
  PermitTTY no
  ForceCommand /bin/false`;
  return `Port ${port}
${listenDirective}
HostKey ${hostKeyPath}
AuthorizedKeysFile ${authorizedKeysPath}
PidFile ${pidFile}
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
UsePAM no
StrictModes no
AllowUsers ${sshUser}
ClientAliveInterval 15
ClientAliveCountMax 3
${matchBlock}
`;
}

export function renderAuthorizedKeyLine({ agentId, publicKey, protocol = 'nfs_ganesha', agentIp = null }) {
  const safeId = validateAgentId(agentId);
  const key = validateEd25519PublicKey(publicKey);
  const proto = validateProtocol(protocol);
  const options =
    proto === 'sshfs'
      ? ['no-port-forwarding', 'no-pty', 'no-X11-forwarding', 'no-agent-forwarding']
      : [`permitopen="127.0.0.1:${NFS_PORT}"`, 'no-pty', 'no-X11-forwarding', 'no-agent-forwarding'];
  if (agentIp !== null && agentIp !== undefined && agentIp !== '') {
    if (!isFlyPrivateIpv6(agentIp)) throw new Error('agent_ip must be a Fly 6pn fdaa:: IPv6');
    options.unshift(`from="${agentIp.trim()}"`);
  }
  return `${options.join(',')} ${key} # agent:${safeId}`;
}

export function upsertAuthorizedKeys(existingContent, { agentId, publicKey, protocol, agentIp = null }) {
  const safeId = validateAgentId(agentId);
  const marker = `# agent:${safeId}`;
  const lines = (existingContent || '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.endsWith(marker));
  lines.push(renderAuthorizedKeyLine({ agentId: safeId, publicKey, protocol, agentIp }));
  return lines.join('\n') + '\n';
}

export function removeAuthorizedKey(existingContent, agentId) {
  const safeId = validateAgentId(agentId);
  const marker = `# agent:${safeId}`;
  const lines = (existingContent || '')
    .split('\n')
    .map(line => line.trim())
    .filter(line => line && !line.endsWith(marker));
  return lines.length ? lines.join('\n') + '\n' : '';
}

export function formatKnownHostsLine(hostIp, port, hostPublicKey, { transport = 'fly_6pn' } = {}) {
  const mode = validateTransport(transport);
  if (mode === 'sprites_internal') {
    if (!isSpritesInternalHost(hostIp)) {
      throw new Error('host_ip must be a Sprites internal service hostname (*.sprite.internal)');
    }
  } else if (!isFlyPrivateIpv6(hostIp)) {
    throw new Error('host_ip must be a Fly 6pn fdaa:: IPv6');
  }
  const key = validateEd25519PublicKey(hostPublicKey);
  const numericPort = Number(port);
  if (!Number.isInteger(numericPort) || numericPort < 1 || numericPort > 65535) {
    throw new Error('Invalid host export port');
  }
  return `[${hostIp.trim()}]:${numericPort} ${key}\n`;
}

export function parseMountTable(mtabContent, targetPath = ROOT) {
  const matches = [];
  for (const line of (mtabContent || '').split('\n')) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 4 && parts[1] === targetPath) {
      matches.push({ source: parts[0], target: parts[1], fstype: parts[2], options: parts[3] });
    }
  }
  return matches;
}

export function parsePeerSshdPids(ssOutput, agentIp) {
  if (!isFlyPrivateIpv6(agentIp)) return [];
  const target = agentIp.trim().toLowerCase();
  const pids = new Set();
  for (const line of (ssOutput || '').split('\n')) {
    if (!line.toLowerCase().includes(target)) continue;
    for (const match of line.matchAll(/pid=(\d+)/g)) {
      const pid = Number(match[1]);
      if (Number.isInteger(pid) && pid > 1) pids.add(pid);
    }
  }
  return [...pids];
}

function requireRoot() {
  if (process.getuid() !== 0) throw new Error('Host export operations require platform root control');
}

async function ensureExportDirs() {
  await initializeControlState();
  await mkdir(EXPORT_ROOT, { recursive: true, mode: 0o711 });
  await chmod(EXPORT_ROOT, 0o711);
  await mkdir(EXPORT_KEYS_DIR, { recursive: true, mode: 0o700 });
  await chmod(EXPORT_KEYS_DIR, 0o700);
}

async function ensureMtab() {
  try {
    await lstat('/etc/mtab');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await symlink('/proc/self/mounts', '/etc/mtab');
  }
}

async function readPid(pidFile) {
  try {
    const raw = (await readFile(pidFile, 'utf8')).trim();
    const pid = Number(raw);
    if (!Number.isInteger(pid) || pid <= 1) return null;
    process.kill(pid, 0);
    return pid;
  } catch {
    return null;
  }
}

function waitForTcp(host, port, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const socket = net.connect({ host, port });
      const done = ok => {
        socket.removeAllListeners();
        socket.destroy();
        if (ok) return resolve();
        if (Date.now() >= deadline) {
          return reject(new Error(`Timed out waiting for ${host}:${port}`));
        }
        setTimeout(attempt, 150);
      };
      socket.once('connect', () => done(true));
      socket.once('error', () => done(false));
      socket.setTimeout(1000, () => done(false));
    };
    attempt();
  });
}

async function ensureEd25519Keypair(keyPath, comment) {
  try {
    await stat(keyPath);
    await stat(`${keyPath}.pub`);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await execFileAsync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-C', comment, '-f', keyPath]);
    await chmod(keyPath, 0o600);
    await chmod(`${keyPath}.pub`, 0o644);
  }
  const pub = await readFile(`${keyPath}.pub`, 'utf8');
  return validateEd25519PublicKey(pub);
}

async function atomicWrite(filePath, content, mode) {
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmp, content, { mode });
  await chmod(tmp, mode);
  await rename(tmp, filePath);
}

async function withHostExportLock(operation) {
  await ensureExportDirs();
  const lock = spawn(
    'flock',
    [
      '-x',
      '-w',
      '60',
      `${EXPORT_ROOT}/host-export.lock`,
      'node',
      '-e',
      'process.stdout.write("ready\\n"); process.stdin.resume()',
    ],
    { stdio: ['pipe', 'pipe', 'pipe'] },
  );
  try {
    await new Promise((resolve, reject) => {
      lock.once('error', reject);
      lock.once('exit', () => reject(new Error('Host export lock unavailable')));
      lock.stdout.once('data', resolve);
    });
    return await operation();
  } finally {
    lock.stdin.end();
    if (lock.exitCode === null) await new Promise(resolve => lock.once('exit', resolve));
  }
}

async function readLogTail(logPath, limit = 300) {
  try {
    const text = (await readFile(logPath, 'utf8')).trim();
    return text.length > limit ? text.slice(-limit) : text;
  } catch {
    return '';
  }
}

/**
 * Project Host VM: start/verify nfs-ganesha (127.0.0.1:2049) + per-Agent sshd ([6pn]:port).
 */
export async function startHostExport({ protocol = 'nfs_ganesha', transport = 'fly_6pn', port = null } = {}) {
  requireRoot();
  return withHostExportLock(() => _startHostExportUnlocked({ protocol, transport, port }));
}

async function _startHostExportUnlocked({ protocol = 'nfs_ganesha', transport = 'fly_6pn', port: requestedPort = null } = {}) {
  const proto = validateProtocol(protocol);
  const mode = validateTransport(transport);
  await ensureMtab();

  let hostIp = null;
  if (mode === 'fly_6pn') {
    hostIp = detectFlyPrivateIpv6();
    if (!hostIp) throw new Error('Fly 6pn private IPv6 address not found on host machine');
  } else {
    hostIp = '127.0.0.1';
  }

  await mkdir(ROOT, { recursive: true });
  await mkdir('/run/sshd', { recursive: true, mode: 0o755 });
  await mkdir('/var/run/ganesha', { recursive: true, mode: 0o755 });

  const hostKeyPath = `${EXPORT_KEYS_DIR}/ssh_host_ed25519_key`;
  const hostPublicKey = await ensureEd25519Keypair(hostKeyPath, 'puppyone-host-export');
  const authorizedKeysPath = `${EXPORT_ROOT}/authorized_keys_${proto}`;
  try {
    await stat(authorizedKeysPath);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    await atomicWrite(authorizedKeysPath, '', 0o644);
  }

  // 1. Start NFS-Ganesha bound strictly to 127.0.0.1:2049 when using nfs_ganesha.
  if (proto === 'nfs_ganesha') {
    const ganeshaPidFile = `${EXPORT_ROOT}/ganesha.pid`;
    const ganeshaLog = `${EXPORT_ROOT}/ganesha.log`;
    const ganeshaRunning = await readPid(ganeshaPidFile);
    if (!ganeshaRunning) {
      const ganeshaConf = `${EXPORT_ROOT}/ganesha.conf`;
      await atomicWrite(ganeshaConf, renderGaneshaConfig({ exportPath: ROOT }), 0o600);
      const child = spawn(
        '/usr/bin/ganesha.nfsd',
        ['-F', '-L', ganeshaLog, '-f', ganeshaConf],
        { detached: true, stdio: 'ignore' },
      );
      child.unref();
      await atomicWrite(ganeshaPidFile, `${child.pid}\n`, 0o600);
    }
    try {
      await waitForTcp('127.0.0.1', NFS_PORT, 15000);
    } catch (error) {
      const detail = await readLogTail(ganeshaLog);
      throw new Error(detail ? `${error.message} (ganesha: ${detail})` : error.message);
    }
  }

  // 2. Start dedicated sshd bound to [host_6pn_ip]:port (Fly) or internal service port (Sprites 2).
  const port = Number(
    requestedPort ||
      (mode === 'sprites_internal'
        ? SFTP_SSH_PORT
        : proto === 'sshfs'
          ? SFTP_SSH_PORT
          : TUNNEL_SSH_PORT),
  );
  const sshdPidFile = `${EXPORT_ROOT}/sshd_${proto}.pid`;
  const sshdRunning = await readPid(sshdPidFile);
  if (!sshdRunning) {
    const sshdConf = `${EXPORT_ROOT}/sshd_${proto}.conf`;
    await atomicWrite(
      sshdConf,
      renderSshdConfig({
        protocol: proto,
        transport: mode,
        hostIp,
        port,
        hostKeyPath,
        authorizedKeysPath,
        pidFile: sshdPidFile,
        exportPath: ROOT,
      }),
      0o600,
    );
    await execFileAsync('/usr/sbin/sshd', ['-f', sshdConf]);
  }
  await waitForTcp(mode === 'sprites_internal' ? '127.0.0.1' : hostIp, port, 10000);

  return {
    protocol: proto,
    transport: mode,
    host_ip: hostIp,
    port,
    host_public_key: hostPublicKey,
    export_path: proto === 'sshfs' ? ROOT : EXPORT_PSEUDO,
  };
}

/**
 * Project Host VM: authorize one isolated Agent VM's ephemeral Ed25519 key.
 */
export async function grantHostExport({
  agent_id: agentId,
  public_key: publicKey,
  protocol = 'nfs_ganesha',
  agent_ip: agentIp = null,
} = {}) {
  requireRoot();
  return withHostExportLock(async () => {
    const proto = validateProtocol(protocol);
    const authorizedKeysPath = `${EXPORT_ROOT}/authorized_keys_${proto}`;
    let existing = '';
    try {
      existing = await readFile(authorizedKeysPath, 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    const updated = upsertAuthorizedKeys(existing, {
      agentId,
      publicKey,
      protocol: proto,
      agentIp,
    });
    await atomicWrite(authorizedKeysPath, updated, 0o644);
    return { granted: true, agent_id: validateAgentId(agentId), protocol: proto };
  });
}

/**
 * Project Host VM: immediately revoke one Agent VM's export key & sever its active tunnel.
 */
export async function revokeHostExport({
  agent_id: agentId,
  agent_ip: agentIp = null,
  protocol = null,
} = {}) {
  requireRoot();
  return withHostExportLock(async () => {
    const safeId = validateAgentId(agentId);
    const protocols = protocol ? [validateProtocol(protocol)] : SUPPORTED_PROTOCOLS;
    for (const proto of protocols) {
      const authorizedKeysPath = `${EXPORT_ROOT}/authorized_keys_${proto}`;
      try {
        const existing = await readFile(authorizedKeysPath, 'utf8');
        const updated = removeAuthorizedKey(existing, safeId);
        await atomicWrite(authorizedKeysPath, updated, 0o644);
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
      }
      if (agentIp && isFlyPrivateIpv6(agentIp)) {
        const port = proto === 'sshfs' ? SFTP_SSH_PORT : TUNNEL_SSH_PORT;
        try {
          const { stdout } = await execFileAsync('ss', ['-Htpn', `sport = :${port}`]);
          for (const pid of parsePeerSshdPids(stdout, agentIp)) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {
              // Already exited.
            }
          }
        } catch {
          // Best-effort live socket termination; authorized_keys removal prevents reconnect.
        }
      }
    }
    return { revoked: true, agent_id: safeId };
  });
}

/**
 * Agent VM: generate/reuse root-only Ed25519 keypair and return ONLY its public key.
 */
export async function ensureClientKey() {
  requireRoot();
  return withHostExportLock(async () => {
    const keyPath = `${EXPORT_KEYS_DIR}/client_key`;
    const publicKey = await ensureEd25519Keypair(keyPath, 'puppyone-agent-mount');
    return {
      public_key: publicKey,
      agent_ip: detectFlyPrivateIpv6(),
    };
  });
}

async function currentRemoteMount() {
  const content = await readFile('/proc/self/mounts', 'utf8');
  return parseMountTable(content, ROOT).find(m => m.fstype === 'nfs4' || m.fstype === 'fuse.sshfs') || null;
}

async function stopTunnelSupervisor() {
  const pidFile = `${EXPORT_ROOT}/tunnel.pid`;
  const pid = await readPid(pidFile);
  if (pid) {
    try {
      process.kill(-pid, 'SIGTERM');
    } catch {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {
        // Already exited.
      }
    }
    await new Promise(resolve => setTimeout(resolve, 250));
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
  }
  await rm(pidFile, { force: true }).catch(() => {});
}

async function _unmountHostExportUnlocked() {
  await stopTunnelSupervisor();
  if (await currentRemoteMount()) {
    try {
      await execFileAsync('umount', [ROOT], { timeout: 10000 });
    } catch {
      await execFileAsync('umount', ['-l', ROOT], { timeout: 10000 }).catch(() => {});
    }
  }
  await rm(`${STATE}/host-export-mount.json`, { force: true }).catch(() => {});
  return { unmounted: true };
}

export async function unmountHostExport() {
  requireRoot();
  return withHostExportLock(() => _unmountHostExportUnlocked());
}

/**
 * Agent VM: connect supervised SSH tunnel + mount Project Host VM's /workspace/repo.
 */
export async function mountHostExport(params = {}) {
  requireRoot();
  return withHostExportLock(() => _mountHostExportUnlocked(params));
}

async function _mountHostExportUnlocked({
  workbench,
  generation,
  protocol = 'nfs_ganesha',
  transport = 'fly_6pn',
  host_ip: hostIp,
  port,
  host_public_key: hostPublicKey,
  export_path: exportPath,
} = {}) {
  if (![workbench, generation].every(value => typeof value === 'string' && UUID.test(value))) {
    throw new Error('Invalid workspace lifecycle binding');
  }
  const proto = validateProtocol(protocol);
  const mode = validateTransport(transport);
  if (mode === 'sprites_internal') {
    if (!isSpritesInternalHost(hostIp)) {
      throw new Error('host_ip must be a Sprites internal service hostname (*.sprite.internal)');
    }
  } else if (!isFlyPrivateIpv6(hostIp)) {
    throw new Error('host_ip must be a Fly 6pn fdaa:: IPv6');
  }
  const numericPort = Number(
    port || (mode === 'sprites_internal' ? SFTP_SSH_PORT : proto === 'sshfs' ? SFTP_SSH_PORT : TUNNEL_SSH_PORT),
  );
  const verifiedHostKey = validateEd25519PublicKey(hostPublicKey);

  const spec = {
    protocol: proto,
    transport: mode,
    host_ip: hostIp.trim(),
    port: numericPort,
    host_public_key: verifiedHostKey,
    export_path: exportPath || (proto === 'sshfs' ? ROOT : EXPORT_PSEUDO),
  };

  // Fast idempotent check: if already mounted to the exact same host spec and healthy, keep it.
  const mountStatePath = `${STATE}/host-export-mount.json`;
  const existingMount = await currentRemoteMount();
  if (existingMount) {
    let savedSpec = null;
    try {
      savedSpec = JSON.parse(await readFile(mountStatePath, 'utf8'));
    } catch {
      // Missing state file -> remount cleanly.
    }
    const tunnelAlive = proto === 'sshfs' || Boolean(await readPid(`${EXPORT_ROOT}/tunnel.pid`));
    if (savedSpec && JSON.stringify(savedSpec) === JSON.stringify(spec) && tunnelAlive) {
      try {
        await stat(ROOT);
        await atomicWrite(`${STATE}/binding.json`, JSON.stringify({ workbench, generation }), 0o600);
        return { mounted: true, reused: true, protocol: proto, fstype: existingMount.fstype };
      } catch {
        // Stale mount -> tear down and remount below.
      }
    }
    await _unmountHostExportUnlocked();
  }

  const keyPath = `${EXPORT_KEYS_DIR}/client_key`;
  await stat(keyPath);
  const knownHostsPath = `${EXPORT_KEYS_DIR}/known_hosts`;
  await atomicWrite(
    knownHostsPath,
    formatKnownHostsLine(spec.host_ip, spec.port, verifiedHostKey, { transport: mode }),
    0o600,
  );
  await mkdir(ROOT, { recursive: true, mode: 0o755 });

  if (proto === 'nfs_ganesha') {
    const tunnelConfigPath = `${EXPORT_ROOT}/tunnel.json`;
    const tunnelLogPath = `${EXPORT_ROOT}/tunnel.log`;
    await rm(tunnelLogPath, { force: true }).catch(() => {});
    await atomicWrite(
      tunnelConfigPath,
      JSON.stringify({
        user: TUNNEL_SSH_USER,
        host_ip: spec.host_ip,
        port: spec.port,
        key_path: keyPath,
        known_hosts_path: knownHostsPath,
        local_port: NFS_PORT,
        remote_port: NFS_PORT,
        log_path: tunnelLogPath,
      }),
      0o600,
    );
    const supervisor = spawn(
      process.execPath,
      [new URL('./workbench-host-export.mjs', import.meta.url).pathname, '--tunnel', tunnelConfigPath],
      { detached: true, stdio: 'ignore' },
    );
    supervisor.unref();
    await atomicWrite(`${EXPORT_ROOT}/tunnel.pid`, `${supervisor.pid}\n`, 0o600);
    try {
      await waitForTcp('127.0.0.1', NFS_PORT, 15000);
    } catch (error) {
      const detail = await readLogTail(tunnelLogPath);
      throw new Error(detail ? `${error.message} (tunnel: ${detail})` : error.message);
    }

    try {
      await execFileAsync('modprobe', ['nfsv4']);
    } catch {
      // Already loaded or built-in.
    }
    await execFileAsync(
      'mount',
      [
        '-t',
        'nfs4',
        '-o',
        `proto=tcp,port=${NFS_PORT},vers=4.1,hard,timeo=50,retrans=3,actimeo=1,lookupcache=pos`,
        `127.0.0.1:${spec.export_path}`,
        ROOT,
      ],
      { timeout: 25000 },
    );
  } else {
    const remoteTarget =
      mode === 'sprites_internal'
        ? `${SFTP_SSH_USER}@${spec.host_ip}:${spec.export_path}`
        : `${SFTP_SSH_USER}@[${spec.host_ip}]:${spec.export_path}`;
    await execFileAsync(
      'sshfs',
      [
        '-p',
        String(spec.port),
        '-o',
        [
          `IdentityFile=${keyPath}`,
          'StrictHostKeyChecking=yes',
          `UserKnownHostsFile=${knownHostsPath}`,
          'IdentitiesOnly=yes',
          'allow_other',
          'default_permissions',
          'reconnect',
          'ServerAliveInterval=15',
          'ServerAliveCountMax=3',
          'cache_timeout=1',
        ].join(','),
        remoteTarget,
        ROOT,
      ],
      { timeout: 25000 },
    );
  }

  const verified = await currentRemoteMount();
  if (!verified) {
    await _unmountHostExportUnlocked();
    throw new Error(`Remote mount verification failed for ${ROOT}`);
  }
  await stat(ROOT);
  await atomicWrite(`${STATE}/binding.json`, JSON.stringify({ workbench, generation }), 0o600);
  await atomicWrite(mountStatePath, JSON.stringify(spec), 0o600);
  await atomicWrite(
    `${EXPORT_ROOT}/mount-spec.json`,
    JSON.stringify({ workbench, generation, ...spec }),
    0o600,
  );

  return { mounted: true, reused: false, protocol: proto, fstype: verified.fstype };
}

/**
 * Detached SSH tunnel supervisor (`--tunnel <config.json>`).
 * Keeps the root-owned loopback port-forward alive across transient 6pn blips.
 */
async function runTunnelSupervisor(configPath) {
  const cfg = JSON.parse(await readFile(configPath, 'utf8'));
  const sshUser = cfg.user || TUNNEL_SSH_USER;
  let stopping = false;
  let current = null;
  const shutdown = () => {
    stopping = true;
    current?.kill('SIGTERM');
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);

  while (!stopping) {
    const started = Date.now();
    await new Promise(resolve => {
      let errBuf = '';
      current = spawn(
        'ssh',
        [
          '-N',
          '-i',
          cfg.key_path,
          '-o',
          'StrictHostKeyChecking=yes',
          '-o',
          `UserKnownHostsFile=${cfg.known_hosts_path}`,
          '-o',
          'IdentitiesOnly=yes',
          '-o',
          'BatchMode=yes',
          '-o',
          'ExitOnForwardFailure=yes',
          '-o',
          'ServerAliveInterval=10',
          '-o',
          'ServerAliveCountMax=3',
          '-p',
          String(cfg.port),
          '-L',
          `127.0.0.1:${cfg.local_port}:127.0.0.1:${cfg.remote_port}`,
          `${sshUser}@${cfg.host_ip}`,
        ],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      );
      current.stderr?.setEncoding('utf8');
      current.stderr?.on('data', chunk => {
        errBuf = (errBuf + chunk).slice(-4096);
        if (cfg.log_path) {
          void writeFile(cfg.log_path, errBuf, { mode: 0o600 }).catch(() => {});
        }
      });
      current.once('exit', () => {
        current = null;
        resolve();
      });
      current.once('error', error => {
        if (cfg.log_path) {
          void writeFile(cfg.log_path, String(error.message || error), { mode: 0o600 }).catch(() => {});
        }
        current = null;
        resolve();
      });
    });
    if (stopping) break;
    const elapsed = Date.now() - started;
    await new Promise(resolve => setTimeout(resolve, elapsed > 10000 ? 300 : 1500));
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href &&
  process.argv[2] === '--tunnel' &&
  process.argv[3]
) {
  await runTunnelSupervisor(process.argv[3]);
}
