/**
 * Sprites 2 managed service (``puppyone-mount``) for Tier 2 Agent Sprites.
 *
 * Supervises the root-owned remote ``/workspace/repo`` mount over Sprites 2
 * internal TCP (``workspace--<host>.sprite.internal:2222``):
 * - Reconnects automatically after warm/cold wake when ``mount-spec.json`` exists.
 * - Unmounts cleanly on SIGTERM/SIGINT (invoked by ``pause_resource``) so the
 *   TCP tunnel is severed and the Project Host Sprite can idle to sleep.
 */

import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { EXPORT_ROOT, mountHostExport, unmountHostExport } from './workbench-host-export.mjs';

export const MOUNT_SPEC_PATH = `${EXPORT_ROOT}/mount-spec.json`;
export const DEFAULT_POLL_MS = 5000;

export async function readMountSpec(specPath = MOUNT_SPEC_PATH) {
  try {
    const raw = await readFile(specPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (
      !parsed ||
      typeof parsed !== 'object' ||
      !parsed.workbench ||
      !parsed.generation ||
      !parsed.host_ip ||
      !parsed.host_public_key
    ) {
      return null;
    }
    return parsed;
  } catch (error) {
    if (error && error.code === 'ENOENT') return null;
    throw error;
  }
}

export function createMountSupervisor({
  specPath = MOUNT_SPEC_PATH,
  pollMs = DEFAULT_POLL_MS,
  readSpec = readMountSpec,
  mountFn = mountHostExport,
  unmountFn = unmountHostExport,
} = {}) {
  let stopping = false;
  let timer = null;

  async function tick() {
    if (stopping) return { status: 'stopping' };
    const spec = await readSpec(specPath);
    if (!spec) return { status: 'waiting_for_spec' };
    const result = await mountFn(spec);
    return { status: 'mounted', result };
  }

  async function stop() {
    if (stopping) return;
    stopping = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    try {
      await unmountFn();
    } catch {
      // Best-effort clean unmount during Sprite pause.
    }
  }

  async function runForever() {
    while (!stopping) {
      try {
        await tick();
      } catch (error) {
        process.stderr.write(`[puppyone-mount] mount retry: ${error?.message || error}\n`);
      }
      if (stopping) break;
      await new Promise(resolve => {
        timer = setTimeout(() => {
          timer = null;
          resolve();
        }, pollMs);
      });
    }
  }

  return { tick, stop, runForever };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  if (process.getuid() !== 0) throw new Error('puppyone-mount service requires root');
  const supervisor = createMountSupervisor();
  const handleSignal = () => {
    void supervisor.stop().finally(() => process.exit(0));
  };
  process.on('SIGTERM', handleSignal);
  process.on('SIGINT', handleSignal);
  await supervisor.runForever();
}
