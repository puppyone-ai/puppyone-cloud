import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { createLayersHelper } from '../../layers/helper.mjs';

const execFileAsync = promisify(execFile);
const CUA_WRAPPER = new URL('../assets/bin/cua-driver', import.meta.url).pathname;
const DESKTOP_WRAPPER = new URL('../assets/bin/puppyone-desktop', import.meta.url).pathname;
const ENSURE_CLIENT = new URL('../../layers/ensure-client.mjs', import.meta.url).pathname;

async function runCmd(bin, args, env) {
  try {
    const { stdout, stderr } = await execFileAsync(bin, args, { env });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return { code: err.code ?? 1, stdout: err.stdout || '', stderr: err.stderr || '' };
  }
}

test('cua-driver wrapper preserves legacy behavior when helper socket is absent', async () => {
  const base = await mkdtemp(join(tmpdir(), 'puppyone-cua-legacy-'));
  const fakeBin = join(base, 'cua-driver-real');
  await writeFile(fakeBin, '#!/bin/sh\nprintf "ARGS:%s\\n" "$*"\n');
  await chmod(fakeBin, 0o755);

  try {
    const env = {
      ...process.env,
      PUPPYONE_CUA_BIN: fakeBin,
      PUPPYONE_CUA_SOCKET: join(base, 'missing-cua.sock'),
      PUPPYONE_LAYERS_HELPER_SOCK: join(base, 'missing-helper.sock'),
      PUPPYONE_ENSURE_CLIENT: ENSURE_CLIENT,
      PUPPYONE_NODE_BIN: process.execPath,
    };
    const res = await runCmd('/bin/sh', [CUA_WRAPPER, 'call', 'list_windows', '{}'], env);
    assert.equal(res.code, 0);
    assert.equal(res.stdout.trim(), 'ARGS:call list_windows {}');
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test('cua-driver and puppyone-desktop wrappers invoke helper for daemon commands, skip describe/help, and propagate exit codes', async () => {
  const base = await mkdtemp(join(tmpdir(), 'puppyone-cua-helper-'));
  const stateDir = join(base, 'state');
  const helperSock = join(base, 'helper.sock');
  const cuaSock = join(base, 'cua-driver.sock');
  const fakeBin = join(base, 'cua-driver-real');
  await mkdir(stateDir, { recursive: true });
  await writeFile(fakeBin, '#!/bin/sh\nprintf "ARGS:%s\\n" "$*"\n');
  await chmod(fakeBin, 0o755);

  let fakeCuaServer = null;
  let ensureCalls = 0;
  const helper = createLayersHelper({
    socketPath: helperSock,
    stateDir,
    cuaSocket: cuaSock,
    runDesktopEnsure: async () => {
      ensureCalls += 1;
      await writeFile(
        join(stateDir, 'desktop.json'),
        JSON.stringify({ id: 'desktop', version: 1, state: 'ready', finished_at: new Date().toISOString() }),
      );
      return { code: 0, lastEvent: { event: 'done' } };
    },
    startDesktop: async () => {
      if (!fakeCuaServer) {
        fakeCuaServer = net.createServer();
        await new Promise((resolve) => fakeCuaServer.listen(cuaSock, resolve));
      }
    },
  });
  await helper.start();

  const baseEnv = {
    ...process.env,
    PUPPYONE_CUA_BIN: fakeBin,
    PUPPYONE_CUA_SOCKET: cuaSock,
    PUPPYONE_VNC_SOCKET: join(base, 'missing-vnc.sock'),
    PUPPYONE_LAYERS_HELPER_SOCK: helperSock,
    PUPPYONE_ENSURE_CLIENT: ENSURE_CLIENT,
    PUPPYONE_NODE_BIN: process.execPath,
    PUPPYONE_DESKTOP_WAIT_SECONDS: '5',
  };

  try {
    // 1. Non-daemon commands (`describe`, `--help`) never invoke helper even when denied
    await writeFile(
      join(stateDir, 'plan.json'),
      JSON.stringify({ written_at: new Date().toISOString(), layers: { desktop: { version: 1, allowed: false, reason: 'not_entitled' } } }),
    );
    const desc = await runCmd('/bin/sh', [CUA_WRAPPER, 'describe', 'click'], baseEnv);
    assert.equal(desc.code, 0);
    assert.equal(desc.stdout.trim(), 'ARGS:describe click');
    assert.equal(ensureCalls, 0);

    const helpRes = await runCmd(process.execPath, [DESKTOP_WRAPPER, '--help'], baseEnv);
    assert.equal(helpRes.code, 0);
    assert.match(helpRes.stdout, /Usage: puppyone-desktop/);

    // 2. Denied plan propagates exit 77 for both cua-driver and puppyone-desktop
    const deniedCua = await runCmd('/bin/sh', [CUA_WRAPPER, 'call', 'list_windows', '{}'], baseEnv);
    assert.equal(deniedCua.code, 77);
    assert.match(deniedCua.stderr, /not enabled/);

    const deniedDesktop = await runCmd(process.execPath, [DESKTOP_WRAPPER, 'status'], baseEnv);
    assert.equal(deniedDesktop.code, 77);
    assert.match(deniedDesktop.stderr, /not enabled/);

    // 3. Pending plan propagates exit 75
    await writeFile(
      join(stateDir, 'plan.json'),
      JSON.stringify({ written_at: new Date().toISOString(), layers: { desktop: { version: 1, allowed: false, reason: 'pending' } } }),
    );
    const pendingCua = await runCmd('/bin/sh', [CUA_WRAPPER, 'call', 'list_windows', '{}'], baseEnv);
    assert.equal(pendingCua.code, 75);
    assert.match(pendingCua.stderr, /still being prepared/);

    // 4. Allowed plan installs/starts desktop, creates cuaSock, and execs real binary with --socket
    await writeFile(
      join(stateDir, 'plan.json'),
      JSON.stringify({ written_at: new Date().toISOString(), layers: { desktop: { version: 1, allowed: true, reason: null } } }),
    );
    const okCua = await runCmd('/bin/sh', [CUA_WRAPPER, 'call', 'list_windows', '{}'], baseEnv);
    assert.equal(okCua.code, 0);
    assert.equal(okCua.stdout.trim(), `ARGS:call --socket ${cuaSock} list_windows {}`);
    assert.equal(ensureCalls, 1);
  } finally {
    if (fakeCuaServer) {
      await new Promise((resolve) => fakeCuaServer.close(() => resolve()));
    }
    await helper.close();
    await rm(base, { recursive: true, force: true });
  }
});
