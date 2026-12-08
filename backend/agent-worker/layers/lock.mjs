#!/usr/bin/env node
/**
 * Computes and writes deterministic content hashes for all provisioning layers
 * into `backend/agent-worker/layers/versions.lock.json`.
 *
 * Usage:
 *   node layers/lock.mjs           # regenerate versions.lock.json
 *   node layers/lock.mjs --check   # exit 1 if versions.lock.json is out of date
 */
import { createHash } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const DEFAULT_LAYERS_DIR = dirname(fileURLToPath(import.meta.url));
export const LOCK_FILENAME = 'versions.lock.json';
// Install/check scripts per guest platform, in canonical platform order. Must stay
// identical to GUEST_PLATFORMS[*].layer_scripts in
// backend/src/platform/sandbox/platforms/ (tests compare the two).
export const PLATFORM_SCRIPTS = {
  linux: ['install.sh', 'check.sh'],
  windows: ['install.ps1', 'check.ps1'],
  macos: ['install.sh', 'check.sh'],
};
const DEFAULT_PLATFORMS = ['linux'];

export function platformScriptFiles(platforms = DEFAULT_PLATFORMS) {
  const declared = new Set(platforms);
  const files = [];
  for (const [family, scripts] of Object.entries(PLATFORM_SCRIPTS)) {
    if (!declared.has(family)) continue;
    for (const name of scripts) if (!files.includes(name)) files.push(name);
  }
  return files;
}

export function hashedFiles(platforms = DEFAULT_PLATFORMS) {
  return ['layer.json', ...platformScriptFiles(platforms)];
}

export async function hashLayerDir(layerDir, platforms) {
  let declared = platforms;
  if (!declared) {
    const meta = JSON.parse(await readFile(join(layerDir, 'layer.json'), 'utf8'));
    declared = Array.isArray(meta.platforms) && meta.platforms.length ? meta.platforms : DEFAULT_PLATFORMS;
  }
  const hash = createHash('sha256');
  for (const name of hashedFiles(declared)) {
    const content = await readFile(join(layerDir, name));
    hash.update(name);
    hash.update('\0');
    hash.update(content);
    hash.update('\0');
  }
  return hash.digest('hex');
}

export async function computeLayerLock(layersDir = DEFAULT_LAYERS_DIR) {
  const entries = (await readdir(layersDir, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .sort((a, b) => a.name.localeCompare(b.name, 'en'));
  const lock = {};
  for (const entry of entries) {
    const layerDir = join(layersDir, entry.name);
    let rawMeta;
    try {
      rawMeta = await readFile(join(layerDir, 'layer.json'), 'utf8');
    } catch {
      continue;
    }
    const meta = JSON.parse(rawMeta);
    if (meta.id !== entry.name) {
      throw new Error(`Layer id "${meta.id}" does not match folder "${entry.name}"`);
    }
    if (!Number.isInteger(meta.version) || meta.version <= 0) {
      throw new Error(`Layer "${meta.id}" version must be a positive integer`);
    }
    lock[meta.id] = {
      version: meta.version,
      sha256: await hashLayerDir(
        layerDir,
        Array.isArray(meta.platforms) && meta.platforms.length ? meta.platforms : DEFAULT_PLATFORMS,
      ),
    };
  }
  return lock;
}

export async function writeLayerLock(layersDir = DEFAULT_LAYERS_DIR) {
  const lock = await computeLayerLock(layersDir);
  const lockPath = join(layersDir, LOCK_FILENAME);
  await writeFile(lockPath, JSON.stringify(lock, null, 2) + '\n', 'utf8');
  return lock;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const checkOnly = process.argv.includes('--check');
  const computed = await computeLayerLock(DEFAULT_LAYERS_DIR);
  const lockPath = join(DEFAULT_LAYERS_DIR, LOCK_FILENAME);
  if (checkOnly) {
    let existing = null;
    try {
      existing = JSON.parse(await readFile(lockPath, 'utf8'));
    } catch {
      console.error(`Missing or invalid ${lockPath}`);
      process.exit(1);
    }
    if (JSON.stringify(existing) !== JSON.stringify(computed)) {
      console.error('versions.lock.json is out of date; bump layer version and run `node layers/lock.mjs`');
      process.exit(1);
    }
    console.log('versions.lock.json matches all layer files.');
  } else {
    await writeLayerLock(DEFAULT_LAYERS_DIR);
    console.log(`Wrote ${lockPath}`);
  }
}
