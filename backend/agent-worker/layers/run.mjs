#!/usr/bin/env node
/**
 * In-VM root provisioning layer executor (`layers/run.mjs`).
 *
 * Commands:
 *   status                         JSON summary of available, installed, state, and plan timestamp
 *   plan --write [--status]        Atomically write /opt/puppyone/layers/plan.json from stdin;
 *                                  with --status also print the status afterwards
 *   ensure [--respect-plan] <id>.. Reconcile requested layers and dependencies under global lock
 *
 * Exit codes:
 *   0 = all requested layers ready
 *   1 = layer install or verification failed
 *   2 = refused by plan (--respect-plan)
 *   3 = usage error or non-root invocation
 */
import { spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import {
  chmod,
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  atomicRename,
  family as PLATFORM_FAMILY,
  isElevated,
  isWindows,
  killProcessGroup,
  layersLockFile,
  layersLogDir,
} from '../platform/index.mjs';
import { PLATFORM_SCRIPTS } from './lock.mjs';
import {
  DEFAULT_STATE_DIR,
  currentBootId,
  firstReasonLine,
  isPidAlive,
  normalizeReceipt,
  sanitizeErrorLines,
} from './state.mjs';

export const DEFAULT_LAYERS_DIR = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_LOG_DIR = layersLogDir;
export const DEFAULT_LOCK_FILE = layersLockFile;
// Root-only Sprites management socket that sprites-init.mjs binds from /.sprite/api.sock.
export const DEFAULT_MANAGEMENT_SOCKET = '/run/puppyone-sprites/api.sock';
export const KEEP_AWAKE_TASK = 'puppyone-layers-install';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_REFUSED = 2;
export const EXIT_USAGE_OR_AUTH = 3;

const NETWORK_ERROR_RE =
  /(?:could not resolve host|temporary failure resolving|network is unreachable|failed to fetch|could not connect|connection timed out|name or service not known|connection refused)/i;

export async function loadAvailableLayers(
  layersDir = DEFAULT_LAYERS_DIR,
  { platform = isWindows ? 'windows' : 'linux' } = {},
) {
  const entries = (await readdir(layersDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
  const scripts = PLATFORM_SCRIPTS[platform] || PLATFORM_SCRIPTS.linux;
  const [installName, checkName] = scripts;
  const layers = {};
  for (const entry of entries) {
    const dir = join(layersDir, entry.name);
    let raw;
    try {
      raw = await readFile(join(dir, 'layer.json'), 'utf8');
    } catch {
      continue;
    }
    const meta = JSON.parse(raw);
    if (meta.id !== entry.name) {
      throw new Error(`Layer id "${meta.id}" does not match folder "${entry.name}"`);
    }
    const declaredPlatforms =
      Array.isArray(meta.platforms) && meta.platforms.length ? meta.platforms : ['linux'];
    if (!declaredPlatforms.includes(platform)) {
      continue;
    }
    layers[meta.id] = {
      ...meta,
      dir,
      installScript: join(dir, installName),
      checkScript: join(dir, checkName),
    };
  }
  return layers;
}

export function resolveOrder(requestedIds, layers) {
  const visiting = new Set();
  const visited = new Set();
  const ordered = [];

  function visit(id) {
    if (!Object.hasOwn(layers, id)) {
      throw new Error(`Unknown layer: ${id}`);
    }
    if (visited.has(id)) return;
    if (visiting.has(id)) {
      throw new Error(`Dependency cycle involving layer: ${id}`);
    }
    visiting.add(id);
    for (const dep of layers[id].needs || []) {
      visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
    ordered.push(id);
  }

  for (const id of requestedIds) {
    visit(id);
  }
  return ordered;
}

async function readJsonFile(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function atomicWriteJson(filePath, value, mode = 0o644) {
  await mkdir(dirname(filePath), { recursive: true, mode: 0o755 });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmp, JSON.stringify(value, null, 2) + '\n', { mode });
  if (!isWindows) {
    await chmod(tmp, mode);
    await rename(tmp, filePath);
  } else {
    await atomicRename(tmp, filePath);
  }
}

export async function acquireInstallLock(
  lockFile = DEFAULT_LOCK_FILE,
  { pollMs = 150, timeoutMs = 600_000, staleCorruptMs = 5_000 } = {},
) {
  await mkdir(dirname(lockFile), { recursive: true, mode: 0o755 });
  const deadline = Date.now() + timeoutMs;
  const token = `${process.pid}:${Date.now()}:${Math.random().toString(16).slice(2)}`;

  while (true) {
    try {
      const fh = await open(lockFile, 'wx', 0o644);
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, token, started_at: new Date().toISOString() }) + '\n');
      } finally {
        await fh.close();
      }
      const release = async () => {
        try {
          const current = await readJsonFile(lockFile);
          if (!current || current.token === token) {
            await unlink(lockFile).catch(() => {});
          }
        } catch {
          // ignore
        }
      };
      // install.sh runs in its own process group and outlives a killed runner;
      // the lock stays held until that child is gone too.
      release.recordChild = async (childPid) => {
        const current = await readJsonFile(lockFile);
        if (current?.token !== token) return;
        await atomicWriteJson(lockFile, { ...current, child_pid: childPid }, 0o644);
      };
      return release;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      let stale = false;
      const existing = await readJsonFile(lockFile);
      if (existing && Number.isInteger(existing.pid)) {
        if (!isPidAlive(existing.pid) && !isPidAlive(existing.child_pid)) stale = true;
      } else {
        try {
          const info = await stat(lockFile);
          if (Date.now() - info.mtimeMs > staleCorruptMs) stale = true;
        } catch {
          stale = false;
        }
      }
      if (stale) {
        await unlink(lockFile).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error(`Timed out waiting for provisioning lock: ${lockFile}`);
      }
      await new Promise((resolve) => setTimeout(resolve, pollMs));
    }
  }
}

function resolveWindowsPowerShell() {
  const pwsh7 = `${process.env.ProgramFiles || 'C:\\Program Files'}\\PowerShell\\7\\pwsh.exe`;
  if (existsSync(pwsh7)) return pwsh7;
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  return `${sysRoot}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`;
}

function runShellScript(scriptPath, { timeoutMs, logPath = null, env = process.env, onSpawn = null } = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let timedOut = false;
    let captured = '';
    const MAX_CAPTURE = 256 * 1024;

    const logStream = logPath ? createWriteStream(logPath, { flags: 'a', mode: 0o644 }) : null;
    if (logStream) {
      logStream.write(`\n=== ${new Date().toISOString()} running ${scriptPath} ===\n`);
    }

    const child = isWindows
      ? spawn(
          resolveWindowsPowerShell(),
          ['-NoLogo', '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath],
          {
            cwd: process.env.SystemRoot || 'C:\\Windows',
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
          },
        )
      : spawn('/bin/sh', [scriptPath], {
          cwd: '/',
          env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
    // Settle only after onSpawn has written its records, so a fast script cannot
    // have its final receipt overwritten by the late "installing" one.
    const spawned = onSpawn && Number.isInteger(child.pid)
      ? Promise.resolve()
        .then(() => onSpawn(child.pid))
        .catch(() => {})
      : Promise.resolve();

    const append = (chunk) => {
      const text = chunk.toString('utf8');
      if (logStream && !logStream.destroyed) logStream.write(text);
      captured += text;
      if (captured.length > MAX_CAPTURE) {
        captured = captured.slice(-MAX_CAPTURE);
      }
    };

    child.stdout?.on('data', append);
    child.stderr?.on('data', append);

    let timer = null;
    if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        if (child.pid) {
          if (isWindows) {
            killProcessGroup(child.pid, true);
          } else {
            try { process.kill(-child.pid, 'SIGTERM'); } catch {}
            setTimeout(() => {
              try { process.kill(-child.pid, 'SIGKILL'); } catch {}
            }, 2000).unref();
          }
        }
      }, timeoutMs);
    }

    const finish = (code, signal, err) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (logStream) {
        logStream.end();
      }
      void spawned.then(() => resolve({
        code: err ? 1 : timedOut ? 124 : code ?? 1,
        signal,
        timedOut,
        output: err ? `${captured}\n${err.message}` : captured,
      }));
    };

    child.once('error', (err) => finish(1, null, err));
    child.once('close', (code, signal) => finish(code, signal, null));
  });
}

function spritesTaskRequest(socketPath, method, body = null, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    const payload = body ? JSON.stringify(body) : null;
    const req = httpRequest(
      {
        socketPath,
        method,
        path: `/v1/tasks/${KEEP_AWAKE_TASK}`,
        headers: {
          Host: 'sprite',
          ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) } : {}),
        },
        timeout: timeoutMs,
      },
      (res) => {
        res.resume();
        res.once('end', () => resolve(res.statusCode));
      },
    );
    req.once('timeout', () => req.destroy(new Error('timeout')));
    req.once('error', () => resolve(null));
    if (payload) req.write(payload);
    req.end();
  });
}

/**
 * Hold the Sprite awake while an install runs (same Tasks API as
 * sprites-control.py). A Sprite pauses when no exec, console or connection is
 * active, and apt interrupted by a pause leaves dpkg half-configured. Best
 * effort: outside Sprites there is no management socket and nothing to hold.
 */
export async function startKeepAwake({
  socketPath = DEFAULT_MANAGEMENT_SOCKET,
  refreshMs = 120_000,
  request = spritesTaskRequest,
} = {}) {
  if (isWindows || !existsSync(socketPath)) return async () => {};
  const hold = () => request(socketPath, 'PUT', { expire: '5m' });
  await hold();
  const timer = setInterval(() => {
    void hold();
  }, refreshMs);
  timer.unref?.();
  return async () => {
    clearInterval(timer);
    await request(socketPath, 'DELETE');
  };
}

export async function readStatus({
  layersDir = DEFAULT_LAYERS_DIR,
  stateDir = DEFAULT_STATE_DIR,
} = {}) {
  const available = await loadAvailableLayers(layersDir);
  const plan = await readJsonFile(join(stateDir, 'plan.json'));
  const planLayers = plan?.layers && typeof plan.layers === 'object' ? plan.layers : {};
  const result = {};

  for (const [id, meta] of Object.entries(available)) {
    const rawReceipt = await readJsonFile(join(stateDir, `${id}.json`));
    const receipt = normalizeReceipt(rawReceipt);
    const plannedVersion = Number.isInteger(planLayers[id]?.version) ? planLayers[id].version : null;
    const installedVersion = receipt?.state === 'ready' && Number.isInteger(receipt.version) ? receipt.version : null;
    const outdated =
      (plannedVersion !== null && plannedVersion > meta.version) ||
      (installedVersion !== null && installedVersion < meta.version) ||
      (installedVersion !== null && plannedVersion !== null && plannedVersion > installedVersion);

    let state = 'not_installed';
    if (outdated) {
      state = 'outdated';
    } else if (receipt?.state) {
      state = receipt.state;
    }

    result[id] = {
      available: meta.version,
      installed: receipt?.state === 'ready' ? (receipt.version ?? null) : null,
      receipt_version: receipt?.version ?? null,
      state,
      outdated,
      started_at: receipt?.started_at ?? null,
      finished_at: receipt?.finished_at ?? null,
      pid: receipt?.pid ?? null,
      error: receipt?.error ?? null,
      reason: receipt?.reason ?? null,
      log: receipt?.log ?? null,
    };
  }

  const agentRuntime = await readJsonFile(join(stateDir, 'agent-runtime.json'));
  return {
    layers: result,
    plan: planLayers,
    plan_written_at: plan?.written_at ?? null,
    ...(agentRuntime ? { agent_runtime: agentRuntime } : {}),
  };
}

export async function writePlan(planPayload, { stateDir = DEFAULT_STATE_DIR } = {}) {
  if (!planPayload || typeof planPayload !== 'object' || !planPayload.layers || typeof planPayload.layers !== 'object') {
    throw new Error('Plan must be a JSON object with a "layers" map');
  }
  const normalized = {
    written_at: typeof planPayload.written_at === 'string' && planPayload.written_at
      ? planPayload.written_at
      : new Date().toISOString(),
    layers: planPayload.layers,
  };
  await atomicWriteJson(join(stateDir, 'plan.json'), normalized, 0o644);
  return normalized;
}

export async function ensureLayers(
  requestedIds,
  {
    respectPlan = false,
    layersDir = DEFAULT_LAYERS_DIR,
    stateDir = DEFAULT_STATE_DIR,
    logDir = DEFAULT_LOG_DIR,
    lockFile = DEFAULT_LOCK_FILE,
    emit = (ev) => process.stdout.write(JSON.stringify(ev) + '\n'),
    env = process.env,
    lockTimeoutMs = 600_000,
    managementSocket = env.PUPPYONE_SPRITES_MANAGEMENT_SOCKET || DEFAULT_MANAGEMENT_SOCKET,
    keepAwake = startKeepAwake,
  } = {},
) {
  if (!Array.isArray(requestedIds) || requestedIds.length === 0) {
    throw new Error('At least one layer id is required');
  }
  const available = await loadAvailableLayers(layersDir);
  const ordered = resolveOrder(requestedIds, available);

  await mkdir(stateDir, { recursive: true, mode: 0o755 });
  await mkdir(logDir, { recursive: true, mode: 0o755 });

  const release = await acquireInstallLock(lockFile, { timeoutMs: lockTimeoutMs });
  try {
    const plan = await readJsonFile(join(stateDir, 'plan.json'));
    const planLayers = plan?.layers && typeof plan.layers === 'object' ? plan.layers : {};

    for (const id of ordered) {
      const layer = available[id];
      const planEntry = planLayers[id] || null;
      const receiptPath = join(stateDir, `${id}.json`);
      const logPath = join(logDir, `${id}.log`);

      if (respectPlan) {
        if (!planEntry || planEntry.allowed !== true) {
          const reason = planEntry?.reason || 'not_allowed';
          emit({
            layer: id,
            event: 'refused',
            reason,
            message: `Layer "${id}" is not allowed by plan (${reason})`,
          });
          return EXIT_REFUSED;
        }
      }

      if (planEntry && Number.isInteger(planEntry.version) && planEntry.version > layer.version) {
        emit({
          layer: id,
          event: 'skip',
          reason: 'outdated',
          message: `Layer "${id}" script v${layer.version} is older than plan v${planEntry.version}; skipping reinstall`,
        });
        continue;
      }

      const existing = normalizeReceipt(await readJsonFile(receiptPath));
      if (existing && existing.state === 'ready') {
        // D10 never-reinstall: a completed layer on a running computer is never re-run
        // when a newer layer version ships; report outdated and keep the existing install.
        if (Number.isInteger(existing.version) && existing.version < layer.version) {
          emit({
            layer: id,
            event: 'skip',
            reason: 'outdated',
            message: `Layer "${id}" installed v${existing.version} is older than available v${layer.version}; skipping reinstall (never reinstall)`,
          });
          continue;
        }
        if (existing.version === layer.version) {
          const checkRes = await runShellScript(layer.checkScript, { timeoutMs: 30_000, env });
          if (checkRes.code === 0) {
            emit({
              layer: id,
              event: 'skip',
              message: `Layer "${id}" v${layer.version} already installed`,
            });
            continue;
          }
        }
      }

      const startedAt = new Date().toISOString();
      const installingReceipt = {
        id,
        version: layer.version,
        state: 'installing',
        started_at: startedAt,
        finished_at: null,
        pid: process.pid,
        child_pid: null,
        boot_id: currentBootId(),
        error: null,
        reason: null,
        log: logPath,
      };
      await atomicWriteJson(receiptPath, installingReceipt, 0o644);
      emit({
        layer: id,
        event: 'start',
        message: `Installing layer "${id}" v${layer.version}`,
      });

      const timeoutMs = (Number(layer.timeout_seconds) || 300) * 1000;
      const stopKeepAwake = await keepAwake({ socketPath: managementSocket }).catch(() => async () => {});
      let installRes;
      let ok;
      let failureOutput;
      let failureReason;
      try {
        installRes = await runShellScript(layer.installScript, {
          timeoutMs,
          logPath,
          env,
          onSpawn: async (childPid) => {
            await release.recordChild?.(childPid);
            await atomicWriteJson(receiptPath, { ...installingReceipt, child_pid: childPid }, 0o644);
          },
        });

        ok = installRes.code === 0;
        failureOutput = installRes.output;
        failureReason = installRes.timedOut ? 'timeout' : null;

        if (ok) {
          const postCheck = await runShellScript(layer.checkScript, { timeoutMs: 30_000, logPath, env });
          if (postCheck.code !== 0) {
            ok = false;
            failureOutput = postCheck.output || `${isWindows ? 'check.ps1' : 'check.sh'} verification failed`;
            failureReason = 'check_failed';
          }
        }
      } finally {
        await stopKeepAwake().catch(() => {});
      }

      const finishedAt = new Date().toISOString();
      if (ok) {
        await atomicWriteJson(
          receiptPath,
          {
            id,
            version: layer.version,
            state: 'ready',
            started_at: startedAt,
            finished_at: finishedAt,
            pid: null,
            error: null,
            reason: null,
            log: logPath,
          },
          0o644,
        );
        emit({
          layer: id,
          event: 'done',
          message: `Layer "${id}" v${layer.version} ready`,
        });
      } else {
        if (!failureReason && NETWORK_ERROR_RE.test(failureOutput)) {
          failureReason = 'needs_network';
        }
        const sanitized = sanitizeErrorLines(failureOutput, 20) || (
          installRes.timedOut
            ? `Layer "${id}" timed out after ${layer.timeout_seconds}s`
            : `Layer "${id}" failed with exit code ${installRes.code}`
        );
        await atomicWriteJson(
          receiptPath,
          {
            id,
            version: layer.version,
            state: 'failed',
            started_at: startedAt,
            finished_at: finishedAt,
            pid: null,
            error: sanitized,
            reason: failureReason || 'install_failed',
            log: logPath,
          },
          0o644,
        );
        emit({
          layer: id,
          event: 'failed',
          reason: failureReason || 'install_failed',
          message: firstReasonLine(sanitized, `Layer "${id}" failed`),
          log: logPath,
        });
        return EXIT_FAILED;
      }
    }

    return EXIT_OK;
  } finally {
    await release();
  }
}

// A new cloud computer's PuppyOne Host enrolls with the one-time code the
// Cloud hands the machine (ADR-025 decision A). The Host looks for it in its
// data directory: `deployment` (the Cloud's API base) and `enroll-code`, both
// private files of the Agent user (UID 1000) the Host runs as.
export const DEFAULT_HOST_DATA_DIR = '/var/lib/puppyone-host';
const HOST_USER = 1000;
const ENROLL_CODE = /^[A-Za-z0-9_-]{32,128}$/;

function hostDeployment(value) {
  if (typeof value !== 'string' || /\s/.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && local)) return null;
  return value.replace(/\/+$/, '');
}

async function ownByHostUser(path) {
  const { chown } = await import('node:fs/promises');
  await chown(path, HOST_USER, HOST_USER);
}

export async function writeHostEnrollment(payload, { dataDir = DEFAULT_HOST_DATA_DIR, chown = ownByHostUser } = {}) {
  const keys = payload && typeof payload === 'object' ? Object.keys(payload).sort() : [];
  if (keys.join(',') !== 'code,deployment') throw new Error('Invalid host enrollment');
  const deployment = hostDeployment(payload.deployment);
  if (!deployment || typeof payload.code !== 'string' || !ENROLL_CODE.test(payload.code)) {
    throw new Error('Invalid host enrollment');
  }
  if (isWindows) {
    const sid = process.env.PUPPYONE_HOST_USER_SID;
    if (!/^S-1-5-21-(?:\d+-){3}\d+$/.test(sid || '')) throw new Error('Host account SID required');
    const script = fileURLToPath(new URL('../platform/win32/enroll-host.ps1', import.meta.url));
    return new Promise((resolve, reject) => {
      const child = spawn(resolveWindowsPowerShell(),
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script],
        { stdio: ['pipe', 'ignore', 'ignore'], windowsHide: true, timeout: 20000 });
      const fail = () => reject(new Error('Windows Host enrollment failed'));
      child.once('error', fail);
      child.stdin.once('error', fail);
      child.once('close', code => code === 0 ? resolve() : fail());
      child.stdin.end(JSON.stringify({ deployment, code: payload.code }));
    });
  }
  await mkdir(dataDir, { recursive: true, mode: 0o700 });
  await chmod(dataDir, 0o700);
  await chown(dataDir);
  for (const [name, value] of [['deployment', deployment], ['enroll-code', payload.code]]) {
    const path = join(dataDir, name);
    const tmp = `${path}.tmp.${process.pid}.${Date.now()}`;
    await writeFile(tmp, value, { mode: 0o600 });
    await chmod(tmp, 0o600);
    await chown(tmp);
    await rename(tmp, path);
  }
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function runCli(argv, { requireRoot = true, layersDir, stateDir, logDir, lockFile } = {}) {
  if (requireRoot && !isElevated()) {
    console.error(isWindows ? 'layers/run.mjs must run elevated (Administrator or SYSTEM)' : 'layers/run.mjs must run as root');
    return EXIT_USAGE_OR_AUTH;
  }

  const opts = {
    layersDir: layersDir || process.env.PUPPYONE_LAYERS_DIR || DEFAULT_LAYERS_DIR,
    stateDir: stateDir || process.env.PUPPYONE_LAYERS_STATE_DIR || DEFAULT_STATE_DIR,
    logDir: logDir || process.env.PUPPYONE_LAYERS_LOG_DIR || DEFAULT_LOG_DIR,
    lockFile: lockFile || process.env.PUPPYONE_LAYERS_LOCK_FILE || DEFAULT_LOCK_FILE,
  };

  const [cmd, ...rest] = argv;
  if (cmd === 'status' && rest.length === 0) {
    const status = await readStatus(opts);
    process.stdout.write(JSON.stringify(status) + '\n');
    return EXIT_OK;
  }

  // `plan --write --status` writes the plan and prints the status in one call, so
  // the backend needs a single remote exec per Agent run.
  if (cmd === 'plan' && rest[0] === '--write' && (rest.length === 1 || (rest.length === 2 && rest[1] === '--status'))) {
    const raw = await readStdinText();
    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      console.error('Invalid plan JSON on stdin');
      return EXIT_USAGE_OR_AUTH;
    }
    try {
      await writePlan(payload, opts);
      if (rest[1] === '--status') {
        process.stdout.write(JSON.stringify(await readStatus(opts)) + '\n');
      }
      return EXIT_OK;
    } catch (err) {
      console.error(err.message);
      return EXIT_USAGE_OR_AUTH;
    }
  }

  if (cmd === 'ensure') {
    let respectPlan = false;
    const ids = [];
    for (const arg of rest) {
      if (arg === '--respect-plan') {
        respectPlan = true;
      } else if (arg.startsWith('-')) {
        console.error(`Unknown option: ${arg}`);
        return EXIT_USAGE_OR_AUTH;
      } else {
        ids.push(arg);
      }
    }
    if (ids.length === 0) {
      console.error('Usage: run.mjs ensure [--respect-plan] <id>...');
      return EXIT_USAGE_OR_AUTH;
    }
    try {
      return await ensureLayers(ids, { ...opts, respectPlan });
    } catch (err) {
      console.error(err.message);
      return EXIT_USAGE_OR_AUTH;
    }
  }

  // `host-enrollment` reads `{deployment, code}` on stdin (never argv: a code
  // must not show in the process list).
  if (cmd === 'host-enrollment' && rest.length === 0) {
    try {
      await writeHostEnrollment(JSON.parse(await readStdinText()), {
        dataDir: process.env.PUPPYONE_HOST_DATA_DIR || DEFAULT_HOST_DATA_DIR,
      });
      return EXIT_OK;
    } catch (err) {
      console.error(err.message);
      return EXIT_USAGE_OR_AUTH;
    }
  }

  console.error('Usage: run.mjs <status | plan --write [--status] | ensure [--respect-plan] <id>... | host-enrollment>');
  return EXIT_USAGE_OR_AUTH;
}

const isDirectRun = Boolean(
  process.argv[1] &&
    (import.meta.url === pathToFileURL(process.argv[1]).href ||
      (isWindows &&
        resolvePath(fileURLToPath(import.meta.url)).toLowerCase() ===
          resolvePath(process.argv[1]).toLowerCase())),
);

if (isDirectRun) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
