/** Real-container smoke test for the Cloud Computer Screen (Xvnc + XFCE4).
 *
 * Boots the real `screen/supervisor.mjs` inside the built sandbox image,
 * verifies all core XFCE4 session clients come up cleanly without the
 * "Unable to load a failsafe session" dialog, and verifies an end-to-end RFB
 * handshake through the production `desktop-relay.mjs` entrypoint.
 */
import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { access, readdir, readFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import test from 'node:test';
import {
  SCREEN_RUN,
  VNC_SOCKET,
  screenEnvironment,
  superviseScreen,
} from '../supervisor.mjs';
import { verifyScreenAssets } from '../verify.mjs';

const execFileAsync = promisify(execFile);
const RUN_DOCKER_TEST = process.env.PUPPYONE_SCREEN_DOCKER_TEST === '1';

async function exists(path) {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

async function listProcessCommands() {
  const entries = await readdir('/proc');
  const comms = [];
  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    try {
      const comm = (await readFile(`/proc/${name}/comm`, 'utf8')).trim();
      if (comm) comms.push(comm);
    } catch {
      // Process exited between readdir and readFile.
    }
  }
  return comms;
}

async function waitFor(predicate, { timeoutMs = 15000, pollMs = 250, label = 'condition' } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastValue;
  while (Date.now() <= deadline) {
    lastValue = await predicate();
    if (lastValue) return lastValue;
    await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  throw new Error(`Timed out after ${timeoutMs}ms waiting for ${label} (last=${JSON.stringify(lastValue)})`);
}

async function searchXWindows(pattern, env) {
  try {
    const { stdout } = await execFileAsync('xdotool', ['search', '--name', pattern], {
      uid: 1000,
      gid: 1000,
      env,
      timeout: 3000,
    });
    return stdout.split('\n').map(s => s.trim()).filter(Boolean);
  } catch (error) {
    // xdotool exits 1 when no matching window exists.
    if (error.code === 1) return [];
    throw error;
  }
}

async function readRfbBannerViaRelay() {
  return await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['/opt/puppyone-agent/desktop-relay.mjs'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGTERM');
      reject(new Error(`Timed out waiting for RFB banner (stdout=${stdout}, stderr=${stderr})`));
    }, 10000);
    child.stdout.on('data', chunk => {
      stdout += chunk.toString('utf8');
      if (stdout.includes('\n')) {
        clearTimeout(timer);
        child.stdin.end();
        child.kill('SIGTERM');
        resolve(stdout.split('\n')[0]);
      }
    });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    child.once('error', err => { clearTimeout(timer); reject(err); });
    child.once('exit', code => {
      if (!stdout.includes('\n')) {
        clearTimeout(timer);
        reject(new Error(`desktop-relay exited (${code}) before RFB banner: ${stderr}`));
      }
    });
  });
}

test('installed screen assets and live Xvnc + XFCE4 session boot cleanly with RFB handshake', {
  skip: !RUN_DOCKER_TEST && 'Set PUPPYONE_SCREEN_DOCKER_TEST=1 inside the sandbox container',
}, async () => {
  await verifyScreenAssets({ installed: true });

  const stop = await superviseScreen({ registerSignals: false });
  const env = screenEnvironment({ runDir: SCREEN_RUN });
  try {
    await waitFor(() => exists(VNC_SOCKET), { label: 'VNC socket' });

    const requiredProcs = ['Xvnc', 'xfce4-session', 'xfwm4', 'xfsettingsd', 'xfce4-panel', 'xfdesktop'];
    await waitFor(async () => {
      const comms = await listProcessCommands();
      const missing = requiredProcs.filter(proc => !comms.includes(proc));
      return missing.length === 0 ? true : false;
    }, { timeoutMs: 20000, label: `XFCE4 processes (${requiredProcs.join(', ')})` });

    // Confirm no "Unable to load a failsafe session" error dialog popped up.
    const failsafeDialogs = await searchXWindows('Unable to load a failsafe session', env);
    assert.deepEqual(failsafeDialogs, [], 'XFCE must not display a failsafe session error dialog');

    // Verify end-to-end RFB handshake through the production relay entrypoint.
    const banner = await readRfbBannerViaRelay();
    assert.match(banner, /^RFB \d{3}\.\d{3}$/, `Expected valid RFB banner, got: ${banner}`);
  } finally {
    stop();
  }
});
