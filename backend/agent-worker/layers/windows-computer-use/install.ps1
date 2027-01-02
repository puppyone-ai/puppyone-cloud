# Idempotent Windows computer-use layer (D8):
# Downloads cua-driver-rs 0.73.1 (windows-x86_64-binary.zip), verifies its exact
# SHA-256 against the upstream release checksums.txt, extracts cua-driver.exe,
# and installs the Windows CLI wrappers + SKILL.md + telemetry-off config.
$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

function Get-Sha256Lower([string]$FilePath) {
  $sha = [System.Security.Cryptography.SHA256]::Create()
  $fs  = [System.IO.File]::OpenRead($FilePath)
  try {
    return ([BitConverter]::ToString($sha.ComputeHash($fs)).Replace('-', '').ToLowerInvariant())
  } finally {
    $fs.Dispose()
    $sha.Dispose()
  }
}

$principal = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -and -not [Security.Principal.WindowsIdentity]::GetCurrent().IsSystem) {
  Write-Error 'windows-computer-use/install.ps1 must run elevated (Administrator or SYSTEM)'
  exit 1
}

$CuaVersion      = '0.73.1'
$CuaAssetName    = "cua-driver-rs-$CuaVersion-windows-x86_64-binary.zip"
$CuaReleaseUrl   = "https://github.com/trycua/cua/releases/download/cua-driver-rs-v$CuaVersion/$CuaAssetName"
# Locked directly from https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.73.1/checksums.txt
$CuaArchiveSha256 = '7a8ce0f05b86f4af8d5e13daa266acd7da3f7a926c88541187fe8937e1428ad9'

$DataRoot  = if ($env:PUPPYONE_DATA_ROOT)  { $env:PUPPYONE_DATA_ROOT }  else { 'C:\ProgramData\PuppyOne' }
$AgentRoot = if ($env:PUPPYONE_AGENT_ROOT) { $env:PUPPYONE_AGENT_ROOT } else { Join-Path $DataRoot 'agent' }
$BinDir    = if ($env:PUPPYONE_BIN_DIR)    { $env:PUPPYONE_BIN_DIR }    else { Join-Path $DataRoot 'bin' }
$AgentHome = if ($env:PUPPYONE_AGENT_HOME) { $env:PUPPYONE_AGENT_HOME } else { Join-Path $DataRoot 'homes\agent' }
$AssetsDir = Join-Path $AgentRoot 'screen\assets'

New-Item -ItemType Directory -Path $BinDir -Force | Out-Null
New-Item -ItemType Directory -Path $AgentHome -Force | Out-Null

$CuaExe       = Join-Path $BinDir 'cua-driver.exe'
$MetaPath     = Join-Path $BinDir '.cua-driver-version.json'
$NeedsInstall = $true

if ((Test-Path -LiteralPath $CuaExe -PathType Leaf) -and (Test-Path -LiteralPath $MetaPath -PathType Leaf)) {
  try {
    $meta = Get-Content -LiteralPath $MetaPath -Raw | ConvertFrom-Json
    $binHash = Get-Sha256Lower $CuaExe
    if ($meta.version -eq $CuaVersion -and $meta.archive_sha256 -eq $CuaArchiveSha256 -and $meta.binary_sha256 -eq $binHash) {
      $NeedsInstall = $false
    }
  } catch {
    $NeedsInstall = $true
  }
}

if ($NeedsInstall) {
  $tmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("puppyone-cua-" + [Guid]::NewGuid().ToString('N'))
  New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null
  try {
    $zipPath = Join-Path $tmpDir $CuaAssetName
    if ($env:PUPPYONE_CUA_ARCHIVE_PATH -and (Test-Path -LiteralPath $env:PUPPYONE_CUA_ARCHIVE_PATH -PathType Leaf)) {
      Copy-Item -LiteralPath $env:PUPPYONE_CUA_ARCHIVE_PATH -Destination $zipPath -Force
    } else {
      [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
      $downloaded = $false
      $lastErr = $null
      for ($attempt = 1; $attempt -le 3; $attempt++) {
        try {
          Invoke-WebRequest -Uri $CuaReleaseUrl -OutFile $zipPath -UseBasicParsing -TimeoutSec 120
          $downloaded = $true
          break
        } catch {
          $lastErr = $_
          Start-Sleep -Seconds ($attempt * 2)
        }
      }
      if (-not $downloaded) {
        throw "Failed to download $CuaReleaseUrl after 3 attempts: $lastErr"
      }
    }

    $actualHash = Get-Sha256Lower $zipPath
    if ($actualHash -ne $CuaArchiveSha256) {
      throw "cua-driver archive SHA-256 mismatch: expected $CuaArchiveSha256, got $actualHash"
    }

    $extractDir = Join-Path $tmpDir 'extract'
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [System.IO.Compression.ZipFile]::ExtractToDirectory($zipPath, $extractDir)
    $found = Get-ChildItem -LiteralPath $extractDir -Filter 'cua-driver.exe' -Recurse -File | Select-Object -First 1
    if (-not $found) {
      throw "cua-driver.exe not found inside $CuaAssetName"
    }

    $tmpExe = "$CuaExe.tmp.$([Guid]::NewGuid().ToString('N'))"
    Copy-Item -LiteralPath $found.FullName -Destination $tmpExe -Force
    Move-Item -LiteralPath $tmpExe -Destination $CuaExe -Force

    $binHash = Get-Sha256Lower $CuaExe
    @{
      version        = $CuaVersion
      asset          = $CuaAssetName
      url            = $CuaReleaseUrl
      archive_sha256 = $CuaArchiveSha256
      binary_sha256  = $binHash
      installed_at   = (Get-Date).ToUniversalTime().ToString('o')
    } | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $MetaPath -Encoding UTF8
  } finally {
    Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
  }
}

# Install Windows CLI wrappers
foreach ($wrapper in @('cua-driver.ps1', 'cua-driver.cmd', 'cua-driver-win.mjs', 'puppyone-desktop.cmd')) {
  $src = Join-Path $AssetsDir "bin\$wrapper"
  if (-not (Test-Path -LiteralPath $src -PathType Leaf)) {
    throw "Missing Windows asset wrapper: $src"
  }
  Copy-Item -LiteralPath $src -Destination (Join-Path $BinDir $wrapper) -Force
}

# Install Windows-specific SKILL.md (no DISPLAY=:1; Windows UIA & CDP)
$skillSrc = Join-Path $AssetsDir 'skills\computer-use\SKILL.windows.md'
if (-not (Test-Path -LiteralPath $skillSrc -PathType Leaf)) {
  throw "Missing Windows computer-use skill: $skillSrc"
}
$skillTargets = @(
  (Join-Path $DataRoot 'skills\computer-use\SKILL.md'),
  (Join-Path $AgentHome '.claude\skills\computer-use\SKILL.md'),
  (Join-Path $AgentHome '.agents\skills\computer-use\SKILL.md')
)
foreach ($target in $skillTargets) {
  $parent = Split-Path -Parent $target
  New-Item -ItemType Directory -Path $parent -Force | Out-Null
  Copy-Item -LiteralPath $skillSrc -Destination $target -Force
}

# Telemetry-off cua-driver config
$cuaCfgDir = Join-Path $AgentHome '.cua-driver'
$cuaCfg    = Join-Path $cuaCfgDir 'config.json'
New-Item -ItemType Directory -Path $cuaCfgDir -Force | Out-Null
if (-not (Test-Path -LiteralPath $cuaCfg -PathType Leaf)) {
  "{`n  `"telemetry_enabled`": false`n}" | Set-Content -LiteralPath $cuaCfg -Encoding UTF8
}

exit 0
