<#
.SYNOPSIS
  M3 Clean-Windows Bootstrap + Bundle End-to-End Acceptance Script.

.DESCRIPTION
  Simulates a clean Windows image WITHOUT preinstalled Node.js or Git on a GitHub
  Windows runner (`windows-2022` / `windows-2025`):
  1. Uses the runner's build toolchain ONLY to produce the Windows worker bundle
     (`puppyone-windows-worker-x86_64.zip` + `.sha256` + `bundle-manifest.json`),
     exactly like a CI release build.
  2. Strips both process PATH and Machine PATH to Windows OS system directories ONLY
     (`C:\Windows\System32;C:\Windows\System32\Wbem;C:\Windows\System32\WindowsPowerShell\v1.0;C:\Windows`),
     wipes `C:\ProgramData\PuppyOne` and `C:\workspace\repo`, and asserts that
     `Get-Command node.exe`, `npm.cmd`, and `git.exe` ALL return `$null`.
  3. Runs `platform/win32/bootstrap.ps1` from scratch using the built bundle ZIP and
     its exact `sha256:<hex>` digest — installing checksum-pinned Node.js 22.22.3 and
     Git for Windows 2.56.1.windows.2 into `C:\ProgramData\PuppyOne\tools\{node,git}`,
     staging the worker bundle + `PuppyOneTaskHelper.exe` + `puppyone-stream.exe`, and
     starting the `PuppyOneTaskHelper` Windows Service.
  4. Verifies D10 never-reinstall behavior on `bootstrap.ps1` (same artifact = idempotent
     no-op; mismatched artifact = refused with non-zero exit).
  5. Refreshes process PATH to ONLY `C:\ProgramData\PuppyOne\tools\node`,
     `C:\ProgramData\PuppyOne\tools\git\cmd`, `C:\ProgramData\PuppyOne\bin`, plus the
     stripped Windows OS core dirs, asserts `node.exe` and `git.exe` resolve EXCLUSIVELY
     to `C:\ProgramData\PuppyOne\tools\...`, and runs BOTH `windows-f1.acceptance.mjs`
     and `windows-f2.acceptance.mjs` end-to-end under `PUPPYONE_USE_BOOTSTRAPPED_RUNTIME=1`
     with `PUPPYONE_STREAM_BIN_SRC` unset (proving `puppyone-stream.exe` comes from the bundle).
  6. Restores Machine PATH in `finally` and writes a complete JSON receipt.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$BundlePath,

  [Parameter(Mandatory = $true)]
  [string]$BundleSha256Path,

  [Parameter(Mandatory = $true)]
  [string]$ArtifactDir,

  [string]$OsLabel = 'windows',
  [string]$PythonExe = ''
)

$ErrorActionPreference = 'Stop'

$ScriptDir    = Split-Path -Parent $MyInvocation.MyCommand.Path
$AgentWorkDir = Split-Path -Parent $ScriptDir
$BackendDir   = Split-Path -Parent $AgentWorkDir
$BootstrapPs1 = Join-Path $AgentWorkDir 'platform\win32\bootstrap.ps1'

$DataRoot = 'C:\ProgramData\PuppyOne'
$RepoRoot = 'C:\workspace\repo'

New-Item -ItemType Directory -Path $ArtifactDir -Force | Out-Null

$ReceiptPath          = Join-Path $ArtifactDir "windows-clean-bootstrap-receipt-$OsLabel.json"
$F1ReceiptPath        = Join-Path $ArtifactDir "windows-f1-clean-receipt-$OsLabel.json"
$TunnelAclReceiptPath = Join-Path $ArtifactDir "windows-tunnel-acl-receipt-$OsLabel.json"
$F2ArtDir             = Join-Path $ArtifactDir "f2-clean-$OsLabel"
New-Item -ItemType Directory -Path $F2ArtDir -Force | Out-Null

$savedProcessPath = $env:PATH
$savedMachinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')

$osOnlyPathEntries = @(
  'C:\Windows\System32',
  'C:\Windows\System32\Wbem',
  'C:\Windows\System32\WindowsPowerShell\v1.0',
  'C:\Windows'
)
$osOnlyPath = ($osOnlyPathEntries -join ';')

$receipt = [ordered]@{
  phase               = 'F2-M3-clean-bootstrap'
  os_label            = $OsLabel
  started_at          = (Get-Date).ToUniversalTime().ToString('o')
  finished_at         = $null
  simulation_method   = @{
    description = 'Removed preinstalled runner Node.js, Git, and third-party tool dirs from both process PATH and Machine PATH (leaving only Windows OS system directories), wiped C:\ProgramData\PuppyOne and C:\workspace\repo, cleared PUPPYONE_STREAM_BIN_SRC and PUPPYONE_REAL_GIT, and ran platform/win32/bootstrap.ps1 from the freshly built Windows worker bundle ZIP. Python path was passed via PUPPYONE_PYTHON solely so F1 acceptance could query backend Python guest_platform("windows").agent_command(...) without re-adding runner tool directories to PATH.'
    pre_bootstrap_path = $osOnlyPath
    python_override_used_only_for_guest_platform_query = [bool]$PythonExe
  }
  bundle              = @{}
  pre_bootstrap_check = @{}
  bootstrap_output    = $null
  d10_checks          = @{}
  post_bootstrap_path = @{}
  f1_acceptance       = @{}
  tunnel_credential_acl = @{}
  f2_acceptance       = @{}
  passed              = $false
}

try {
  $bundleSha = (Get-Content -LiteralPath $BundleSha256Path -Raw).Trim().ToLowerInvariant()
  if (-not ($bundleSha -match '^[0-9a-f]{64}$')) {
    throw "Invalid bundle sha256 file contents: $bundleSha"
  }
  $artifact = "sha256:$bundleSha"
  $bundleInfo = Get-Item -LiteralPath $BundlePath
  $receipt.bundle = [ordered]@{
    path       = $bundleInfo.FullName
    size_bytes = $bundleInfo.Length
    sha256     = $bundleSha
    artifact   = $artifact
  }

  # 1. Clean machine state: stop service, wipe C:\ProgramData\PuppyOne & C:\workspace\repo.
  & 'C:\Windows\System32\sc.exe' stop PuppyOneTaskHelper 2>$null | Out-Null
  Start-Sleep -Milliseconds 300
  & 'C:\Windows\System32\sc.exe' delete PuppyOneTaskHelper 2>$null | Out-Null
  Start-Sleep -Milliseconds 300
  foreach ($wipe in @($DataRoot, $RepoRoot)) {
    if (Test-Path -LiteralPath $wipe) {
      Remove-Item -LiteralPath $wipe -Recurse -Force -ErrorAction SilentlyContinue
    }
  }

  # 2. Strip process PATH and Machine PATH to Windows OS system dirs ONLY.
  $env:PATH = $osOnlyPath
  [Environment]::SetEnvironmentVariable('Path', $osOnlyPath, 'Machine')
  Remove-Item Env:PUPPYONE_STREAM_BIN_SRC -ErrorAction SilentlyContinue
  Remove-Item Env:PUPPYONE_REAL_GIT -ErrorAction SilentlyContinue

  # Assert clean-machine precondition: NO node.exe, NO npm.cmd, NO git.exe on PATH!
  $preNode = Get-Command node.exe -ErrorAction SilentlyContinue
  $preNpm  = Get-Command npm.cmd  -ErrorAction SilentlyContinue
  $preGit  = Get-Command git.exe  -ErrorAction SilentlyContinue
  $receipt.pre_bootstrap_check = [ordered]@{
    node_found = [bool]$preNode
    npm_found  = [bool]$preNpm
    git_found  = [bool]$preGit
    data_root_exists = (Test-Path -LiteralPath $DataRoot)
  }
  if ($preNode -or $preNpm -or $preGit) {
    throw "Clean-machine simulation failed: found node=$preNode npm=$preNpm git=$preGit on stripped PATH ($env:PATH)"
  }

  # 3. Copy bootstrap.ps1 into a temp location outside C:\ProgramData\PuppyOne and run via built-in powershell.exe.
  $ps51 = 'C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe'
  $bootStdout = & $ps51 -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $BootstrapPs1 `
    -BundlePath $BundlePath `
    -Artifact $artifact `
    -DataRoot $DataRoot
  if ($LASTEXITCODE -ne 0) {
    throw "bootstrap.ps1 failed with exit code $LASTEXITCODE"
  }
  $receipt.bootstrap_output = (($bootStdout -join "`n").Trim() | ConvertFrom-Json)

  # 4. Verify D10 never-reinstall invariants on bootstrap.ps1:
  #    (a) Re-running with SAME artifact is an idempotent no-op returning status=already_bootstrapped.
  $idemOut = & $ps51 -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $BootstrapPs1 `
    -BundlePath $BundlePath `
    -Artifact $artifact `
    -DataRoot $DataRoot
  if ($LASTEXITCODE -ne 0) {
    throw "Idempotent bootstrap.ps1 re-run failed with exit code $LASTEXITCODE"
  }
  $idemJson = (($idemOut -join "`n").Trim() | ConvertFrom-Json)
  if ($idemJson.status -ne 'already_bootstrapped') {
    throw "Expected already_bootstrapped on repeat run, got $($idemJson.status)"
  }

  #    (b) Running with a DIFFERENT artifact MUST fail and refuse replacement!
  $fakeArtifact = 'sha256:' + ('0' * 64)
  $mismatchErr = ''
  & $ps51 -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $BootstrapPs1 `
    -BundlePath $BundlePath `
    -Artifact $fakeArtifact `
    -DataRoot $DataRoot 2>&1 | ForEach-Object { $mismatchErr += "$_`n" }
  $mismatchExit = $LASTEXITCODE
  if ($mismatchExit -eq 0) {
    throw 'D10 violation: bootstrap.ps1 accepted a different artifact on a bound machine!'
  }
  if ($mismatchErr -notmatch 'Refusing to replace a bound Windows worker artifact') {
    throw "Expected D10 refusal message, got: $mismatchErr"
  }
  $receipt.d10_checks = [ordered]@{
    same_artifact_idempotent = $true
    same_artifact_status     = $idemJson.status
    different_artifact_refused = $true
    different_artifact_exit_code = $mismatchExit
  }

  # 5. Refresh process PATH strictly to bootstrapped PuppyOne tools + stripped OS dirs ONLY.
  $postPath = @(
    "$DataRoot\tools\node",
    "$DataRoot\tools\git\cmd",
    "$DataRoot\bin",
    $osOnlyPath
  ) -join ';'
  $env:PATH = $postPath

  $resolvedNode = (Get-Command node.exe -ErrorAction Stop).Source
  $resolvedGit  = (Get-Command git.exe  -ErrorAction Stop).Source
  $nodeVer = (& $resolvedNode -v).Trim()
  $gitVer  = (& $resolvedGit --version).Trim()

  $expectedNode = "$DataRoot\tools\node\node.exe"
  $expectedGit  = "$DataRoot\tools\git\cmd\git.exe"
  if ($resolvedNode.ToLowerInvariant() -ne $expectedNode.ToLowerInvariant()) {
    throw "Expected node.exe at $expectedNode, got $resolvedNode"
  }
  if ($resolvedGit.ToLowerInvariant() -ne $expectedGit.ToLowerInvariant()) {
    throw "Expected git.exe at $expectedGit, got $resolvedGit"
  }
  # Verify staged files, not a running Agent or successful registration.
  & "$DataRoot\agent\layers\windows-host\check.ps1" -AssetsOnly
  $probe = Start-Process -FilePath "$DataRoot\bin\puppyone-host.exe" -ArgumentList '--headless','--records','invalid' -PassThru -Wait
  if ($probe.ExitCode -ne 2) { throw 'Staged Windows Host startup check failed' }
  $installedCli = Join-Path $DataRoot 'bin\puppyone.exe'
  $cliInfo = (& $installedCli version --json | Out-String) | ConvertFrom-Json
  if ($LASTEXITCODE -ne 0 -or $cliInfo.distribution -ne 'native' -or $cliInfo.apps_protocol -ne 2) {
    throw 'Expected native PuppyOne CLI with Headless Apps v2'
  }
  $cliLines = & $installedCli skill
  if ($LASTEXITCODE -ne 0 -or $cliLines[-1] -ne "[puppyone:skill] end of guide v$($cliInfo.cli)" -or
      !($cliLines -match 'apps ls --available')) {
    throw 'Bundled PuppyOne CLI guide unavailable'
  }
  foreach ($agent in @('.agents', '.claude')) {
    $entry = Join-Path $DataRoot "homes\agent\$agent\skills\puppyone\SKILL.md"
    if (!(Test-Path -LiteralPath $entry) -or !(Select-String -Path $entry -Pattern '^name: puppyone$' -Quiet)) {
      throw "Missing PuppyOne Skill in $agent"
    }
  }
  $receipt.post_bootstrap_path = [ordered]@{
    cli_guide = $cliLines[0]
    cli_apps_protocol = $cliInfo.apps_protocol
    path         = $postPath
    node_exe     = $resolvedNode
    node_version = $nodeVer
    git_exe      = $resolvedGit
    git_version  = $gitVer
    bundle_stream_exe_exists = (Test-Path -LiteralPath "$DataRoot\bin\puppyone-stream.exe" -PathType Leaf)
    bundle_helper_exe_exists = (Test-Path -LiteralPath "$DataRoot\bin\PuppyOneTaskHelper.exe" -PathType Leaf)
  }

  # 6. Run F1 acceptance end-to-end using the bootstrapped Node + Git + PuppyOneTaskHelper service!
  $env:PUPPYONE_USE_BOOTSTRAPPED_RUNTIME = '1'
  $env:PUPPYONE_KEEP_SERVICE_ON_EXIT     = '1'
  $env:PUPPYONE_F1_RECEIPT_PATH          = $F1ReceiptPath
  if ($PythonExe) {
    $env:PUPPYONE_PYTHON = $PythonExe
  }
  Push-Location $BackendDir
  try {
    & $resolvedNode 'agent-worker\tests\windows-f1.acceptance.mjs'
    if ($LASTEXITCODE -ne 0) {
      throw "F1 acceptance on bootstrapped Windows failed with exit code $LASTEXITCODE"
    }
  } finally {
    Pop-Location
  }
  $f1Json = Get-Content -LiteralPath $F1ReceiptPath -Raw | ConvertFrom-Json
  if (-not $f1Json.passed) {
    throw 'F1 receipt reports passed=false'
  }
  if ($f1Json.node_executable.ToLowerInvariant() -ne $expectedNode.ToLowerInvariant()) {
    throw "F1 did not execute with bootstrapped node.exe: $($f1Json.node_executable)"
  }
  if ($f1Json.git_executable.ToLowerInvariant() -ne $expectedGit.ToLowerInvariant()) {
    throw "F1 did not resolve bootstrapped git.exe: $($f1Json.git_executable)"
  }
  $receipt.f1_acceptance = [ordered]@{
    passed          = $f1Json.passed
    receipt_path    = $F1ReceiptPath
    node_executable = $f1Json.node_executable
    git_executable  = $f1Json.git_executable
    checks_passed   = @($f1Json.checks.PSObject.Properties | ForEach-Object { $_.Name })
  }

  # 6b. Q2: When reverse-tunnel-client.mjs is bundled (F2+E integration / post-merge), verify real
  #     Windows ACL persistence (persistReconnectCredentialSecure + icacls + po_t_* denial)!
  $tunnelClientPath = "$DataRoot\agent\reverse-tunnel-client.mjs"
  if (Test-Path -LiteralPath $tunnelClientPath -PathType Leaf) {
    $env:PUPPYONE_DATA_ROOT              = $DataRoot
    $env:PUPPYONE_TUNNEL_ACL_RECEIPT_PATH = $TunnelAclReceiptPath
    Push-Location $BackendDir
    try {
      & $resolvedNode 'agent-worker\tests\windows-tunnel-cred-acl.acceptance.mjs'
      if ($LASTEXITCODE -ne 0) {
        throw "Windows tunnel credential ACL acceptance (Q2) failed with exit code $LASTEXITCODE"
      }
    } finally {
      Pop-Location
    }
    $aclJson = Get-Content -LiteralPath $TunnelAclReceiptPath -Raw | ConvertFrom-Json
    if (-not $aclJson.passed) {
      throw 'Windows tunnel credential ACL receipt reports passed=false'
    }
    $receipt.tunnel_credential_acl = $aclJson
  } elseif ($env:PUPPYONE_REQUIRE_TUNNEL_ACL_CHECK -eq '1') {
    throw "PUPPYONE_REQUIRE_TUNNEL_ACL_CHECK=1 but $tunnelClientPath is missing"
  } else {
    $receipt.tunnel_credential_acl = [ordered]@{
      skipped = $true
      reason  = 'reverse-tunnel-client.mjs not present on standalone F2 branch (verified on F2+E integration branch)'
    }
  }

  # 7. Run F2 acceptance end-to-end using the bootstrapped Node + Git + bundle-staged puppyone-stream.exe!
  Remove-Item Env:PUPPYONE_STREAM_BIN_SRC -ErrorAction SilentlyContinue
  Remove-Item Env:PUPPYONE_KEEP_SERVICE_ON_EXIT -ErrorAction SilentlyContinue
  $env:PUPPYONE_OS_LABEL        = "$OsLabel-clean"
  $env:PUPPYONE_F2_ARTIFACT_DIR = $F2ArtDir
  Push-Location $BackendDir
  try {
    & $resolvedNode 'agent-worker\tests\windows-f2.acceptance.mjs'
    if ($LASTEXITCODE -ne 0) {
      throw "F2 acceptance on bootstrapped Windows failed with exit code $LASTEXITCODE"
    }
  } finally {
    Pop-Location
  }
  $f2ReceiptPath = Join-Path $F2ArtDir "windows-f2-receipt-$OsLabel-clean.json"
  $f2Json = Get-Content -LiteralPath $f2ReceiptPath -Raw | ConvertFrom-Json
  if (-not $f2Json.passed) {
    throw 'F2 receipt reports passed=false'
  }
  if ($f2Json.node_executable.ToLowerInvariant() -ne $expectedNode.ToLowerInvariant()) {
    throw "F2 did not execute with bootstrapped node.exe: $($f2Json.node_executable)"
  }
  if ($f2Json.git_executable.ToLowerInvariant() -ne $expectedGit.ToLowerInvariant()) {
    throw "F2 did not resolve bootstrapped git.exe: $($f2Json.git_executable)"
  }
  if ($f2Json.stream_bin_src.ToLowerInvariant() -ne "$DataRoot\bin\puppyone-stream.exe".ToLowerInvariant()) {
    throw "F2 did not use bundle-staged puppyone-stream.exe: $($f2Json.stream_bin_src)"
  }
  $receipt.f2_acceptance = [ordered]@{
    passed          = $f2Json.passed
    receipt_path    = $f2ReceiptPath
    node_executable = $f2Json.node_executable
    git_executable  = $f2Json.git_executable
    stream_bin_src  = $f2Json.stream_bin_src
    checks_passed   = @($f2Json.checks.PSObject.Properties | ForEach-Object { $_.Name })
  }

  $receipt.passed = $true
} catch {
  $receipt.error = $_.Exception.Message
  throw
} finally {
  # Always restore runner PATH so GitHub Actions post-job upload-artifact steps work cleanly!
  $env:PATH = $savedProcessPath
  [Environment]::SetEnvironmentVariable('Path', $savedMachinePath, 'Machine')
  $receipt.finished_at = (Get-Date).ToUniversalTime().ToString('o')
  $receipt | ConvertTo-Json -Depth 8 | Set-Content -LiteralPath $ReceiptPath -Encoding UTF8
  Write-Host (Get-Content -LiteralPath $ReceiptPath -Raw)
}
exit 0
