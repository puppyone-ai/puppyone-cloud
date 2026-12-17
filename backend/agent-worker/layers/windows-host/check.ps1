param([switch]$AssetsOnly)
$ErrorActionPreference = 'Stop'
$agent = Split-Path (Split-Path $PSScriptRoot)
$exe = Join-Path (Split-Path $agent) 'bin\puppyone-host.exe'
$manifest = Get-Content -LiteralPath (Join-Path $agent 'bundle-manifest.json') -Raw | ConvertFrom-Json
$expected = $manifest.binaries.'bin/puppyone-host.exe'.sha256
if ($expected -notmatch '^[a-f0-9]{64}$' -or (Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $expected) {
  throw 'Missing or mismatched Windows Host'
}
foreach ($asset in @('agent-compute\catalog.json', 'platform\win32\host.ps1')) {
  if (-not (Test-Path -LiteralPath (Join-Path $agent $asset) -PathType Leaf)) { throw "Missing $asset" }
}
if (-not $AssetsOnly) {
  $task = Get-ScheduledTask -TaskName 'PuppyOneCloudHost' -ErrorAction Stop
  $taskUser = $task.Principal.UserId
  try { $taskSid = ([Security.Principal.NTAccount]$taskUser).Translate([Security.Principal.SecurityIdentifier]).Value } catch { $taskSid = $taskUser }
  if (-not $env:PUPPYONE_HOST_USER_SID -or $taskSid -ne $env:PUPPYONE_HOST_USER_SID -or
      $task.Principal.RunLevel -ne 'Limited' -or $task.Principal.LogonType -ne 'Interactive') {
    throw 'Incorrect Windows Host task identity'
  }
}
