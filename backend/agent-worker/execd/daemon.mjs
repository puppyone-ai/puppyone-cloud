/**
 * Thin, CLI-agnostic resident execution daemon (`execd`) running inside a
 * Personal Agent VM over a root-only Unix domain socket.
 *
 * Security invariants:
 * - Listens exclusively on a 0600 root-owned Unix socket (`/run/puppyone-workbench/exec.sock`).
 * - Every spawned child drops privileges to UID 1000 / GID 1000 with HOME=/home/node.
 * - Zero shell execution (`shell: false`, strict `argv` arrays, allowed binary roots).
 * - Working directories are jailed inside `/workspace/repo` (or `/home/node` when `cwd_mode === 'home'`).
 * - `fs.stat_non_empty` uses `realpath` containment under `/home/node` and returns booleans only
 *   (never exposes OAuth tokens or API key contents over the control channel).
 * - `loopback.replay` strictly enforces `http://127.0.0.1:<owned_port>`, blocks root sealed ports
 *   (2049, 2222, 2223), and pins the port per process session.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, chmod, constants as fsConstants, mkdir, realpath, rm, stat } from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT } from '../git.mjs';
import { agentCliEnv } from '../agent-compute/agent-env.mjs';
import {
  desktopRuntimeEnv,
  ensureScreenRunning,
  screenEnabled,
  screenRuntimeEnv,
} from '../screen/supervisor.mjs';
import { readComputerUseState } from '../layers/state.mjs';

export const EXEC_RUN_DIR = '/run/puppyone-workbench';
export const EXEC_SOCKET = `${EXEC_RUN_DIR}/exec.sock`;
export const EXEC_PID_FILE = `${EXEC_RUN_DIR}/execd.pid`;
export const AGENT_UID = 1000;
export const AGENT_GID = 1000;
export const DEFAULT_AGENT_HOME = '/home/node';
export const SYSTEM_AGENTS_BIN = '/opt/puppyone/agents/bin';

const SEALED_LOOPBACK_PORTS = new Set([2049, 2222, 2223]);
const PROC_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const BINARY_NAME_RE = /^[A-Za-z0-9._+-]{1,64}$/;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_BUFFER_EVENTS = 4096;
const MAX_BUFFER_BYTES = 8 * 1024 * 1024;
const DEFAULT_RETAIN_EXITED_MS = 10 * 60 * 1000;
const MAX_CONCURRENT_PROCS = 32;

const SAFE_ENV_KEYS = new Set([
  'CI',
  'NO_COLOR',
  'FORCE_COLOR',
  'TERM',
  'LANG',
  'LC_ALL',
  'TZ',
  'DEBUG',
  'RUST_LOG',
  'OPENAI_LOG',
  'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC',
]);

function isRoot() {
  return typeof process.getuid === 'function' && process.getuid() === 0;
}

function childIdentity() {
  return isRoot() ? { uid: AGENT_UID, gid: AGENT_GID } : {};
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

function killProcessGroup(pid, force = false) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  const sig = force ? 'SIGKILL' : 'SIGTERM';
  let signaled = false;
  try { process.kill(-pid, sig); signaled = true; } catch {}
  try { process.kill(pid, sig); signaled = true; } catch {}
  return signaled;
}

async function waitPidExit(pid, timeoutMs = 500) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function isExecutable(filePath) {
  try {
    await access(filePath, fsConstants.X_OK);
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

export function defaultAllowedBinRoots(homeDir = DEFAULT_AGENT_HOME) {
  return [
    path.join(homeDir, '.local', 'bin'),
    SYSTEM_AGENTS_BIN,
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
}

export async function resolveAllowedBinary(binary, allowedBinRoots) {
  if (typeof binary !== 'string' || !BINARY_NAME_RE.test(binary) || binary === '.' || binary === '..') {
    throw new Error('Invalid binary name');
  }
  for (const dir of allowedBinRoots) {
    if (!dir) continue;
    const candidate = path.join(dir, binary);
    if (await isExecutable(candidate)) {
      return candidate;
    }
  }
  throw new Error(`Binary not found in allowed paths: ${binary}`);
}

export function resolveJailedCwd(requestedCwd, cwdMode, { repoRoot = ROOT, homeDir = DEFAULT_AGENT_HOME } = {}) {
  const baseRoot = path.resolve(cwdMode === 'home' ? homeDir : repoRoot);
  if (!requestedCwd) return baseRoot;
  if (typeof requestedCwd !== 'string' || requestedCwd.includes('\0')) {
    throw new Error('Invalid working directory');
  }
  const resolved = path.resolve(baseRoot, requestedCwd);
  if (resolved !== baseRoot && !resolved.startsWith(baseRoot + path.sep)) {
    throw new Error(`Working directory escapes allowed root (${cwdMode === 'home' ? 'home' : 'workspace'})`);
  }
  return resolved;
}

export function buildSafeChildEnv(
  baseEnv,
  homeDir,
  allowedBinRoots,
  envOverrides = null,
  { computerUseState } = {},
) {
  const cacheRoot = path.join(homeDir, '.cache');
  const dedupedPath = [...new Set(allowedBinRoots.filter(Boolean))].join(':');
  const cuState =
    computerUseState !== undefined
      ? computerUseState
      : readComputerUseState({ stateDir: baseEnv?.PUPPYONE_LAYERS_STATE_DIR || undefined });
  const desktopEnv =
    cuState !== null
      ? cuState.state === 'ready' || cuState.state === 'preparing'
        ? desktopRuntimeEnv(baseEnv)
        : {}
      : screenRuntimeEnv(baseEnv);
  const env = {
    ...baseEnv,
    ...desktopEnv,
    ...(isRoot() ? { USER: 'node', LOGNAME: 'node' } : {}),
    HOME: homeDir,
    PATH: dedupedPath,
    XDG_CACHE_HOME: cacheRoot,
    npm_config_cache: path.join(cacheRoot, 'npm'),
    PIP_CACHE_DIR: path.join(cacheRoot, 'pip'),
    UV_CACHE_DIR: path.join(cacheRoot, 'uv'),
    CARGO_TARGET_DIR: baseEnv.CARGO_TARGET_DIR || '/tmp/cargo-target',
    ...agentCliEnv(baseEnv),
  };
  if (envOverrides !== null && envOverrides !== undefined) {
    if (typeof envOverrides !== 'object' || Array.isArray(envOverrides)) {
      throw new Error('env_overrides must be an object');
    }
    for (const [key, val] of Object.entries(envOverrides)) {
      if (!SAFE_ENV_KEYS.has(key)) {
        throw new Error(`Disallowed environment override: ${key}`);
      }
      if (typeof val !== 'string' || val.includes('\0') || val.length > 2048) {
        throw new Error(`Invalid environment override value for ${key}`);
      }
      env[key] = val;
    }
  }
  return env;
}

export async function statNonEmptyUnderHome(relativePaths, homeDir = DEFAULT_AGENT_HOME) {
  if (!Array.isArray(relativePaths) || relativePaths.length > 32) {
    throw new Error('relative_paths must be an array of at most 32 paths');
  }
  const realHome = await realpath(homeDir).catch(() => path.resolve(homeDir));
  const matches = {};
  for (const rel of relativePaths) {
    if (
      typeof rel !== 'string' ||
      !rel.trim() ||
      rel.includes('\0') ||
      path.isAbsolute(rel) ||
      rel.split(/[\\/]/).includes('..')
    ) {
      matches[String(rel)] = false;
      continue;
    }
    const candidate = path.resolve(realHome, rel);
    if (candidate !== realHome && !candidate.startsWith(realHome + path.sep)) {
      matches[rel] = false;
      continue;
    }
    try {
      const resolvedReal = await realpath(candidate);
      if (resolvedReal !== realHome && !resolvedReal.startsWith(realHome + path.sep)) {
        matches[rel] = false;
        continue;
      }
      const info = await stat(resolvedReal);
      matches[rel] = info.isFile() && info.size > 2;
    } catch {
      matches[rel] = false;
    }
  }
  return matches;
}

function sendFrame(socket, payload) {
  if (!socket || socket.destroyed || !socket.writable) return;
  try {
    socket.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // ignore broken client sockets
  }
}

export function createExecDaemon({
  socketPath = EXEC_SOCKET,
  homeDir = DEFAULT_AGENT_HOME,
  repoRoot = ROOT,
  allowedBinRoots = defaultAllowedBinRoots(homeDir),
  baseEnv = process.env,
  spawnImpl = nodeSpawn,
  fetchImpl = globalThis.fetch,
  retainExitedMs = DEFAULT_RETAIN_EXITED_MS,
} = {}) {
  /** @type {Map<string, any>} */
  const procs = new Map();
  let server = null;
  let gcTimer = null;

  function pushEvent(entry, frame) {
    const seq = entry.nextSeq++;
    const full = { ...frame, proc_id: entry.procId, seq };
    const encodedBytes = Buffer.byteLength(JSON.stringify(full), 'utf8');
    entry.events.push({ seq, bytes: encodedBytes, frame: full });
    entry.bufferedBytes += encodedBytes;
    while (
      entry.events.length > MAX_BUFFER_EVENTS ||
      (entry.bufferedBytes > MAX_BUFFER_BYTES && entry.events.length > 1)
    ) {
      const dropped = entry.events.shift();
      entry.bufferedBytes -= dropped.bytes;
      entry.minSeq = entry.events[0]?.seq ?? entry.nextSeq;
    }
    for (const sock of entry.subscribers) {
      sendFrame(sock, full);
    }
  }

  function pruneExited(now = Date.now()) {
    for (const [id, entry] of procs.entries()) {
      if (entry.alive && entry.expiresAt && entry.expiresAt <= now) {
        killProcessGroup(entry.pid, false);
        try { entry.child?.kill('SIGTERM'); } catch {}
      }
      if (!entry.alive && entry.exitedAt && now - entry.exitedAt >= retainExitedMs) {
        procs.delete(id);
      }
    }
  }

  async function supersedeGroup(groupKey) {
    if (!groupKey) return;
    const pids = [];
    for (const entry of procs.values()) {
      if (entry.groupKey === groupKey && entry.alive) {
        killProcessGroup(entry.pid, false);
        try { entry.child?.kill('SIGTERM'); } catch {}
        if (entry.pid) pids.push(entry.pid);
      }
    }
    for (const pid of pids) {
      await waitPidExit(pid, 500);
    }
  }

  async function handleFrame(socket, msg) {
    if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
      sendFrame(socket, { type: 'error', code: 'invalid_frame', message: 'Frame must include string type' });
      return;
    }
    const reqId = typeof msg.req_id === 'string' ? msg.req_id : undefined;
    const replyErr = (code, message) => sendFrame(socket, { type: 'error', ...(reqId ? { req_id: reqId } : {}), code, message });

    if (msg.type === 'ping') {
      sendFrame(socket, { type: 'pong', ...(reqId ? { req_id: reqId } : {}) });
      return;
    }

    if (msg.type === 'fs.stat_non_empty') {
      try {
        const matches = await statNonEmptyUnderHome(msg.relative_paths, homeDir);
        sendFrame(socket, { type: 'fs.stat_result', ...(reqId ? { req_id: reqId } : {}), matches });
      } catch (err) {
        replyErr('invalid_request', err?.message || String(err));
      }
      return;
    }

    if (msg.type === 'proc.spawn') {
      pruneExited();
      const aliveCount = [...procs.values()].filter((p) => p.alive).length;
      if (aliveCount >= MAX_CONCURRENT_PROCS) {
        replyErr('too_many_processes', 'Too many concurrent processes in Personal Agent VM');
        return;
      }
      const procId = typeof msg.proc_id === 'string' && msg.proc_id.trim()
        ? msg.proc_id.trim()
        : randomUUID();
      if (!PROC_ID_RE.test(procId)) {
        replyErr('invalid_proc_id', 'Invalid proc_id');
        return;
      }
      if (procs.has(procId)) {
        replyErr('proc_exists', `Process already exists: ${procId}`);
        return;
      }
      const args = Array.isArray(msg.args) ? msg.args : [];
      if (args.length > 128 || args.some((a) => typeof a !== 'string' || a.includes('\0'))) {
        replyErr('invalid_args', 'args must be an array of clean strings');
        return;
      }
      const cwdMode = msg.cwd_mode === 'home' ? 'home' : 'workspace';
      const groupKey = typeof msg.group_key === 'string' && msg.group_key.trim() ? msg.group_key.trim().slice(0, 128) : null;
      const ttlMs = Number.isInteger(msg.ttl_ms) && msg.ttl_ms > 0 ? Math.min(msg.ttl_ms, 60 * 60 * 1000) : null;

      let resolvedBinary;
      let safeCwd;
      let childEnv;
      const cuState = readComputerUseState({
        stateDir: baseEnv?.PUPPYONE_LAYERS_STATE_DIR || undefined,
      });
      try {
        resolvedBinary = await resolveAllowedBinary(msg.binary, allowedBinRoots);
        safeCwd = resolveJailedCwd(msg.cwd, cwdMode, { repoRoot, homeDir });
        childEnv = buildSafeChildEnv(baseEnv, homeDir, allowedBinRoots, msg.env_overrides, {
          computerUseState: cuState,
        });
      } catch (err) {
        replyErr('spawn_rejected', err?.message || String(err));
        return;
      }

      if (groupKey) {
        await supersedeGroup(groupKey);
      }

      const shouldStartScreen =
        cuState !== null
          ? cuState.state === 'ready'
          : screenEnabled(baseEnv.PUPPYONE_SANDBOX_FEATURES);
      if (isRoot() && shouldStartScreen) {
        void ensureScreenRunning().catch(() => {});
      }

      let child;
      try {
        child = spawnImpl(resolvedBinary, args, {
          cwd: safeCwd,
          env: childEnv,
          stdio: ['pipe', 'pipe', 'pipe'],
          detached: true,
          shell: false,
          ...childIdentity(),
        });
      } catch (err) {
        replyErr('spawn_failed', err?.message || String(err));
        return;
      }

      const entry = {
        procId,
        groupKey,
        child,
        pid: child.pid || null,
        alive: true,
        exitCode: null,
        exitSignal: null,
        exitedAt: null,
        expiresAt: ttlMs ? Date.now() + ttlMs : null,
        boundLoopbackPort: null,
        nextSeq: 1,
        minSeq: 1,
        bufferedBytes: 0,
        events: [],
        subscribers: new Set([socket]),
      };
      procs.set(procId, entry);

      sendFrame(socket, {
        type: 'proc.spawned',
        ...(reqId ? { req_id: reqId } : {}),
        proc_id: procId,
        pid: entry.pid,
        resolved_binary: resolvedBinary,
      });

      child.stdout?.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        pushEvent(entry, {
          type: 'proc.stdout',
          encoding: 'base64',
          data: buf.toString('base64'),
        });
      });

      child.stderr?.on('data', (chunk) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk));
        pushEvent(entry, {
          type: 'proc.stderr',
          encoding: 'base64',
          data: buf.toString('base64'),
        });
      });

      child.once('error', (err) => {
        if (!entry.alive) return;
        entry.alive = false;
        entry.exitedAt = Date.now();
        pushEvent(entry, {
          type: 'proc.stderr',
          encoding: 'base64',
          data: Buffer.from(`spawn error: ${err?.message || err}\n`).toString('base64'),
        });
        pushEvent(entry, {
          type: 'proc.exit',
          code: 127,
          signal: null,
        });
      });

      // Use `close` rather than `exit` so all buffered stdout/stderr chunks are
      // flushed as ordered `proc.stdout`/`proc.stderr` frames strictly before `proc.exit`.
      child.once('close', (code, signal) => {
        if (!entry.alive) return;
        entry.alive = false;
        entry.exitCode = code;
        entry.exitSignal = signal || null;
        entry.exitedAt = Date.now();
        pushEvent(entry, {
          type: 'proc.exit',
          code: code ?? null,
          signal: signal || null,
        });
      });
      return;
    }

    if (msg.type === 'proc.attach') {
      pruneExited();
      const entry = typeof msg.proc_id === 'string' ? procs.get(msg.proc_id) : null;
      if (!entry) {
        replyErr('proc_not_found', 'Unknown or expired proc_id');
        return;
      }
      const fromSeq = Number.isInteger(msg.from_seq) && msg.from_seq >= 1 ? msg.from_seq : 1;
      const truncated = entry.events.length > 0 && fromSeq < entry.minSeq;
      entry.subscribers.add(socket);
      sendFrame(socket, {
        type: 'proc.attached',
        ...(reqId ? { req_id: reqId } : {}),
        proc_id: entry.procId,
        alive: entry.alive,
        latest_seq: entry.nextSeq - 1,
        truncated,
      });
      for (const item of entry.events) {
        if (item.seq >= fromSeq) {
          sendFrame(socket, item.frame);
        }
      }
      return;
    }

    if (msg.type === 'proc.stdin') {
      const entry = typeof msg.proc_id === 'string' ? procs.get(msg.proc_id) : null;
      if (!entry || !entry.alive || !entry.child?.stdin || entry.child.stdin.destroyed) {
        replyErr('proc_not_writable', 'Process stdin is not open');
        return;
      }
      try {
        if (typeof msg.data === 'string' && msg.data.length > 0) {
          const buf = msg.encoding === 'base64'
            ? Buffer.from(msg.data, 'base64')
            : Buffer.from(msg.data, 'utf8');
          entry.child.stdin.write(buf);
        }
        if (msg.eof === true) {
          entry.child.stdin.end();
        }
      } catch (err) {
        replyErr('stdin_error', err?.message || String(err));
      }
      return;
    }

    if (msg.type === 'proc.stop') {
      const entry = typeof msg.proc_id === 'string' ? procs.get(msg.proc_id) : null;
      if (!entry) {
        sendFrame(socket, {
          type: 'proc.stopped',
          ...(reqId ? { req_id: reqId } : {}),
          proc_id: String(msg.proc_id || ''),
          stopped: false,
        });
        return;
      }
      const force = msg.force === true;
      let stopped = false;
      if (entry.alive) {
        stopped = killProcessGroup(entry.pid, force);
        try { entry.child?.kill(force ? 'SIGKILL' : 'SIGTERM'); stopped = true; } catch {}
      }
      sendFrame(socket, {
        type: 'proc.stopped',
        ...(reqId ? { req_id: reqId } : {}),
        proc_id: entry.procId,
        stopped,
      });
      return;
    }

    if (msg.type === 'loopback.replay') {
      const entry = typeof msg.proc_id === 'string' ? procs.get(msg.proc_id) : null;
      if (!entry || !entry.alive) {
        replyErr('proc_not_found', 'Loopback replay requires an active proc_id');
        return;
      }
      const port = Number(msg.port);
      if (!Number.isInteger(port) || port < 1024 || port > 65535 || SEALED_LOOPBACK_PORTS.has(port)) {
        replyErr('invalid_loopback_port', 'Loopback port is outside allowed range');
        return;
      }
      if (entry.boundLoopbackPort !== null && entry.boundLoopbackPort !== port) {
        replyErr('loopback_port_mismatch', 'Loopback port does not match session port');
        return;
      }
      const pq = msg.path_and_query;
      if (
        typeof pq !== 'string' ||
        !pq.startsWith('/') ||
        pq.length > 8192 ||
        /[\r\n\0\s]/.test(pq)
      ) {
        replyErr('invalid_loopback_path', 'Invalid loopback callback path_and_query');
        return;
      }
      entry.boundLoopbackPort = port;
      try {
        const resp = await fetchImpl(`http://127.0.0.1:${port}${pq}`, {
          method: 'GET',
          redirect: 'manual',
        });
        let snippet = '';
        if (resp.status >= 400 && typeof resp.text === 'function') {
          try {
            snippet = String((await resp.text()) || '').replace(/\s+/g, ' ').trim().slice(0, 160);
          } catch {}
        }
        sendFrame(socket, {
          type: 'loopback.result',
          ...(reqId ? { req_id: reqId } : {}),
          http_status: resp.status,
          ...(snippet ? { error_snippet: snippet } : {}),
        });
      } catch (err) {
        replyErr('loopback_replay_failed', err?.message || String(err));
      }
      return;
    }

    replyErr('unsupported_type', `Unsupported execd operation: ${msg.type}`);
  }

  function attachClientSocket(socket) {
    let buffer = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES * 2) {
        sendFrame(socket, { type: 'error', code: 'frame_too_large', message: 'NDJSON line exceeds limit' });
        socket.destroy();
        return;
      }
      let idx;
      while ((idx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, idx).trim();
        buffer = buffer.slice(idx + 1);
        if (!line) continue;
        if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
          sendFrame(socket, { type: 'error', code: 'frame_too_large', message: 'NDJSON line exceeds 1 MiB' });
          continue;
        }
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          sendFrame(socket, { type: 'error', code: 'invalid_json', message: 'Malformed JSON frame' });
          continue;
        }
        void handleFrame(socket, parsed);
      }
    });
    const detach = () => {
      for (const entry of procs.values()) {
        entry.subscribers.delete(socket);
      }
    };
    socket.on('close', detach);
    socket.on('error', detach);
  }

  return {
    async start() {
      await mkdir(path.dirname(socketPath), { recursive: true, mode: 0o700 });
      await rm(socketPath, { force: true }).catch(() => {});
      server = net.createServer(attachClientSocket);
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(socketPath, resolve);
      });
      await chmod(socketPath, 0o600).catch(() => {});
      gcTimer = setInterval(() => pruneExited(), 30_000);
      gcTimer.unref?.();
    },
    async close() {
      if (gcTimer) clearInterval(gcTimer);
      for (const entry of procs.values()) {
        if (entry.alive) {
          killProcessGroup(entry.pid, true);
          try { entry.child?.kill('SIGKILL'); } catch {}
        }
      }
      procs.clear();
      if (server) {
        await new Promise((resolve) => server.close(() => resolve()));
        server = null;
      }
      await rm(socketPath, { force: true }).catch(() => {});
    },
    get socketPath() {
      return socketPath;
    },
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const daemon = createExecDaemon();
  await daemon.start();
  const shutdown = async () => {
    await daemon.close();
    process.exit(0);
  };
  process.once('SIGTERM', () => { void shutdown(); });
  process.once('SIGINT', () => { void shutdown(); });
}
