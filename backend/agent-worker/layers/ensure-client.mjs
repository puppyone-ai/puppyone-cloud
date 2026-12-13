#!/usr/bin/env node
/**
 * Client for `/run/puppyone-layers/helper.sock` used by `cua-driver` and
 * `puppyone-desktop` wrappers to ensure the desktop is installed and running.
 *
 * Exit codes:
 *   0  = ready
 *   75 = still preparing (retry shortly; safely below Claude Code's 120s Bash timeout)
 *   77 = not enabled for this project
 *   1  = setup failed, including packages that could not be downloaded
 */
import net from 'node:net';
import { resolve as resolvePath } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isWindows, layersHelperIpcEndpoint } from '../platform/index.mjs';
import { DEFAULT_DESKTOP_ETA_SECONDS } from './state.mjs';

export const DEFAULT_HELPER_SOCKET = layersHelperIpcEndpoint;
export const DEFAULT_WAIT_SECONDS = 100;

export const EXIT_READY = 0;
export const EXIT_FAILED = 1;
export const EXIT_PREPARING = 75;
export const EXIT_NOT_ENABLED = 77;

export function ensureCapability(
  capability,
  {
    waitSeconds = DEFAULT_WAIT_SECONDS,
    socketPath = process.env.PUPPYONE_LAYERS_HELPER_SOCK || DEFAULT_HELPER_SOCKET,
    ifHelperAvailable = false,
    stderr = (line) => process.stderr.write(`${line}\n`),
  } = {},
) {
  return new Promise((resolve) => {
    let settled = false;
    let buffer = '';
    const startedAt = Date.now();
    const waitMs = Math.max(1000, Number(waitSeconds) * 1000);
    let lastEta = DEFAULT_DESKTOP_ETA_SECONDS;

    const finish = (code, message = null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (message) stderr(message);
      try { socket.destroy(); } catch {}
      resolve(code);
    };

    const socket = net.connect(socketPath);

    const timer = setTimeout(() => {
      const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
      const remaining = Math.max(10, lastEta - elapsedSec);
      finish(
        EXIT_PREPARING,
        `Desktop is still being prepared (about ${remaining} s left). Run the same command again shortly.`,
      );
    }, waitMs);

    socket.once('connect', () => {
      socket.write(`${JSON.stringify({ op: 'ensure', capability })}\n`);
    });

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');
      while (true) {
        const nl = buffer.indexOf('\n');
        if (nl === -1) break;
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (!line) continue;
        let ev;
        try {
          ev = JSON.parse(line);
        } catch {
          continue;
        }

        if (typeof ev.eta_seconds === 'number' && ev.eta_seconds > 0) {
          lastEta = Math.round(ev.eta_seconds);
        }

        if (ev.event === 'progress') {
          if (ev.message) stderr(`[desktop] ${ev.message}`);
          continue;
        }
        if (ev.event === 'ready') {
          finish(EXIT_READY);
          return;
        }
        if (ev.event === 'preparing') {
          const eta = typeof ev.eta_seconds === 'number' ? Math.round(ev.eta_seconds) : lastEta;
          finish(
            EXIT_PREPARING,
            `Desktop is still being prepared (about ${eta} s left). Run the same command again shortly.`,
          );
          return;
        }
        if (ev.event === 'refused') {
          finish(
            EXIT_NOT_ENABLED,
            'Computer use is not enabled for this project (needs a plan with Cloud Computer desktop).',
          );
          return;
        }
        if (ev.event === 'failed') {
          if (ev.reason === 'needs_network') {
            // Not "still preparing": nothing in this computer can fix the network,
            // so the Agent must be able to tell the user. The backend retries later.
            finish(
              EXIT_FAILED,
              'Desktop setup could not download its packages (network blocked or unavailable). Tell the user; it is retried automatically later.',
            );
            return;
          }
          const detail = (ev.message || ev.reason || 'unknown error').replace(/\s+/g, ' ').trim();
          finish(
            EXIT_FAILED,
            `Desktop setup failed: ${detail}. Tell the user; do not retry right away.`,
          );
          return;
        }
        if (ev.event === 'error') {
          const detail = (ev.message || ev.reason || 'helper error').replace(/\s+/g, ' ').trim();
          finish(
            EXIT_FAILED,
            `Desktop setup failed: ${detail}. Tell the user; do not retry right away.`,
          );
          return;
        }
      }
    });

    socket.once('error', (err) => {
      if (ifHelperAvailable && ['ENOENT', 'ECONNREFUSED'].includes(err?.code)) {
        finish(EXIT_READY);
        return;
      }
      finish(
        EXIT_FAILED,
        `Desktop setup failed: ${err?.message || 'helper unavailable'}. Tell the user; do not retry right away.`,
      );
    });

    socket.once('end', () => {
      if (!settled) {
        const elapsedSec = Math.round((Date.now() - startedAt) / 1000);
        const remaining = Math.max(10, lastEta - elapsedSec);
        finish(
          EXIT_PREPARING,
          `Desktop is still being prepared (about ${remaining} s left). Run the same command again shortly.`,
        );
      }
    });
  });
}

function parseCliArgs(argv) {
  let capability = null;
  let waitSeconds = DEFAULT_WAIT_SECONDS;
  let ifHelperAvailable = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--wait' && i + 1 < argv.length) {
      const parsed = Number(argv[++i]);
      if (Number.isFinite(parsed) && parsed > 0) waitSeconds = parsed;
    } else if (arg.startsWith('--wait=')) {
      const parsed = Number(arg.slice('--wait='.length));
      if (Number.isFinite(parsed) && parsed > 0) waitSeconds = parsed;
    } else if (arg === '--if-helper-available') {
      ifHelperAvailable = true;
    } else if (!arg.startsWith('-') && !capability) {
      capability = arg;
    }
  }
  return { capability, waitSeconds, ifHelperAvailable };
}

const isDirectRun = Boolean(
  process.argv[1] &&
    (import.meta.url === pathToFileURL(process.argv[1]).href ||
      (isWindows &&
        resolvePath(fileURLToPath(import.meta.url)).toLowerCase() ===
          resolvePath(process.argv[1]).toLowerCase())),
);

if (isDirectRun) {
  const { capability, waitSeconds, ifHelperAvailable } = parseCliArgs(process.argv.slice(2));
  if (!capability) {
    console.error('Usage: ensure-client.mjs <capability> [--wait <seconds>] [--if-helper-available]');
    process.exit(1);
  }
  const code = await ensureCapability(capability, { waitSeconds, ifHelperAvailable });
  process.exit(code);
}
