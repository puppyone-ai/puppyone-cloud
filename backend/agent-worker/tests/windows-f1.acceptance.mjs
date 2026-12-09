/**
 * Windows F1 Guest Runtime End-to-End Acceptance Script.
 *
 * Runs on GitHub-hosted Windows runners (`windows-2022`, `windows-2025`) or any
 * elevated Windows x64 host. Strictly generates every backend-launched argv via
 * Python's `guest_platform("windows").agent_command(...)` (no duplicated argv).
 *
 * Writes a JSON receipt to `PUPPYONE_F1_RECEIPT_PATH` (default: `windows-f1-receipt.json`).
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') {
  console.error('windows-f1.acceptance.mjs must run on Windows (win32)');
  process.exit(1);
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const AGENT_WORKER_SRC = path.resolve(SCRIPT_DIR, '..');
const BACKEND_DIR = path.resolve(AGENT_WORKER_SRC, '..');
const AGENT_ROOT = 'C:\\ProgramData\\PuppyOne\\agent';
const BIN_DIR = 'C:\\ProgramData\\PuppyOne\\bin';
const CONTROL_ROOT = 'C:\\ProgramData\\PuppyOne\\run\\workbench';
const CONTROL_STATE = path.win32.join(CONTROL_ROOT, 'control');
const REPO_ROOT = 'C:\\workspace\\repo';
const HELPER_EXE = path.win32.join(BIN_DIR, 'PuppyOneTaskHelper.exe');
const SERVICE_NAME = 'PuppyOneTaskHelper';
const USE_BOOTSTRAPPED = process.env.PUPPYONE_USE_BOOTSTRAPPED_RUNTIME === '1';
const KEEP_SERVICE_ON_EXIT = process.env.PUPPYONE_KEEP_SERVICE_ON_EXIT === '1';
const RECEIPT_PATH = process.env.PUPPYONE_F1_RECEIPT_PATH || path.join(process.cwd(), 'windows-f1-receipt.json');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function localAccountExists(username) {
  try {
    execFileSync('net.exe', ['user', username], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

function resolveWindowsCommands(params) {
  const py = process.env.PUPPYONE_PYTHON || 'python';
  const sandboxDir = path.join(BACKEND_DIR, 'src', 'platform', 'sandbox');
  const script = `
import json, sys
sys.path.insert(0, ${JSON.stringify(sandboxDir)})
from platforms import guest_platform
p = guest_platform("windows")
d = json.loads(sys.argv[1])
print(json.dumps({
  "agent_root": p.agent_root,
  "repo_root": p.repo_root,
  "node": p.node,
  "lifecycle": p.agent_command("workbench-lifecycle", d["workbench"], d["generation"]),
  "file_client": p.agent_command("workbench-file-client"),
  "controller_git": p.agent_command("workbench-controller", d["uid_git"], d["workbench"], d["generation"], d["exec_git"]),
  "controller_a": p.agent_command("workbench-controller", d["uid_a"], d["workbench"], d["generation"], d["exec_a"]),
  "controller_b": p.agent_command("workbench-controller", d["uid_b"], d["workbench"], d["generation"], d["exec_b"]),
  "shell": p.agent_command("workbench-shell", d["uid_shell"], d["workbench"], d["generation"], d["exec_shell"]),
  "legacy_controller": p.agent_command("controller"),
  "exec_relay": p.stream_command("agent_exec"),
}))
`;
  const out = execFileSync(py, ['-c', script, JSON.stringify(params)], {
    cwd: BACKEND_DIR,
    encoding: 'utf8',
    windowsHide: true,
  });
  return JSON.parse(out.trim());
}

function createNdjsonProcess(argv, { env = process.env, onFrame = null } = {}) {
  const [command, ...args] = argv;
  const child = spawn(command, args, {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stderr = '';
  const waiting = new Map();
  const events = [];
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString('utf8');
  });
  const rl = createInterface({ input: child.stdout, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let frame;
    try {
      frame = JSON.parse(line);
    } catch {
      return;
    }
    if (frame.type === 'control_result') {
      const w = waiting.get(frame.id);
      waiting.delete(frame.id);
      if (frame.error) w?.reject(new Error(frame.error));
      else w?.resolve(frame.result);
    } else {
      events.push(frame);
      if (onFrame) onFrame(frame, child);
    }
  });
  child.on('exit', (code) => {
    for (const w of waiting.values()) {
      w.reject(new Error(`Process ${argv.join(' ')} exited (${code}): ${stderr.trim()}`));
    }
    waiting.clear();
  });

  const control = (action, value, timeoutMs = 30000) =>
    new Promise((resolve, reject) => {
      const id = randomUUID();
      const timer = setTimeout(() => {
        waiting.delete(id);
        reject(new Error(`Timed out waiting for control action=${action} (${stderr.trim()})`));
      }, timeoutMs);
      waiting.set(id, {
        resolve: (v) => { clearTimeout(timer); resolve(v); },
        reject: (e) => { clearTimeout(timer); reject(e); },
      });
      child.stdin.write(JSON.stringify({ type: 'control', id, action, value }) + '\n');
    });

  const close = async () => {
    try { child.stdin.end(); } catch {}
    if (child.exitCode === null) {
      await Promise.race([
        new Promise((r) => child.once('exit', r)),
        sleep(5000).then(() => { try { child.kill(); } catch {} }),
      ]);
    }
  };

  return { child, control, events, close, getStderr: () => stderr };
}

async function waitForPipe(pipePath, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const s = net.connect(pipePath);
      const done = (v) => { try { s.destroy(); } catch {} resolve(v); };
      s.setTimeout(500, () => done(false));
      s.once('connect', () => done(true));
      s.once('error', () => done(false));
    });
    if (ok) return true;
    await sleep(150);
  }
  return false;
}

function stopAndDeleteService() {
  try { execFileSync('sc.exe', ['stop', SERVICE_NAME], { stdio: 'ignore', windowsHide: true }); } catch {}
  try { execFileSync('sc.exe', ['delete', SERVICE_NAME], { stdio: 'ignore', windowsHide: true }); } catch {}
}

async function runAcceptance() {
  const startedAt = new Date().toISOString();
  const workbench = randomUUID();
  const generation = randomUUID();
  const uidGit = 20001;
  const uidA = 20011;
  const uidB = 20012;
  const uidShell = 20003;
  const commands = resolveWindowsCommands({
    workbench,
    generation,
    uid_git: uidGit,
    uid_a: uidA,
    uid_b: uidB,
    uid_shell: uidShell,
    exec_git: randomUUID(),
    exec_a: randomUUID(),
    exec_b: randomUUID(),
    exec_shell: randomUUID(),
  });

  const receipt = {
    phase: 'F1',
    bootstrapped_runtime: USE_BOOTSTRAPPED,
    started_at: startedAt,
    finished_at: null,
    os_platform: process.platform,
    os_release: os.release(),
    os_version: os.version(),
    arch: process.arch,
    node_version: process.version,
    node_executable: process.execPath,
    git_executable: null,
    commands_from_guest_platform: commands,
    helper_service: null,
    checks: {},
    passed: false,
  };

  let filesServer = null;
  let filesServerStderr = '';
  let execdDaemon = null;
  let fixture = null;
  let winPlatform = null;

  try {
    // 0. Stage runtime into C:\ProgramData\PuppyOne\agent (exact D3 layout) & install Windows Helper Service,
    //    or reuse an already-bootstrapped machine (M3 clean-bootstrap acceptance).
    if (USE_BOOTSTRAPPED) {
      await rm(REPO_ROOT, { recursive: true, force: true }).catch(() => {});
      await rm(CONTROL_ROOT, { recursive: true, force: true }).catch(() => {});
      await mkdir(REPO_ROOT, { recursive: true });
      await stat(path.win32.join(AGENT_ROOT, 'runtime-manifest.json'));
      await stat(path.win32.join(AGENT_ROOT, '.windows-artifact'));
      await stat(HELPER_EXE);
    } else {
      stopAndDeleteService();
      await sleep(300);
      await rm(AGENT_ROOT, { recursive: true, force: true }).catch(() => {});
      await rm(REPO_ROOT, { recursive: true, force: true }).catch(() => {});
      await rm(CONTROL_ROOT, { recursive: true, force: true }).catch(() => {});
      await mkdir(AGENT_ROOT, { recursive: true });
      await mkdir(BIN_DIR, { recursive: true });

      await cp(AGENT_WORKER_SRC, AGENT_ROOT, {
        recursive: true,
        filter: (src) => !src.includes('node_modules') && !src.includes(`${path.sep}target`),
      });

      // Generate runtime-manifest.json inside C:\ProgramData\PuppyOne\agent.
      execFileSync(process.execPath, [path.win32.join(AGENT_ROOT, 'write-runtime-manifest.mjs')], {
        cwd: AGENT_ROOT,
        stdio: 'pipe',
        windowsHide: true,
      });
    }

    // Dynamically import staged platform/windows.mjs and git fixture from C:\ProgramData\PuppyOne\agent.
    const stagedUrl = (rel) => `file:///${path.win32.join(AGENT_ROOT, rel).replaceAll('\\', '/')}`;
    winPlatform = await import(stagedUrl('platform\\windows.mjs'));
    receipt.git_executable = winPlatform.resolveRealGit();
    const { gitHttpFixture } = await import(stagedUrl('workbench-git-http-fixture.mjs'));
    const { createExecDaemon } = await import(stagedUrl('execd\\daemon.mjs'));

    if (!USE_BOOTSTRAPPED) {
      // Compile and install real LocalSystem Windows Service (PuppyOneTaskHelper).
      winPlatform.compileTaskHelperBinary(HELPER_EXE);
      execFileSync(
        'sc.exe',
        ['create', SERVICE_NAME, 'binPath=', `"${HELPER_EXE}"`, 'start=', 'demand', 'obj=', 'LocalSystem'],
        { stdio: 'pipe', windowsHide: true },
      );
      execFileSync('sc.exe', ['start', SERVICE_NAME], { stdio: 'pipe', windowsHide: true });
    }
    assert.equal(await waitForPipe(winPlatform.taskHelperPipe, 15000), true, 'Helper service pipe did not come up');
    const ping = await winPlatform.helperRequest({ op: 'ping' });
    assert.equal(ping.ok, true);
    assert.equal(ping.isSystem, true, `Expected helper service to run as LocalSystem, got ${ping.user}`);
    receipt.helper_service = {
      service_name: SERVICE_NAME,
      binary: HELPER_EXE,
      pipe: winPlatform.taskHelperPipe,
      user: ping.user,
      is_system: ping.isSystem,
      pid: ping.pid,
      boot_id: ping.bootId,
    };

    // 1. workbench-lifecycle: initialize C:\workspace\repo from a real local bare Git repository.
    fixture = await gitHttpFixture('sha1');
    const lifecycle = createNdjsonProcess(commands.lifecycle, {
      onFrame: (frame, proc) => {
        if (frame.type === 'git_http') {
          fixture.exchange(frame).then(
            (res) => proc.stdin.write(JSON.stringify({ type: 'reply', id: frame.id, ...res }) + '\n'),
            (err) => proc.stdin.write(JSON.stringify({ type: 'reply', id: frame.id, error: err.message }) + '\n'),
          );
        }
      },
    });
    const lcCaps = await lifecycle.control('capabilities');
    assert.equal(lcCaps.workbench_lifecycle, 1);
    assert.equal(lcCaps.runtime.runtime_protocol, 1);
    const initRes = await lifecycle.control('initialize', {
      project_id: 'fixture',
      object_format: 'sha1',
      target_ref: 'refs/heads/main',
      base_oid: fixture.base,
    });
    assert.equal(initRes.tip, fixture.base);
    assert.equal(initRes.target_ref, 'refs/heads/main');
    await lifecycle.close();
    receipt.checks.workbench_lifecycle = {
      passed: true,
      argv: commands.lifecycle,
      capabilities: { workbench_lifecycle: lcCaps.workbench_lifecycle, runtime_protocol: lcCaps.runtime.runtime_protocol },
      initialized_tip: initRes.tip,
    };

    // 2. workbench-file-client: handshake per runtime-contract + create/read/edit/mkdir/move/list/remove.
    filesServer = spawn(process.execPath, [path.win32.join(AGENT_ROOT, 'workbench-files.mjs'), '--serve'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    filesServer.stderr.on('data', (c) => { filesServerStderr += c.toString('utf8'); });
    assert.equal(await waitForPipe(winPlatform.filesIpcEndpoint, 15000), true, 'Files named pipe did not come up');

    const fileClient = createNdjsonProcess(commands.file_client);
    const hello = await fileClient.control('hello', {
      protocol: 1,
      workbench,
      generation,
      compute_epoch: 1,
    });
    assert.equal(hello.protocol, 1);
    assert.equal(hello.runtime.file_protocol, 1);
    assert.ok(hello.boot_id);
    assert.ok(hello.service_id);

    const created = await fileClient.control('files', {
      action: 'write',
      path: 'hello.txt',
      content_base64: Buffer.from('alpha\nbeta\n', 'utf8').toString('base64'),
      expected_revision: null,
    });
    assert.ok(created.result.revision);

    const read1 = await fileClient.control('files', { action: 'read', path: 'hello.txt' });
    assert.equal(Buffer.from(read1.result.content_base64, 'base64').toString('utf8'), 'alpha\nbeta\n');

    const edited = await fileClient.control('files', {
      action: 'write',
      path: 'hello.txt',
      content_base64: Buffer.from('alpha\ngamma\n', 'utf8').toString('base64'),
      expected_revision: created.result.revision,
    });
    assert.ok(edited.result.revision && edited.result.revision !== created.result.revision);

    const mk = await fileClient.control('files', { action: 'mkdir', path: 'sub' });
    assert.deepEqual(mk.result, {});
    const mv = await fileClient.control('files', { action: 'move', path: 'hello.txt', destination: 'sub/hello.txt' });
    assert.deepEqual(mv.result, {});

    const listedRoot = await fileClient.control('files', { action: 'list', path: '' });
    assert.ok(listedRoot.result.entries.some((e) => e.name === 'sub' && e.kind === 'directory'));
    const listedSub = await fileClient.control('files', { action: 'list', path: 'sub' });
    assert.deepEqual(listedSub.result.entries.map((e) => e.name), ['hello.txt']);

    const removed = await fileClient.control('files', { action: 'remove', path: 'sub' });
    assert.deepEqual(removed.result, {});
    const afterRemove = await fileClient.control('files', { action: 'read', path: 'sub/hello.txt' });
    assert.equal(afterRemove.error, 'file_not_found');

    await fileClient.close();
    receipt.checks.workbench_file_client = {
      passed: true,
      argv: commands.file_client,
      pipe: winPlatform.filesIpcEndpoint,
      protocol: hello.protocol,
      file_protocol: hello.runtime.file_protocol,
      boot_id: hello.boot_id,
      operations: ['hello', 'write_create', 'read', 'write_edit', 'mkdir', 'move', 'list', 'remove'],
    };

    // 3. workbench-controller: commit & push to local bare Git repo (verifying LF / core.autocrlf=false).
    const gitCtrl = createNdjsonProcess(commands.controller_git, {
      onFrame: (frame, proc) => {
        if (frame.type === 'git_http') {
          fixture.exchange(frame).then(
            (res) => proc.stdin.write(JSON.stringify({ type: 'reply', id: frame.id, ...res }) + '\n'),
            (err) => proc.stdin.write(JSON.stringify({ type: 'reply', id: frame.id, error: err.message }) + '\n'),
          );
        }
      },
    });
    const gcCaps = await gitCtrl.control('capabilities');
    assert.equal(gcCaps.shared_workbench, 3);
    const prep = await gitCtrl.control('prepare', {
      project_id: 'fixture',
      object_format: 'sha1',
      target_ref: 'refs/heads/main',
      base_oid: fixture.base,
      readonly: false,
    });
    assert.equal(prep.tip, fixture.base);

    await writeFile(path.win32.join(REPO_ROOT, 'from-win.txt'), 'line1\nline2\n', 'utf8');
    const finalized = await gitCtrl.control('finalize', { message: 'Windows F1 commit' });
    assert.equal(finalized.changed, true);
    assert.equal(finalized.automatic_commit, true);
    assert.notEqual(finalized.tip, fixture.base);

    const pushed = await gitCtrl.control('push', { candidate: finalized.tip });
    assert.ok(!pushed.rejected, 'Expected push to local bare repo to succeed');
    const bareTip = await fixture.command('rev-parse', 'refs/heads/main');
    assert.equal(bareTip, finalized.tip);
    const bareContent = await fixture.command('show', `${bareTip}:from-win.txt`);
    assert.equal(bareContent, 'line1\nline2');
    assert.equal(bareContent.includes('\r'), false, 'Expected LF line endings (core.autocrlf=false)');

    await gitCtrl.control('stop');
    await gitCtrl.close();
    assert.equal(localAccountExists(`po_t_${uidGit}`), false, 'Git controller task account should be cleaned up');
    receipt.checks.workbench_controller_git = {
      passed: true,
      argv: commands.controller_git,
      base_oid: fixture.base,
      pushed_tip: bareTip,
      lf_preserved: true,
      account_cleaned: true,
    };

    // 4. workbench-shell: execute PowerShell command as isolated low-privilege task account & capture output.
    const shellProc = createNdjsonProcess(commands.shell);
    const shellCaps = await shellProc.control('capabilities');
    assert.equal(shellCaps.workspace_shell, 1);
    await shellProc.control('start', {
      command: 'Write-Output ("WIN_SHELL_OK:" + (whoami.exe).Trim() + ":" + $env:USERNAME)',
      term: '',
      size: [80, 24],
    });
    const shellDeadline = Date.now() + 30000;
    while (Date.now() < shellDeadline && !shellProc.events.some((e) => e.type === 'shell_closed')) {
      await sleep(100);
    }
    const shellStdout = shellProc.events
      .filter((e) => e.type === 'shell_data' && e.stream === 'stdout')
      .map((e) => Buffer.from(e.data, 'base64').toString('utf8'))
      .join('');
    const shellExit = shellProc.events.find((e) => e.type === 'shell_exit');
    assert.ok(shellExit && shellExit.status === 0, `Shell exit unexpected: ${JSON.stringify(shellExit)}; events=${JSON.stringify(shellProc.events)}; stderr=${shellProc.getStderr()}`);
    assert.ok(
      shellStdout.toLowerCase().includes(`\\po_t_${uidShell}:po_t_${uidShell}`),
      `Expected shell output to run as po_t_${uidShell}, got: ${shellStdout}`,
    );
    await shellProc.control('stop');
    await shellProc.close();
    assert.equal(localAccountExists(`po_t_${uidShell}`), false, 'Shell temporary account should be deleted');
    receipt.checks.workbench_shell = {
      passed: true,
      argv: commands.shell,
      exit_status: shellExit.status,
      output_excerpt: shellStdout.trim(),
      account_cleaned: true,
    };

    // 5. Two-task identity isolation (D4) + detached process tree reclamation + account cleanup.
    const machineSecretPath = path.win32.join(CONTROL_STATE, 'machine-secret.txt');
    await writeFile(machineSecretPath, 'MACHINE_SECRET_DO_NOT_READ', 'utf8');

    const ctrlA = createNdjsonProcess(commands.controller_a);
    const ctrlB = createNdjsonProcess(commands.controller_b);
    assert.equal((await ctrlA.control('capabilities')).shared_workbench, 3);
    assert.equal((await ctrlB.control('capabilities')).shared_workbench, 3);

    const homeA = path.win32.join(CONTROL_ROOT, 'homes', String(uidA));
    const homeB = path.win32.join(CONTROL_ROOT, 'homes', String(uidB));
    const secretA = path.win32.join(homeA, 'a-own.txt');
    const secretB = path.win32.join(homeB, 'b-secret.txt');
    await writeFile(secretA, 'TASK_A_OWN_DATA', 'utf8');
    await writeFile(secretB, 'TASK_B_PRIVATE_SECRET', 'utf8');

    assert.equal(localAccountExists(`po_t_${uidA}`), true);
    assert.equal(localAccountExists(`po_t_${uidB}`), true);

    // Run isolation probe inside Task A's low-privilege local Windows account & Job Object!
    const probeScript = `
const fs = require('fs');
const net = require('net');
const { execFileSync, spawn } = require('child_process');
const out = {};
out.whoami = execFileSync('whoami.exe', [], { encoding: 'utf8' }).trim();
out.username = process.env.USERNAME || '';
try { out.own_home = fs.readFileSync(process.argv[1], 'utf8'); } catch (e) { out.own_home_err = e.code; }
try { out.other_home = fs.readFileSync(process.argv[2], 'utf8'); } catch (e) { out.other_home_err = e.code; }
try { out.machine_secret = fs.readFileSync(process.argv[3], 'utf8'); } catch (e) { out.machine_secret_err = e.code; }
try { fs.writeFileSync(process.argv[4], 'ref: refs/heads/evil\\n'); out.head_write = 'UNEXPECTED_OK'; } catch (e) { out.head_write_err = e.code; }
const sleeper = spawn('powershell.exe', ['-NoLogo', '-NoProfile', '-Command', 'Start-Sleep -Seconds 300'], { detached: true, stdio: 'ignore', windowsHide: true });
sleeper.unref();
out.grandchild_pid = sleeper.pid;
const sock = net.connect(process.argv[5]);
sock.once('connect', () => { out.helper_pipe = 'UNEXPECTED_CONNECTED'; sock.destroy(); console.log(JSON.stringify(out)); process.exit(0); });
sock.once('error', (e) => { out.helper_pipe_err = e.code; console.log(JSON.stringify(out)); process.exit(0); });
`;
    const probeChild = winPlatform.spawnViaHelper({
      taskKey: `task-${uidA}`,
      username: `po_t_${uidA}`,
      executable: process.execPath,
      args: [
        '-e',
        probeScript,
        secretA,
        secretB,
        machineSecretPath,
        path.win32.join(REPO_ROOT, '.git', 'HEAD'),
        winPlatform.taskHelperPipe,
      ],
      cwd: REPO_ROOT,
      env: winPlatform.buildWorkerEnv({ home: homeA }),
    });
    const probeOut = await new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      probeChild.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
      probeChild.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
      probeChild.once('error', reject);
      probeChild.once('close', (code) => {
        if (code !== 0) reject(new Error(`Probe exited ${code}: ${stderr}`));
        else resolve(JSON.parse(stdout.trim()));
      });
    });

    assert.equal(probeOut.own_home, 'TASK_A_OWN_DATA');
    assert.ok(probeOut.whoami.toLowerCase().endsWith(`\\po_t_${uidA}`), `Expected Task A kernel token po_t_${uidA}, got ${probeOut.whoami}`);
    assert.equal(probeOut.other_home, undefined, 'Task A must NEVER read Task B home');
    assert.ok(['EPERM', 'EACCES'].includes(probeOut.other_home_err), `Expected EPERM/EACCES on Task B home, got ${probeOut.other_home_err}`);
    assert.equal(probeOut.machine_secret, undefined, 'Task A must NEVER read machine secrets');
    assert.ok(['EPERM', 'EACCES'].includes(probeOut.machine_secret_err), `Expected EPERM/EACCES on machine secret, got ${probeOut.machine_secret_err}`);
    assert.equal(probeOut.head_write, undefined, 'Task A must NEVER modify .git/HEAD');
    assert.ok(['EPERM', 'EACCES'].includes(probeOut.head_write_err), `Expected EPERM/EACCES on .git/HEAD, got ${probeOut.head_write_err}`);
    assert.equal(probeOut.helper_pipe, undefined, 'Task A must NEVER connect to Admin helper pipe');
    assert.ok(['EPERM', 'EACCES'].includes(probeOut.helper_pipe_err), `Expected EPERM/EACCES on helper pipe, got ${probeOut.helper_pipe_err}`);
    assert.ok(Number.isInteger(probeOut.grandchild_pid) && probeOut.grandchild_pid > 0);
    assert.equal(isPidAlive(probeOut.grandchild_pid), true, 'Detached grandchild should be alive before stop');

    // Stop both tasks and verify process tree + home dirs + local accounts are completely reclaimed!
    await ctrlA.control('stop');
    await ctrlA.close();
    await ctrlB.control('stop');
    await ctrlB.close();
    await sleep(300);

    assert.equal(isPidAlive(probeOut.grandchild_pid), false, 'Detached grandchild MUST be terminated by Job Object');
    assert.equal(localAccountExists(`po_t_${uidA}`), false, `Temporary account po_t_${uidA} MUST be deleted`);
    assert.equal(localAccountExists(`po_t_${uidB}`), false, `Temporary account po_t_${uidB} MUST be deleted`);
    await assert.rejects(stat(homeA), { code: 'ENOENT' });
    await assert.rejects(stat(homeB), { code: 'ENOENT' });

    receipt.checks.task_isolation_and_reclamation = {
      passed: true,
      task_a_account: `po_t_${uidA}`,
      task_a_whoami: probeOut.whoami,
      task_b_account: `po_t_${uidB}`,
      own_home_read: true,
      cross_home_denied_code: probeOut.other_home_err,
      machine_secret_denied_code: probeOut.machine_secret_err,
      head_lock_denied_code: probeOut.head_write_err,
      helper_pipe_denied_code: probeOut.helper_pipe_err,
      detached_grandchild_pid: probeOut.grandchild_pid,
      detached_grandchild_killed: true,
      accounts_deleted: [`po_t_${uidA}`, `po_t_${uidB}`],
      homes_removed: true,
    };

    // 6. Legacy controller & exec-relay smoke verification via guest_platform("windows") argv.
    const legacyCtrl = createNdjsonProcess(commands.legacy_controller);
    const legacyCaps = await legacyCtrl.control('capabilities');
    assert.equal(legacyCaps.workspace_lifecycle, 1);
    await legacyCtrl.close();

    execdDaemon = createExecDaemon({
      socketPath: winPlatform.execIpcEndpoint,
      homeDir: path.win32.join(CONTROL_ROOT, 'homes', 'execd-test'),
      repoRoot: REPO_ROOT,
    });
    await execdDaemon.start();
    const relayProc = spawn(commands.exec_relay[0], commands.exec_relay.slice(1), {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const pong = await new Promise((resolve, reject) => {
      const rl = createInterface({ input: relayProc.stdout, crlfDelay: Infinity });
      const timer = setTimeout(() => reject(new Error('exec-relay ping timed out')), 10000);
      rl.once('line', (line) => {
        clearTimeout(timer);
        resolve(JSON.parse(line));
      });
      relayProc.once('error', reject);
      relayProc.stdin.write(JSON.stringify({ type: 'ping', req_id: 'win-f1-ping' }) + '\n');
    });
    assert.equal(pong.type, 'pong');
    assert.equal(pong.req_id, 'win-f1-ping');
    relayProc.kill();
    await execdDaemon.close();
    execdDaemon = null;

    receipt.checks.controller_and_exec_relay = {
      passed: true,
      controller_argv: commands.legacy_controller,
      exec_relay_argv: commands.exec_relay,
      exec_relay_pong: pong,
    };

    receipt.passed = true;
  } catch (err) {
    console.error('=== F1 ACCEPTANCE DIAGNOSTICS ===');
    if (filesServerStderr.trim()) {
      console.error('filesServer stderr:\n' + filesServerStderr.trim());
    }
    try {
      console.error('sc query:', execFileSync('sc.exe', ['query', SERVICE_NAME], { encoding: 'utf8', windowsHide: true }));
    } catch (e) { console.error('sc query err:', e.message); }
    try {
      const logContent = await readFile('C:\\ProgramData\\PuppyOne\\helper.log', 'utf8');
      console.error('helper.log:\n' + logContent);
    } catch (e) { console.error('helper.log err:', e.message); }
    try {
      const ev = execFileSync('powershell.exe', ['-NoProfile', '-Command',
        'Get-WinEvent -LogName Application -MaxEvents 10 | Format-List TimeCreated,ProviderName,Message | Out-String -Width 400'],
        { encoding: 'utf8', windowsHide: true });
      console.error('Application EventLog:\n' + ev);
    } catch (e) { console.error('EventLog err:', e.message); }
    throw err;
  } finally {
    if (filesServer) {
      try { filesServer.kill(); } catch {}
    }
    if (execdDaemon) {
      await execdDaemon.close().catch(() => {});
    }
    if (fixture) {
      await fixture.close().catch(() => {});
    }
    // Delete shared workspace file account & remove service cleanly.
    if (winPlatform) {
      await winPlatform.helperRequest({
        op: 'delete_account',
        taskKey: winPlatform.WORKSPACE_FILE_TASK_KEY,
        username: winPlatform.WORKSPACE_FILE_ACCOUNT,
        homeDir: path.win32.join(CONTROL_ROOT, 'homes', 'workspace'),
      }).catch(() => {});
    }
    if (!KEEP_SERVICE_ON_EXIT) {
      stopAndDeleteService();
      await sleep(300);
    }
    await rm(REPO_ROOT, { recursive: true, force: true }).catch(() => {});
    await rm(CONTROL_ROOT, { recursive: true, force: true }).catch(() => {});

    receipt.finished_at = new Date().toISOString();
    await mkdir(path.dirname(path.resolve(RECEIPT_PATH)), { recursive: true });
    await writeFile(RECEIPT_PATH, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
  }

  console.log(JSON.stringify(receipt, null, 2));
}

await runAcceptance();
