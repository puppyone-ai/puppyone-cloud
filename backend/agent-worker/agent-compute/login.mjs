/**
 * Headless OAuth login lifecycle (PKCE loopback + RFC 8628 device code) and
 * logout strictly inside the user's own Personal Agent VM.
 */

import { spawn as nodeSpawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync } from 'node:fs';
import { chmod, mkdir, readdir, readFile, readlink, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  AGENT_CATALOG,
  DEFAULT_AGENT_HOME,
  childIdentity,
  detectAuthState,
  execFileAsync,
  findBinary,
  inspectAuthDetails,
  readPiConfiguredProviders,
  resolveAgentEnv,
  runCliProbeQuick,
  sanitizeAuthDiagnostic,
  stripAnsi,
} from './status.mjs';

export const DEFAULT_AUTH_TTL_MS = 10 * 60 * 1000;
export const DEFAULT_AUTH_SESSION_DIR = path.join(os.tmpdir(), 'puppyone-agent-auth');
const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const pendingAuthSessions = new Map();

function extractDeviceUserCode(cleanedText, authUrl) {
  const isDeviceFlow =
    Boolean(authUrl && /\/device(?:[/?#]|$)|\/codex\/device/i.test(authUrl)) ||
    /device\s+code|one-time\s+code|enter\s+(?:this\s+)?code/i.test(cleanedText);
  if (!isDeviceFlow) return null;
  const lines = cleanedText.split(/\r?\n/).map((line) => line.trim());
  for (const line of lines) {
    if (!line || /^https?:\/\//i.test(line)) continue;
    const standalone = line.match(/^([A-Z0-9]{4,5}-[A-Z0-9]{4,5})$/);
    if (standalone) return standalone[1];
  }
  for (const line of lines) {
    if (!line || /^https?:\/\//i.test(line)) continue;
    const inline = line.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4,5})\b/);
    if (inline) return inline[1];
  }
  return null;
}

export function extractAuthChallenge(text) {
  const cleanedText = stripAnsi(text);
  const urls = cleanedText.match(/https:\/\/[^\s"'<>)\]]+/g) || [];
  let authUrl = null;
  let callbackPort = null;
  for (const raw of urls) {
    const cleaned = raw.replace(/[.,;]+$/, '');
    try {
      const parsed = new URL(cleaned);
      const redirect = parsed.searchParams.get('redirect_uri');
      if (redirect) {
        const redirectUrl = new URL(redirect);
        if (
          redirectUrl.protocol === 'http:' &&
          (redirectUrl.hostname === '127.0.0.1' || redirectUrl.hostname === 'localhost') &&
          redirectUrl.port
        ) {
          authUrl = cleaned;
          callbackPort = Number(redirectUrl.port);
          break;
        }
      }
      if (!authUrl && /oauth|authorize|login|auth|device/i.test(parsed.pathname + parsed.search)) {
        authUrl = cleaned;
      }
    } catch {
      // ignore malformed URL fragments
    }
  }
  if (!authUrl && urls.length > 0) {
    authUrl = urls[0].replace(/[.,;]+$/, '');
  }
  if (!callbackPort) {
    const portMatch = cleanedText.match(/http:\/\/(?:127\.0\.0\.1|localhost):(\d{2,5})/i);
    if (portMatch) callbackPort = Number(portMatch[1]);
  }
  const userCode = extractDeviceUserCode(cleanedText, authUrl);
  const validPort =
    Number.isInteger(callbackPort) && callbackPort > 0 && callbackPort <= 65535
      ? callbackPort
      : null;
  if (userCode && !validPort) {
    return {
      auth_url: authUrl,
      callback_port: null,
      user_code: userCode,
      mode: 'device_code',
    };
  }
  return {
    auth_url: authUrl,
    callback_port: validPort,
    user_code: null,
    mode: validPort ? 'loopback' : 'code_paste',
  };
}

async function findPidLoopbackListenPort(pid) {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return null;
  try {
    const pids = new Set([pid]);
    try {
      const taskDirs = await readdir(`/proc/${pid}/task`);
      for (const tid of taskDirs) {
        const children = await readFile(`/proc/${pid}/task/${tid}/children`, 'utf8').catch(() => '');
        for (const token of children.trim().split(/\s+/)) {
          const childPid = Number(token);
          if (Number.isInteger(childPid) && childPid > 0) pids.add(childPid);
        }
      }
    } catch {}
    const socketInodes = new Set();
    for (const targetPid of pids) {
      const fdDir = `/proc/${targetPid}/fd`;
      let entries = [];
      try { entries = await readdir(fdDir); } catch { continue; }
      for (const entry of entries) {
        try {
          const target = await readlink(path.join(fdDir, entry));
          const match = target.match(/^socket:\[(\d+)\]$/);
          if (match) socketInodes.add(match[1]);
        } catch {}
      }
    }
    if (socketInodes.size === 0) return null;
    const tcpTable = await readFile(`/proc/${pid}/net/tcp`, 'utf8');
    for (const line of tcpTable.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 10) continue;
      const localAddr = cols[1];
      const state = cols[3];
      const inode = cols[9];
      if (state !== '0A' || !socketInodes.has(inode)) continue;
      const [hexIp, hexPort] = localAddr.split(':');
      if (hexIp !== '0100007F' && hexIp !== '00000000') continue;
      const port = Number.parseInt(hexPort, 16);
      if (Number.isInteger(port) && port >= 1024 && port <= 65535) {
        return port;
      }
    }
  } catch {}
  return null;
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

export function killPidBestEffort(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  try { process.kill(-pid, 'SIGTERM'); } catch {}
  try { process.kill(pid, 'SIGTERM'); } catch {}
}

export async function ensureAuthSessionDir(sessionDir) {
  await mkdir(sessionDir, { recursive: true, mode: 0o700 });
  await chmod(sessionDir, 0o700).catch(() => {});
}

async function cleanupSessionFiles(sessionDir, sessionId) {
  if (!SESSION_ID_RE.test(String(sessionId || ''))) return;
  await rm(path.join(sessionDir, `${sessionId}.json`), { force: true }).catch(() => {});
  await rm(path.join(sessionDir, `${sessionId}.log`), { force: true }).catch(() => {});
}

async function pruneExpiredAuthSessions(now = Date.now(), sessionDir = DEFAULT_AUTH_SESSION_DIR) {
  for (const [id, entry] of pendingAuthSessions.entries()) {
    if (entry.expiresAt <= now) {
      try { entry.child?.kill('SIGTERM'); } catch {}
      killPidBestEffort(entry.pid);
      pendingAuthSessions.delete(id);
      await cleanupSessionFiles(sessionDir, id);
    }
  }
  let names = [];
  try { names = await readdir(sessionDir); } catch { return; }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (!SESSION_ID_RE.test(id)) continue;
    try {
      const raw = await readFile(path.join(sessionDir, name), 'utf8');
      const entry = JSON.parse(raw);
      const deadNonDevice =
        entry?.mode !== 'device_code' && entry?.pid && !isPidAlive(entry.pid);
      if (!entry || entry.expiresAt <= now || deadNonDevice) {
        killPidBestEffort(entry?.pid);
        await cleanupSessionFiles(sessionDir, id);
      }
    } catch {
      await cleanupSessionFiles(sessionDir, id);
    }
  }
}

async function waitPidExitBestEffort(pid, timeoutMs = 500) {
  if (!Number.isInteger(pid) || pid <= 0) return;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 25));
  }
}

async function supersedeAgentAuthSessions(agentId, sessionDir = DEFAULT_AUTH_SESSION_DIR) {
  const killedPids = new Set();
  for (const [id, entry] of pendingAuthSessions.entries()) {
    if (entry.agentId === agentId) {
      try { entry.child?.kill('SIGTERM'); } catch {}
      killPidBestEffort(entry.pid);
      if (Number.isInteger(entry.pid) && entry.pid > 0) killedPids.add(entry.pid);
      pendingAuthSessions.delete(id);
      await cleanupSessionFiles(sessionDir, id);
    }
  }
  let names = [];
  try { names = await readdir(sessionDir); } catch {
    for (const pid of killedPids) await waitPidExitBestEffort(pid);
    return;
  }
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const id = name.slice(0, -5);
    if (!SESSION_ID_RE.test(id)) continue;
    try {
      const raw = await readFile(path.join(sessionDir, name), 'utf8');
      const entry = JSON.parse(raw);
      if (entry?.agentId === agentId) {
        killPidBestEffort(entry.pid);
        if (Number.isInteger(entry.pid) && entry.pid > 0) killedPids.add(entry.pid);
        await cleanupSessionFiles(sessionDir, id);
      }
    } catch {
      await cleanupSessionFiles(sessionDir, id);
    }
  }
  for (const pid of killedPids) {
    await waitPidExitBestEffort(pid);
  }
}

async function loadPersistedAuthSession(sessionDir, sessionId) {
  if (!SESSION_ID_RE.test(String(sessionId || ''))) return null;
  try {
    const raw = await readFile(path.join(sessionDir, `${sessionId}.json`), 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || parsed.sessionId !== sessionId) return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function startAgentAuth(
  agentId,
  {
    method = null,
    env = resolveAgentEnv(),
    spawnImpl = nodeSpawn,
    timeoutMs = 15000,
    ttlMs = null,
    sessionDir = DEFAULT_AUTH_SESSION_DIR,
  } = {},
) {
  await pruneExpiredAuthSessions(Date.now(), sessionDir);
  const spec = AGENT_CATALOG[agentId];
  if (!spec) throw new Error(`Unsupported agent_id: ${agentId}`);
  const requestedMethod = method ? String(method).trim().toLowerCase() : null;
  if (requestedMethod && requestedMethod !== 'loopback' && requestedMethod !== 'device_code') {
    throw new Error(`Unsupported auth method: ${requestedMethod}`);
  }
  if (requestedMethod === 'device_code' && !spec.deviceAuthArgs) {
    throw new Error(`Device code authorization is not supported for ${agentId}`);
  }
  await supersedeAgentAuthSessions(agentId, sessionDir);
  const binaryPath = await findBinary(spec.binary, env);
  if (!binaryPath) throw new Error(`Agent CLI is not installed: ${agentId}`);

  const args = requestedMethod === 'device_code' ? spec.deviceAuthArgs : spec.authArgs;
  const effectiveTtlMs =
    ttlMs ?? (requestedMethod === 'device_code' ? 15 * 60 * 1000 : DEFAULT_AUTH_TTL_MS);
  const challengeReady = (parsed) =>
    requestedMethod === 'device_code'
      ? Boolean(parsed.auth_url && parsed.user_code && parsed.mode === 'device_code')
      : Boolean(parsed.auth_url);

  const sessionId = randomUUID();
  const homeDir = env.HOME && env.HOME !== '/root' ? env.HOME : DEFAULT_AGENT_HOME;
  const effectiveEnv = homeDir === env.HOME ? env : resolveAgentEnv(env, homeDir);
  const useDetachedPersistence = spawnImpl === nodeSpawn;

  let child;
  let challenge;
  let capturedOutput = '';

  if (useDetachedPersistence) {
    await ensureAuthSessionDir(sessionDir);
    const logPath = path.join(sessionDir, `${sessionId}.log`);
    const logFd = openSync(logPath, 'w', 0o600);
    try {
      child = spawnImpl(binaryPath, args, {
        cwd: homeDir,
        env: effectiveEnv,
        stdio: ['ignore', logFd, logFd],
        detached: true,
        ...childIdentity(),
      });
    } finally {
      closeSync(logFd);
    }

    let exited = false;
    let exitCode = null;
    let spawnErr = null;
    child.once('error', (err) => { spawnErr = err; });
    child.once('exit', (code) => { exited = true; exitCode = code; });

    const deadline = Date.now() + timeoutMs;
    challenge = null;
    while (Date.now() < deadline) {
      if (spawnErr) {
        await cleanupSessionFiles(sessionDir, sessionId);
        throw spawnErr;
      }
      const text = await readFile(logPath, 'utf8').catch(() => '');
      capturedOutput = text;
      const parsed = extractAuthChallenge(text);
      if (challengeReady(parsed)) {
        challenge = parsed;
        break;
      }
      if (exited) {
        await cleanupSessionFiles(sessionDir, sessionId);
        const tail = sanitizeAuthDiagnostic(text);
        throw new Error(`Agent login exited before emitting auth URL (code ${exitCode})${tail ? `: ${tail}` : ''}`);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    if (!challenge) {
      killPidBestEffort(child.pid);
      await cleanupSessionFiles(sessionDir, sessionId);
      throw new Error(
        requestedMethod === 'device_code'
          ? 'Timed out waiting for agent CLI device authorization code'
          : 'Timed out waiting for agent CLI OAuth URL',
      );
    }
    if (challenge.mode === 'code_paste' && !challenge.callback_port && child.pid) {
      const listenPort = await findPidLoopbackListenPort(child.pid);
      if (listenPort) {
        challenge = { ...challenge, callback_port: listenPort, mode: 'loopback' };
      }
    }
  } else {
    child = spawnImpl(binaryPath, args, {
      cwd: homeDir,
      env: effectiveEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      ...childIdentity(),
    });
    child.stdin?.on('error', () => {});

    let buffer = '';
    challenge = await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const parsed = extractAuthChallenge(buffer);
        if (challengeReady(parsed)) {
          resolve(parsed);
        } else {
          try { child.kill('SIGTERM'); } catch {}
          reject(
            new Error(
              requestedMethod === 'device_code'
                ? 'Timed out waiting for agent CLI device authorization code'
                : 'Timed out waiting for agent CLI OAuth URL',
            ),
          );
        }
      }, timeoutMs);

      const onChunk = (chunk) => {
        buffer += String(chunk || '');
        capturedOutput = buffer;
        if (settled) return;
        const parsed = extractAuthChallenge(buffer);
        if (challengeReady(parsed)) {
          settled = true;
          clearTimeout(timer);
          resolve(parsed);
        }
      };
      child.stdout?.on('data', onChunk);
      child.stderr?.on('data', onChunk);
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
      child.once('exit', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        const parsed = extractAuthChallenge(buffer);
        if (challengeReady(parsed)) resolve(parsed);
        else {
          const tail = sanitizeAuthDiagnostic(buffer);
          reject(new Error(`Agent login exited before emitting auth URL (code ${code})${tail ? `: ${tail}` : ''}`));
        }
      });
    });
  }

  const expiresAt = Date.now() + effectiveTtlMs;
  const sessionRecord = {
    sessionId,
    agentId,
    pid: child.pid || null,
    callbackPort: challenge.callback_port,
    userCode: challenge.user_code || null,
    authUrl: challenge.auth_url,
    mode: challenge.mode,
    expiresAt,
    homeDir,
  };

  if (useDetachedPersistence) {
    await writeFile(
      path.join(sessionDir, `${sessionId}.json`),
      JSON.stringify(sessionRecord),
      { mode: 0o600 },
    );
    child.unref?.();
  }

  const memEntry = {
    ...sessionRecord,
    child,
    env: effectiveEnv,
    outputBuffer: capturedOutput,
  };
  if (!useDetachedPersistence && child) {
    const appendOutput = (chunk) => {
      if (memEntry.outputBuffer.length < 32 * 1024) {
        memEntry.outputBuffer += String(chunk || '');
      }
    };
    child.stdout?.on('data', appendOutput);
    child.stderr?.on('data', appendOutput);
  }
  pendingAuthSessions.set(sessionId, memEntry);

  return {
    session_id: sessionId,
    agent_id: agentId,
    auth_url: challenge.auth_url,
    callback_port: challenge.callback_port,
    user_code: challenge.user_code || null,
    mode: challenge.mode,
    expires_at: new Date(expiresAt).toISOString(),
  };
}

export async function pollAgentAuth(
  { session_id: sessionId },
  { env = resolveAgentEnv(), execImpl = execFileAsync, sessionDir = DEFAULT_AUTH_SESSION_DIR } = {},
) {
  await pruneExpiredAuthSessions(Date.now(), sessionDir);
  let session = pendingAuthSessions.get(sessionId);
  const fromMemory = Boolean(session);
  if (!session) {
    session = await loadPersistedAuthSession(sessionDir, sessionId);
  }
  if (!session) {
    throw new Error('Unknown or expired auth session');
  }
  if (session.expiresAt <= Date.now()) {
    try { session.child?.kill('SIGTERM'); } catch {}
    killPidBestEffort(session.pid);
    pendingAuthSessions.delete(sessionId);
    await cleanupSessionFiles(sessionDir, sessionId);
    return {
      status: 'expired',
      agent_id: session.agentId,
      mode: session.mode,
      auth_state: 'needs_auth',
      error: 'Authorization session expired. Please start sign-in again.',
    };
  }

  const spec = AGENT_CATALOG[session.agentId];
  if (!spec) {
    pendingAuthSessions.delete(sessionId);
    await cleanupSessionFiles(sessionDir, sessionId);
    throw new Error(`Unsupported agent_id: ${session.agentId}`);
  }
  const homeDir = session.homeDir || session.env?.HOME || env.HOME || DEFAULT_AGENT_HOME;
  const effectiveEnv =
    session.env || (homeDir === env.HOME ? env : resolveAgentEnv(env, homeDir));
  const binaryPath = await findBinary(spec.binary, effectiveEnv);
  const alive = fromMemory && session.child
    ? session.child.exitCode === null
    : isPidAlive(session.pid);

  const { authState, account } = await inspectAuthDetails(spec, homeDir, true, {
    binaryPath,
    env: effectiveEnv,
    execImpl,
  });

  if (authState === 'logged_in') {
    if (alive) {
      await waitPidExitBestEffort(session.pid, 400);
      if (isPidAlive(session.pid)) {
        try { session.child?.kill('SIGTERM'); } catch {}
        killPidBestEffort(session.pid);
      }
    }
    pendingAuthSessions.delete(sessionId);
    await cleanupSessionFiles(sessionDir, sessionId);
    return {
      status: 'logged_in',
      agent_id: session.agentId,
      mode: session.mode,
      auth_state: 'logged_in',
      ...(account ? { account } : {}),
    };
  }

  if (alive) {
    return {
      status: 'pending',
      agent_id: session.agentId,
      mode: session.mode,
      auth_state: authState,
      auth_url: session.authUrl || null,
      user_code: session.userCode || null,
    };
  }

  let rawLog = '';
  if (SESSION_ID_RE.test(String(sessionId || ''))) {
    rawLog = await readFile(path.join(sessionDir, `${sessionId}.log`), 'utf8').catch(() => '');
  }
  if (!rawLog) {
    rawLog = session.outputBuffer || '';
  }
  const diagnostic = sanitizeAuthDiagnostic(rawLog);
  pendingAuthSessions.delete(sessionId);
  await cleanupSessionFiles(sessionDir, sessionId);
  return {
    status: 'failed',
    agent_id: session.agentId,
    mode: session.mode,
    auth_state: authState,
    error: diagnostic || 'Authorization did not complete. Please try again.',
  };
}

export async function logoutAgent(
  agentId,
  { env = resolveAgentEnv(), execImpl = execFileAsync, sessionDir = DEFAULT_AUTH_SESSION_DIR } = {},
) {
  const spec = AGENT_CATALOG[agentId];
  if (!spec) throw new Error(`Unsupported agent_id: ${agentId}`);
  await supersedeAgentAuthSessions(agentId, sessionDir);

  const homeDir = env.HOME && env.HOME !== '/root' ? env.HOME : DEFAULT_AGENT_HOME;
  const effectiveEnv = homeDir === env.HOME ? env : resolveAgentEnv(env, homeDir);
  const binaryPath = await findBinary(spec.binary, effectiveEnv);

  if (binaryPath && Array.isArray(spec.logoutArgs) && spec.logoutArgs.length > 0) {
    if (agentId === 'pi') {
      const providers = await readPiConfiguredProviders(homeDir);
      for (const provider of providers) {
        await runCliProbeQuick(binaryPath, [...spec.logoutArgs, provider], effectiveEnv, execImpl, 5000);
      }
    } else {
      await runCliProbeQuick(binaryPath, spec.logoutArgs, effectiveEnv, execImpl, 5000);
    }
  }

  const normalizedHome = path.resolve(homeDir);
  for (const rel of spec.credentialPaths) {
    const full = path.resolve(normalizedHome, rel);
    if (full.startsWith(normalizedHome + path.sep)) {
      await rm(full, { force: true }).catch(() => {});
    }
  }

  const installed = Boolean(binaryPath);
  const { authState } = await inspectAuthDetails(spec, homeDir, installed, {
    binaryPath,
    env: effectiveEnv,
    execImpl,
  });
  return {
    status: authState === 'logged_in' ? 'failed' : 'logged_out',
    agent_id: agentId,
    auth_state: authState,
  };
}

export function validateLoopbackCallbackUrl(rawUrl, expectedPort) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid OAuth callback URL');
  }
  if (parsed.protocol !== 'http:') {
    throw new Error('OAuth loopback callback must use http');
  }
  if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') {
    throw new Error('OAuth callback host must be loopback');
  }
  const port = Number(parsed.port);
  if (!Number.isInteger(port) || port !== Number(expectedPort)) {
    throw new Error('OAuth callback port mismatch');
  }
  return `http://127.0.0.1:${port}${parsed.pathname}${parsed.search}`;
}

export async function completeAgentAuth(
  { session_id: sessionId, callback_url: callbackUrl, code },
  { fetchImpl = globalThis.fetch, exitTimeoutMs = 15000, sessionDir = DEFAULT_AUTH_SESSION_DIR } = {},
) {
  await pruneExpiredAuthSessions(Date.now(), sessionDir);
  let session = pendingAuthSessions.get(sessionId);
  if (session) {
    if (session.mode === 'device_code') {
      return pollAgentAuth({ session_id: sessionId }, { env: session.env, sessionDir });
    }
    pendingAuthSessions.delete(sessionId);
  } else {
    session = await loadPersistedAuthSession(sessionDir, sessionId);
    if (session?.mode === 'device_code') {
      return pollAgentAuth({ session_id: sessionId }, { sessionDir });
    }
  }
  if (!session || session.expiresAt <= Date.now()) {
    killPidBestEffort(session?.pid);
    await cleanupSessionFiles(sessionDir, sessionId);
    throw new Error('Unknown or expired auth session');
  }

  const spec = AGENT_CATALOG[session.agentId];
  if (!spec) {
    await cleanupSessionFiles(sessionDir, sessionId);
    throw new Error(`Unsupported agent_id: ${session.agentId}`);
  }
  const homeDir = session.homeDir || session.env?.HOME || DEFAULT_AGENT_HOME;

  const stopSession = () => {
    try { session.child?.kill('SIGTERM'); } catch {}
    killPidBestEffort(session.pid);
  };

  try {
    if (session.mode === 'loopback') {
      if (!callbackUrl) {
        stopSession();
        throw new Error('callback_url is required for loopback OAuth completion');
      }
      const localUrl = validateLoopbackCallbackUrl(callbackUrl, session.callbackPort);
      let response;
      try {
        response = await fetchImpl(localUrl, { method: 'GET', redirect: 'manual' });
      } catch (err) {
        stopSession();
        throw new Error(`Local CLI OAuth callback request failed: ${err?.message || err}`);
      }
      if (response.status >= 400) {
        let snippet = '';
        if (typeof response.text === 'function') {
          try {
            snippet = String(await response.text() || '').replace(/\s+/g, ' ').trim().slice(0, 160);
          } catch {}
        }
        stopSession();
        throw new Error(
          `Local CLI OAuth callback rejected with HTTP ${response.status}${snippet ? `: ${snippet}` : ''}`,
        );
      }
    } else {
      if (!code || typeof code !== 'string' || /[\r\n]/.test(code)) {
        stopSession();
        throw new Error('Invalid authorization code');
      }
      if (!session.child?.stdin) {
        stopSession();
        throw new Error('Interactive code-paste auth session is no longer attached');
      }
      session.child.stdin.write(`${code.trim()}\n`);
      session.child.stdin.end();
    }

    let exitCode = null;
    if (session.child) {
      exitCode = await new Promise((resolve) => {
        if (session.child.exitCode !== null) {
          resolve(session.child.exitCode);
          return;
        }
        const timer = setTimeout(() => {
          stopSession();
          resolve(null);
        }, exitTimeoutMs);
        session.child.once('exit', (codeValue) => {
          clearTimeout(timer);
          resolve(codeValue);
        });
      });
    } else {
      const pollEnv = session.env || resolveAgentEnv(process.env, homeDir);
      const pollBinary = await findBinary(spec.binary, pollEnv);
      const deadline = Date.now() + exitTimeoutMs;
      while (Date.now() < deadline) {
        if (!isPidAlive(session.pid)) {
          exitCode = 0;
          break;
        }
        if (
          (await detectAuthState(spec, homeDir, true, {
            binaryPath: pollBinary,
            env: pollEnv,
          })) === 'logged_in'
        ) {
          break;
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      if (isPidAlive(session.pid)) {
        await new Promise((r) => setTimeout(r, 300));
        if (isPidAlive(session.pid)) {
          stopSession();
        }
      }
    }

    const effectiveEnv = session.env || resolveAgentEnv(process.env, homeDir);
    const binaryPath = await findBinary(spec.binary, effectiveEnv);
    const { authState, account } = await inspectAuthDetails(spec, homeDir, true, {
      binaryPath,
      env: effectiveEnv,
    });
    return {
      status: authState === 'logged_in' ? 'logged_in' : 'failed',
      agent_id: session.agentId,
      auth_state: authState,
      ...(account ? { account } : {}),
      exit_code: exitCode,
    };
  } finally {
    await cleanupSessionFiles(sessionDir, sessionId);
  }
}
