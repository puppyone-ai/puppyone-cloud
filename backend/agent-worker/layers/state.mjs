/**
 * Shared disk-backed provisioning state reader used by helper.mjs,
 * agent-compute/runs.mjs, execd/daemon.mjs, and loop.mjs.
 *
 * Reads `/opt/puppyone/layers/plan.json` and `/opt/puppyone/layers/<id>.json`
 * synchronously so both async and sync callers can determine the truthful
 * four-state computer-use status (`ready`, `preparing`, `failed`, `not_enabled`)
 * even across `sudo -n --` env resets.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { currentBootIdSync, isWindows, layersStateDir } from '../platform/index.mjs';

export const DEFAULT_STATE_DIR = layersStateDir;
export const DESKTOP_LAYER_ID = isWindows ? 'windows-desktop' : 'desktop';
export const DEFAULT_DESKTOP_ETA_SECONDS = 265;
export const FAILED_RETRY_COOLDOWN_MS = 10 * 60 * 1000;
export const HELPER_FAILURE_COOLDOWN_MS = 5 * 60 * 1000;

export function desktopLayerIdForPlan(plan, fallback = DESKTOP_LAYER_ID) {
  const layers = plan?.layers;
  if (layers && typeof layers === 'object') {
    if (Object.hasOwn(layers, fallback)) return fallback;
    if (Object.hasOwn(layers, 'windows-desktop')) return 'windows-desktop';
    if (Object.hasOwn(layers, 'desktop')) return 'desktop';
  }
  return fallback;
}

const SECRET_LINE_RE =
  /(?:token|secret|password|passwd|authorization\s*:|bearer\s+\S+|api[_-]?key|private\s+key|\bsk-[a-z0-9_-]{10,}|\bgh[ops]_[a-z0-9]{10,}|\beyJ[A-Za-z0-9_-]{10,}\.)/i;

export function sanitizeErrorLines(text, maxLines = 20) {
  if (!text || typeof text !== 'string') return '';
  const lines = text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0 && !SECRET_LINE_RE.test(line));
  return lines.slice(-maxLines).join('\n');
}

export function firstReasonLine(text, fallback = 'install_failed') {
  const cleaned = sanitizeErrorLines(text, 20);
  if (!cleaned) return fallback;
  const lines = cleaned.split('\n');
  const last = lines[lines.length - 1].trim();
  return (last || fallback).slice(0, 200);
}

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function readJsonSyncSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

export function readPlanSync(stateDir = DEFAULT_STATE_DIR) {
  const plan = readJsonSyncSafe(join(stateDir, 'plan.json'));
  if (!plan || !plan.layers || typeof plan.layers !== 'object') return null;
  return plan;
}

export function readReceiptSync(layerId, stateDir = DEFAULT_STATE_DIR) {
  return readJsonSyncSafe(join(stateDir, `${layerId}.json`));
}

const BOOT_ID_FILE = '/proc/sys/kernel/random/boot_id';

/** Current kernel boot id, or null where the platform has none (tests on macOS). */
export function currentBootId(bootIdFile = null) {
  if (bootIdFile) {
    try {
      return readFileSync(bootIdFile, 'utf8').trim() || null;
    } catch {
      return null;
    }
  }
  if (isWindows) {
    return currentBootIdSync();
  }
  try {
    return readFileSync(BOOT_ID_FILE, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** An install is alive while its runner or its install.sh is, and only in the boot
 * that started it: PIDs restart after a cold wake and may name another process. */
export function installAlive(receipt, { isAlive = isPidAlive, bootId = currentBootId() } = {}) {
  if (receipt.boot_id && bootId && receipt.boot_id !== bootId) return false;
  return [receipt.pid, receipt.child_pid].some((pid) => Number.isInteger(pid) && isAlive(pid));
}

export function normalizeReceipt(receipt, { isAlive = isPidAlive, bootId = currentBootId() } = {}) {
  if (!receipt || typeof receipt !== 'object') return null;
  if (receipt.state === 'installing') {
    if (!installAlive(receipt, { isAlive, bootId })) {
      return {
        ...receipt,
        state: 'failed',
        pid: null,
        child_pid: null,
        finished_at: receipt.finished_at || receipt.started_at || null,
        error: receipt.error || 'Installation process exited unexpectedly',
      };
    }
  }
  return receipt;
}

export function parseTimestampMs(iso) {
  if (typeof iso !== 'string' || !iso.trim()) return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}

/**
 * Pure four-state calculator matching backend `sandbox/provisioning/status.py`.
 * Returns `null` when `plan` is missing (signaling legacy pre-layers VM).
 */
export function computeComputerUseState({
  plan,
  desktopReceipt,
  desktopLayerId = null,
  nowMs = Date.now(),
  defaultEtaSeconds = DEFAULT_DESKTOP_ETA_SECONDS,
  retryAfterMs = FAILED_RETRY_COOLDOWN_MS,
  isAlive = isPidAlive,
} = {}) {
  if (!plan || !plan.layers || typeof plan.layers !== 'object') {
    return null;
  }
  const layerId = desktopLayerId || desktopLayerIdForPlan(plan);
  const desktopPlan = plan.layers[layerId];
  if (!desktopPlan || typeof desktopPlan !== 'object') {
    return { state: 'not_enabled', eta_seconds: null, reason: 'not_installed' };
  }
  if (desktopPlan.allowed !== true) {
    if (desktopPlan.reason === 'pending') {
      return { state: 'preparing', eta_seconds: defaultEtaSeconds, reason: 'pending' };
    }
    return {
      state: 'not_enabled',
      eta_seconds: null,
      reason: desktopPlan.reason || 'not_enabled',
    };
  }

  const receipt = normalizeReceipt(desktopReceipt, { isAlive });
  const targetVersion = Number.isInteger(desktopPlan.version) ? desktopPlan.version : 1;

  if (receipt && receipt.state === 'ready' && Number(receipt.version || 0) >= targetVersion) {
    return { state: 'ready', eta_seconds: 0, reason: null };
  }

  if (receipt && receipt.state === 'installing') {
    const startedMs = parseTimestampMs(receipt.started_at);
    let eta = defaultEtaSeconds;
    if (startedMs !== null) {
      const elapsedSec = Math.max(0, (nowMs - startedMs) / 1000);
      eta = Math.max(5, Math.round(defaultEtaSeconds - elapsedSec));
    }
    return { state: 'preparing', eta_seconds: eta, reason: 'installing' };
  }

  if (receipt && receipt.state === 'failed') {
    const failedAtMs = parseTimestampMs(receipt.finished_at) ?? parseTimestampMs(receipt.started_at);
    if (failedAtMs !== null && nowMs - failedAtMs >= retryAfterMs) {
      return { state: 'preparing', eta_seconds: defaultEtaSeconds, reason: 'retryable' };
    }
    return {
      state: 'failed',
      eta_seconds: null,
      reason: receipt.reason || firstReasonLine(receipt.error, 'install_failed'),
    };
  }

  return { state: 'preparing', eta_seconds: defaultEtaSeconds, reason: 'not_installed' };
}

/**
 * Convenience reader for in-VM callers (`execd`, `runs.mjs`, `helper.mjs`).
 * Returns `null` when `/opt/puppyone/layers/plan.json` does not exist so
 * pre-P1 / Fly / Docker VMs fall back cleanly to legacy behavior.
 */
export function readComputerUseState({
  stateDir = process.env.PUPPYONE_LAYERS_STATE_DIR || DEFAULT_STATE_DIR,
  desktopLayerId = null,
  nowMs = Date.now(),
  defaultEtaSeconds = DEFAULT_DESKTOP_ETA_SECONDS,
  retryAfterMs = FAILED_RETRY_COOLDOWN_MS,
  isAlive = isPidAlive,
} = {}) {
  const plan = readPlanSync(stateDir);
  if (!plan) return null;
  const layerId = desktopLayerId || desktopLayerIdForPlan(plan);
  const desktopReceipt = readReceiptSync(layerId, stateDir);
  return computeComputerUseState({
    plan,
    desktopReceipt,
    desktopLayerId: layerId,
    nowMs,
    defaultEtaSeconds,
    retryAfterMs,
    isAlive,
  });
}
