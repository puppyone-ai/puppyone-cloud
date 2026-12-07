/**
 * Version-pinned, SHA-512 integrity-verified on-demand CLI installation into
 * `/home/node/.local` without touching user credential files.
 */

import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readdir, readFile, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import {
  AGENT_CATALOG,
  DEFAULT_AGENT_HOME,
  childIdentity,
  ensureAgentOwnedDir,
  execFileAsync,
  inspectAgent,
  resolveAgentEnv,
  writeInstalledReceipt,
} from './status.mjs';

export function computeSha512Integrity(buffer) {
  return `sha512-${createHash('sha512').update(buffer).digest('base64')}`;
}

export function verifyTarballIntegrity(buffer, expectedIntegrity) {
  const actual = computeSha512Integrity(buffer);
  if (typeof expectedIntegrity !== 'string' || !expectedIntegrity.trim().startsWith('sha512-')) {
    return { ok: false, actual };
  }
  const actualBuf = Buffer.from(actual, 'utf8');
  const expectedBuf = Buffer.from(expectedIntegrity.trim(), 'utf8');
  const ok = actualBuf.length === expectedBuf.length && timingSafeEqual(actualBuf, expectedBuf);
  return { ok, actual };
}

export async function installAgent(
  agentId,
  { env = resolveAgentEnv(), execImpl = execFileAsync, catalog = AGENT_CATALOG } = {},
) {
  const spec = catalog[agentId];
  if (!spec || !spec.package || !spec.version || !spec.integrity) {
    throw new Error(`Agent is not installable: ${agentId}`);
  }
  const pinnedSpec = `${spec.package}@${spec.version}`;
  const homeDir = env.HOME && env.HOME !== '/root' ? env.HOME : DEFAULT_AGENT_HOME;
  const effectiveEnv = homeDir === env.HOME ? env : resolveAgentEnv(env, homeDir);
  const prefixDir = path.join(homeDir, '.local');
  const cacheRoot = path.join(homeDir, '.cache');
  const stageDir = path.join(cacheRoot, `agent-pack-${agentId}-${randomUUID()}`);

  await ensureAgentOwnedDir(homeDir);
  await ensureAgentOwnedDir(prefixDir);
  await ensureAgentOwnedDir(path.join(prefixDir, 'bin'));
  await ensureAgentOwnedDir(path.join(prefixDir, 'lib'));
  await ensureAgentOwnedDir(path.join(prefixDir, 'lib', 'node_modules'));
  await ensureAgentOwnedDir(cacheRoot);
  await ensureAgentOwnedDir(stageDir);
  if (effectiveEnv.npm_config_cache) {
    await ensureAgentOwnedDir(effectiveEnv.npm_config_cache);
  }

  try {
    let packStdout = '';
    try {
      const packRes = await execImpl(
        'npm',
        ['pack', pinnedSpec, '--pack-destination', stageDir, '--silent'],
        {
          env: effectiveEnv,
          timeout: 3 * 60 * 1000,
          maxBuffer: 2 * 1024 * 1024,
          ...childIdentity(),
        },
      );
      packStdout = String(packRes?.stdout || '').trim();
    } catch (err) {
      const detail = String(err?.stderr || err?.stdout || err?.message || err).trim();
      const tail = detail.split(/\r?\n/).slice(-8).join(' | ').slice(0, 360);
      throw new Error(`Failed to fetch ${pinnedSpec}: ${tail}`);
    }

    const stagedTarballs = (await readdir(stageDir)).filter((f) => f.endsWith('.tgz'));
    const reportedName = packStdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
      .pop();
    const tarballName =
      (reportedName && stagedTarballs.includes(path.basename(reportedName))
        ? path.basename(reportedName)
        : stagedTarballs[0]) || null;
    if (!tarballName) {
      throw new Error(`Failed to locate packed tarball for ${pinnedSpec}`);
    }
    const tarballPath = path.join(stageDir, tarballName);
    const tarballBytes = await readFile(tarballPath);
    const integrityCheck = verifyTarballIntegrity(tarballBytes, spec.integrity);
    if (!integrityCheck.ok) {
      throw new Error(
        `Integrity mismatch for ${pinnedSpec}: expected ${spec.integrity}, got ${integrityCheck.actual}`,
      );
    }

    try {
      await execImpl(
        'npm',
        ['install', '--global', '--no-audit', '--no-fund', '--prefix', prefixDir, tarballPath],
        {
          env: effectiveEnv,
          timeout: 5 * 60 * 1000,
          maxBuffer: 2 * 1024 * 1024,
          ...childIdentity(),
        },
      );
    } catch (err) {
      const detail = String(err?.stderr || err?.stdout || err?.message || err).trim();
      const tail = detail.split(/\r?\n/).slice(-8).join(' | ').slice(0, 360);
      throw new Error(`Failed to install ${pinnedSpec}: ${tail}`);
    }

    if (agentId === 'opencode') {
      const modulesDir = path.join(prefixDir, 'lib', 'node_modules', 'opencode-ai', 'node_modules');
      const flatDir = path.join(prefixDir, 'lib', 'node_modules');
      for (const dir of [modulesDir, flatDir]) {
        const primary = path.join(dir, 'opencode-linux-x64');
        const baseline = path.join(dir, 'opencode-linux-x64-baseline');
        const hasPrimary = await stat(primary).then(() => true).catch(() => false);
        if (hasPrimary) {
          await rm(baseline, { recursive: true, force: true }).catch(() => {});
        }
      }
    }

    await writeInstalledReceipt(homeDir, spec);
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    if (effectiveEnv.npm_config_cache) {
      await rm(effectiveEnv.npm_config_cache, { recursive: true, force: true }).catch(() => {});
    }
  }
  return inspectAgent(agentId, { env: effectiveEnv, execImpl, catalog });
}
