#!/usr/bin/env node
/**
 * Q2 Real-Windows Acceptance Check for Reverse-Tunnel Credential File ACLs.
 *
 * Executed on real Windows Server 2022 / 2025 inside `windows-clean-bootstrap.acceptance.ps1`
 * whenever `C:\ProgramData\PuppyOne\agent\reverse-tunnel-client.mjs` is present (i.e. on
 * the F2+E integration branch and once E & F2 are merged into `qubits`):
 *
 * 1. Imports REAL `persistReconnectCredentialSecure` from the bootstrapped agent tree and
 *    persists a test reconnect token to `C:\ProgramData\PuppyOne\run\tunnel\reconnect.cred`
 *    (testing both initial creation and atomic overwrite), asserting it returns `true`.
 * 2. Runs REAL `icacls.exe` on both the directory and credential file, verifying ONLY
 *    `NT AUTHORITY\SYSTEM` and `BUILTIN\Administrators` appear, with inheritance disabled
 *    (zero `(I)` inherited ACEs and zero other principals), and double-checks via .NET SIDs.
 * 3. Creates a real low-privilege `po_t_*` local Windows task user via `PuppyOneTaskHelper`,
 *    spawns bootstrapped `node.exe` under `po_t_*`, and asserts reading the credential file
 *    and listing the tunnel directory are BOTH denied (`EPERM` / `EACCES`).
 */
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

if (process.platform !== 'win32') {
  console.error('windows-tunnel-cred-acl.acceptance.mjs must run on Windows');
  process.exit(2);
}

const DATA_ROOT = process.env.PUPPYONE_DATA_ROOT || 'C:\\ProgramData\\PuppyOne';
const AGENT_ROOT = path.win32.join(DATA_ROOT, 'agent');
const TUNNEL_DIR = path.win32.join(DATA_ROOT, 'run', 'tunnel');
const CRED_FILE = path.win32.join(TUNNEL_DIR, 'reconnect.cred');
const RECEIPT_PATH = process.env.PUPPYONE_TUNNEL_ACL_RECEIPT_PATH || '';
const PROBE_UID = 20999;

function parseIcaclsAceLines(rawOutput, targetPath) {
  const lines = rawOutput
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !/^Successfully processed/i.test(line));
  const aces = [];
  for (let i = 0; i < lines.length; i++) {
    let entry = lines[i];
    if (i === 0 && entry.toLowerCase().startsWith(targetPath.toLowerCase())) {
      entry = entry.slice(targetPath.length).trim();
    }
    if (entry) aces.push(entry);
  }
  return aces;
}

function assertIcaclsAdminOnly(rawOutput, targetPath) {
  const aces = parseIcaclsAceLines(rawOutput, targetPath);
  assert.ok(aces.length >= 2, `Expected >=2 ACE lines for ${targetPath}, got: ${JSON.stringify(aces)}`);
  for (const ace of aces) {
    assert.ok(
      !/\(I\)/i.test(ace),
      `Expected inheritance disabled (no (I) ACE) on ${targetPath}, found: ${ace}`,
    );
    assert.ok(
      /^(NT AUTHORITY\\SYSTEM|BUILTIN\\Administrators):/i.test(ace),
      `Unexpected principal in icacls output for ${targetPath}: ${ace}`,
    );
  }
  return aces;
}

function inspectDotNetAcl(targetPath) {
  const psExe = path.win32.join(
    process.env.SystemRoot || 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const psEnv = { ...process.env, PUPPYONE_ACL_TARGET: targetPath };
  delete psEnv.PSModulePath;
  const script = [
    "$ErrorActionPreference = 'Stop'",
    '$p = $env:PUPPYONE_ACL_TARGET',
    'if ([System.IO.Directory]::Exists($p)) { $acl = [System.IO.Directory]::GetAccessControl($p) } else { $acl = [System.IO.File]::GetAccessControl($p) }',
    '$rules = @($acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier]) | ForEach-Object {',
    '  [ordered]@{ sid = $_.IdentityReference.Value; type = $_.AccessControlType.ToString(); inherited = $_.IsInherited }',
    '})',
    '@{ protected = $acl.AreAccessRulesProtected; rules = $rules } | ConvertTo-Json -Depth 4 -Compress',
  ].join('; ');
  const out = execFileSync(psExe, ['-NoProfile', '-NonInteractive', '-Command', script], {
    encoding: 'utf8',
    windowsHide: true,
    env: psEnv,
  });
  return JSON.parse(out.trim());
}

async function main() {
  const startedAt = new Date().toISOString();
  const tunnelClientPath = path.win32.join(AGENT_ROOT, 'reverse-tunnel-client.mjs');
  const winPlatformPath = path.win32.join(AGENT_ROOT, 'platform', 'windows.mjs');

  const { persistReconnectCredentialSecure } = await import(pathToFileURL(tunnelClientPath).href);
  const winPlatform = await import(pathToFileURL(winPlatformPath).href);

  const receipt = {
    phase: 'Q2-windows-tunnel-credential-acl',
    started_at: startedAt,
    finished_at: null,
    node_executable: process.execPath,
    tunnel_client_path: tunnelClientPath,
    credential_file: CRED_FILE,
    checks: {},
    passed: false,
  };

  let createdHome = null;
  try {
    // 1. Call REAL persistReconnectCredentialSecure (create + atomic overwrite) -> must return true.
    const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const tok1 = `p1ct1.${b64({ wid: '11111111-1111-4111-8111-111111111111', gen: '22222222-2222-4222-8222-222222222222', pur: 'reconnect', v: 1 })}.q2sig1`;
    const tok2 = `p1ct1.${b64({ wid: '11111111-1111-4111-8111-111111111111', gen: '22222222-2222-4222-8222-222222222222', pur: 'reconnect', v: 2 })}.q2sig2`;

    const warnings = [];
    const okCreate = persistReconnectCredentialSecure(CRED_FILE, tok1, {
      logError: (m) => warnings.push(m),
    });
    assert.equal(okCreate, true, `persistReconnectCredentialSecure(create) returned false: ${warnings.join('; ')}`);
    assert.equal((await readFile(CRED_FILE, 'utf8')).trim(), tok1);

    const okOverwrite = persistReconnectCredentialSecure(CRED_FILE, tok2, {
      logError: (m) => warnings.push(m),
    });
    assert.equal(okOverwrite, true, `persistReconnectCredentialSecure(overwrite) returned false: ${warnings.join('; ')}`);
    assert.equal((await readFile(CRED_FILE, 'utf8')).trim(), tok2);
    assert.deepEqual(warnings, []);

    receipt.checks.persist_secure = {
      ok: true,
      create_returned_true: okCreate,
      overwrite_returned_true: okOverwrite,
      warnings_count: warnings.length,
    };

    // 2. Verify REAL icacls output + .NET SID ACL on BOTH directory and credential file.
    const icaclsExe = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'icacls.exe');
    const icaclsDirRaw = execFileSync(icaclsExe, [TUNNEL_DIR], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const icaclsFileRaw = execFileSync(icaclsExe, [CRED_FILE], {
      encoding: 'utf8',
      windowsHide: true,
    });
    const dirAces = assertIcaclsAdminOnly(icaclsDirRaw, TUNNEL_DIR);
    const fileAces = assertIcaclsAdminOnly(icaclsFileRaw, CRED_FILE);

    const dotNetDir = inspectDotNetAcl(TUNNEL_DIR);
    const dotNetFile = inspectDotNetAcl(CRED_FILE);
    for (const [label, info] of [
      ['dir', dotNetDir],
      ['file', dotNetFile],
    ]) {
      assert.equal(info.protected, true, `Expected AreAccessRulesProtected=true on ${label}`);
      const rules = Array.isArray(info.rules) ? info.rules : [info.rules];
      assert.ok(rules.length >= 2, `Expected >=2 SID rules on ${label}`);
      for (const r of rules) {
        assert.equal(r.inherited, false, `Unexpected inherited rule on ${label}: ${JSON.stringify(r)}`);
        assert.ok(
          r.sid === 'S-1-5-18' || r.sid === 'S-1-5-32-544',
          `Unexpected SID on ${label}: ${JSON.stringify(r)}`,
        );
      }
    }

    receipt.checks.icacls_and_dotnet_acl = {
      ok: true,
      icacls_dir_aces: dirAces,
      icacls_file_aces: fileAces,
      icacls_dir_raw: icaclsDirRaw.trim(),
      icacls_file_raw: icaclsFileRaw.trim(),
      dotnet_dir: dotNetDir,
      dotnet_file: dotNetFile,
    };

    // 3. Spawn real low-privilege `po_t_20999` task user via PuppyOneTaskHelper -> assert read & readdir DENIED!
    await mkdir(path.win32.join(winPlatform.controlRoot, 'homes'), { recursive: true });
    const { home, username } = await winPlatform.ensureTaskIdentity({ uid: PROBE_UID });
    createdHome = home;
    assert.equal(username, `po_t_${PROBE_UID}`);

    const probeCode = `
const fs = require('fs');
const { execFileSync } = require('child_process');
const out = {
  whoami: execFileSync('whoami.exe', [], { encoding: 'utf8', windowsHide: true }).trim(),
  username: process.env.USERNAME || '',
};
try {
  fs.readFileSync(process.argv[1], 'utf8');
  out.file_read = 'UNEXPECTED_ALLOWED';
} catch (e) {
  out.file_read_error = e.code || e.message;
}
try {
  fs.readdirSync(process.argv[2]);
  out.dir_read = 'UNEXPECTED_ALLOWED';
} catch (e) {
  out.dir_read_error = e.code || e.message;
}
process.stdout.write(JSON.stringify(out) + '\\n');
`;
    const child = winPlatform.spawnViaHelper({
      taskKey: winPlatform.taskKeyFor(PROBE_UID),
      username,
      executable: process.execPath,
      args: ['-e', probeCode, CRED_FILE, TUNNEL_DIR],
      cwd: home,
      env: winPlatform.buildWorkerEnv({ home }),
    });
    const probeStdout = await new Promise((resolve, reject) => {
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => {
        stdout += c.toString('utf8');
      });
      child.stderr.on('data', (c) => {
        stderr += c.toString('utf8');
      });
      child.on('error', reject);
      child.on('exit', (code) => {
        if (code !== 0) {
          reject(new Error(`po_t probe exited with code ${code}: stderr=${stderr} stdout=${stdout}`));
          return;
        }
        resolve(stdout.trim());
      });
    });

    const probeResult = JSON.parse(probeStdout);
    assert.ok(
      probeResult.whoami.toLowerCase().endsWith(`\\${username.toLowerCase()}`),
      `Expected whoami to end with \\${username}, got: ${probeResult.whoami}`,
    );
    assert.equal(probeResult.file_read, undefined, `po_t_* MUST NOT read credential file: ${probeStdout}`);
    assert.ok(
      probeResult.file_read_error === 'EPERM' || probeResult.file_read_error === 'EACCES',
      `Expected EPERM/EACCES reading credential file as ${username}, got: ${probeStdout}`,
    );
    assert.equal(probeResult.dir_read, undefined, `po_t_* MUST NOT list tunnel dir: ${probeStdout}`);
    assert.ok(
      probeResult.dir_read_error === 'EPERM' || probeResult.dir_read_error === 'EACCES',
      `Expected EPERM/EACCES listing tunnel dir as ${username}, got: ${probeStdout}`,
    );

    receipt.checks.task_user_denied = {
      ok: true,
      task_username: username,
      whoami: probeResult.whoami,
      file_read_error: probeResult.file_read_error,
      dir_read_error: probeResult.dir_read_error,
    };

    receipt.passed = true;
  } finally {
    if (createdHome) {
      await winPlatform.cleanupTaskIdentity({ uid: PROBE_UID }, createdHome).catch(() => {});
    }
    await rm(TUNNEL_DIR, { recursive: true, force: true }).catch(() => {});
    receipt.finished_at = new Date().toISOString();
    if (RECEIPT_PATH) {
      await mkdir(path.dirname(path.resolve(RECEIPT_PATH)), { recursive: true });
      await writeFile(RECEIPT_PATH, JSON.stringify(receipt, null, 2) + '\n', 'utf8');
    }
  }

  console.log(JSON.stringify(receipt, null, 2));
}

await main();
