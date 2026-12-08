#!/usr/bin/env node
/**
 * Root-owned local provisioning helper daemon (`layers/helper.mjs`).
 *
 * Started by `sprites-init.mjs` on Sprites 1.0 computers when `layers/run.mjs`
 * exists. Listens on `/run/puppyone-layers/helper.sock` (dir 0755, socket 0666)
 * so unprivileged UID 1000 Agent commands (`cua-driver`, `puppyone-desktop`)
 * can request on-demand desktop preparation/start strictly within the backend's
 * `/opt/puppyone/layers/plan.json` allowance.
 */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, unlink } from 'node:fs/promises';
import net from 'node:net';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CUA_DRIVER_SOCKET, ensureScreenRunning } from '../screen/supervisor.mjs';
import {
  DEFAULT_DESKTOP_ETA_SECONDS,
  DEFAULT_STATE_DIR,
  HELPER_FAILURE_COOLDOWN_MS,
  firstReasonLine,
  parseTimestampMs,
  readComputerUseState,
  readPlanSync,
  readReceiptSync,
} from './state.mjs';

export const HELPER_RUN_DIR = '/run/puppyone-layers';
export const HELPER_SOCKET = `${HELPER_RUN_DIR}/helper.sock`;
export const ALLOWED_CAPABILITIES = Object.freeze({ desktop: 'desktop' });

const RUN_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'run.mjs');
const MAX_LINE_BYTES = 16 * 1024;

function writeLine(socket, payload) {
  if (!socket || socket.destroyed || !socket.writable) return;
  try {
    socket.write(`${JSON.stringify(payload)}\n`);
  } catch {
    // ignore broken peer sockets
  }
}

async function waitForFile(filePath, timeoutMs = 20_000, pollMs = 150) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() <= deadline) {
    if (existsSync(filePath)) return true;
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
  return existsSync(filePath);
}

async function defaultStartDesktop({ cuaSocket = CUA_DRIVER_SOCKET, timeoutMs = 20_000 } = {}) {
  await ensureScreenRunning({ timeoutMs });
  const ready = await waitForFile(cuaSocket, timeoutMs);
  if (!ready) {
    throw new Error('Timed out waiting for cua-driver socket');
  }
}

function defaultRunDesktopEnsure(onEvent) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [RUN_SCRIPT, 'ensure', '--respect-plan', 'desktop'], {
      cwd: '/',
      env: process.env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stderr = '';
    let lastEvent = null;
    const rl = createInterface({ input: child.stdout });
    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      try {
        const ev = JSON.parse(trimmed);
        lastEvent = ev;
        onEvent(ev);
      } catch {
        // ignore non-JSON line
      }
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
      if (stderr.length > 16384) stderr = stderr.slice(-16384);
    });
    child.once('error', (err) => {
      resolve({ code: 1, lastEvent: { event: 'failed', reason: 'spawn_error', message: err.message } });
    });
    child.once('close', (code) => {
      rl.close();
      resolve({
        code: code ?? 1,
        lastEvent,
        stderr: stderr.trim(),
      });
    });
  });
}

export function createLayersHelper({
  socketPath = HELPER_SOCKET,
  stateDir = DEFAULT_STATE_DIR,
  cuaSocket = CUA_DRIVER_SOCKET,
  failureCooldownMs = HELPER_FAILURE_COOLDOWN_MS,
  now = () => Date.now(),
  runDesktopEnsure = defaultRunDesktopEnsure,
  startDesktop = () => defaultStartDesktop({ cuaSocket }),
} = {}) {
  let server = null;
  let inFlight = null;
  let lastFailure = null;

  function checkRecentFailure() {
    const currentNow = now();
    if (lastFailure && currentNow - lastFailure.atMs < failureCooldownMs) {
      return lastFailure.event;
    }
    const receipt = readReceiptSync('desktop', stateDir);
    if (receipt && receipt.state === 'failed') {
      const failedAt = parseTimestampMs(receipt.finished_at) ?? parseTimestampMs(receipt.started_at);
      if (failedAt !== null && currentNow - failedAt < failureCooldownMs) {
        return {
          event: 'failed',
          reason: receipt.reason || 'install_failed',
          message: firstReasonLine(receipt.error, 'Desktop setup failed'),
          log: receipt.log || null,
          cached: true,
        };
      }
    }
    return null;
  }

  function startOrAttachEnsure(socket) {
    if (inFlight) {
      for (const past of inFlight.history) {
        writeLine(socket, past);
      }
      inFlight.subscribers.add(socket);
      socket.once('close', () => inFlight?.subscribers.delete(socket));
      return;
    }

    const job = {
      history: [],
      subscribers: new Set([socket]),
    };
    socket.once('close', () => job.subscribers.delete(socket));
    inFlight = job;

    const broadcast = (event) => {
      job.history.push(event);
      if (job.history.length > 64) job.history.shift();
      for (const peer of [...job.subscribers]) {
        writeLine(peer, event);
      }
    };

    const closeAll = () => {
      for (const peer of [...job.subscribers]) {
        try { peer.end(); } catch {}
      }
      job.subscribers.clear();
    };

    (async () => {
      try {
        const plan = readPlanSync(stateDir);
        const desktopPlan = plan?.layers?.desktop;
        if (!desktopPlan || desktopPlan.allowed !== true) {
          if (desktopPlan?.reason === 'pending') {
            broadcast({
              event: 'preparing',
              reason: 'pending',
              eta_seconds: DEFAULT_DESKTOP_ETA_SECONDS,
            });
          } else {
            broadcast({
              event: 'refused',
              reason: desktopPlan?.reason || 'not_enabled',
            });
          }
          return;
        }

        const state = readComputerUseState({ stateDir, nowMs: now() });
        if (state && state.state === 'ready') {
          await startDesktop();
          broadcast({ event: 'ready' });
          return;
        }

        const cached = checkRecentFailure();
        if (cached) {
          broadcast(cached);
          return;
        }

        const result = await runDesktopEnsure((ev) => {
          if (ev.event === 'start' || ev.event === 'skip' || ev.event === 'done') {
            broadcast({
              event: 'progress',
              layer: ev.layer,
              stage: ev.event,
              message: ev.message || '',
            });
          }
        });

        if (result.code === 2 || result.lastEvent?.event === 'refused') {
          broadcast({
            event: 'refused',
            reason: result.lastEvent?.reason || 'not_allowed',
          });
          return;
        }

        if (result.code !== 0) {
          const failEvent = {
            event: 'failed',
            reason: result.lastEvent?.reason || 'install_failed',
            message:
              result.lastEvent?.message ||
              firstReasonLine(result.stderr, 'Desktop installation failed'),
            log: result.lastEvent?.log || '/var/log/puppyone/layers/desktop.log',
          };
          lastFailure = { atMs: now(), event: { ...failEvent, cached: true } };
          broadcast(failEvent);
          return;
        }

        await startDesktop();
        lastFailure = null;
        broadcast({ event: 'ready' });
      } catch (err) {
        const failEvent = {
          event: 'failed',
          reason: 'start_failed',
          message: firstReasonLine(err?.message || String(err), 'Desktop failed to start'),
          log: '/var/log/puppyone/layers/desktop.log',
        };
        lastFailure = { atMs: now(), event: { ...failEvent, cached: true } };
        broadcast(failEvent);
      } finally {
        inFlight = null;
        closeAll();
      }
    })();
  }

  function handleRequest(socket, msg) {
    if (!msg || typeof msg !== 'object' || typeof msg.op !== 'string') {
      writeLine(socket, { event: 'error', reason: 'invalid_request', message: 'Expected JSON object with op' });
      socket.end();
      return;
    }

    if (msg.op === 'status') {
      const st = readComputerUseState({ stateDir, nowMs: now() }) || {
        state: 'not_enabled',
        eta_seconds: null,
        reason: 'no_plan',
      };
      writeLine(socket, { capability: 'desktop', ...st });
      socket.end();
      return;
    }

    if (msg.op === 'ensure') {
      if (typeof msg.capability !== 'string' || !Object.hasOwn(ALLOWED_CAPABILITIES, msg.capability)) {
        writeLine(socket, {
          event: 'error',
          reason: 'unsupported_capability',
          message: `Unsupported capability: ${String(msg.capability)}`,
        });
        socket.end();
        return;
      }
      startOrAttachEnsure(socket);
      return;
    }

    writeLine(socket, {
      event: 'error',
      reason: 'unsupported_op',
      message: `Unsupported op: ${msg.op}`,
    });
    socket.end();
  }

  async function start() {
    await mkdir(dirname(socketPath), { recursive: true, mode: 0o755 });
    await chmod(dirname(socketPath), 0o755).catch(() => {});
    await unlink(socketPath).catch((err) => {
      if (err?.code !== 'ENOENT') throw err;
    });

    server = net.createServer((socket) => {
      let buffer = '';
      let handled = false;
      socket.on('data', (chunk) => {
        if (handled) return;
        buffer += chunk.toString('utf8');
        if (Buffer.byteLength(buffer, 'utf8') > MAX_LINE_BYTES) {
          handled = true;
          writeLine(socket, { event: 'error', reason: 'line_too_large', message: 'Request exceeds limit' });
          socket.end();
          return;
        }
        const nl = buffer.indexOf('\n');
        if (nl === -1) return;
        handled = true;
        const line = buffer.slice(0, nl).trim();
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          writeLine(socket, { event: 'error', reason: 'invalid_json', message: 'Invalid JSON request' });
          socket.end();
          return;
        }
        handleRequest(socket, parsed);
      });
      socket.on('error', () => {});
    });

    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, () => {
        server.off('error', reject);
        resolve();
      });
    });
    await chmod(socketPath, 0o666);
    return server;
  }

  async function close() {
    if (server) {
      const s = server;
      server = null;
      await new Promise((resolve) => s.close(() => resolve()));
    }
    await unlink(socketPath).catch(() => {});
  }

  return { start, close, socketPath };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (typeof process.getuid === 'function' && process.getuid() !== 0) {
    console.error('layers/helper.mjs must run as root');
    process.exit(3);
  }
  const helper = createLayersHelper();
  await helper.start();
  const stop = () => {
    void helper.close().finally(() => process.exit(0));
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
}
