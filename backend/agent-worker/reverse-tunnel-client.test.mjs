/** Unit tests for reverse-tunnel-client.mjs (handshake, allowlist, env scrub, renew, reconnect, fatal revoke). */
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import http from 'node:http';
import { chmod, lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import {
  persistReconnectCredentialSecure,
  readReconnectCredentialSecure,
  startReverseTunnelClient,
} from './reverse-tunnel-client.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/** Minimal dependency-free RFC 6455 text WebSocket server for cross-platform Node unit tests. */
function createMiniWsServer(onConnection) {
  const sockets = new Set();
  const server = http.createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });

  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    const accept = createHash('sha1').update(`${key}${WS_GUID}`).digest('base64');
    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n' +
        'Upgrade: websocket\r\n' +
        'Connection: Upgrade\r\n' +
        `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    sockets.add(socket);

    const listeners = { message: [], close: [] };
    let buf = Buffer.alloc(0);

    const sendFrame = (opcode, payload) => {
      if (socket.destroyed) return;
      const body = Buffer.isBuffer(payload) ? payload : Buffer.from(payload, 'utf8');
      let header;
      if (body.length < 126) {
        header = Buffer.from([0x80 | opcode, body.length]);
      } else if (body.length < 65536) {
        header = Buffer.alloc(4);
        header[0] = 0x80 | opcode;
        header[1] = 126;
        header.writeUInt16BE(body.length, 2);
      } else {
        header = Buffer.alloc(10);
        header[0] = 0x80 | opcode;
        header[1] = 127;
        header.writeBigUInt64BE(BigInt(body.length), 2);
      }
      socket.write(Buffer.concat([header, body]));
    };

    const peer = {
      sendJson(obj) {
        sendFrame(0x1, JSON.stringify(obj));
      },
      close(code = 1000) {
        const b = Buffer.alloc(2);
        b.writeUInt16BE(code, 0);
        sendFrame(0x8, b);
        socket.end();
      },
      on(event, fn) {
        listeners[event]?.push(fn);
      },
    };

    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 2) {
        const opcode = buf[0] & 0x0f;
        const masked = (buf[1] & 0x80) !== 0;
        let len = buf[1] & 0x7f;
        let offset = 2;
        if (len === 126) {
          if (buf.length < 4) return;
          len = buf.readUInt16BE(2);
          offset = 4;
        } else if (len === 127) {
          if (buf.length < 10) return;
          len = Number(buf.readBigUInt64BE(2));
          offset = 10;
        }
        const maskLen = masked ? 4 : 0;
        if (buf.length < offset + maskLen + len) return;
        const mask = masked ? buf.subarray(offset, offset + 4) : null;
        offset += maskLen;
        const payload = Buffer.from(buf.subarray(offset, offset + len));
        buf = buf.subarray(offset + len);
        if (mask) {
          for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
        }
        if (opcode === 0x1) {
          const msg = JSON.parse(payload.toString('utf8'));
          for (const fn of listeners.message) fn(msg);
        } else if (opcode === 0x8) {
          socket.end();
        } else if (opcode === 0x9) {
          sendFrame(0xA, payload);
        }
      }
    });

    socket.on('close', () => {
      sockets.delete(socket);
      for (const fn of listeners.close) fn();
    });

    onConnection(peer);
  });

  return {
    listen(port = 0) {
      return new Promise((resolve) => server.listen(port, '127.0.0.1', () => resolve(server.address().port)));
    },
    close() {
      for (const s of sockets) s.destroy();
      sockets.clear();
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}

test('reverse-tunnel-client enforces allowlist, strips token from child env, renews token, reconnects, and stops on 4004', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'puppyone-rt-client-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  // Create a fake allowlisted entrypoint inside tmpDir that echoes stdin and reports env leak check.
  await writeFile(
    path.join(tmpDir, 'controller.mjs'),
    `process.stdin.setEncoding('utf8');
let data = '';
process.stdin.on('data', (c) => {
  data += c;
  if (data.includes('\\n')) {
    const line = data.trim();
    const leaked = Boolean(process.env.PUPPYONE_TUNNEL_TOKEN || process.env.PUPPYONE_TUNNEL_URL);
    process.stdout.write(JSON.stringify({ echo: line, leaked }) + '\\n');
    process.exit(0);
  }
});
`,
  );

  const received = [];
  let peerRef = null;
  let connectionCount = 0;

  const initialToken = ['p1ct1', 'unit-boot', 'test'].join('.');
  const exchangedToken = ['p1ct1', 'unit-session', 'test'].join('.');
  const reconnectToken = ['p1ct1', 'unit-reconnect', 'test'].join('.');
  const renewedToken = ['p1ct1', 'unit-renewed', 'test'].join('.');
  const postOutageSession = ['p1ct1', 'unit-post-outage-session', 'test'].join('.');

  let srv = createMiniWsServer((peer) => {
    connectionCount++;
    peerRef = peer;
    peer.on('message', (msg) => {
      received.push(msg);
      if (msg.type === 'hello') {
        peer.sendJson({
          type: 'ready',
          heartbeat_interval_s: 0.25,
          token: exchangedToken,
          token_expires_at: Math.floor(Date.now() / 1000) + 300,
          token_purpose: 'session',
          reconnect_token: reconnectToken,
        });
      } else if (msg.type === 'renew_token') {
        peer.sendJson({
          type: 'token_renewed',
          token: renewedToken,
          expires_at: Math.floor(Date.now() / 1000) + 1, // expires quickly to exercise N3 reconnect fallback
        });
      } else if (msg.type === 'heartbeat') {
        peer.sendJson({ type: 'heartbeat_ack' });
      }
    });
  });
  const port = await srv.listen(0);
  t.after(() => srv.close().catch(() => {}));

  const states = [];
  process.env.PUPPYONE_TUNNEL_TOKEN = initialToken;
  const client = startReverseTunnelClient({
    url: `ws://127.0.0.1:${port}/api/v1/computers/tunnel/connect`,
    token: initialToken,
    agentRoot: tmpDir,
    heartbeatMs: 250,
    renewIntervalMs: 500,
    reconnectBaseMs: 80,
    reconnectMaxMs: 200,
    onState: (s) => states.push(s),
  });
  t.after(() => client.stop());

  // Process env must already be scrubbed.
  assert.equal(process.env.PUPPYONE_TUNNEL_TOKEN, undefined);

  const waitFor = async (pred, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Timed out waiting for condition');
  };

  await waitFor(() => states.some((s) => s.event === 'ready'));
  assert.equal(received[0].type, 'hello');
  assert.equal(received[0].token, initialToken);
  assert.equal(states.find((s) => s.event === 'ready')?.tokenExchanged, true);
  assert.equal(states.find((s) => s.event === 'ready')?.reconnectProvisioned, true);
  assert.equal(client.getToken(), exchangedToken);
  assert.equal(client.getReconnectToken(), reconnectToken);

  // 1. Disallowed entry must be refused cleanly.
  peerRef.sendJson({ type: 'stream_open', stream: 'bad-1', command: ['node', '/bin/sh', '-c', 'id'] });
  await waitFor(() => received.some((m) => m.type === 'stream_refused' && m.stream === 'bad-1'));

  // 2. Allowlisted entry runs, strips tunnel token from child env, and streams stdin/stdout.
  peerRef.sendJson({ type: 'stream_open', stream: 'ok-1', command: ['node', '/opt/puppyone-agent/controller.mjs'] });
  await waitFor(() => received.some((m) => m.type === 'stream_opened' && m.stream === 'ok-1'));
  peerRef.sendJson({
    type: 'stream_data',
    stream: 'ok-1',
    data: Buffer.from('ping-tunnel\n').toString('base64'),
  });
  await waitFor(() => received.some((m) => m.type === 'stream_close' && m.stream === 'ok-1'));
  const outChunk = received.find((m) => m.type === 'stream_data' && m.stream === 'ok-1');
  assert.ok(outChunk, 'expected stream_data from child stdout');
  const parsedOut = JSON.parse(Buffer.from(outChunk.data, 'base64').toString('utf8'));
  assert.equal(parsedOut.echo, 'ping-tunnel');
  assert.equal(parsedOut.leaked, false);

  // 3. Wait for automatic in-tunnel token renewal.
  await waitFor(() => client.getToken() === renewedToken);

  // 4. Simulate gateway outage past session expiry -> client must automatically switch to reconnectToken (N3).
  await srv.close();
  let reconnectedHello = null;
  srv = createMiniWsServer((peer) => {
    connectionCount++;
    peerRef = peer;
    peer.on('message', (msg) => {
      if (msg.type === 'hello') {
        reconnectedHello = msg;
        peer.sendJson({
          type: 'ready',
          heartbeat_interval_s: 5,
          token: postOutageSession,
          token_expires_at: Math.floor(Date.now() / 1000) + 300,
        });
      }
    });
  });
  await srv.listen(port);
  await waitFor(() => reconnectedHello !== null);
  assert.equal(reconnectedHello.token, reconnectToken);
  await waitFor(() => client.getToken() === postOutageSession);
  assert.equal(client.getReconnectToken(), reconnectToken);

  // 5. Fatal revocation close (4004) must scrub both tokens and stop reconnect loop permanently.
  const countBeforeRevoke = connectionCount;
  peerRef.close(4004);
  await waitFor(() => states.some((s) => s.event === 'closed' && s.code === 4004));
  await new Promise((r) => setTimeout(r, 350));
  assert.equal(connectionCount, countBeforeRevoke);
  assert.equal(client.getToken(), '');
  assert.equal(client.getReconnectToken(), '');
});

test('persistReconnectCredentialSecure writes atomically with 0700/0600 on POSIX and fails closed on unsafe targets (P1)', async (t) => {
  if (process.platform === 'win32') return;
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'puppyone-rt-perm-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  const credDir = path.join(tmpDir, 'tunnel');
  const credFile = path.join(credDir, 'reconnect.cred');
  const secretToken = 'p1ct1.eyJ3aWQiOiIxIiwiZ2VuIjoiMiJ9.secret-reconnect-value';
  const warnings = [];

  const ok = persistReconnectCredentialSecure(credFile, secretToken, {
    platform: 'linux',
    logError: (m) => warnings.push(m),
  });
  assert.equal(ok, true);
  assert.deepEqual(warnings, []);

  const dirStat = await lstat(credDir);
  const fileStat = await lstat(credFile);
  assert.equal(dirStat.mode & 0o777, 0o700);
  assert.equal(fileStat.mode & 0o777, 0o600);
  assert.equal((await readFile(credFile, 'utf8')).trim(), secretToken);
  assert.equal(readReconnectCredentialSecure(credFile, { platform: 'linux' }), secretToken);

  // Refuses reading if file permissions are loosened to group/world readable.
  await chmod(credFile, 0o644);
  const readWarnings = [];
  assert.equal(
    readReconnectCredentialSecure(credFile, {
      platform: 'linux',
      logError: (m) => readWarnings.push(m),
    }),
    '',
  );
  assert.ok(readWarnings.some((w) => w.includes('insecure permissions')));

  // Refuses writing to a symlink target without leaking the token.
  const linkFile = path.join(credDir, 'link.cred');
  await symlink(credFile, linkFile);
  const linkWarnings = [];
  assert.equal(
    persistReconnectCredentialSecure(linkFile, secretToken, {
      platform: 'linux',
      logError: (m) => linkWarnings.push(m),
    }),
    false,
  );
  assert.ok(linkWarnings.length > 0);
  assert.ok(linkWarnings.every((w) => !w.includes(secretToken)));

  // Refuses writing directly inside shared directories like /tmp.
  const sharedWarnings = [];
  assert.equal(
    persistReconnectCredentialSecure('/tmp/should-not-write-puppyone.cred', secretToken, {
      platform: 'linux',
      logError: (m) => sharedWarnings.push(m),
    }),
    false,
  );
  assert.ok(sharedWarnings.some((w) => w.includes('shared directory')));
  assert.ok(sharedWarnings.every((w) => !w.includes(secretToken)));
});

test('persistReconnectCredentialSecure enforces Windows SYSTEM+Administrators ACLs and fails closed on ACL error (P1)', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'puppyone-rt-winacl-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  const credDir = path.join(tmpDir, 'tunnel');
  const credFile = path.join(credDir, 'reconnect.cred');
  const secretToken = 'p1ct1.win-secret.do-not-log';

  // 1. Happy path: icacls locks dir + temp file (disabling inheritance, SYSTEM + Administrators only),
  //    PowerShell verifies dir + temp file + renamed target, and file is atomically persisted.
  const calls = [];
  const warnings = [];
  const ok = persistReconnectCredentialSecure(credFile, secretToken, {
    platform: 'win32',
    execFileSyncImpl: (exe, args, opts) => {
      calls.push({ exe, args, target: opts?.env?.PUPPYONE_ACL_TARGET });
      return '';
    },
    logError: (m) => warnings.push(m),
  });
  assert.equal(ok, true);
  assert.deepEqual(warnings, []);
  assert.equal((await readFile(credFile, 'utf8')).trim(), secretToken);

  const icaclsCalls = calls.filter((c) => c.exe.toLowerCase().endsWith('icacls.exe'));
  const verifyCalls = calls.filter((c) => c.exe.toLowerCase().endsWith('powershell.exe'));
  assert.equal(icaclsCalls.length, 2);
  assert.equal(icaclsCalls[0].args[0], credDir);
  assert.deepEqual(icaclsCalls[0].args.slice(1), [
    '/inheritance:r',
    '/grant:r',
    '*S-1-5-18:(OI)(CI)(F)',
    '/grant:r',
    '*S-1-5-32-544:(OI)(CI)(F)',
  ]);
  assert.ok(icaclsCalls[1].args[0].includes('.reconnect.cred.tmp.'));
  assert.deepEqual(icaclsCalls[1].args.slice(1), [
    '/inheritance:r',
    '/grant:r',
    '*S-1-5-18:(F)',
    '/grant:r',
    '*S-1-5-32-544:(F)',
  ]);
  assert.equal(verifyCalls.length, 3);
  assert.equal(verifyCalls[0].target, credDir);
  assert.ok(verifyCalls[1].target.includes('.reconnect.cred.tmp.'));
  assert.equal(verifyCalls[2].target, credFile);

  // 2. Failure path: if icacls/verification fails, refuse to persist, clean up temp file, and never log token.
  const failDir = path.join(tmpDir, 'tunnel-fail');
  const failFile = path.join(failDir, 'reconnect.cred');
  const failWarnings = [];
  const okFail = persistReconnectCredentialSecure(failFile, secretToken, {
    platform: 'win32',
    execFileSyncImpl: () => {
      throw new Error('icacls access denied');
    },
    logError: (m) => failWarnings.push(m),
  });
  assert.equal(okFail, false);
  await assert.rejects(() => lstat(failFile), { code: 'ENOENT' });
  assert.ok(failWarnings.some((w) => w.includes('unable to guarantee secure permissions')));
  assert.ok(failWarnings.every((w) => !w.includes(secretToken)));
});

test('startReverseTunnelClient sends immediate heartbeat on ready (S6) and reconnects via persisted file after restart (P1)', async (t) => {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'puppyone-rt-restart-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  const credFile = path.join(tmpDir, 'tunnel', 'reconnect.cred');
  const wid = '11111111-1111-4111-8111-111111111111';
  const gen = '22222222-2222-4222-8222-222222222222';
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const bootToken = `p1ct1.${b64({ wid, gen, pur: 'boot' })}.sig`;
  const session1 = `p1ct1.${b64({ wid, gen, pur: 'session', n: 1 })}.sig`;
  const session2 = `p1ct1.${b64({ wid, gen, pur: 'session', n: 2 })}.sig`;
  const reconnectToken = `p1ct1.${b64({ wid, gen, pur: 'reconnect' })}.sig`;

  let bootConsumed = false;
  let heartbeatsReceived = 0;
  const hellos = [];
  let activePeer = null;

  const srv = createMiniWsServer((peer) => {
    activePeer = peer;
    peer.on('message', (msg) => {
      if (msg.type === 'hello') {
        hellos.push(msg.token);
        if (msg.token === bootToken) {
          if (bootConsumed) {
            peer.close(4003);
            return;
          }
          peer.sendJson({
            type: 'ready',
            heartbeat_interval_s: 60, // long interval proves immediate ready-ack heartbeat!
            token: session1,
            token_expires_at: Math.floor(Date.now() / 1000) + 300,
            token_purpose: 'session',
            reconnect_token: reconnectToken,
          });
        } else if (msg.token === reconnectToken) {
          peer.sendJson({
            type: 'ready',
            heartbeat_interval_s: 60,
            token: session2,
            token_expires_at: Math.floor(Date.now() / 1000) + 300,
            token_purpose: 'session',
          });
        } else {
          peer.close(4003);
        }
      } else if (msg.type === 'heartbeat') {
        heartbeatsReceived++;
        bootConsumed = true;
        peer.sendJson({ type: 'heartbeat_ack' });
      }
    });
  });
  const port = await srv.listen(0);
  t.after(() => srv.close().catch(() => {}));

  const waitFor = async (pred, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Timed out waiting for condition');
  };

  // Run 1: boot with bootToken -> persists reconnectToken -> sends immediate heartbeat -> boot consumed.
  const client1 = startReverseTunnelClient({
    url: `ws://127.0.0.1:${port}/api/v1/computers/tunnel/connect`,
    token: bootToken,
    credentialFile: credFile,
    agentRoot: tmpDir,
    heartbeatMs: 60_000,
  });
  await waitFor(() => heartbeatsReceived >= 1);
  assert.equal(bootConsumed, true);
  assert.equal(hellos[0], bootToken);
  assert.equal((await readFile(credFile, 'utf8')).trim(), reconnectToken);
  client1.stop();

  // Run 2 (simulated restart with identical boot env): MUST reconnect immediately via reconnectToken!
  const states2 = [];
  const client2 = startReverseTunnelClient({
    url: `ws://127.0.0.1:${port}/api/v1/computers/tunnel/connect`,
    token: bootToken,
    credentialFile: credFile,
    agentRoot: tmpDir,
    heartbeatMs: 60_000,
    onState: (s) => states2.push(s),
  });
  t.after(() => client2.stop());
  await waitFor(() => states2.some((s) => s.event === 'ready'));
  assert.equal(hellos[1], reconnectToken);
  assert.equal(client2.getToken(), session2);

  // Revocation (4004) wipes persisted credential file on disk.
  activePeer.close(4004);
  await waitFor(() => states2.some((s) => s.event === 'closed' && s.code === 4004));
  await assert.rejects(() => lstat(credFile), { code: 'ENOENT' });
});

test('startReverseTunnelClient cycles session -> reconnect -> boot on 4003 and deletes corrupted credential files (Q1)', async (t) => {
  if (process.platform === 'win32') return;
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'puppyone-rt-q1-'));
  t.after(() => rm(tmpDir, { recursive: true, force: true }));

  const credDir = path.join(tmpDir, 'tunnel');
  const credFile = path.join(credDir, 'reconnect.cred');
  const wid = '33333333-3333-4333-8333-333333333333';
  const gen = '44444444-4444-4444-8444-444444444444';
  const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
  const boot1 = `p1ct1.${b64({ wid, gen, pur: 'boot', k: 1 })}.sig1`;
  const session1 = `p1ct1.${b64({ wid, gen, pur: 'session', k: 1 })}.sig1`;
  const reconnect1 = `p1ct1.${b64({ wid, gen, pur: 'reconnect', k: 1 })}.sig1`;
  const boot2 = `p1ct1.${b64({ wid, gen, pur: 'boot', k: 2 })}.sig2`;
  const session2 = `p1ct1.${b64({ wid, gen, pur: 'session', k: 2 })}.sig2`;
  const reconnect2 = `p1ct1.${b64({ wid, gen, pur: 'reconnect', k: 2 })}.sig2`;

  // Pre-seed a CORRUPTED (unparseable) 0600 credential file -> startup must delete it and boot cleanly.
  assert.equal(
    persistReconnectCredentialSecure(credFile, '<<<corrupted-garbage-not-a-token>>>', {
      platform: 'linux',
    }),
    true,
  );

  const waitFor = async (pred, timeoutMs = 4000) => {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (pred()) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error('Timed out waiting for condition');
  };

  let phase = 'boot1';
  const hellos = [];
  let peerRef = null;
  const srv = createMiniWsServer((peer) => {
    peerRef = peer;
    peer.on('message', (msg) => {
      if (msg.type === 'hello') {
        hellos.push(msg.token);
        if (phase === 'boot1' && msg.token === boot1) {
          peer.sendJson({
            type: 'ready',
            heartbeat_interval_s: 60,
            token: session1,
            token_expires_at: Math.floor(Date.now() / 1000) + 300,
            token_purpose: 'session',
            reconnect_token: reconnect1,
          });
        } else if (phase === 'cycle_to_boot2' && msg.token === boot2) {
          peer.sendJson({
            type: 'ready',
            heartbeat_interval_s: 60,
            token: session2,
            token_expires_at: Math.floor(Date.now() / 1000) + 300,
            token_purpose: 'session',
            reconnect_token: reconnect2,
          });
        } else {
          peer.close(4003);
        }
      } else if (msg.type === 'heartbeat') {
        peer.sendJson({ type: 'heartbeat_ack' });
      }
    });
  });
  const port = await srv.listen(0);
  t.after(() => srv.close().catch(() => {}));

  // Part 1: Corrupted file is deleted on startup; client boots with boot1 and writes reconnect1.
  const states1 = [];
  const client1 = startReverseTunnelClient({
    url: `ws://127.0.0.1:${port}/api/v1/computers/tunnel/connect`,
    token: boot1,
    credentialFile: credFile,
    agentRoot: tmpDir,
    heartbeatMs: 60_000,
    reconnectBaseMs: 40,
    reconnectMaxMs: 80,
    onState: (s) => states1.push(s),
  });
  t.after(() => client1.stop());
  await waitFor(() => states1.some((s) => s.event === 'ready'));
  assert.equal(hellos[0], boot1);
  assert.equal((await readFile(credFile, 'utf8')).trim(), reconnect1);

  // Part 2: Simulate secret rotation while live: server rejects BOTH session1 and reconnect1 (4003),
  //         so client cycles session1 -> reconnect1 -> boot1 -> session1...
  //         Then restart client with fresh boot2 while stale reconnect1 is still on disk ->
  //         client tries reconnect1 (4003), falls back to boot2, and overwrites disk with reconnect2!
  phase = 'reject_all';
  const beforeDrop = hellos.length;
  peerRef.close(1012);
  await waitFor(() => hellos.length >= beforeDrop + 4);
  assert.deepEqual(hellos.slice(beforeDrop, beforeDrop + 4), [
    session1,
    reconnect1,
    boot1,
    session1,
  ]);
  client1.stop();

  // Part 3: Resume with fresh boot2 while stale reconnect1 remains on disk (Scenario C).
  phase = 'cycle_to_boot2';
  const beforeResume = hellos.length;
  const states2 = [];
  const client2 = startReverseTunnelClient({
    url: `ws://127.0.0.1:${port}/api/v1/computers/tunnel/connect`,
    token: boot2,
    credentialFile: credFile,
    agentRoot: tmpDir,
    heartbeatMs: 60_000,
    reconnectBaseMs: 40,
    reconnectMaxMs: 80,
    onState: (s) => states2.push(s),
  });
  t.after(() => client2.stop());
  await waitFor(() => states2.some((s) => s.event === 'ready'));
  assert.deepEqual(hellos.slice(beforeResume, beforeResume + 2), [reconnect1, boot2]);
  assert.equal(client2.getToken(), session2);
  assert.equal(client2.getReconnectToken(), reconnect2);
  assert.equal((await readFile(credFile, 'utf8')).trim(), reconnect2);
});
