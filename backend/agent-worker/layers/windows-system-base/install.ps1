# Idempotent Windows base layer for PuppyOne Cloud Computers.
# Sets up the canonical D3 directory layout, Git for Windows safety defaults,
# and verifies Node.js + Git availability. Never reinstalls or wipes user data.
$ErrorActionPreference = 'Stop'

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -and -not [Security.Principal.WindowsIdentity]::GetCurrent().IsSystem) {
  Write-Error 'windows-system-base/install.ps1 must run elevated (Administrator or SYSTEM)'
  exit 1
}

$DataRoot    = if ($env:PUPPYONE_DATA_ROOT)         { $env:PUPPYONE_DATA_ROOT }         else { 'C:\ProgramData\PuppyOne' }
$AgentRoot   = if ($env:PUPPYONE_AGENT_ROOT)        { $env:PUPPYONE_AGENT_ROOT }        else { Join-Path $DataRoot 'agent' }
$BinDir      = if ($env:PUPPYONE_BIN_DIR)           { $env:PUPPYONE_BIN_DIR }           else { Join-Path $DataRoot 'bin' }
$LayersDir   = if ($env:PUPPYONE_LAYERS_STATE_DIR)  { $env:PUPPYONE_LAYERS_STATE_DIR }  else { Join-Path $DataRoot 'layers' }
$LogsDir     = if ($env:PUPPYONE_LAYERS_LOG_DIR)    { $env:PUPPYONE_LAYERS_LOG_DIR }    else { Join-Path $DataRoot 'logs\layers' }
$RunLayers   = if ($env:PUPPYONE_LAYERS_RUN_DIR)    { $env:PUPPYONE_LAYERS_RUN_DIR }    else { Join-Path $DataRoot 'run\layers' }
$RunDesktop  = if ($env:PUPPYONE_DESKTOP_RUN_DIR)   { $env:PUPPYONE_DESKTOP_RUN_DIR }   else { Join-Path $DataRoot 'run\desktop' }
$AgentHome   = if ($env:PUPPYONE_AGENT_HOME)        { $env:PUPPYONE_AGENT_HOME }        else { Join-Path $DataRoot 'homes\agent' }
$RepoRoot    = if ($env:PUPPYONE_REPO_ROOT)         { $env:PUPPYONE_REPO_ROOT }         else { 'C:\workspace\repo' }

foreach ($dir in @($DataRoot, $AgentRoot, $BinDir, $LayersDir, $LogsDir, $RunLayers, $RunDesktop, $AgentHome, $RepoRoot)) {
  if (-not (Test-Path -LiteralPath $dir)) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }
}

$bootstrappedNode = Join-Path $DataRoot 'tools\node\node.exe'
$nodeExe = $null
if (Test-Path -LiteralPath $bootstrappedNode -PathType Leaf) {
  $nodeExe = $bootstrappedNode
} else {
  $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
  if ($nodeCmd) { $nodeExe = $nodeCmd.Source }
}
if (-not $nodeExe) {
  Write-Error 'node.exe not found (run platform/win32/bootstrap.ps1 first)'
  exit 1
}

$bootstrappedGit = Join-Path $DataRoot 'tools\git\cmd\git.exe'
$gitExe = $null
if (Test-Path -LiteralPath $bootstrappedGit -PathType Leaf) {
  $gitExe = $bootstrappedGit
} else {
  $gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
  if ($gitCmd) { $gitExe = $gitCmd.Source }
}
if (-not $gitExe) {
  Write-Error 'git.exe (Git for Windows) not found (run platform/win32/bootstrap.ps1 first)'
  exit 1
}

if ($env:PUPPYONE_SKIP_MACHINE_GIT_CONFIG -ne '1') {
  try {
    & $gitExe config --system core.autocrlf false | Out-Null
    & $gitExe config --system core.longpaths true | Out-Null
  } catch {
    # Best effort when system gitconfig is read-only on hosted runners.
  }
}

if ($env:PUPPYONE_SKIP_MACHINE_PATH -ne '1') {
  $machinePath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
  $entries = @()
  if ($machinePath) { $entries = $machinePath.Split(';') | Where-Object { $_ -ne '' } }
  if (-not ($entries | Where-Object { $_.TrimEnd('\').ToLowerInvariant() -eq $BinDir.TrimEnd('\').ToLowerInvariant() })) {
    $newPath = (($entries + $BinDir) -join ';')
    [Environment]::SetEnvironmentVariable('Path', $newPath, 'Machine')
  }
}

$marker = Join-Path $BinDir '.windows-system-base-ready.json'
@{
  layer = 'windows-system-base'
  version = 1
  node_exe = $nodeExe
  node = (& $nodeExe -v).Trim()
  git_exe = $gitExe
  git = (& $gitExe --version).Trim()
  installed_at = (Get-Date).ToUniversalTime().ToString('o')
} | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $marker -Encoding UTF8

exit 0
