/**
 * Thin Windows launcher for `cua-driver.exe` (invoked by `cua-driver.cmd`).
 *
 * Mirrors Linux `screen/assets/bin/cua-driver`:
 * 1. For daemon subcommands (`call`, `status`, `stop`, `revoke`, `mcp`, `sessions`, `history`),
 *    best-effort ensures the Windows desktop layer via `\\.\pipe\puppyone-layers-helper`.
 * 2. Ensures a per-user `cua-driver.exe serve` daemon is running on a private named pipe
 *    (`\\.\pipe\puppyone-cua-<username>`) under the calling low-privilege task identity
 *    (so it inherits the task's Job Object and D4 NTFS/secret isolation).
 * 3. Forwards the command with `--socket <pipe>` without shell quote mangling.
 */
import { spawn, spawnSync } from 'node:child_process';
import { closeSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

const DAEMON_SUBCMDS = new Set(['call', 'status', 'stop', 'revoke', 'mcp', 'sessions', 'history']);

const bin = process.env.PUPPYONE_CUA_BIN || 'C:\\ProgramData\\PuppyOne\\bin\\cua-driver.exe';
const ensureClient =
  process.env.PUPPYONE_ENSURE_CLIENT || 'C:\\ProgramData\\PuppyOne\\agent\\layers\\ensure-client.mjs';
const waitSeconds = process.env.PUPPYONE_DESKTOP_WAIT_SECONDS || '100';

const argv = process.argv.slice(2);
if (argv.length === 0) {
  const res = spawnSync(bin, [], { stdio: 'inherit', windowsHide: true });
  process.exit(res.status ?? 1);
}

const subcmd = argv[0];
const rest = argv.slice(1);
const hasSocketArg = rest.some((arg) => arg === '--socket' || arg.startsWith('--socket='));

function defaultUserPipe() {
  if (process.env.PUPPYONE_CUA_SOCKET) return process.env.PUPPYONE_CUA_SOCKET;
  const rawUser = (process.env.USERNAME || os.userInfo().username || 'agent').replace(/[^a-zA-Z0-9._-]/g, '_');
  return `\\\\.\\pipe\\puppyone-cua-${rawUser}`;
}

function probePipe(pipePath, timeoutMs = 250) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    const sock = net.connect(pipePath);
    const timer = setTimeout(() => {
      sock.destroy();
      finish(false);
    }, timeoutMs);
    sock.once('connect', () => {
      clearTimeout(timer);
      sock.destroy();
      finish(true);
    });
    sock.once('error', () => {
      clearTimeout(timer);
      sock.destroy();
      finish(false);
    });
  });
}

async function ensureUserDaemon(pipePath, timeoutMs = 15_000) {
  if (await probePipe(pipePath, 250)) return;

  const homeDir = process.env.USERPROFILE || process.env.HOME || os.homedir();
  const cfgDir = path.join(homeDir, '.cua-driver');
  try {
    mkdirSync(cfgDir, { recursive: true });
  } catch {}
  const pidFile = path.join(cfgDir, 'daemon.pid');
  const logFile = path.join(cfgDir, 'daemon.log');
  const logFd = openSync(logFile, 'w');

  let exitedCode = null;
  let daemon;
  try {
    daemon = spawn(
      bin,
      [
        'serve',
        '--socket',
        pipePath,
        '--pid-file',
        pidFile,
        '--dangerously-bypass-approvals',
        '--no-overlay',
      ],
      {
        detached: true,
        stdio: ['ignore', logFd, logFd],
        env: {
          ...process.env,
          CUA_DRIVER_TELEMETRY: '0',
          DO_NOT_TRACK: '1',
        },
        windowsHide: true,
      },
    );
  } finally {
    closeSync(logFd);
  }
  daemon.once('exit', (code) => {
    exitedCode = code ?? 1;
  });

  const readLog = () => {
    try {
      return readFileSync(logFile, 'utf8').trim().slice(-2000);
    } catch {
      return '';
    }
  };

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await probePipe(pipePath, 250)) {
      daemon.unref();
      return;
    }
    if (exitedCode !== null) {
      throw new Error(
        `cua-driver serve exited early (${exitedCode}): ${readLog() || 'no output'}`,
      );
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  try {
    daemon.kill();
  } catch {}
  throw new Error(
    `Timed out waiting for cua-driver daemon on ${pipePath}: ${readLog() || 'no output'}`,
  );
}

async function main() {
  if (DAEMON_SUBCMDS.has(subcmd.toLowerCase())) {
    if (process.env.PUPPYONE_SKIP_ENSURE !== '1' && ensureClient) {
      const ens = spawnSync(
        process.execPath,
        [ensureClient, 'desktop', '--wait', String(waitSeconds), '--if-helper-available'],
        { stdio: 'inherit', windowsHide: true },
      );
      if (ens.status && ens.status !== 0) {
        process.exit(ens.status);
      }
    }

    if (!hasSocketArg) {
      const pipePath = defaultUserPipe();
      if (subcmd.toLowerCase() !== 'stop') {
        try {
          await ensureUserDaemon(pipePath);
        } catch (err) {
          console.error(err.message);
          process.exit(1);
        }
      }
      const res = spawnSync(bin, [subcmd, '--socket', pipePath, ...rest], {
        stdio: 'inherit',
        windowsHide: true,
      });
      process.exit(res.status ?? 1);
    }
  }

  const res = spawnSync(bin, argv, { stdio: 'inherit', windowsHide: true });
  process.exit(res.status ?? 1);
}

await main();
