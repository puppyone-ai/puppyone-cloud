# Idempotent Windows desktop & screen-streaming layer (D9).
# Stages puppyone-stream.exe, browser wrapper, desktop runtime directory,
# and Windows desktop profile marker. Never reinstalls or swaps images (D10).
$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -and -not [Security.Principal.WindowsIdentity]::GetCurrent().IsSystem) {
  Write-Error 'windows-desktop/install.ps1 must run elevated (Administrator or SYSTEM)'
  exit 1
}

$DataRoot   = if ($env:PUPPYONE_DATA_ROOT)        { $env:PUPPYONE_DATA_ROOT }        else { 'C:\ProgramData\PuppyOne' }
$AgentRoot  = if ($env:PUPPYONE_AGENT_ROOT)       { $env:PUPPYONE_AGENT_ROOT }       else { Join-Path $DataRoot 'agent' }
$BinDir     = if ($env:PUPPYONE_BIN_DIR)          { $env:PUPPYONE_BIN_DIR }          else { Join-Path $DataRoot 'bin' }
$RunDesktop = if ($env:PUPPYONE_DESKTOP_RUN_DIR)  { $env:PUPPYONE_DESKTOP_RUN_DIR }  else { Join-Path $DataRoot 'run\desktop' }
$AgentHome  = if ($env:PUPPYONE_AGENT_HOME)       { $env:PUPPYONE_AGENT_HOME }       else { Join-Path $DataRoot 'homes\agent' }
$AssetsDir  = Join-Path $AgentRoot 'screen\assets'

New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
New-Item -ItemType Directory -Path $RunDesktop -Force | Out-Null
New-Item -ItemType Directory -Path $AgentHome -Force | Out-Null

# Stage puppyone-stream.exe if provided via env or built inside agent-worker/screen/stream
$streamDst = Join-Path $BinDir 'puppyone-stream.exe'
$streamCandidates = @()
if ($env:PUPPYONE_STREAM_BIN_SRC) { $streamCandidates += $env:PUPPYONE_STREAM_BIN_SRC }
$streamCandidates += (Join-Path $AgentRoot 'screen\stream\target\release\puppyone-stream.exe')
$streamCandidates += (Join-Path $AgentRoot 'bin\puppyone-stream.exe')

if (-not (Test-Path -LiteralPath $streamDst -PathType Leaf)) {
  foreach ($cand in $streamCandidates) {
    if ($cand -and (Test-Path -LiteralPath $cand -PathType Leaf)) {
      $tmpStream = "$streamDst.tmp.$([Guid]::NewGuid().ToString('N'))"
      Copy-Item -LiteralPath $cand -Destination $tmpStream -Force
      Move-Item -LiteralPath $tmpStream -Destination $streamDst -Force
      break
    }
  }
}

if (-not (Test-Path -LiteralPath $streamDst -PathType Leaf)) {
  Write-Error "puppyone-stream.exe not found in $BinDir or staging candidates"
  exit 1
}

# Install Windows browser launcher wrapper
$browserSrc = Join-Path $AssetsDir 'bin\puppyone-chromium.cmd'
if (-not (Test-Path -LiteralPath $browserSrc -PathType Leaf)) {
  Write-Error "Missing Windows browser wrapper: $browserSrc"
  exit 1
}
Copy-Item -LiteralPath $browserSrc -Destination (Join-Path $BinDir 'puppyone-chromium.cmd') -Force

# Disable display sleep / standby timeouts best-effort so interactive desktop stays awake
try {
  powercfg.exe /change monitor-timeout-ac 0 | Out-Null
  powercfg.exe /change standby-timeout-ac 0 | Out-Null
} catch {
  # Best effort on restricted VMs
}

# Write Windows screen profile marker
$markerDir = Join-Path $AgentHome '.config\puppyone'
New-Item -ItemType Directory -Path $markerDir -Force | Out-Null
@{
  id             = 'windows-desktop'
  schema_version = 1
  platform       = 'windows'
  streamer       = $streamDst
  applied_at     = (Get-Date).ToUniversalTime().ToString('o')
} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $markerDir 'screen-profile.json') -Encoding UTF8

exit 0
