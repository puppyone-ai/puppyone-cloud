$ErrorActionPreference = 'Stop'

$DataRoot  = if ($env:PUPPYONE_DATA_ROOT)        { $env:PUPPYONE_DATA_ROOT }        else { 'C:\ProgramData\PuppyOne' }
$BinDir    = if ($env:PUPPYONE_BIN_DIR)          { $env:PUPPYONE_BIN_DIR }          else { Join-Path $DataRoot 'bin' }
$LayersDir = if ($env:PUPPYONE_LAYERS_STATE_DIR) { $env:PUPPYONE_LAYERS_STATE_DIR } else { Join-Path $DataRoot 'layers' }
$RepoRoot  = if ($env:PUPPYONE_REPO_ROOT)        { $env:PUPPYONE_REPO_ROOT }        else { 'C:\workspace\repo' }

foreach ($dir in @($BinDir, $LayersDir, $RepoRoot)) {
  if (-not (Test-Path -LiteralPath $dir -PathType Container)) {
    Write-Error "Missing required directory: $dir"
    exit 1
  }
}

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
if (-not $nodeCmd) {
  Write-Error 'node.exe not found'
  exit 1
}

$gitCmd = Get-Command git.exe -ErrorAction SilentlyContinue
if (-not $gitCmd) {
  Write-Error 'git.exe not found'
  exit 1
}

$marker = Join-Path $BinDir '.windows-system-base-ready.json'
if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) {
  Write-Error "Missing base marker: $marker"
  exit 1
}

exit 0
