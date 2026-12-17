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
$data = Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'PuppyOne\CloudHost'
& (Join-Path $root 'bin\puppyone-host.exe') --headless --records cloud --data-dir $data `
  --deployment $deployment --enroll-code-file (Join-Path $inbox 'enroll-code') `
  --share 'C:\workspace\repo' --cli-manifest (Join-Path $agent 'agent-compute\catalog.json')
exit $LASTEXITCODE
