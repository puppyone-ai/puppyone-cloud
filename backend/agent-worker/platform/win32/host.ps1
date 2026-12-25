# Single-seat launcher. Called by the interactive user's supervisor, not Session 0.
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$principal = [Security.Principal.WindowsPrincipal]::new($identity)
if ($identity.IsSystem -or $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -or
    [Diagnostics.Process]::GetCurrentProcess().SessionId -eq 0) { throw 'Interactive non-admin Host user required' }
$agent = Split-Path (Split-Path $PSScriptRoot)
& (Join-Path $agent 'layers\windows-host\check.ps1') -AssetsOnly
$root = Split-Path $agent
$inbox = Join-Path $root 'host-enrollment'
$deploymentFile = Join-Path $inbox 'deployment'
if (-not (Test-Path -LiteralPath $deploymentFile)) { exit 75 }
$deployment = [IO.File]::ReadAllText($deploymentFile)
$owner = [IO.File]::ReadAllText((Join-Path $inbox 'owner'))
if ($owner -ne $identity.User.Value) { throw 'Host identity mismatch' }
# npm puts a CLI in the prefix itself on Windows, not in its `bin`. The Host looks for the Agent
# CLIs it installs under ~\.local on the account's own PATH; the skill teaches them this desktop.
$clis = Join-Path $HOME '.local'
$path = @([Environment]::GetEnvironmentVariable('Path', 'User') -split ';' | Where-Object { $_ })
if ($path -notcontains $clis) { [Environment]::SetEnvironmentVariable('Path', (@($clis) + $path) -join ';', 'User') }
# That reaches the next sign-in to Windows; this Host starts before it.
$env:Path = "$clis;$env:Path"
foreach ($skills in '.claude\skills', '.agents\skills') {
  New-Item -ItemType Directory -Path (Join-Path $HOME $skills) -Force | Out-Null
  Copy-Item (Join-Path $root 'skills\computer-use') (Join-Path $HOME $skills) -Recurse -Force
}
# `cua-driver` on PATH is the bare program: it needs its service running on this desktop. The
# Built-in Agent operates the desktop through the same driver.
[Environment]::SetEnvironmentVariable('CUA_DRIVER_TELEMETRY', '0', 'User')
$env:CUA_DRIVER_TELEMETRY = '0'
$env:PUPPYONE_COMPUTER_DRIVER = Join-Path $root 'bin\cua-driver.exe'
Start-Process $env:PUPPYONE_COMPUTER_DRIVER 'serve --dangerously-bypass-approvals --no-overlay' -WindowStyle Hidden
$data = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'PuppyOne\CloudHost'
& (Join-Path $root 'bin\puppyone-host.exe') --headless --records cloud --data-dir $data `
  --deployment $deployment --enroll-code-file (Join-Path $inbox 'enroll-code') `
  --share 'C:\workspace\repo' --cli-manifest (Join-Path $agent 'agent-compute\catalog.json')
exit $LASTEXITCODE
