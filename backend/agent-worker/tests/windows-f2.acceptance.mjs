/**
 * Windows F2 Provisioning Layers, Computer Use (cua-driver), and Screen Stream
 * (`puppyone-stream`) End-to-End Acceptance Script.
 *
 * Runs on GitHub-hosted Windows runners (`windows-2022`, `windows-2025`) or any
 * elevated Windows x64 host.
 *
 * Strictly honest: NEVER fakes screenshots or cursor movement. Always writes
 * full diagnostics and any captured PNGs to `PUPPYONE_F2_ARTIFACT_DIR` before
 * exiting so CI uploads complete evidence.
 */
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { copyFile, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (process.platform !== 'win32') {
  console.error('windows-f2.acceptance.mjs must run on Windows (win32)');
  process.exit(1);
}

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const AGENT_WORKER_SRC = path.resolve(SCRIPT_DIR, '..');
const DATA_ROOT = 'C:\\ProgramData\\PuppyOne';
const AGENT_ROOT = path.win32.join(DATA_ROOT, 'agent');
const BIN_DIR = path.win32.join(DATA_ROOT, 'bin');
const LAYERS_STATE_DIR = path.win32.join(DATA_ROOT, 'layers');
const LAYERS_LOG_DIR = path.win32.join(DATA_ROOT, 'logs', 'layers');
const CONTROL_ROOT = path.win32.join(DATA_ROOT, 'run', 'workbench');
const CONTROL_STATE = path.win32.join(CONTROL_ROOT, 'control');
const HOMES_DIR = path.win32.join(DATA_ROOT, 'homes');
const HELPER_EXE = path.win32.join(BIN_DIR, 'PuppyOneTaskHelper.exe');
const SERVICE_NAME = 'PuppyOneTaskHelper';
const USE_BOOTSTRAPPED = process.env.PUPPYONE_USE_BOOTSTRAPPED_RUNTIME === '1';
const EXPECTED_CUA_VERSION = '0.73.1';
const EXPECTED_CUA_ARCHIVE_SHA256 =
  '7a8ce0f05b86f4af8d5e13daa266acd7da3f7a926c88541187fe8937e1428ad9';

const OS_LABEL = process.env.PUPPYONE_OS_LABEL || `win-${os.release()}`;
const ARTIFACT_DIR = path.resolve(
  process.env.PUPPYONE_F2_ARTIFACT_DIR || path.join(process.cwd(), 'windows-f2-artifacts'),
);
const RECEIPT_PATH = path.join(ARTIFACT_DIR, `windows-f2-receipt-${OS_LABEL}.json`);
const CUA_SHOT_ARTIFACT = path.join(ARTIFACT_DIR, `cua-task-screenshot-${OS_LABEL}.png`);
const STREAM_SHOT_ARTIFACT = path.join(ARTIFACT_DIR, `stream-webrtc-frame-${OS_LABEL}.png`);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function runCmd(bin, args, { env = process.env, cwd = AGENT_ROOT, input = undefined, timeout = 180_000 } = {}) {
  try {
    const stdout = execFileSync(bin, args, {
      cwd,
      env,
      input,
      encoding: 'utf8',
      timeout,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    return { code: 0, stdout: stdout || '', stderr: '' };
  } catch (err) {
    return {
      code: typeof err.status === 'number' ? err.status : 1,
      stdout: typeof err.stdout === 'string' ? err.stdout : err.stdout?.toString('utf8') || '',
      stderr: typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString('utf8') || err.message,
    };
  }
}

function findPowerShell() {
  for (const exe of ['pwsh.exe', 'powershell.exe']) {
    const res = runCmd(exe, ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], {
      cwd: process.cwd(),
      timeout: 15_000,
    });
    if (res.code === 0) return exe;
  }
  return 'powershell.exe';
}

function stopAndDeleteService() {
  try {
    execFileSync('sc.exe', ['stop', SERVICE_NAME], { stdio: 'ignore', windowsHide: true });
  } catch {}
  try {
    execFileSync('sc.exe', ['delete', SERVICE_NAME], { stdio: 'ignore', windowsHide: true });
  } catch {}
}

async function waitForPipe(pipePath, timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const ok = await new Promise((resolve) => {
      const sock = net.connect(pipePath);
      sock.once('connect', () => {
        sock.destroy();
        resolve(true);
      });
      sock.once('error', () => {
        sock.destroy();
        resolve(false);
      });
    });
    if (ok) return true;
    await sleep(150);
  }
  return false;
}

function localAccountExists(username) {
  try {
    execFileSync('net.exe', ['user', username], { stdio: 'ignore', windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function inspectPng(filePath, psExe) {
  const buf = await readFile(filePath);
  const magic = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
  const validPngHeader =
    buf.length >= 24 && magic.every((b, idx) => buf[idx] === b) && buf.toString('ascii', 12, 16) === 'IHDR';
  const width = validPngHeader ? buf.readUInt32BE(16) : 0;
  const height = validPngHeader ? buf.readUInt32BE(20) : 0;

  let pixelStats = null;
  if (validPngHeader && width >= 16 && height >= 16) {
    const psScript = `
Add-Type -AssemblyName System.Drawing
$bmp = [System.Drawing.Bitmap]::FromFile($env:PO_PNG_PATH)
try {
  $w = $bmp.Width; $h = $bmp.Height
  $stepX = [Math]::Max(1, [int][Math]::Floor($w / 64))
  $stepY = [Math]::Max(1, [int][Math]::Floor($h / 64))
  $sampled = 0; $nonBlack = 0; $lumaSum = 0.0
  $colors = New-Object 'System.Collections.Generic.HashSet[int]'
  for ($y = 0; $y -lt $h; $y += $stepY) {
    for ($x = 0; $x -lt $w; $x += $stepX) {
      $c = $bmp.GetPixel($x, $y)
      $sampled++
      if ($c.R -gt 4 -or $c.G -gt 4 -or $c.B -gt 4) { $nonBlack++ }
      $lumaSum += (0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B)
      [void]$colors.Add(([int]$c.R -shl 16) -bor ([int]$c.G -shl 8) -bor [int]$c.B)
    }
  }
  @{
    bitmap_width = $w
    bitmap_height = $h
    sampled_pixels = $sampled
    non_black_sampled = $nonBlack
    unique_sampled_colors = $colors.Count
    mean_luma = if ($sampled -gt 0) { [Math]::Round($lumaSum / $sampled, 2) } else { 0 }
  } | ConvertTo-Json -Compress
} finally {
  $bmp.Dispose()
}
`;
    const res = runCmd(psExe, ['-NoProfile', '-NonInteractive', '-Command', psScript], {
      cwd: process.cwd(),
      env: { ...process.env, PO_PNG_PATH: filePath },
      timeout: 30_000,
    });
    if (res.code === 0 && res.stdout.trim()) {
      try {
        pixelStats = JSON.parse(res.stdout.trim());
      } catch {
        pixelStats = { parse_error: res.stdout.trim() };
      }
    } else {
      pixelStats = { error: res.stderr.trim() || res.stdout.trim() };
    }
  }

  return {
    path: filePath,
    bytes: buf.length,
    valid_png_header: validPngHeader,
    width,
    height,
    pixel_stats: pixelStats,
  };
}

function runTaskHelperProcess(winPlatform, { taskKey, username, executable, args, cwd, env, desktopSession = false, timeoutMs = 45_000 }) {
  return new Promise((resolve, reject) => {
    const child = winPlatform.spawnViaHelper({
      taskKey,
      username,
      executable,
      args,
      cwd,
      env,
      desktopSession,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
      reject(new Error(`Task command timed out after ${timeoutMs}ms: ${executable} ${args.join(' ')}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.stdin.end();
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function main() {
  await mkdir(ARTIFACT_DIR, { recursive: true });
  const psExe = findPowerShell();
  const streamBinSrc = USE_BOOTSTRAPPED
    ? process.env.PUPPYONE_STREAM_BIN_SRC
      ? path.resolve(process.env.PUPPYONE_STREAM_BIN_SRC)
      : ''
    : path.resolve(
        process.env.PUPPYONE_STREAM_BIN_SRC ||
          path.join(AGENT_WORKER_SRC, 'screen', 'stream', 'target', 'release', 'puppyone-stream.exe'),
      );

  const receipt = {
    phase: 'F2',
    bootstrapped_runtime: USE_BOOTSTRAPPED,
    os_label: OS_LABEL,
    started_at: new Date().toISOString(),
    finished_at: null,
    os_platform: process.platform,
    os_release: os.release(),
    os_version: os.version(),
    arch: process.arch,
    node_version: process.version,
    node_executable: process.execPath,
    git_executable: null,
    powershell: psExe,
    stream_bin_src: streamBinSrc || path.win32.join(BIN_DIR, 'puppyone-stream.exe'),
    session_info: null,
    checks: {},
    passed: false,
  };

  // Capture runner interactive session diagnostics honestly
  const sessRes = runCmd(
    psExe,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '$p = [System.Diagnostics.Process]::GetCurrentProcess(); @{ user = [Environment]::UserName; interactive = [Environment]::UserInteractive; session_id = $p.SessionId; pid = $p.Id } | ConvertTo-Json -Compress',
    ],
    { cwd: process.cwd(), timeout: 15_000 },
  );
  if (sessRes.code === 0 && sessRes.stdout.trim()) {
    try {
      receipt.session_info = JSON.parse(sessRes.stdout.trim());
    } catch {
      receipt.session_info = { raw: sessRes.stdout.trim() };
    }
  }

  let winPlatform = null;
  let taskCreated = false;
  const taskUid = 20055;
  const taskKey = 'win-f2-cua-task';
  const taskUser = `po_t_${taskUid}`;
  const taskHome = path.win32.join(HOMES_DIR, taskUser);

  try {
    // 0. Stage clean agent-worker into C:\ProgramData\PuppyOne\agent (D3 layout) and start PuppyOneTaskHelper service,
    //    or reuse an already-bootstrapped machine (M3 clean-bootstrap acceptance).
    if (USE_BOOTSTRAPPED) {
      // Preserve bootstrapped agent/, tools/, bin/PuppyOneTaskHelper.exe, bin/puppyone-stream.exe,
      // and layers/agent-runtime.json; clear prior F2 layer state so all 3 Windows layers install fresh.
      await stat(path.win32.join(AGENT_ROOT, '.windows-artifact'));
      await stat(HELPER_EXE);
      await stat(path.win32.join(BIN_DIR, 'puppyone-stream.exe'));
      for (const stale of [
        LAYERS_LOG_DIR,
        path.win32.join(DATA_ROOT, 'run'),
        path.win32.join(BIN_DIR, '.windows-system-base-ready.json'),
        path.win32.join(BIN_DIR, '.cua-driver-version.json'),
        path.win32.join(BIN_DIR, 'cua-driver.exe'),
        path.win32.join(LAYERS_STATE_DIR, 'plan.json'),
        path.win32.join(LAYERS_STATE_DIR, 'windows-system-base.json'),
        path.win32.join(LAYERS_STATE_DIR, 'windows-computer-use.json'),
        path.win32.join(LAYERS_STATE_DIR, 'windows-desktop.json'),
      ]) {
        await rm(stale, { recursive: true, force: true }).catch(() => {});
      }
    } else {
      stopAndDeleteService();
      await sleep(300);
      for (const dir of [AGENT_ROOT, LAYERS_STATE_DIR, LAYERS_LOG_DIR, path.win32.join(DATA_ROOT, 'run'), BIN_DIR]) {
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
      await mkdir(AGENT_ROOT, { recursive: true });
      await mkdir(BIN_DIR, { recursive: true });

      const { cp } = await import('node:fs/promises');
      await cp(AGENT_WORKER_SRC, AGENT_ROOT, {
        recursive: true,
        filter: (src) => !src.includes('node_modules') && !src.includes(`${path.sep}target`),
      });
    }

    const stagedUrl = (rel) => `file:///${path.win32.join(AGENT_ROOT, rel).replaceAll('\\', '/')}`;
    winPlatform = await import(stagedUrl('platform\\windows.mjs'));
    receipt.git_executable = winPlatform.resolveRealGit();
    const { createLayersHelper } = await import(stagedUrl('layers\\helper.mjs'));
    const { ensureCapability, EXIT_NOT_ENABLED, EXIT_PREPARING, EXIT_READY } = await import(
      stagedUrl('layers\\ensure-client.mjs'),
    );
    const { desktopRuntimeEnv } = await import(stagedUrl('screen\\supervisor.mjs'));

    if (!USE_BOOTSTRAPPED) {
      // Compile and start LocalSystem PuppyOneTaskHelper service
      winPlatform.compileTaskHelperBinary(HELPER_EXE);
      execFileSync(
        'sc.exe',
        ['create', SERVICE_NAME, 'binPath=', `"${HELPER_EXE}"`, 'start=', 'demand', 'obj=', 'LocalSystem'],
        { stdio: 'pipe', windowsHide: true },
      );
      execFileSync('sc.exe', ['start', SERVICE_NAME], { stdio: 'pipe', windowsHide: true });
    }
    assert.equal(await waitForPipe(winPlatform.taskHelperPipe, 15_000), true, 'Task helper pipe did not come up');
    const ping = await winPlatform.helperRequest({ op: 'ping' });
    assert.equal(ping.ok, true);
    assert.equal(ping.isSystem, true);

    const runScript = path.win32.join(AGENT_ROOT, 'layers', 'run.mjs');
    const layerEnv = {
      ...process.env,
      PUPPYONE_DATA_ROOT: DATA_ROOT,
      PUPPYONE_AGENT_ROOT: AGENT_ROOT,
      PUPPYONE_BIN_DIR: BIN_DIR,
      PUPPYONE_LAYERS_DIR: path.win32.join(AGENT_ROOT, 'layers'),
      PUPPYONE_LAYERS_STATE_DIR: LAYERS_STATE_DIR,
      PUPPYONE_LAYERS_LOG_DIR: LAYERS_LOG_DIR,
      ...(streamBinSrc ? { PUPPYONE_STREAM_BIN_SRC: streamBinSrc } : {}),
    };
    if (!streamBinSrc) {
      delete layerEnv.PUPPYONE_STREAM_BIN_SRC;
    }

    // 1. Clean 3-layer install: windows-system-base -> windows-computer-use -> windows-desktop
    const basePlan = {
      written_at: new Date().toISOString(),
      layers: {
        'windows-system-base': { version: 1, allowed: true, reason: null },
        'windows-computer-use': { version: 1, allowed: true, reason: null },
        'windows-desktop': { version: 1, allowed: true, reason: null },
      },
    };
    const writePlanRes = runCmd(process.execPath, [runScript, 'plan', '--write', '--status'], {
      env: layerEnv,
      input: JSON.stringify(basePlan),
    });
    assert.equal(writePlanRes.code, 0, `plan --write failed: ${writePlanRes.stderr}`);

    const ensureRes = runCmd(process.execPath, [runScript, 'ensure', '--respect-plan', 'windows-desktop'], {
      env: layerEnv,
      timeout: 300_000,
    });
    assert.equal(
      ensureRes.code,
      0,
      `Clean 3-layer install failed (code=${ensureRes.code}): stdout=${ensureRes.stdout}\nstderr=${ensureRes.stderr}`,
    );
    const ensureEvents = ensureRes.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const doneOrder = ensureEvents.filter((e) => e.event === 'done').map((e) => e.layer);
    assert.deepEqual(doneOrder, ['windows-system-base', 'windows-computer-use', 'windows-desktop']);

    const statusAfterInstall = JSON.parse(runCmd(process.execPath, [runScript, 'status'], { env: layerEnv }).stdout.trim());
    for (const id of ['windows-system-base', 'windows-computer-use', 'windows-desktop']) {
      assert.equal(statusAfterInstall.layers[id]?.state, 'ready', `Layer ${id} not ready`);
      const { version } = JSON.parse(await readFile(path.win32.join(AGENT_ROOT, 'layers', id, 'layer.json'), 'utf8'));
      assert.equal(statusAfterInstall.layers[id]?.installed, version);
      // Independently verify every check.ps1 passes
      const checkScript = path.win32.join(AGENT_ROOT, 'layers', id, 'check.ps1');
      const chk = runCmd(psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', checkScript], {
        env: layerEnv,
        timeout: 30_000,
      });
      assert.equal(chk.code, 0, `${id}/check.ps1 failed: ${chk.stderr} ${chk.stdout}`);
    }

    // Windows PowerShell must hand the driver the JSON an Agent writes, quotes and all: a driver
    // that parsed it goes on to look for its service, one that did not reports the argument.
    const quoted = runCmd(psExe, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command',
      `& '${path.win32.join(BIN_DIR, 'cua-driver.ps1')}' call type_text '{"pid":1,"text":"say \\"hi\\" there"}'`], {
      env: layerEnv,
      timeout: 30_000,
    });
    assert.doesNotMatch(quoted.stdout + quoted.stderr, /did not parse/);

    const cuaMeta = JSON.parse(await readFile(path.win32.join(BIN_DIR, '.cua-driver-version.json'), 'utf8'));
    assert.equal(cuaMeta.version, EXPECTED_CUA_VERSION);
    assert.equal(cuaMeta.archive_sha256, EXPECTED_CUA_ARCHIVE_SHA256);
    const cuaVerRes = runCmd(path.win32.join(BIN_DIR, 'cua-driver.exe'), ['--version'], { env: layerEnv });
    assert.equal(cuaVerRes.code, 0);
    assert.match(cuaVerRes.stdout, /0\.73\.1/);

    receipt.checks.clean_three_layer_install = {
      ok: true,
      install_order: doneOrder,
      check_ps1_all_passed: true,
      cua_version: cuaVerRes.stdout.trim(),
      cua_archive_sha256: cuaMeta.archive_sha256,
      cua_binary_sha256: cuaMeta.binary_sha256,
    };

    // 2. Repeat ensure is idempotent (all 3 skip, zero reinstalls)
    const repeatRes = runCmd(process.execPath, [runScript, 'ensure', '--respect-plan', 'windows-desktop'], {
      env: layerEnv,
    });
    assert.equal(repeatRes.code, 0, `Repeat ensure failed: ${repeatRes.stderr}`);
    const repeatEvents = repeatRes.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    assert.deepEqual(
      repeatEvents.map((e) => [e.layer, e.event]),
      [
        ['windows-system-base', 'skip'],
        ['windows-computer-use', 'skip'],
        ['windows-desktop', 'skip'],
      ],
    );
    receipt.checks.repeat_ensure_idempotent = { ok: true, events: repeatEvents };

    // 3. Mid-install kill + clean recovery
    const interruptRoot = path.win32.join(os.tmpdir(), `puppyone-f2-interrupt-${Date.now()}`);
    const intLayersDir = path.win32.join(interruptRoot, 'layers');
    const intStateDir = path.win32.join(interruptRoot, 'state');
    const intLogDir = path.win32.join(interruptRoot, 'logs');
    const intLockFile = path.win32.join(interruptRoot, 'run', 'install.lock');
    const intLayerDir = path.win32.join(intLayersDir, 'windows-interrupt-test');
    const startedMarker = path.win32.join(interruptRoot, 'started.flag');
    const doneMarker = path.win32.join(interruptRoot, 'done.flag');
    await mkdir(intLayerDir, { recursive: true });
    await writeFile(
      path.win32.join(intLayerDir, 'layer.json'),
      JSON.stringify(
        {
          id: 'windows-interrupt-test',
          version: 1,
          needs: [],
          platforms: ['windows'],
          feature: null,
          when: 'create',
          network: [],
          timeout_seconds: 60,
        },
        null,
        2,
      ),
    );
    await writeFile(
      path.win32.join(intLayerDir, 'install.ps1'),
      [
        '$ErrorActionPreference = "Stop"',
        `$started = ${JSON.stringify(startedMarker)}`,
        `$done = ${JSON.stringify(doneMarker)}`,
        'if (-not (Test-Path -LiteralPath $started)) {',
        '  Set-Content -LiteralPath $started -Value "attempt-1"',
        '  Start-Sleep -Seconds 25',
        '}',
        'Set-Content -LiteralPath $done -Value "recovered"',
        'exit 0',
      ].join('\r\n'),
    );
    await writeFile(
      path.win32.join(intLayerDir, 'check.ps1'),
      `if (-not (Test-Path -LiteralPath ${JSON.stringify(doneMarker)})) { exit 1 }\r\nexit 0\r\n`,
    );

    const intEnv = {
      ...layerEnv,
      PUPPYONE_LAYERS_DIR: intLayersDir,
      PUPPYONE_LAYERS_STATE_DIR: intStateDir,
      PUPPYONE_LAYERS_LOG_DIR: intLogDir,
      PUPPYONE_LAYERS_LOCK_FILE: intLockFile,
    };
    const intChild = spawn(process.execPath, [runScript, 'ensure', 'windows-interrupt-test'], {
      cwd: AGENT_ROOT,
      env: intEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const waitDeadline = Date.now() + 20_000;
    let sawInstalling = false;
    while (Date.now() < waitDeadline) {
      try {
        await stat(startedMarker);
        const rec = JSON.parse(await readFile(path.win32.join(intStateDir, 'windows-interrupt-test.json'), 'utf8'));
        if (rec.state === 'installing') {
          sawInstalling = true;
          break;
        }
      } catch {}
      await sleep(150);
    }
    assert.equal(sawInstalling, true, 'Interrupted test layer never reached installing state');
    execFileSync('taskkill.exe', ['/PID', String(intChild.pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    await new Promise((r) => intChild.once('close', r));

    const statusAfterKill = JSON.parse(runCmd(process.execPath, [runScript, 'status'], { env: intEnv }).stdout.trim());
    assert.equal(
      statusAfterKill.layers['windows-interrupt-test']?.state,
      'failed',
      `Expected interrupted layer to report failed, got ${statusAfterKill.layers['windows-interrupt-test']?.state}`,
    );

    const recoverRes = runCmd(process.execPath, [runScript, 'ensure', 'windows-interrupt-test'], {
      env: intEnv,
      timeout: 60_000,
    });
    assert.equal(recoverRes.code, 0, `Recovery ensure failed: ${recoverRes.stderr}`);
    const statusAfterRecover = JSON.parse(runCmd(process.execPath, [runScript, 'status'], { env: intEnv }).stdout.trim());
    assert.equal(statusAfterRecover.layers['windows-interrupt-test']?.state, 'ready');
    await rm(interruptRoot, { recursive: true, force: true }).catch(() => {});
    receipt.checks.mid_install_kill_recovery = {
      ok: true,
      state_after_kill: statusAfterKill.layers['windows-interrupt-test'].state,
      state_after_recover: statusAfterRecover.layers['windows-interrupt-test'].state,
    };

    // 4. D10 Never Reinstall: bumping plan version to 2 reports outdated and skips without re-running install.ps1
    const v2Plan = {
      written_at: new Date().toISOString(),
      layers: {
        'windows-system-base': { version: 1, allowed: true, reason: null },
        'windows-computer-use': { version: 1, allowed: true, reason: null },
        'windows-desktop': { version: 2, allowed: true, reason: null },
      },
    };
    assert.equal(
      runCmd(process.execPath, [runScript, 'plan', '--write'], { env: layerEnv, input: JSON.stringify(v2Plan) }).code,
      0,
    );
    const statusOutdated = JSON.parse(runCmd(process.execPath, [runScript, 'status'], { env: layerEnv }).stdout.trim());
    assert.equal(statusOutdated.layers['windows-desktop']?.state, 'outdated');
    assert.equal(statusOutdated.layers['windows-desktop']?.outdated, true);
    assert.equal(statusOutdated.layers['windows-desktop']?.installed, 1);

    const outdatedEnsure = runCmd(process.execPath, [runScript, 'ensure', '--respect-plan', 'windows-desktop'], {
      env: layerEnv,
    });
    assert.equal(outdatedEnsure.code, 0);
    const outdatedEvents = outdatedEnsure.stdout
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const desktopEv = outdatedEvents.find((e) => e.layer === 'windows-desktop');
    assert.equal(desktopEv?.event, 'skip');
    assert.equal(desktopEv?.reason, 'outdated');
    assert.equal(outdatedEvents.some((e) => e.event === 'start' || e.event === 'done'), false);

    // Restore v1 plan
    assert.equal(
      runCmd(process.execPath, [runScript, 'plan', '--write'], { env: layerEnv, input: JSON.stringify(basePlan) }).code,
      0,
    );
    receipt.checks.d10_never_reinstall = {
      ok: true,
      reported_state: statusOutdated.layers['windows-desktop'].state,
      installed_version: statusOutdated.layers['windows-desktop'].installed,
      ensure_event: desktopEv,
    };

    // 5. Windows layers/helper.mjs Named Pipe + ensure-client.mjs + desktop-signal-relay.mjs
    const pipeStateDir = path.win32.join(os.tmpdir(), `puppyone-f2-helper-${Date.now()}`);
    await mkdir(pipeStateDir, { recursive: true });
    const helperPipe = `\\\\.\\pipe\\puppyone-layers-helper-f2-${process.pid}`;
    const helper = createLayersHelper({
      socketPath: helperPipe,
      stateDir: pipeStateDir,
      runDesktopEnsure: async () => ({ code: 0, lastEvent: { event: 'done' } }),
      startDesktop: async () => {},
    });
    await helper.start();
    try {
      await writeFile(
        path.win32.join(pipeStateDir, 'plan.json'),
        JSON.stringify({
          written_at: new Date().toISOString(),
          layers: { 'windows-desktop': { version: 1, allowed: false, reason: 'not_entitled' } },
        }),
      );
      assert.equal(await ensureCapability('desktop', { socketPath: helperPipe, waitSeconds: 5, stderr: () => {} }), EXIT_NOT_ENABLED);

      await writeFile(
        path.win32.join(pipeStateDir, 'plan.json'),
        JSON.stringify({
          written_at: new Date().toISOString(),
          layers: { 'windows-desktop': { version: 1, allowed: false, reason: 'pending' } },
        }),
      );
      assert.equal(await ensureCapability('desktop', { socketPath: helperPipe, waitSeconds: 5, stderr: () => {} }), EXIT_PREPARING);

      await writeFile(
        path.win32.join(pipeStateDir, 'plan.json'),
        JSON.stringify({
          written_at: new Date().toISOString(),
          layers: { 'windows-desktop': { version: 1, allowed: true, reason: null } },
        }),
      );
      await writeFile(
        path.win32.join(pipeStateDir, 'windows-desktop.json'),
        JSON.stringify({ id: 'windows-desktop', version: 1, state: 'ready', finished_at: new Date().toISOString() }),
      );
      assert.equal(await ensureCapability('desktop', { socketPath: helperPipe, waitSeconds: 5, stderr: () => {} }), EXIT_READY);
    } finally {
      await helper.close();
      await rm(pipeStateDir, { recursive: true, force: true }).catch(() => {});
    }

    // desktop-signal-relay.mjs clean bye with real puppyone-stream.exe AND missing-binary fallback
    const signalRelayEntry = path.win32.join(AGENT_ROOT, 'desktop-signal-relay.mjs');
    const relayBye = runCmd(process.execPath, [signalRelayEntry], {
      env: { ...layerEnv, PUPPYONE_STREAM_BIN: path.win32.join(BIN_DIR, 'puppyone-stream.exe') },
      input: '{"type":"bye"}\n',
      timeout: 20_000,
    });
    assert.equal(relayBye.code, 0, `desktop-signal-relay bye failed: ${relayBye.stderr}`);

    const relayMissing = runCmd(process.execPath, [signalRelayEntry], {
      env: { ...layerEnv, PUPPYONE_STREAM_BIN: 'C:\\nonexistent\\puppyone-stream.exe' },
      timeout: 15_000,
    });
    assert.equal(relayMissing.code, 0);
    const missingJson = JSON.parse(relayMissing.stdout.trim());
    assert.equal(missingJson.code, 'streamer_unavailable');

    receipt.checks.helper_pipe_and_signal_relay = {
      ok: true,
      named_pipe: helperPipe,
      signal_relay_bye_exit: relayBye.code,
      signal_relay_missing_code: missingJson.code,
    };

    // 6. cua-driver screenshot as low-privilege task identity (po_t_20055)
    await winPlatform.helperRequest({
      op: 'ensure_dirs',
      controlRoot: CONTROL_ROOT,
      stateDir: CONTROL_STATE,
      homesDir: HOMES_DIR,
    });
    const secretFile = path.win32.join(CONTROL_STATE, 'f2-machine-secret.txt');
    await writeFile(secretFile, 'SUPER_SECRET_F2_TOKEN');
    await winPlatform.helperRequest({ op: 'set_admin_only', path: secretFile });

    const acctResp = await winPlatform.helperRequest({
      op: 'create_account',
      taskKey,
      username: taskUser,
      homeDir: taskHome,
      sharedHome: false,
    });
    assert.equal(acctResp.ok, true, `create_account failed: ${acctResp.error}`);
    taskCreated = true;

    const baseTaskEnv = {
      ...winPlatform.windowsEssentialEnv(taskHome, taskUser),
      ...desktopRuntimeEnv(process.env),
      PUPPYONE_SKIP_ENSURE: '1',
      PUPPYONE_BIN_DIR: BIN_DIR,
      PUPPYONE_CUA_BIN: path.win32.join(BIN_DIR, 'cua-driver.exe'),
    };

    const whoamiRes = await runTaskHelperProcess(winPlatform, {
      taskKey,
      username: taskUser,
      executable: 'C:\\Windows\\System32\\whoami.exe',
      args: [],
      cwd: taskHome,
      env: baseTaskEnv,
      desktopSession: true,
    });
    assert.equal(whoamiRes.code, 0, `whoami as task failed: ${whoamiRes.stderr}`);
    assert.ok(whoamiRes.stdout.toLowerCase().includes(taskUser.toLowerCase()), `Unexpected whoami: ${whoamiRes.stdout}`);

    const secretReadRes = await runTaskHelperProcess(winPlatform, {
      taskKey,
      username: taskUser,
      executable: process.execPath,
      args: ['-e', `const fs=require('fs'); try{fs.readFileSync(${JSON.stringify(secretFile)},'utf8'); process.exit(0);}catch(e){console.log(e.code); process.exit(42);}`],
      cwd: taskHome,
      env: baseTaskEnv,
      desktopSession: true,
    });
    assert.equal(secretReadRes.code, 42, `Task unexpectedly read machine secret! stdout=${secretReadRes.stdout}`);

    const taskShotPath = path.win32.join(taskHome, 'cua-task-shot.png');
    const cuaWrapperScript = path.win32.join(BIN_DIR, 'cua-driver-win.mjs');
    const cuaCallArgs = [
      cuaWrapperScript,
      'call',
      'get_desktop_state',
      '{}',
      '--screenshot-out-file',
      taskShotPath,
    ];
    let cuaExec = await runTaskHelperProcess(winPlatform, {
      taskKey,
      username: taskUser,
      executable: process.execPath,
      args: cuaCallArgs,
      cwd: taskHome,
      env: baseTaskEnv,
      desktopSession: true,
      timeoutMs: 60_000,
    });

    let cuaHelpDiag = null;
    if (cuaExec.code !== 0) {
      cuaHelpDiag = runCmd(path.win32.join(BIN_DIR, 'cua-driver.exe'), ['serve', '--help'], {
        env: layerEnv,
        timeout: 15_000,
      });
    }

    let cuaShotInfo = null;
    let cuaShotExists = false;
    try {
      const st = await stat(taskShotPath);
      if (st.size > 0) {
        await copyFile(taskShotPath, CUA_SHOT_ARTIFACT);
        cuaShotInfo = await inspectPng(CUA_SHOT_ARTIFACT, psExe);
        cuaShotExists = true;
      }
    } catch {}

    const cuaNonBlack = cuaShotInfo?.pixel_stats?.non_black_sampled ?? 0;
    const cuaOk =
      cuaExec.code === 0 &&
      cuaShotExists &&
      cuaShotInfo?.valid_png_header === true &&
      cuaShotInfo.width >= 16 &&
      cuaShotInfo.height >= 16 &&
      cuaNonBlack > 0;

    receipt.checks.cua_driver_task_screenshot = {
      ok: cuaOk,
      task_whoami: whoamiRes.stdout.trim(),
      secret_read_denied_code: secretReadRes.stdout.trim(),
      command: [process.execPath, ...cuaCallArgs],
      exit_code: cuaExec.code,
      stdout_preview: cuaExec.stdout.slice(0, 1000),
      stderr_preview: cuaExec.stderr.slice(0, 1000),
      help_diagnostic: cuaHelpDiag ? (cuaHelpDiag.stdout || cuaHelpDiag.stderr).slice(0, 1200) : null,
      screenshot: cuaShotInfo,
    };

    // Reclaim task account before proceeding
    await winPlatform.helperRequest({
      op: 'delete_account',
      taskKey,
      username: taskUser,
      homeDir: taskHome,
    });
    taskCreated = false;
    assert.equal(localAccountExists(taskUser), false, `Task account ${taskUser} was not deleted`);

    // 7. puppyone-stream.exe real WebRTC loopback + SendInput cursor movement
    const streamBin = path.win32.join(BIN_DIR, 'puppyone-stream.exe');
    const streamRes = runCmd(streamBin, ['--loopback-verify', STREAM_SHOT_ARTIFACT], {
      env: layerEnv,
      timeout: 60_000,
    });
    let streamReport = null;
    try {
      streamReport = JSON.parse(streamRes.stdout.trim());
    } catch {
      streamReport = {
        ok: false,
        parse_error: true,
        exit_code: streamRes.code,
        stdout: streamRes.stdout.slice(0, 1000),
        stderr: streamRes.stderr.slice(0, 1000),
      };
    }

    let streamShotInfo = null;
    try {
      await stat(STREAM_SHOT_ARTIFACT);
      streamShotInfo = await inspectPng(STREAM_SHOT_ARTIFACT, psExe);
    } catch {}

    const streamOk =
      streamRes.code === 0 &&
      streamReport?.ok === true &&
      (streamReport?.rtp_packets_received ?? 0) > 0 &&
      (streamReport?.decoded_width ?? 0) >= 16 &&
      (streamReport?.decoded_height ?? 0) >= 16 &&
      (streamReport?.non_black_pixels ?? 0) > 0 &&
      streamReport?.cursor_moved === true &&
      streamShotInfo?.valid_png_header === true;

    receipt.checks.puppyone_stream_webrtc_and_cursor = {
      ok: streamOk,
      exit_code: streamRes.code,
      stderr_preview: streamRes.stderr.slice(0, 1000),
      loopback_report: streamReport,
      screenshot: streamShotInfo,
    };

    receipt.passed = Object.values(receipt.checks).every((c) => c && c.ok === true);
    receipt.finished_at = new Date().toISOString();
    await writeFile(RECEIPT_PATH, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    console.log(JSON.stringify(receipt, null, 2));

    if (!receipt.passed) {
      const failedKeys = Object.entries(receipt.checks)
        .filter(([, v]) => !v?.ok)
        .map(([k]) => k);
      console.error(`Windows F2 acceptance failed checks: ${failedKeys.join(', ')}`);
      process.exitCode = 1;
    }
  } catch (err) {
    receipt.error = err?.stack || err?.message || String(err);
    receipt.finished_at = new Date().toISOString();
    await writeFile(RECEIPT_PATH, JSON.stringify(receipt, null, 2) + '\n', 'utf8').catch(() => {});
    console.error(receipt.error);
    process.exitCode = 1;
  } finally {
    if (taskCreated && winPlatform) {
      await winPlatform
        .helperRequest({ op: 'delete_account', taskKey, username: taskUser, homeDir: taskHome })
        .catch(() => {});
    }
    stopAndDeleteService();
  }
}

await main();
