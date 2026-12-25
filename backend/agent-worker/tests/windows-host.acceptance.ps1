# Run in a fresh scratch tree: no enrollment request, no real user or cloud resource.
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:RUNNER_TEMP ([guid]::NewGuid().ToString())
$agent = Join-Path $root 'agent'
try {
  $platform = New-Item -Type Directory -Path (Join-Path $agent 'platform\win32') -Force
  $script = Join-Path $platform.FullName 'enroll-host.ps1'
  Copy-Item (Join-Path $PSScriptRoot '..\platform\win32\enroll-host.ps1') $script
  $env:PUPPYONE_HOST_USER_SID = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $payload = @{deployment='https://example.invalid/api/v1';code=[guid]::NewGuid().ToString('N')}
  function Deliver {
    $payload | ConvertTo-Json -Compress | powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $script 2>$null
  }
  $inbox = Join-Path $root 'host-enrollment'
  $code = Join-Path $inbox 'enroll-code'
  foreach ($i in 1..2) {
    $payload.code = [guid]::NewGuid().ToString('N')
    Deliver
    if ($LASTEXITCODE -or [IO.File]::ReadAllText($code) -cne $payload.code) { throw 'Enrollment failed' }
  }
  $before = (Get-Acl $code).Sddl
  $env:PUPPYONE_HOST_USER_SID = $env:PUPPYONE_HOST_USER_SID -replace '-\d+$','-999999'
  $ErrorActionPreference = 'Continue'
  Deliver
  $result = $LASTEXITCODE
  $ErrorActionPreference = 'Stop'
  if (-not $result -or (Get-Acl $code).Sddl -cne $before) { throw 'Rebind altered permissions' }
} finally { if (Test-Path $root) { Remove-Item -LiteralPath $root -Recurse -Force } }
# GitHub Actions pwsh propagates the last native exit code. The rejection
# above is expected; report success only after all assertions and cleanup.
exit 0
