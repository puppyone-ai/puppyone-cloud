/**
 * Version-pinned, SHA-512 integrity-verified on-demand CLI installation into
 * `/home/node/.local` without touching user credential files.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import {
  AGENT_CATALOG,
  DEFAULT_AGENT_HOME,
  childIdentity,
  ensureAgentOwnedDir,
  inspectAgent,
  resolveAgentEnv,
  writeInstalledReceipt,
} from './status.mjs';
import { isWindows, killProcessGroup } from '../platform/index.mjs';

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

const PACK_TIMEOUT_MS = 3 * 60 * 1000;
const INSTALL_TIMEOUT_MS = 5 * 60 * 1000;
const OUTPUT_CAP_BYTES = 2 * 1024 * 1024;

/**
 * Runs an npm step in its own process group and stops the whole group when it
 * runs out of time. npm's own timeout only stops npm, not the postinstall
 * scripts it started (Claude Code's postinstall kept the install running).
 */
export function runNpmStep(command, args, { env, timeoutMs, spawnImpl = nodeSpawn } = {}) {
  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const child = spawnImpl(command, args, {
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: !isWindows,
      windowsHide: true,
      ...childIdentity(),
    });
    const killGroup = (signal) => {
      if (child.pid) killProcessGroup(child.pid, signal === 'SIGKILL');
      try { child.kill(signal); } catch {}
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      setTimeout(() => killGroup('SIGKILL'), 2000).unref?.();
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < OUTPUT_CAP_BYTES) stdout += String(chunk || '');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < OUTPUT_CAP_BYTES) stderr += String(chunk || '');
    });
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(Object.assign(err, { stdout, stderr }));
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (!timedOut && code === 0) {
        resolve({ stdout, stderr });
        return;
      }
      const err = new Error(`${command} ${args[0]} ${timedOut ? 'timed out' : `exited with ${code ?? signal}`}`);
      reject(Object.assign(err, { code, signal, stdout, stderr, timedOut }));
    });
  });
}

/** One line saying why an npm step failed, without npm's chatter. */
export function describeNpmFailure(err, timeoutMs) {
  const lines = String(err?.stderr || err?.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^npm (notice|warn)/i.test(line));
  const errorLines = lines.filter((line) => /^npm (ERR!|error)/i.test(line));
  const detail = (errorLines.length > 0 ? errorLines : lines).slice(-6).join(' | ');
  const reason = err?.timedOut
    ? `stopped after ${Math.round(timeoutMs / 60000)} min without finishing`
    : err?.code === 'ENOENT'
      ? 'npm is not available on this machine'
      : `npm exited with ${err?.code ?? err?.signal ?? 'an error'}`;
  return `${reason}${detail ? `: ${detail}` : ''}`.slice(0, 480);
}

export async function installAgent(
  agentId,
  { env = resolveAgentEnv(), execImpl = null, spawnImpl = nodeSpawn, catalog = AGENT_CATALOG } = {},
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

  // Tests inject execFile-style doubles; production runs each step in its own
  // process group so a timeout really stops it.
  const npm = (args, timeoutMs) =>
    execImpl
      ? execImpl('npm', args, {
          env: effectiveEnv,
          timeout: timeoutMs,
          maxBuffer: OUTPUT_CAP_BYTES,
          ...childIdentity(),
        })
      : runNpmStep('npm', args, { env: effectiveEnv, timeoutMs, spawnImpl });

  try {
    let packStdout = '';
    try {
      const packRes = await npm(
        ['pack', pinnedSpec, '--pack-destination', stageDir, '--silent'],
        PACK_TIMEOUT_MS,
      );
      packStdout = String(packRes?.stdout || '').trim();
    } catch (err) {
      throw new Error(`Failed to download ${pinnedSpec}: ${describeNpmFailure(err, PACK_TIMEOUT_MS)}`);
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
      await npm(
        ['install', '--global', '--no-audit', '--no-fund', '--prefix', prefixDir, tarballPath],
        INSTALL_TIMEOUT_MS,
      );
    } catch (err) {
      throw new Error(`Failed to install ${pinnedSpec}: ${describeNpmFailure(err, INSTALL_TIMEOUT_MS)}`);
    }

    await writeInstalledReceipt(homeDir, spec);
  } finally {
    await rm(stageDir, { recursive: true, force: true }).catch(() => {});
    if (effectiveEnv.npm_config_cache) {
      await rm(effectiveEnv.npm_config_cache, { recursive: true, force: true }).catch(() => {});
    }
  }
  return inspectAgent(agentId, {
    env: effectiveEnv,
    ...(execImpl ? { execImpl } : {}),
    spawnImpl,
    catalog,
  });
}
