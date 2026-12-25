/** Relay WebRTC SDP/ICE NDJSON signaling between provider stdio and `puppyone-stream`.
 *
 * Run by the provider over its authenticated transport (`screen_signal`, per viewer).
 * Runs in the system transport plane (root, matching `relay.mjs`) so WebRTC STUN/TURN
 * media works even when the untrusted task user (uid 1000) has sealed egress.
 * Lazily starts the Xvnc + XFCE4 display supervisor on first access (~1s), then
 * spawns `/usr/local/bin/puppyone-stream` with NDJSON signaling over stdin/stdout.
 *
 * If the streamer binary is absent, emits a structured JSON error and exits cleanly
 * so the client falls back immediately to accelerated VNC.
 */
import { spawn } from 'node:child_process';
import { access } from 'node:fs/promises';
import { isWindows, terminateChild, windows } from '../platform/index.mjs';
import {
  DESKTOP_DISPLAY,
  SCREEN_RUN,
  STREAMER_BIN,
  ensureScreenRunning,
} from './supervisor.mjs';

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

if (!(await exists(STREAMER_BIN))) {
  process.stdout.write(
    JSON.stringify({
      type: 'error',
      code: 'streamer_unavailable',
      message: 'puppyone-stream is not installed in this image',
    }) + '\n',
  );
  process.exit(0);
}

try {
  await ensureScreenRunning({ timeoutMs: 20_000 });
} catch {
  process.stdout.write(
    JSON.stringify({
      type: 'error',
      code: 'display_unavailable',
      message: 'Screen display failed to become ready',
    }) + '\n',
  );
  process.exit(3);
}

const streamerArgs = [
  '--display',
  DESKTOP_DISPLAY,
  '--fps',
  process.env.PUPPYONE_STREAM_FPS || '30',
  '--bitrate-kbps',
  process.env.PUPPYONE_STREAM_BITRATE_KBPS || '2500',
];

const child = isWindows
  ? await windows.spawnScreenStreamer(STREAMER_BIN, streamerArgs)
  : spawn(STREAMER_BIN, streamerArgs, {
      env: {
        PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        HOME: '/home/node',
        DISPLAY: DESKTOP_DISPLAY,
        XDG_RUNTIME_DIR: `${SCREEN_RUN}/xdg`,
      },
      stdio: ['pipe', 'pipe', 'inherit'],
    });
if (isWindows) child.stderr.pipe(process.stderr);

process.stdin.pipe(child.stdin);
child.stdout.pipe(process.stdout);

const stop = () => {
  terminateChild(child, isWindows);
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
process.stdin.once('end', () => {
  try {
    child.stdin.end();
  } catch {}
});
child.once('error', error => {
  process.stdout.write(
    JSON.stringify({
      type: 'error',
      code: 'streamer_spawn_failed',
      message: error.message,
    }) + '\n',
  );
  process.exit(4);
});
child.once('exit', code => process.exit(code ?? 0));
