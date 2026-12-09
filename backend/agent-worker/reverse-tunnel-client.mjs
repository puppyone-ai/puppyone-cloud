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
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, unlinkSync, writeFileSync } from 'node:fs';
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

  let persistedReconnect = reconnectToken;
  if (!persistedReconnect && credentialFile) {
    try {
      persistedReconnect = readFileSync(credentialFile, 'utf8').trim();
    } catch {}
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

  let currentToken = token;
  let currentTokenExpiresAt = 0;
  let reconnectCredential = persistedReconnect;
  let stopped = false;
  let ws = null;
  let reconnectTimer = null;
  let attempt = 0;

  const persistReconnectCredential = (value) => {
    if (!credentialFile || !value) return;
    try {
      writeFileSync(credentialFile, `${value}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {}
  };

  const clearPersistedReconnectCredential = () => {
    if (!credentialFile) return;
    try {
      unlinkSync(credentialFile);
    } catch {}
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

    let authKind = 'current';
    socket.addEventListener('open', () => {
      const nowSec = Math.floor(Date.now() / 1000);
      let authToken = currentToken;
      authKind = 'current';
      if (
        reconnectCredential &&
        (!authToken || (currentTokenExpiresAt > 0 && nowSec >= currentTokenExpiresAt - 10))
      ) {
        authToken = reconnectCredential;
        authKind = 'reconnect';
      }
      sendFrame({
        type: 'hello',
        protocol: 1,
        token: authToken,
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
        lastPongAt = Date.now();
        let tokenExchanged = false;
        let reconnectProvisioned = false;
        if (typeof msg.token === 'string' && msg.token) {
          currentToken = msg.token;
          tokenExchanged = true;
        }
        if (typeof msg.token_expires_at === 'number' && msg.token_expires_at > 0) {
          currentTokenExpiresAt = msg.token_expires_at;
        }
        if (typeof msg.reconnect_token === 'string' && msg.reconnect_token) {
          reconnectCredential = msg.reconnect_token;
          reconnectProvisioned = true;
          persistReconnectCredential(reconnectCredential);
        }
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
        currentToken = msg.token;
        if (typeof msg.expires_at === 'number' && msg.expires_at > 0) {
          currentTokenExpiresAt = msg.expires_at;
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
        currentToken = '';
        currentTokenExpiresAt = 0;
        reconnectCredential = '';
        clearPersistedReconnectCredential();
        stop();
        return;
      }
      if (code === 4008 && !reconnectOnIdle) {
        stop();
        return;
      }
      if (!ready && code === 4003 && authKind === 'current' && reconnectCredential) {
        // Session token was rejected before ready (e.g. expired across an outage or clock skew):
        // drop it so the next backoff attempt authenticates with the generation reconnect credential.
        currentToken = '';
        currentTokenExpiresAt = 0;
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
    getToken: () => currentToken,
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
