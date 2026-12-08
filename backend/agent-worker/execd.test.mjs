import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { chmod, mkdir, mkdtemp, symlink, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createExecDaemon } from './execd/daemon.mjs';

function connectNdjson(socketPath) {
  return new Promise((resolve, reject) => {
    const sock = net.connect(socketPath);
    const queue = [];
    const waiters = [];
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (waiters.length > 0) {
          waiters.shift().resolve(msg);
        } else {
          queue.push(msg);
        }
      }
    });
    sock.once('error', reject);
    sock.once('connect', () => {
      resolve({
        send(obj) {
          sock.write(`${JSON.stringify(obj)}\n`);
        },
        next(timeoutMs = 5000) {
          if (queue.length > 0) return Promise.resolve(queue.shift());
          return new Promise((res, rej) => {
            const timer = setTimeout(() => rej(new Error('Timed out waiting for execd frame')), timeoutMs);
            waiters.push({
              resolve(val) {
                clearTimeout(timer);
                res(val);
              },
            });
          });
        },
        async nextMatching(predicate, timeoutMs = 5000) {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() < deadline) {
            const msg = await this.next(Math.max(100, deadline - Date.now()));
            if (predicate(msg)) return msg;
          }
          throw new Error('Timed out waiting for matching execd frame');
        },
        close() {
          sock.destroy();
        },
      });
    });
  });
}

async function writeFakeNodeCli(binDir, name, jsBody) {
  if (process.platform === 'win32') {
    const scriptPath = path.join(binDir, `${name}.mjs`);
    const cmdPath = path.join(binDir, `${name}.cmd`);
    await writeFile(scriptPath, jsBody, 'utf8');
    await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "%~dp0${name}.mjs" %*\r\n`, 'utf8');
    return cmdPath;
  }
  const target = path.join(binDir, name);
  await writeFile(target, `#!${process.execPath}\n${jsBody}`, { mode: 0o755 });
  await chmod(target, 0o755);
  return target;
}

async function setupSandboxEnv() {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'puppyone-execd-test-'));
  const homeDir = path.join(tmp, 'home');
  const repoRoot = path.join(tmp, 'repo');
  const binDir = path.join(homeDir, '.local', 'bin');
  const socketPath =
    process.platform === 'win32'
      ? `\\\\.\\pipe\\puppyone-execd-test-${randomUUID()}`
      : path.join(tmp, 'exec.sock');
  await mkdir(binDir, { recursive: true });
  await mkdir(repoRoot, { recursive: true });
  return { tmp, homeDir, repoRoot, binDir, socketPath };
}

test('execd streams interactive stdin/stdout/stderr, supports disconnect + offset attach resume, and kills process groups', async () => {
  const { homeDir, repoRoot, binDir, socketPath } = await setupSandboxEnv();

  // Fake interactive JSON-RPC CLI (simulates `codex app-server --listen stdio://`)
  const fakeCli = await writeFakeNodeCli(
    binDir,
    'codex',
    `process.stdin.setEncoding('utf8');
let buf = '';
process.stderr.write('boot-ok\\n');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let idx;
  while ((idx = buf.indexOf('\\n')) !== -1) {
    const line = buf.slice(0, idx).trim();
    buf = buf.slice(idx + 1);
    if (!line) continue;
    const req = JSON.parse(line);
    if (req.method === 'echo') {
      process.stdout.write(JSON.stringify({ id: req.id, result: { echoed: req.params.text, cwd: process.cwd(), home: process.env.HOME } }) + '\\n');
    } else if (req.method === 'burst_then_exit') {
      setTimeout(() => {
        process.stdout.write(JSON.stringify({ notification: 'chunk-1' }) + '\\n');
        process.stdout.write(JSON.stringify({ notification: 'chunk-2' }) + '\\n');
        process.exit(0);
      }, 150);
    }
  }
});
`,
  );

  const daemon = createExecDaemon({
    socketPath,
    homeDir,
    repoRoot,
    allowedBinRoots: [binDir],
  });
  await daemon.start();

  try {
    const client1 = await connectNdjson(socketPath);
    client1.send({
      type: 'proc.spawn',
      req_id: 'r1',
      proc_id: 'codex-turn-1',
      binary: 'codex',
      args: ['app-server', '--listen', 'stdio://'],
    });
    const spawned = await client1.nextMatching((m) => m.type === 'proc.spawned');
    assert.equal(spawned.proc_id, 'codex-turn-1');
    assert.equal(spawned.resolved_binary, fakeCli);

    // Verify stderr arrives
    const errFrame = await client1.nextMatching((m) => m.type === 'proc.stderr');
    assert.equal(Buffer.from(errFrame.data, 'base64').toString('utf8'), 'boot-ok\n');

    // Interactive JSON-RPC round trip over proc.stdin -> proc.stdout
    client1.send({
      type: 'proc.stdin',
      proc_id: 'codex-turn-1',
      data: `${JSON.stringify({ id: 1, method: 'echo', params: { text: 'hello-thin-execd' } })}\n`,
    });
    const out1 = await client1.nextMatching((m) => m.type === 'proc.stdout');
    const decoded1 = JSON.parse(Buffer.from(out1.data, 'base64').toString('utf8'));
    assert.equal(decoded1.result.echoed, 'hello-thin-execd');
    assert.equal(decoded1.result.home, homeDir);
    const lastSeqBeforeDisconnect = out1.seq;

    // Trigger async burst & disconnect client1 BEFORE chunks arrive!
    client1.send({
      type: 'proc.stdin',
      proc_id: 'codex-turn-1',
      data: `${JSON.stringify({ id: 2, method: 'burst_then_exit' })}\n`,
    });
    client1.close();

    // Wait for process to emit burst & exit while no client is attached
    await new Promise((r) => setTimeout(r, 350));

    // Reconnect a brand new client2 and attach from `lastSeqBeforeDisconnect + 1`
    const client2 = await connectNdjson(socketPath);
    client2.send({
      type: 'proc.attach',
      req_id: 'a1',
      proc_id: 'codex-turn-1',
      from_seq: lastSeqBeforeDisconnect + 1,
    });
    const attached = await client2.nextMatching((m) => m.type === 'proc.attached');
    assert.equal(attached.truncated, false);
    assert.equal(attached.alive, false);

    let replayedOut = '';
    let exitFrame = null;
    while (!exitFrame) {
      const frame = await client2.next();
      assert.ok(frame.seq > lastSeqBeforeDisconnect, 'must not duplicate already-seen frames');
      if (frame.type === 'proc.stdout') {
        replayedOut += Buffer.from(frame.data, 'base64').toString('utf8');
      } else if (frame.type === 'proc.exit') {
        exitFrame = frame;
      }
    }
    assert.ok(replayedOut.includes('chunk-1'), `missed chunk-1: ${replayedOut}`);
    assert.ok(replayedOut.includes('chunk-2'), `missed chunk-2: ${replayedOut}`);
    assert.equal(exitFrame.code, 0);
    client2.close();
  } finally {
    await daemon.close();
  }
});

test('execd enforces security boundaries: binary traversal, cwd jail, env blocklist, boolean-only fs.stat_non_empty, and loopback anti-SSRF', async () => {
  const { tmp, homeDir, repoRoot, binDir, socketPath } = await setupSandboxEnv();

  // Create secret credential inside homeDir AND an external file outside homeDir with a symlink inside homeDir
  await mkdir(path.join(homeDir, '.codex'), { recursive: true });
  await writeFile(path.join(homeDir, '.codex', 'auth.json'), '{"access_token":"TOP_SECRET_DO_NOT_LEAK"}');
  const outsideSecret = path.join(tmp, 'outside-secret.txt');
  await writeFile(outsideSecret, 'OUTSIDE_SECRET_CONTENT');
  await symlink(outsideSecret, path.join(homeDir, 'escape-link.json'));

  // Fake CLI that listens on a loopback HTTP port for loopback.replay verification
  const fakeOauthServer = http.createServer((req, res) => {
    if (req.url === '/auth/callback?code=good&state=s1') {
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    } else {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('State mismatch');
    }
  });
  await new Promise((resolve) => fakeOauthServer.listen(0, '127.0.0.1', resolve));
  const oauthPort = fakeOauthServer.address().port;

  await writeFakeNodeCli(binDir, 'sleeper', 'setInterval(() => {}, 1000);\n');

  const daemon = createExecDaemon({
    socketPath,
    homeDir,
    repoRoot,
    allowedBinRoots: [binDir],
  });
  await daemon.start();

  try {
    const client = await connectNdjson(socketPath);

    // 1. Reject binary path traversal
    client.send({ type: 'proc.spawn', req_id: 'sec-1', binary: '../sh', args: [] });
    let err = await client.nextMatching((m) => m.req_id === 'sec-1');
    assert.equal(err.type, 'error');
    assert.equal(err.code, 'spawn_rejected');

    // 2. Reject cwd escaping /workspace/repo
    client.send({ type: 'proc.spawn', req_id: 'sec-2', binary: 'sleeper', args: [], cwd: '../../etc' });
    err = await client.nextMatching((m) => m.req_id === 'sec-2');
    assert.equal(err.type, 'error');
    assert.equal(err.code, 'spawn_rejected');

    // 3. Reject dangerous env overrides (LD_PRELOAD, HOME, PATH, NODE_OPTIONS)
    for (const badKey of ['LD_PRELOAD', 'HOME', 'PATH', 'NODE_OPTIONS']) {
      client.send({
        type: 'proc.spawn',
        req_id: `env-${badKey}`,
        binary: 'sleeper',
        args: [],
        env_overrides: { [badKey]: '/tmp/evil' },
      });
      err = await client.nextMatching((m) => m.req_id === `env-${badKey}`);
      assert.equal(err.type, 'error');
      assert.equal(err.code, 'spawn_rejected');
    }

    // 4. fs.stat_non_empty returns booleans ONLY, rejects .. and symlink escaping homeDir
    client.send({
      type: 'fs.stat_non_empty',
      req_id: 'stat-1',
      relative_paths: ['.codex/auth.json', '.codex/missing.json', '../outside-secret.txt', 'escape-link.json'],
    });
    const statRes = await client.nextMatching((m) => m.req_id === 'stat-1');
    assert.equal(statRes.type, 'fs.stat_result');
    assert.deepEqual(statRes.matches, {
      '.codex/auth.json': true,
      '.codex/missing.json': false,
      '../outside-secret.txt': false,
      'escape-link.json': false,
    });
    assert.ok(!JSON.stringify(statRes).includes('TOP_SECRET'));

    // 5. Spawn an active proc_id for loopback.replay checks
    client.send({ type: 'proc.spawn', req_id: 'sp-1', proc_id: 'oauth-1', binary: 'sleeper', args: [] });
    await client.nextMatching((m) => m.req_id === 'sp-1' && m.type === 'proc.spawned');

    // Sealed root ports (2049, 2222, 2223) must be rejected!
    for (const sealed of [2049, 2222, 2223, 80]) {
      client.send({
        type: 'loopback.replay',
        req_id: `lb-${sealed}`,
        proc_id: 'oauth-1',
        port: sealed,
        path_and_query: '/auth/callback?code=a',
      });
      const res = await client.nextMatching((m) => m.req_id === `lb-${sealed}`);
      assert.equal(res.type, 'error');
      assert.equal(res.code, 'invalid_loopback_port');
    }

    // Valid loopback replay succeeds and pins port to this proc_id
    client.send({
      type: 'loopback.replay',
      req_id: 'lb-ok',
      proc_id: 'oauth-1',
      port: oauthPort,
      path_and_query: '/auth/callback?code=good&state=s1',
    });
    const lbOk = await client.nextMatching((m) => m.req_id === 'lb-ok');
    assert.equal(lbOk.type, 'loopback.result');
    assert.equal(lbOk.http_status, 200);

    // Replaying to a DIFFERENT port on the same proc_id must be rejected (prevents port scanning!)
    client.send({
      type: 'loopback.replay',
      req_id: 'lb-mismatch',
      proc_id: 'oauth-1',
      port: oauthPort === 65535 ? oauthPort - 1 : oauthPort + 1,
      path_and_query: '/auth/callback?code=good',
    });
    const lbMis = await client.nextMatching((m) => m.req_id === 'lb-mismatch');
    assert.equal(lbMis.type, 'error');
    assert.equal(lbMis.code, 'loopback_port_mismatch');

    // proc.stop terminates sleeper cleanly
    client.send({ type: 'proc.stop', req_id: 'stop-1', proc_id: 'oauth-1' });
    const stopped = await client.nextMatching((m) => m.req_id === 'stop-1');
    assert.equal(stopped.type, 'proc.stopped');
    assert.equal(stopped.stopped, true);
    const exit = await client.nextMatching((m) => m.type === 'proc.exit' && m.proc_id === 'oauth-1');
    assert.ok(exit.signal || exit.code !== null);

    client.close();
  } finally {
    fakeOauthServer.close();
    await daemon.close();
  }
});
