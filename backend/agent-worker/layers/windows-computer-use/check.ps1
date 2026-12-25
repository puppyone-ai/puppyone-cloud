$ErrorActionPreference = 'Stop'

$ExpectedVersion  = '0.73.1'
$ExpectedArchive  = '7a8ce0f05b86f4af8d5e13daa266acd7da3f7a926c88541187fe8937e1428ad9'
$DataRoot  = if ($env:PUPPYONE_DATA_ROOT)  { $env:PUPPYONE_DATA_ROOT }  else { 'C:\ProgramData\PuppyOne' }
$BinDir    = if ($env:PUPPYONE_BIN_DIR)    { $env:PUPPYONE_BIN_DIR }    else { Join-Path $DataRoot 'bin' }
$AgentHome = if ($env:PUPPYONE_AGENT_HOME) { $env:PUPPYONE_AGENT_HOME } else { Join-Path $DataRoot 'homes\agent' }

$CuaExe   = Join-Path $BinDir 'cua-driver.exe'
$MetaPath = Join-Path $BinDir '.cua-driver-version.json'

if (-not (Test-Path -LiteralPath $CuaExe -PathType Leaf)) {
  Write-Error "Missing cua-driver.exe at $CuaExe"
  exit 1
}
if (-not (Test-Path -LiteralPath $MetaPath -PathType Leaf)) {
  Write-Error "Missing cua-driver metadata at $MetaPath"
  exit 1
}

$meta = Get-Content -LiteralPath $MetaPath -Raw | ConvertFrom-Json
if ($meta.version -ne $ExpectedVersion -or $meta.archive_sha256 -ne $ExpectedArchive) {
  Write-Error "cua-driver version/checksum mismatch: got version=$($meta.version) sha=$($meta.archive_sha256)"
  exit 1
}
$sha = [System.Security.Cryptography.SHA256]::Create()
$fs  = [System.IO.File]::OpenRead($CuaExe)
try {
  $actualBinHash = [BitConverter]::ToString($sha.ComputeHash($fs)).Replace('-', '').ToLowerInvariant()
} finally {
  $fs.Dispose()
  $sha.Dispose()
}
if ($actualBinHash -ne $meta.binary_sha256) {
  Write-Error "cua-driver.exe binary hash mismatch"
  exit 1
}

$verOut = (& $CuaExe --version 2>&1) | Out-String
if ($LASTEXITCODE -ne 0 -or $verOut -notmatch '0\.73\.1') {
  Write-Error "cua-driver.exe --version failed: $verOut"
  exit 1
}

foreach ($req in @(
  (Join-Path $BinDir 'cua-driver.ps1'),
  (Join-Path $BinDir 'cua-driver.cmd'),
  (Join-Path $BinDir 'cua-driver-win.mjs'),
  (Join-Path $BinDir 'puppyone-desktop.cmd'),
  (Join-Path $DataRoot 'skills\computer-use\SKILL.md'),
  (Join-Path $AgentHome '.claude\skills\computer-use\SKILL.md'),
  (Join-Path $AgentHome '.agents\skills\computer-use\SKILL.md'),
  (Join-Path $AgentHome '.cua-driver\config.json')
)) {
  if (-not (Test-Path -LiteralPath $req -PathType Leaf)) {
    Write-Error "Missing required computer-use file: $req"
    exit 1
  }
}

$skillBody = Get-Content -LiteralPath (Join-Path $DataRoot 'skills\computer-use\SKILL.md') -Raw
if ($skillBody -match 'DISPLAY=:1') {
  Write-Error 'Windows SKILL.md must not reference Linux DISPLAY=:1'
  exit 1
}

exit 0
