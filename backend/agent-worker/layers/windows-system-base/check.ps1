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

$bootstrappedNode = Join-Path $DataRoot 'tools\node\node.exe'
$nodeExe = if (Test-Path -LiteralPath $bootstrappedNode -PathType Leaf) { $bootstrappedNode } else { (Get-Command node.exe -ErrorAction SilentlyContinue).Source }
if (-not $nodeExe) {
  Write-Error 'node.exe not found'
  exit 1
}

$bootstrappedGit = Join-Path $DataRoot 'tools\git\cmd\git.exe'
$gitExe = if (Test-Path -LiteralPath $bootstrappedGit -PathType Leaf) { $bootstrappedGit } else { (Get-Command git.exe -ErrorAction SilentlyContinue).Source }
if (-not $gitExe) {
  Write-Error 'git.exe not found'
  exit 1
}

$marker = Join-Path $BinDir '.windows-system-base-ready.json'
if (-not (Test-Path -LiteralPath $marker -PathType Leaf)) {
  Write-Error "Missing base marker: $marker"
  exit 1
}

exit 0
