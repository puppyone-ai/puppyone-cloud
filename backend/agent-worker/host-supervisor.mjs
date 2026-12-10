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
import { spawn } from 'node:child_process';
import { access, constants } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const HOST_LAUNCHER = '/usr/local/bin/puppyone-host-start';
export const HOST_USER = { uid: 1000, gid: 1000, home: '/home/node' };
const WAITING = 75;

export function superviseHost({
  launcher = HOST_LAUNCHER,
  user = HOST_USER,
  lookAgainMs = 15_000,
  backoffMs = 250,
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
      await access(launcher, constants.X_OK);
    } catch {
      later(lookAgainMs);
      return;
    }
    const started = Date.now();
    const options = { stdio: ['ignore', 'inherit', 'inherit'] };
    if (user) {
      options.uid = user.uid;
      options.gid = user.gid;
      options.env = { ...process.env, HOME: user.home, USER: 'node' };
    }
    const running = spawn(launcher, [], options);
    child = running;
    running.once('error', (error) => {
      console.error('PuppyOne Host could not start:', error.message);
    });
    running.once('exit', (code) => {
      child = null;
      if (stopping) return;
      if (code === WAITING) {
        failures = 0;
        later(lookAgainMs);
        return;
      }
      failures = Date.now() - started > 30_000 ? 0 : failures + 1;
      later(Math.min(30_000, backoffMs * 2 ** Math.min(failures, 7)));
    });
  };

  void start();
  return {
    stop() {
      stopping = true;
      clearTimeout(timer);
      if (child) child.kill('SIGTERM');
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const host = superviseHost();
  process.once('SIGTERM', () => host.stop());
  process.once('SIGINT', () => host.stop());
}
