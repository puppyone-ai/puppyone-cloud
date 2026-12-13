$ErrorActionPreference = 'Stop'

$DataRoot   = if ($env:PUPPYONE_DATA_ROOT)        { $env:PUPPYONE_DATA_ROOT }        else { 'C:\ProgramData\PuppyOne' }
$BinDir     = if ($env:PUPPYONE_BIN_DIR)          { $env:PUPPYONE_BIN_DIR }          else { Join-Path $DataRoot 'bin' }
$RunDesktop = if ($env:PUPPYONE_DESKTOP_RUN_DIR)  { $env:PUPPYONE_DESKTOP_RUN_DIR }  else { Join-Path $DataRoot 'run\desktop' }
$AgentHome  = if ($env:PUPPYONE_AGENT_HOME)       { $env:PUPPYONE_AGENT_HOME }       else { Join-Path $DataRoot 'homes\agent' }

$streamBin = Join-Path $BinDir 'puppyone-stream.exe'
if (-not (Test-Path -LiteralPath $streamBin -PathType Leaf)) {
  Write-Error "Missing puppyone-stream.exe at $streamBin"
  exit 1
}

$verOut = (& $streamBin --version 2>&1) | Out-String
if ($LASTEXITCODE -ne 0 -or $verOut -notmatch 'puppyone-stream') {
  Write-Error "puppyone-stream.exe --version check failed: $verOut"
  exit 1
}

foreach ($req in @(
  (Join-Path $BinDir 'cua-driver.exe'),
  (Join-Path $BinDir 'puppyone-chromium.cmd'),
  (Join-Path $AgentHome '.config\puppyone\screen-profile.json')
)) {
  if (-not (Test-Path -LiteralPath $req -PathType Leaf)) {
    Write-Error "Missing required windows-desktop artifact: $req"
    exit 1
  }
}

if (-not (Test-Path -LiteralPath $RunDesktop -PathType Container)) {
  Write-Error "Missing desktop runtime dir: $RunDesktop"
  exit 1
}

exit 0
