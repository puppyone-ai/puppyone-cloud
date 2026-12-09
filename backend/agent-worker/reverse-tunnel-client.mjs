#!/usr/bin/env node
/**
 * Outbound reverse-tunnel client running inside a Cloud Computer (Linux & Windows).
 *
 * Uses Node 22 built-in WebSocket (zero external dependencies) to dial out to
 * the backend's dedicated Cloud Computer tunnel endpoint (`/api/v1/computers/tunnel/connect`)
 * with a short-lived per-computer signed credential (`p1ct1.*`).
 *
 * Security & operational invariants:
 * - Token is never logged to stdout or stderr.
 * - Proactively renews its short-lived token over the live tunnel before expiry.
 * - Reconnects with exponential backoff on network drops or gateway restarts;
 *   stops retrying on fatal close codes (4004 revoked, 4005 unsupported protocol).
 * - Only spawns allowlisted PuppyOne runtime entries inside `agentRoot` (never
 *   executes arbitrary shell commands from tunnel frames).
 */
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  fchmodSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ALLOWED_ENTRIES = new Set([
  'controller.mjs',
  'workbench-lifecycle.mjs',
  'workbench-file-client.mjs',
  'workbench-controller.mjs',
  'workbench-shell.mjs',
  'desktop-relay.mjs',
  'desktop-signal-relay.mjs',
  'exec-relay.mjs',
]);

const MAX_CHUNK = 64 * 1024;
const CLOSE_REVOKED = 4004;
const CLOSE_UNSUPPORTED = 4005;
const DEFAULT_AGENT_ROOT = fileURLToPath(new URL('.', import.meta.url));

const FORBIDDEN_POSIX_CREDENTIAL_DIRS = new Set([
  '/',
  '/tmp',
  '/var/tmp',
  '/private/tmp',
  '/run',
  '/var/run',
  '/run/puppyone-workbench',
  '/etc',
  '/home',
]);

const FORBIDDEN_WINDOWS_CREDENTIAL_DIRS = new Set([
  'c:',
  'c:\\',
  'c:\\windows',
  'c:\\programdata',
  'c:\\programdata\\puppyone',
  'c:\\programdata\\puppyone\\run',
  'c:\\users',
  'c:\\temp',
]);

const WINDOWS_ACL_VERIFY_PS = [
  "$ErrorActionPreference = 'Stop'",
  '$target = $env:PUPPYONE_ACL_TARGET',
  'if (-not $target) { exit 2 }',
  'if ([System.IO.Directory]::Exists($target)) { $acl = [System.IO.Directory]::GetAccessControl($target) } elseif ([System.IO.File]::Exists($target)) { $acl = [System.IO.File]::GetAccessControl($target) } else { exit 7 }',
  'if (-not $acl.AreAccessRulesProtected) { exit 3 }',
  "$allowed = @('S-1-5-18', 'S-1-5-32-544')",
  '$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]))',
  'if ($rules.Count -eq 0) { exit 4 }',
  'foreach ($r in $rules) {',
  '  if ($r.IsInherited) { exit 5 }',
  '  if ($r.AccessControlType -eq [System.Security.AccessControl.AccessControlType]::Allow -and ($allowed -notcontains $r.IdentityReference.Value)) { exit 6 }',
  '}',
  'exit 0',
].join('; ');

function parseTokenIdentity(token) {
  if (typeof token !== 'string' || !token.startsWith('p1ct1.')) return null;
  const parts = token.slice('p1ct1.'.length).split('.');
  if (parts.length !== 2 || !parts[0]) return null;
  try {
    const raw = Buffer.from(parts[0], 'base64url').toString('utf8');
    const payload = JSON.parse(raw);
    if (
      payload &&
      typeof payload.wid === 'string' &&
      payload.wid &&
      typeof payload.gen === 'string' &&
      payload.gen
    ) {
      return {
        wid: payload.wid,
        gen: payload.gen,
        pur: typeof payload.pur === 'string' ? payload.pur : 'session',
      };
    }
  } catch {}
  return null;
}

function isForbiddenCredentialDir(dir, platform) {
  if (!dir) return true;
  if (platform === 'win32') {
    const norm = dir.replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase() || '\\';
    if (FORBIDDEN_WINDOWS_CREDENTIAL_DIRS.has(norm) || /^[a-z]:$/.test(norm)) return true;
    return false;
  }
  const norm = path.posix.resolve(dir).replace(/\/+$/, '') || '/';
  return FORBIDDEN_POSIX_CREDENTIAL_DIRS.has(norm);
}

function windowsSystemTool(toolName) {
  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  return path.win32.join(sysRoot, 'System32', toolName);
}

function verifyWindowsAdminOnlyAcl(targetPath, execFileSyncImpl) {
  const psExe = path.win32.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const psEnv = { ...process.env, PUPPYONE_ACL_TARGET: targetPath };
  // Avoid PowerShell 7 -> Windows PowerShell 5.1 PSModulePath cross-contamination.
  delete psEnv.PSModulePath;
  execFileSyncImpl(
    psExe,
    ['-NoProfile', '-NonInteractive', '-Command', WINDOWS_ACL_VERIFY_PS],
    {
      stdio: 'pipe',
      windowsHide: true,
      env: psEnv,
    },
  );
}

function lockWindowsAdminOnlyAcl(targetPath, isDir, execFileSyncImpl) {
  const icaclsExe = windowsSystemTool('icacls.exe');
  const args = isDir
    ? [
        targetPath,
        '/inheritance:r',
        '/grant:r',
        '*S-1-5-18:(OI)(CI)(F)',
        '/grant:r',
        '*S-1-5-32-544:(OI)(CI)(F)',
      ]
    : [targetPath, '/inheritance:r', '/grant:r', '*S-1-5-18:(F)', '/grant:r', '*S-1-5-32-544:(F)'];
  execFileSyncImpl(icaclsExe, args, {
    stdio: 'pipe',
    windowsHide: true,
  });
  verifyWindowsAdminOnlyAcl(targetPath, execFileSyncImpl);
}

function safeLogCredentialWarning(logError, message) {
  try {
    logError(`[reverse-tunnel] ${message}`);
  } catch {}
}

/**
 * Atomically persist the generation reconnect credential and verify OS-enforced
 * owner/admin-only permissions before and after rename (P1).
 *
 * - POSIX: ensures dedicated parent dir is 0700 (owner-only), writes temp file
 *   with O_CREAT|O_EXCL|O_NOFOLLOW at 0600, fsyncs, renames atomically, and
 *   verifies final file mode === 0600 and owner === euid.
 * - Windows: disables ACL inheritance and grants full control strictly to
 *   NT AUTHORITY\SYSTEM (*S-1-5-18) and BUILTIN\Administrators (*S-1-5-32-544)
 *   via icacls.exe on both the parent directory (before writing temp file) and
 *   the temp file, atomically renames, and verifies the final ACL via .NET SIDs.
 * - Fail-closed: if permissions cannot be guaranteed, removes temp/target files,
 *   logs a sanitized warning (never logging any token), and returns false.
 */
export function persistReconnectCredentialSecure(
  credentialFile,
  value,
  {
    platform = process.platform,
    execFileSyncImpl = execFileSync,
    logError = (msg) => console.error(msg),
    getEuid = typeof process.geteuid === 'function' ? () => process.geteuid() : null,
  } = {},
) {
  if (!credentialFile || !value) return false;
  const dir = path.dirname(credentialFile);
  const base = path.basename(credentialFile);
  if (!dir || !base || base === '.' || base === '..' || dir === credentialFile) {
    safeLogCredentialWarning(logError, 'refusing to persist reconnect credential: invalid path');
    return false;
  }
  if (isForbiddenCredentialDir(dir, platform)) {
    safeLogCredentialWarning(
      logError,
      `refusing to persist reconnect credential in shared directory: ${dir}`,
    );
    return false;
  }

  let tmpPath = '';
  try {
    // Reject symlinks on parent directory or existing target file.
    try {
      const existingDir = lstatSync(dir);
      if (existingDir.isSymbolicLink() || !existingDir.isDirectory()) {
        safeLogCredentialWarning(
          logError,
          'refusing to persist reconnect credential: parent path is not a regular directory',
        );
        return false;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    if (platform === 'win32') {
      // Lock and verify parent directory BEFORE creating temp file (zero race window).
      lockWindowsAdminOnlyAcl(dir, true, execFileSyncImpl);
    } else {
      chmodSync(dir, 0o700);
      const dirStat = lstatSync(dir);
      if (
        dirStat.isSymbolicLink() ||
        !dirStat.isDirectory() ||
        (dirStat.mode & 0o077) !== 0 ||
        (getEuid && dirStat.uid !== getEuid())
      ) {
        safeLogCredentialWarning(
          logError,
          'refusing to persist reconnect credential: parent directory is not owner-only (0700)',
        );
        return false;
      }
    }

    try {
      const existingFile = lstatSync(credentialFile);
      if (existingFile.isSymbolicLink() || !existingFile.isFile()) {
        safeLogCredentialWarning(
          logError,
          'refusing to persist reconnect credential: target path is not a regular file',
        );
        return false;
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

    tmpPath = path.join(dir, `.${base}.tmp.${process.pid}.${randomUUID()}`);
    const openFlags =
      fsConstants.O_WRONLY |
      fsConstants.O_CREAT |
      fsConstants.O_EXCL |
      (platform !== 'win32' && typeof fsConstants.O_NOFOLLOW === 'number'
        ? fsConstants.O_NOFOLLOW
        : 0);

    const fd = openSync(tmpPath, openFlags, 0o600);
    try {
      writeFileSync(fd, `${value}\n`, 'utf8');
      fsyncSync(fd);
      if (platform !== 'win32') {
        fchmodSync(fd, 0o600);
      }
    } finally {
      closeSync(fd);
    }

    if (platform === 'win32') {
      lockWindowsAdminOnlyAcl(tmpPath, false, execFileSyncImpl);
    } else {
      const tmpStat = lstatSync(tmpPath);
      if (
        tmpStat.isSymbolicLink() ||
        !tmpStat.isFile() ||
        (tmpStat.mode & 0o777) !== 0o600 ||
        (getEuid && tmpStat.uid !== getEuid())
      ) {
        throw new Error('temp_file_mode_verification_failed');
      }
    }

    renameSync(tmpPath, credentialFile);
    tmpPath = '';

    // Post-rename verification on the final target file.
    if (platform === 'win32') {
      try {
        verifyWindowsAdminOnlyAcl(credentialFile, execFileSyncImpl);
      } catch (err) {
        try { unlinkSync(credentialFile); } catch {}
        throw err;
      }
    } else {
      const finalStat = lstatSync(credentialFile);
      if (
        finalStat.isSymbolicLink() ||
        !finalStat.isFile() ||
        (finalStat.mode & 0o777) !== 0o600 ||
        (getEuid && finalStat.uid !== getEuid())
      ) {
        try { unlinkSync(credentialFile); } catch {}
        safeLogCredentialWarning(
          logError,
          'refusing to keep reconnect credential: final file mode is not 0600',
        );
        return false;
      }
    }

    return true;
  } catch (err) {
    if (tmpPath) {
      try { unlinkSync(tmpPath); } catch {}
    }
    const reason = err?.code || err?.message || 'unknown_error';
    safeLogCredentialWarning(
      logError,
      `refusing to persist reconnect credential: unable to guarantee secure permissions (${reason})`,
    );
    return false;
  }
}

export function readReconnectCredentialSecure(
  credentialFile,
  {
    platform = process.platform,
    logError = (msg) => console.error(msg),
    getEuid = typeof process.geteuid === 'function' ? () => process.geteuid() : null,
  } = {},
) {
  if (!credentialFile) return '';
  try {
    const st = lstatSync(credentialFile);
    if (st.isSymbolicLink() || !st.isFile()) {
      safeLogCredentialWarning(
        logError,
        'ignoring reconnect credential file: path is not a regular file',
      );
      return '';
    }
    if (platform !== 'win32') {
      if ((st.mode & 0o077) !== 0 || (getEuid && st.uid !== getEuid())) {
        safeLogCredentialWarning(
          logError,
          'ignoring reconnect credential file: insecure permissions (expected 0600)',
        );
        return '';
      }
    }
    return readFileSync(credentialFile, 'utf8').trim();
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      safeLogCredentialWarning(
        logError,
        `unable to read reconnect credential file (${err?.code || err?.message || 'error'})`,
      );
    }
    return '';
  }
}

function currentPlatformFamily() {
  if (process.platform === 'win32') return 'windows';
  if (process.platform === 'darwin') return 'macos';
  return 'linux';
}

function resolveAllowedCommand(command, agentRoot) {
  if (!Array.isArray(command) || command.length < 2) {
    throw new Error('invalid_command');
  }
  const scriptArg = String(command[1] || '');
  const baseName = path.basename(scriptArg.replaceAll('\\', '/'));
  if (!ALLOWED_ENTRIES.has(baseName)) {
    throw new Error(`disallowed_entry:${baseName}`);
  }
  const resolvedScript = path.join(agentRoot, baseName);
  const extraArgs = command.slice(2).map((a) => String(a));
  return {
    executable: process.execPath,
    args: [resolvedScript, ...extraArgs],
    entry: baseName,
  };
}

function killChild(child) {
  if (!child || child.exitCode !== null) return;
  try {
    child.stdin?.end();
  } catch {}
  try {
    child.kill('SIGTERM');
  } catch {}
  setTimeout(() => {
    if (child.exitCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {}
    }
  }, 1500).unref?.();
}

export function startReverseTunnelClient({
  url = process.env.PUPPYONE_TUNNEL_URL || '',
  token = process.env.PUPPYONE_TUNNEL_TOKEN || '',
  reconnectToken = process.env.PUPPYONE_TUNNEL_RECONNECT_TOKEN || '',
  credentialFile = process.env.PUPPYONE_TUNNEL_CREDENTIAL_FILE || '',
  agentRoot = process.env.PUPPYONE_AGENT_ROOT || DEFAULT_AGENT_ROOT,
  heartbeatMs = Number(process.env.PUPPYONE_TUNNEL_HEARTBEAT_MS || 5000),
  renewIntervalMs = Number(process.env.PUPPYONE_TUNNEL_RENEW_MS || 60000),
  reconnectBaseMs = Number(process.env.PUPPYONE_TUNNEL_RECONNECT_BASE_MS || 250),
  reconnectMaxMs = Number(process.env.PUPPYONE_TUNNEL_RECONNECT_MAX_MS || 10000),
  reconnectOnIdle = process.env.PUPPYONE_TUNNEL_RECONNECT_ON_IDLE !== '0',
  spawnImpl = spawn,
  onState = null,
} = {}) {
  // Remove boot/reconnect credentials from process.env immediately so child runtimes
  // spawned over the tunnel can never inherit or read machine credentials.
  delete process.env.PUPPYONE_TUNNEL_TOKEN;
  delete process.env.PUPPYONE_TUNNEL_RECONNECT_TOKEN;
  delete process.env.PUPPYONE_TUNNEL_CREDENTIAL_FILE;

  const clearPersistedReconnectCredential = () => {
    if (!credentialFile) return;
    try {
      unlinkSync(credentialFile);
    } catch {}
  };

  let persistedReconnect = reconnectToken;
  if (!persistedReconnect && credentialFile) {
    const fromDisk = readReconnectCredentialSecure(credentialFile);
    if (fromDisk) {
      const diskId = parseTokenIdentity(fromDisk);
      const bootId = parseTokenIdentity(token);
      if (!diskId) {
        // Corrupted/unparseable credential file: treat as missing and delete it (Q1).
        safeLogCredentialWarning(
          (msg) => console.error(msg),
          'deleting corrupted reconnect credential file on startup',
        );
        clearPersistedReconnectCredential();
        persistedReconnect = '';
      } else if (bootId && (diskId.wid !== bootId.wid || diskId.gen !== bootId.gen)) {
        // Stale credential from a different computer/generation: remove it and boot fresh.
        clearPersistedReconnectCredential();
        persistedReconnect = '';
      } else {
        persistedReconnect = fromDisk;
      }
    }
  }

  if (!url || (!token && !persistedReconnect)) {
    throw new Error('PUPPYONE_TUNNEL_URL and PUPPYONE_TUNNEL_TOKEN are required');
  }

  const sanitizedChildEnv = () => {
    const env = { ...process.env };
    delete env.PUPPYONE_TUNNEL_TOKEN;
    delete env.PUPPYONE_TUNNEL_RECONNECT_TOKEN;
    delete env.PUPPYONE_TUNNEL_CREDENTIAL_FILE;
    delete env.PUPPYONE_TUNNEL_URL;
    return env;
  };

  let sessionToken = '';
  let sessionTokenExpiresAt = 0;
  let reconnectCredential = persistedReconnect;
  let bootToken = token;
  let authCycleIndex = 0;
  let stopped = false;
  let ws = null;
  let reconnectTimer = null;
  let attempt = 0;

  const persistReconnectCredential = (value) => {
    if (!credentialFile || !value) return false;
    return persistReconnectCredentialSecure(credentialFile, value);
  };
  // Keep standalone process alive across TCP/WebSocket reconnect gaps until stopped or revoked.
  const keepAliveTimer = setInterval(() => {}, 60_000);

  const stop = () => {
    stopped = true;
    clearInterval(keepAliveTimer);
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    if (ws) {
      try {
        ws.close(1000);
      } catch {}
      ws = null;
    }
  };

  const connect = () => {
    if (stopped) return;
    const epoch = randomUUID();
    const streams = new Map();
    let hbTimer = null;
    let renewTimer = null;
    let ready = false;
    let lastPongAt = Date.now();

    const cleanupStreams = () => {
      if (hbTimer) { clearInterval(hbTimer); hbTimer = null; }
      if (renewTimer) { clearInterval(renewTimer); renewTimer = null; }
      for (const child of streams.values()) {
        killChild(child);
      }
      streams.clear();
    };

    const socket = new WebSocket(url);
    ws = socket;

    const sendFrame = (obj) => {
      if (socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(obj));
      }
    };

    let authKind = 'boot';
    let authTokenUsedIndex = 0;
    socket.addEventListener('open', () => {
      // Ordered fallback (Q1): session -> reconnect -> boot.
      // When a handshake fails with 4003 before ready, authCycleIndex rotates to the next
      // candidate so a stale reconnect file can never shadow a valid fresh boot token.
      const nowSec = Math.floor(Date.now() / 1000);
      const candidates = [];
      if (sessionToken && (sessionTokenExpiresAt === 0 || nowSec < sessionTokenExpiresAt - 10)) {
        candidates.push({ kind: 'session', token: sessionToken });
      }
      if (reconnectCredential) {
        candidates.push({ kind: 'reconnect', token: reconnectCredential });
      }
      if (bootToken) {
        candidates.push({ kind: 'boot', token: bootToken });
      }
      if (candidates.length === 0 && sessionToken) {
        candidates.push({ kind: 'session', token: sessionToken });
      }
      const chosenIndex = candidates.length > 0 ? authCycleIndex % candidates.length : 0;
      const chosen = candidates[chosenIndex] || { kind: 'boot', token: '' };
      authKind = chosen.kind;
      authTokenUsedIndex = chosenIndex;
      sendFrame({
        type: 'hello',
        protocol: 1,
        token: chosen.token,
        epoch,
        platform: currentPlatformFamily(),
      });
    });

    socket.addEventListener('message', (event) => {
      let msg;
      try {
        const text = typeof event.data === 'string' ? event.data : Buffer.from(event.data).toString('utf8');
        msg = JSON.parse(text);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ready') {
        ready = true;
        attempt = 0;
        authCycleIndex = 0;
        lastPongAt = Date.now();
        let tokenExchanged = false;
        let reconnectProvisioned = false;
        if (typeof msg.token === 'string' && msg.token) {
          sessionToken = msg.token;
          tokenExchanged = true;
        }
        if (typeof msg.token_expires_at === 'number' && msg.token_expires_at > 0) {
          sessionTokenExpiresAt = msg.token_expires_at;
        }
        if (typeof msg.reconnect_token === 'string' && msg.reconnect_token) {
          reconnectCredential = msg.reconnect_token;
          reconnectProvisioned = true;
          persistReconnectCredential(reconnectCredential);
        }
        // Acknowledge `ready` (and durable reconnect credential persistence) with an
        // immediate heartbeat so the gateway can safely consume a single-use boot token (S6).
        sendFrame({ type: 'heartbeat' });
        const serverHbMs =
          typeof msg.heartbeat_interval_s === 'number' && msg.heartbeat_interval_s > 0
            ? Math.max(200, Math.min(heartbeatMs, Math.round(msg.heartbeat_interval_s * 1000)))
            : heartbeatMs;
        const hbTimeoutMs = Math.max(2000, serverHbMs * 4);
        hbTimer = setInterval(() => {
          if (Date.now() - lastPongAt > hbTimeoutMs) {
            try { socket.close(4000); } catch {}
            handleDisconnected(1006);
            return;
          }
          sendFrame({ type: 'heartbeat' });
        }, serverHbMs);
        hbTimer.unref?.();

        const effectiveRenewMs = Math.max(500, renewIntervalMs);
        renewTimer = setInterval(() => {
          sendFrame({ type: 'renew_token' });
        }, effectiveRenewMs);
        renewTimer.unref?.();

        onState?.({ event: 'ready', epoch, authKind, tokenExchanged, reconnectProvisioned });
        return;
      }

      if (msg.type === 'token_renewed' && typeof msg.token === 'string' && msg.token) {
        sessionToken = msg.token;
        if (typeof msg.expires_at === 'number' && msg.expires_at > 0) {
          sessionTokenExpiresAt = msg.expires_at;
        }
        onState?.({ event: 'token_renewed', expires_at: msg.expires_at });
        return;
      }

      if (msg.type === 'token_renew_deferred') {
        onState?.({ event: 'token_renew_deferred', reason: msg.reason || 'unavailable' });
        return;
      }

      if (msg.type === 'heartbeat_ack') {
        lastPongAt = Date.now();
        return;
      }

      if (msg.type === 'stream_open' && typeof msg.stream === 'string') {
        const streamId = msg.stream;
        let resolved;
        try {
          resolved = resolveAllowedCommand(msg.command, agentRoot);
        } catch (err) {
          sendFrame({ type: 'stream_refused', stream: streamId, error: err.message });
          return;
        }
        let child;
        try {
          child = spawnImpl(resolved.executable, resolved.args, {
            stdio: ['pipe', 'pipe', 'pipe'],
            env: sanitizedChildEnv(),
            windowsHide: true,
          });
        } catch (err) {
          sendFrame({ type: 'stream_refused', stream: streamId, error: err?.code || 'spawn_failed' });
          return;
        }
        streams.set(streamId, child);
        sendFrame({ type: 'stream_opened', stream: streamId });

        child.stdout.on('data', (chunk) => {
          const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          for (let offset = 0; offset < buf.length; offset += MAX_CHUNK) {
            sendFrame({
              type: 'stream_data',
              stream: streamId,
              data: buf.subarray(offset, offset + MAX_CHUNK).toString('base64'),
            });
          }
        });
        child.stderr?.on('data', () => {});
        child.stdin?.on('error', () => {});
        child.once('error', () => {
          streams.delete(streamId);
          sendFrame({ type: 'stream_close', stream: streamId, code: 1 });
        });
        child.once('close', (code) => {
          streams.delete(streamId);
          sendFrame({ type: 'stream_close', stream: streamId, code: typeof code === 'number' ? code : 0 });
        });
        return;
      }

      if (msg.type === 'stream_data' && typeof msg.stream === 'string' && typeof msg.data === 'string') {
        const child = streams.get(msg.stream);
        if (child && child.stdin && !child.stdin.destroyed && child.stdin.writable) {
          child.stdin.write(Buffer.from(msg.data, 'base64'));
        }
        return;
      }

      if (msg.type === 'stream_close' && typeof msg.stream === 'string') {
        const child = streams.get(msg.stream);
        if (child) {
          streams.delete(msg.stream);
          killChild(child);
        }
      }
    });

    let closedHandled = false;
    const handleDisconnected = (code) => {
      if (closedHandled) return;
      closedHandled = true;
      cleanupStreams();
      if (ws === socket) ws = null;
      onState?.({ event: 'closed', code, wasReady: ready });
      if (stopped) return;
      if (code === CLOSE_REVOKED || code === CLOSE_UNSUPPORTED) {
        sessionToken = '';
        sessionTokenExpiresAt = 0;
        reconnectCredential = '';
        bootToken = '';
        clearPersistedReconnectCredential();
        stop();
        return;
      }
      if (code === 4008 && !reconnectOnIdle) {
        stop();
        return;
      }
      if (!ready && code === 4003) {
        // Rotate to the next available credential (session -> reconnect -> boot -> session...)
        // so expired/rotated/stale credentials never block a valid fresh boot token (Q1).
        authCycleIndex = authTokenUsedIndex + 1;
      }
      const delay = Math.min(reconnectMaxMs, reconnectBaseMs * 2 ** Math.min(attempt++, 6));
      reconnectTimer = setTimeout(connect, delay);
    };

    socket.addEventListener('close', (ev) => {
      const code = typeof ev?.code === 'number' ? ev.code : 1006;
      handleDisconnected(code);
    });

    socket.addEventListener('error', () => {
      // Node 22 undici WebSocket may fire 'error' with readyState=CONNECTING and
      // never emit 'close' on ECONNREFUSED; give a real 'close' event 20ms to win.
      setTimeout(() => {
        if (!closedHandled) {
          try { socket.close(); } catch {}
          handleDisconnected(1006);
        }
      }, 20);
    });
  };

  connect();
  return {
    stop,
    getToken: () => sessionToken || bootToken,
    getReconnectToken: () => reconnectCredential,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const client = startReverseTunnelClient();
  const shutdown = () => {
    client.stop();
    process.exit(0);
  };
  process.once('SIGTERM', shutdown);
  process.once('SIGINT', shutdown);
}
