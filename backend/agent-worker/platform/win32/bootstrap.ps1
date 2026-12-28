<#
.SYNOPSIS
  Clean-machine Windows Cloud Computer bootstrap (analogous to Linux sprites/bootstrap.py).

.DESCRIPTION
  Runs elevated (Administrator or SYSTEM) on a clean Windows x86_64 image with ZERO
  preinstalled Node.js, Git, or .NET compiler required:
  1. Enforces D10 never-reinstall via C:\ProgramData\PuppyOne\agent\.windows-artifact.
  2. Verifies the Windows worker bundle ZIP against `-Artifact sha256:<hex>` and extracts
     it with zip-slip protection.
  3. Installs checksum-pinned Node.js v22.22.3 (win-x64.zip) into
     C:\ProgramData\PuppyOne\tools\node.
  4. Installs checksum-pinned Git for Windows v2.56.1.windows.2
     (PortableGit-2.56.1.2-64-bit.7z.exe) into C:\ProgramData\PuppyOne\tools\git.
  5. Stages agent-worker, PuppyOneTaskHelper.exe, puppyone-stream.exe, cua wrappers,
     and SKILL.windows.md into C:\ProgramData\PuppyOne\{agent,bin,skills}.
  6. Registers and starts the LocalSystem PuppyOneTaskHelper Windows Service from the
     bundle-staged binary (zero csc.exe needed on target VMs).
  7. Prepends tools\node, tools\git\cmd, and bin to Machine PATH and writes
     C:\ProgramData\PuppyOne\layers\agent-runtime.json + .windows-artifact.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$Artifact,

  [string]$BundlePath = '',
  [string]$BundleUrl = '',
  [string]$DataRoot = 'C:\ProgramData\PuppyOne',
  [string]$NodeArchivePath = '',
  [string]$GitArchivePath = '',
  [switch]$SkipServiceStart,
  [switch]$SkipMachinePath
)

$ErrorActionPreference = 'Stop'
$ProgressPreference    = 'SilentlyContinue'

# Pinned toolchain (MUST stay byte-for-byte in sync with windows_bootstrap.py & build_windows_bundle.py).
$NodeVersion = '22.22.3'
$NodeAsset   = "node-v$NodeVersion-win-x64.zip"
$NodeUrl     = "https://nodejs.org/dist/v$NodeVersion/$NodeAsset"
$NodeSha256  = '6c8d54f635feff4df76c2ca80f45332eb2ff57d25226edce36592e51a177ee33'

$GitVersion  = '2.56.1.windows.2'
$GitAsset    = 'PortableGit-2.56.1.2-64-bit.7z.exe'
$GitUrl      = "https://github.com/git-for-windows/git/releases/download/v$GitVersion/$GitAsset"
$GitSha256   = '61c3b2828a05e801c8b0f70abfd6df3d8af8c25dfd117d96aadb28f6f326f391'

$ServiceName = 'PuppyOneTaskHelper'
$PipeName    = 'puppyone-task-helper'

function Assert-Elevated {
  $identity  = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  if (-not $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) -and -not $identity.IsSystem) {
    throw 'bootstrap.ps1 must run elevated (Administrator or SYSTEM)'
  }
}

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

function Invoke-DownloadWithRetry([string]$Url, [string]$OutFile, [int]$Attempts = 3, [int]$TimeoutSec = 180) {
  [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
  $lastErr = $null
  for ($i = 1; $i -le $Attempts; $i++) {
    try {
      Invoke-WebRequest -Uri $Url -OutFile $OutFile -UseBasicParsing -TimeoutSec $TimeoutSec
      return
    } catch {
      $lastErr = $_
      if ($i -lt $Attempts) {
        Start-Sleep -Seconds ($i * 2)
      }
    }
  }
  throw "Failed to download $Url after $Attempts attempts: $lastErr"
}

function Expand-ZipSafe([string]$ZipPath, [string]$DestinationDir, [string]$StripPrefix = '') {
  Add-Type -AssemblyName System.IO.Compression.FileSystem
  New-Item -ItemType Directory -Path $DestinationDir -Force | Out-Null
  $destFull = [System.IO.Path]::GetFullPath($DestinationDir).TrimEnd('\') + '\'
  $zip = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
  try {
    foreach ($entry in $zip.Entries) {
      $name = $entry.FullName.Replace('\', '/')
      if ($StripPrefix -and $name.StartsWith($StripPrefix)) {
        $name = $name.Substring($StripPrefix.Length)
      }
      if (-not $name -or $name.EndsWith('/')) { continue }
      if ($name.StartsWith('/') -or $name -match '(^|/)\.\.(/|$)' -or $name -match '^[A-Za-z]:') {
        throw "Unsafe zip entry path: $($entry.FullName)"
      }
      $targetPath = [System.IO.Path]::GetFullPath((Join-Path $DestinationDir ($name.Replace('/', '\'))))
      if (-not $targetPath.StartsWith($destFull, [StringComparison]::OrdinalIgnoreCase)) {
        throw "Zip entry escapes destination directory: $($entry.FullName)"
      }
      $parent = Split-Path -Parent $targetPath
      if (-not (Test-Path -LiteralPath $parent -PathType Container)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
      }
      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $targetPath, $true)
    }
  } finally {
    $zip.Dispose()
  }
}

function Wait-NamedPipe([string]$Name, [int]$TimeoutMs = 15000) {
  $sw = [System.Diagnostics.Stopwatch]::StartNew()
  while ($sw.ElapsedMilliseconds -lt $TimeoutMs) {
    $client = $null
    try {
      $client = New-Object System.IO.Pipes.NamedPipeClientStream('.', $Name, [System.IO.Pipes.PipeDirection]::InOut)
      $client.Connect(300)
      return $true
    } catch {
      Start-Sleep -Milliseconds 150
    } finally {
      if ($client) { $client.Dispose() }
    }
  }
  return $false
}

function Ensure-PinnedNode([string]$ToolsDir, [string]$TmpDir, [string]$LocalArchive) {
  $nodeDir  = Join-Path $ToolsDir 'node'
  $nodeExe  = Join-Path $nodeDir 'node.exe'
  $metaFile = Join-Path $nodeDir '.node-version.json'

  if ((Test-Path -LiteralPath $nodeExe -PathType Leaf) -and (Test-Path -LiteralPath $metaFile -PathType Leaf)) {
    try {
      $meta = Get-Content -LiteralPath $metaFile -Raw | ConvertFrom-Json
      if ($meta.version -eq $NodeVersion -and $meta.archive_sha256 -eq $NodeSha256 -and (Get-Sha256Lower $nodeExe) -eq $meta.node_exe_sha256) {
        return $meta
      }
    } catch {}
  }

  $zipFile = Join-Path $TmpDir $NodeAsset
  if ($LocalArchive -and (Test-Path -LiteralPath $LocalArchive -PathType Leaf)) {
    Copy-Item -LiteralPath $LocalArchive -Destination $zipFile -Force
  } else {
    Invoke-DownloadWithRetry -Url $NodeUrl -OutFile $zipFile
  }

  $actual = Get-Sha256Lower $zipFile
  if ($actual -ne $NodeSha256) {
    throw "Node.js archive SHA-256 mismatch: expected $NodeSha256, got $actual"
  }

  $stage = Join-Path $TmpDir 'node-stage'
  Expand-ZipSafe -ZipPath $zipFile -DestinationDir $stage -StripPrefix "node-v$NodeVersion-win-x64/"
  if (-not (Test-Path -LiteralPath (Join-Path $stage 'node.exe') -PathType Leaf)) {
    throw "Extracted Node.js archive missing node.exe"
  }

  if (Test-Path -LiteralPath $nodeDir) {
    Remove-Item -LiteralPath $nodeDir -Recurse -Force
  }
  New-Item -ItemType Directory -Path $ToolsDir -Force | Out-Null
  Move-Item -LiteralPath $stage -Destination $nodeDir

  $reportedVersion = (& $nodeExe -v).Trim()
  if ($reportedVersion -ne "v$NodeVersion") {
    throw "Bootstrapped node.exe version mismatch: expected v$NodeVersion, got $reportedVersion"
  }

  $metaObj = [ordered]@{
    version         = $NodeVersion
    asset           = $NodeAsset
    url             = $NodeUrl
    archive_sha256  = $NodeSha256
    node_exe        = $nodeExe
    node_exe_sha256 = (Get-Sha256Lower $nodeExe)
    reported        = $reportedVersion
    installed_at    = (Get-Date).ToUniversalTime().ToString('o')
  }
  $metaObj | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $metaFile -Encoding UTF8
  return $metaObj
}

function Ensure-PinnedGit([string]$ToolsDir, [string]$TmpDir, [string]$LocalArchive) {
  $gitDir   = Join-Path $ToolsDir 'git'
  $gitExe   = Join-Path $gitDir 'cmd\git.exe'
  $metaFile = Join-Path $gitDir '.git-version.json'

  if ((Test-Path -LiteralPath $gitExe -PathType Leaf) -and (Test-Path -LiteralPath $metaFile -PathType Leaf)) {
    try {
      $meta = Get-Content -LiteralPath $metaFile -Raw | ConvertFrom-Json
      if ($meta.version -eq $GitVersion -and $meta.archive_sha256 -eq $GitSha256 -and (Get-Sha256Lower $gitExe) -eq $meta.git_exe_sha256) {
        return $meta
      }
    } catch {}
  }

  $gitWork = Join-Path $TmpDir 'git-sfx'
  New-Item -ItemType Directory -Path $gitWork -Force | Out-Null
  $sfxFile = Join-Path $gitWork $GitAsset
  if ($LocalArchive -and (Test-Path -LiteralPath $LocalArchive -PathType Leaf)) {
    Copy-Item -LiteralPath $LocalArchive -Destination $sfxFile -Force
  } else {
    Invoke-DownloadWithRetry -Url $GitUrl -OutFile $sfxFile -TimeoutSec 240
  }

  $actual = Get-Sha256Lower $sfxFile
  if ($actual -ne $GitSha256) {
    throw "Git for Windows archive SHA-256 mismatch: expected $GitSha256, got $actual"
  }

  $stage = Join-Path $gitWork 'git-stage'
  New-Item -ItemType Directory -Path $stage -Force | Out-Null
  # PortableGit embeds 7zS.sfx with InstallPath="%%S\\PortableGit" (extracts next to the .exe)
  # and honors -y -gm2 for fully silent headless extraction.
  $proc = Start-Process -FilePath $sfxFile -WorkingDirectory $gitWork -ArgumentList @('-y', '-gm2', "-o$stage") -Wait -NoNewWindow -PassThru
  if ($proc.ExitCode -ne 0) {
    throw "PortableGit extraction failed with exit code $($proc.ExitCode)"
  }

  $extractedRoot = $null
  foreach ($cand in @($stage, (Join-Path $gitWork 'PortableGit'))) {
    if (Test-Path -LiteralPath (Join-Path $cand 'cmd\git.exe') -PathType Leaf) {
      $extractedRoot = $cand
      break
    }
  }
  if (-not $extractedRoot) {
    $foundGit = Get-ChildItem -LiteralPath $gitWork -Filter 'git.exe' -Recurse -File -ErrorAction SilentlyContinue |
      Where-Object { $_.Directory.Name -eq 'cmd' } | Select-Object -First 1
    if ($foundGit) {
      $extractedRoot = Split-Path -Parent $foundGit.Directory.FullName
    }
  }
  if (-not $extractedRoot) {
    $tree = (Get-ChildItem -LiteralPath $gitWork -Depth 2 -ErrorAction SilentlyContinue | ForEach-Object { $_.FullName }) -join '; '
    throw "Extracted Git for Windows missing cmd\git.exe (contents under ${gitWork}: $tree)"
  }

  $httpBackend = Get-ChildItem -LiteralPath $extractedRoot -Filter 'git-http-backend.exe' -Recurse -File -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $httpBackend) {
    throw "Extracted Git for Windows missing git-http-backend.exe"
  }

  if (Test-Path -LiteralPath $gitDir) {
    Remove-Item -LiteralPath $gitDir -Recurse -Force
  }
  New-Item -ItemType Directory -Path $ToolsDir -Force | Out-Null
  Move-Item -LiteralPath $extractedRoot -Destination $gitDir

  $postInstall = Join-Path $gitDir 'post-install.bat'
  $gitBash = Join-Path $gitDir 'git-bash.exe'
  if ((Test-Path -LiteralPath $postInstall -PathType Leaf) -and (Test-Path -LiteralPath $gitBash -PathType Leaf)) {
    $pi = Start-Process -FilePath $gitBash -WorkingDirectory $gitDir -ArgumentList @('--no-needs-console', '--hide', '--no-cd', '--command=post-install.bat') -Wait -NoNewWindow -PassThru
    if ($pi.ExitCode -ne 0) {
      throw "PortableGit post-install.bat failed with exit code $($pi.ExitCode)"
    }
  }

  $reportedVersion = (& $gitExe --version).Trim()
  try {
    & $gitExe config --system core.autocrlf false | Out-Null
    & $gitExe config --system core.longpaths true | Out-Null
  } catch {
    # Best effort if system gitconfig is read-only.
  }

  $metaObj = [ordered]@{
    version        = $GitVersion
    asset          = $GitAsset
    url            = $GitUrl
    archive_sha256 = $GitSha256
    git_exe        = $gitExe
    git_exe_sha256 = (Get-Sha256Lower $gitExe)
    reported       = $reportedVersion
    installed_at   = (Get-Date).ToUniversalTime().ToString('o')
  }
  $metaObj | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $metaFile -Encoding UTF8
  return $metaObj
}

function Prepend-PathEntries([string[]]$Dirs, [switch]$UpdateMachine) {
  $cleanDirs = @($Dirs | Where-Object { $_ } | ForEach-Object { $_.TrimEnd('\') })
  $curEntries = @()
  if ($env:PATH) { $curEntries = @($env:PATH.Split(';') | Where-Object { $_ -ne '' }) }
  $filteredCur = @($curEntries | Where-Object {
    $norm = $_.TrimEnd('\').ToLowerInvariant()
    -not ($cleanDirs | Where-Object { $_.ToLowerInvariant() -eq $norm })
  })
  $env:PATH = (($cleanDirs + $filteredCur) -join ';')

  if ($UpdateMachine) {
    $mPath = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $mEntries = @()
    if ($mPath) { $mEntries = @($mPath.Split(';') | Where-Object { $_ -ne '' }) }
    $filteredM = @($mEntries | Where-Object {
      $norm = $_.TrimEnd('\').ToLowerInvariant()
      -not ($cleanDirs | Where-Object { $_.ToLowerInvariant() -eq $norm })
    })
    [Environment]::SetEnvironmentVariable('Path', (($cleanDirs + $filteredM) -join ';'), 'Machine')
  }
}

Assert-Elevated

if (-not $Artifact -or -not ($Artifact -match '^sha256:[0-9a-f]{64}$')) {
  throw "Invalid -Artifact digest (expected sha256:<64-hex>): $Artifact"
}
if (-not $BundlePath -and -not $BundleUrl) {
  throw 'Either -BundlePath or -BundleUrl must be provided'
}

$AgentRoot    = Join-Path $DataRoot 'agent'
$BinDir       = Join-Path $DataRoot 'bin'
$ToolsDir     = Join-Path $DataRoot 'tools'
$LayersDir    = Join-Path $DataRoot 'layers'
$LogsDir      = Join-Path $DataRoot 'logs\layers'
$RunLayers    = Join-Path $DataRoot 'run\layers'
$RunDesktop   = Join-Path $DataRoot 'run\desktop'
$AgentHome    = Join-Path $DataRoot 'homes\agent'
$SkillsDir    = Join-Path $DataRoot 'skills\computer-use'
$MarkerPath   = Join-Path $AgentRoot '.windows-artifact'
$ReceiptPath  = Join-Path $LayersDir 'agent-runtime.json'

# D10 never-reinstall invariant: never replace a bound Windows worker artifact.
if (Test-Path -LiteralPath $MarkerPath -PathType Leaf) {
  $bound = (Get-Content -LiteralPath $MarkerPath -Raw).Trim()
  if ($bound -ne $Artifact) {
    throw "Refusing to replace a bound Windows worker artifact (bound=$bound, requested=$Artifact)"
  }
  @{
    status   = 'already_bootstrapped'
    artifact = $bound
    data_root = $DataRoot
    node_exe = (Join-Path $ToolsDir 'node\node.exe')
    git_exe  = (Join-Path $ToolsDir 'git\cmd\git.exe')
  } | ConvertTo-Json -Depth 4
  exit 0
}

foreach ($d in @($DataRoot, $BinDir, $ToolsDir, $LayersDir, $LogsDir, $RunLayers, $RunDesktop, $AgentHome, $SkillsDir, 'C:\workspace\repo')) {
  New-Item -ItemType Directory -Path $d -Force | Out-Null
}

$tmpDir = Join-Path $DataRoot ('.bootstrap-tmp-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $tmpDir -Force | Out-Null

try {
  # 1. Obtain and SHA-256 verify the Windows worker bundle ZIP.
  $bundleZip = Join-Path $tmpDir 'windows-worker-bundle.zip'
  if ($BundlePath) {
    if (-not (Test-Path -LiteralPath $BundlePath -PathType Leaf)) {
      throw "BundlePath does not exist: $BundlePath"
    }
    Copy-Item -LiteralPath $BundlePath -Destination $bundleZip -Force
  } else {
    Invoke-DownloadWithRetry -Url $BundleUrl -OutFile $bundleZip -TimeoutSec 240
  }

  $bundleActual = 'sha256:' + (Get-Sha256Lower $bundleZip)
  if ($bundleActual -ne $Artifact) {
    throw "Unverified Windows worker bundle: expected $Artifact, got $bundleActual"
  }

  # 2. Extract bundle safely and verify required entries.
  $bundleStage = Join-Path $tmpDir 'bundle-stage'
  Expand-ZipSafe -ZipPath $bundleZip -DestinationDir $bundleStage
  $requiredEntries = @(
    'bundle-manifest.json',
    'agent\runtime-manifest.json',
    'bin\PuppyOneTaskHelper.exe',
    'bin\puppyone-stream.exe',
    'bin\cua-driver.cmd',
    'bin\cua-driver-win.mjs',
    'bin\puppyone-desktop.cmd',
    'bin\puppyone-chromium.cmd',
    'skills\computer-use\SKILL.windows.md'
  )
  foreach ($rel in $requiredEntries) {
    if (-not (Test-Path -LiteralPath (Join-Path $bundleStage $rel) -PathType Leaf)) {
      throw "Incomplete Windows worker bundle: missing $rel"
    }
  }

  # 3. Install checksum-pinned Node.js 22 and Git for Windows on this clean machine.
  $nodeMeta = Ensure-PinnedNode -ToolsDir $ToolsDir -TmpDir $tmpDir -LocalArchive $NodeArchivePath
  $gitMeta  = Ensure-PinnedGit  -ToolsDir $ToolsDir -TmpDir $tmpDir -LocalArchive $GitArchivePath

  # 4. Stage worker tree, native binaries, wrappers, and skill asset into D3 layout.
  if (Test-Path -LiteralPath $AgentRoot) {
    Remove-Item -LiteralPath $AgentRoot -Recurse -Force
  }
  Move-Item -LiteralPath (Join-Path $bundleStage 'agent') -Destination $AgentRoot
  Copy-Item -LiteralPath (Join-Path $bundleStage 'bundle-manifest.json') -Destination (Join-Path $AgentRoot 'bundle-manifest.json') -Force

  Get-ChildItem -LiteralPath (Join-Path $bundleStage 'bin') -File | ForEach-Object {
    Copy-Item -LiteralPath $_.FullName -Destination (Join-Path $BinDir $_.Name) -Force
  }
  Copy-Item -LiteralPath (Join-Path $bundleStage 'skills\computer-use\SKILL.windows.md') -Destination (Join-Path $SkillsDir 'SKILL.md') -Force

  # New bundles pair the executable with its matching entry. Keep existing user
  # skills and receipts intact. Never use the installer's own LocalSystem home.
  if (Test-Path -LiteralPath (Join-Path $bundleStage 'bin\puppyone.exe') -PathType Leaf) {
    $skillSource = Join-Path $bundleStage 'skills\puppyone'
    foreach ($item in @('SKILL.md', 'references\setup.md')) {
      if (!(Test-Path -LiteralPath (Join-Path $skillSource $item) -PathType Leaf)) {
        throw "PuppyOne CLI bundle lacks $item"
      }
    }
    foreach ($hostDir in @('.agents', '.claude')) {
      $root = Join-Path $AgentHome $hostDir
      $parent = Join-Path $root 'skills'
      $target = Join-Path $parent 'puppyone'
      $receipt = Join-Path $root '.puppyone-skill-v1'
      foreach ($part in @($AgentHome, $root, $parent)) {
        if ((Test-Path -LiteralPath $part) -and ((Get-Item -LiteralPath $part -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
          throw "Refusing to install through a linked directory: $part"
        }
      }
      if ((Test-Path -LiteralPath $receipt) -or (Test-Path -LiteralPath $target)) { continue }
      New-Item -ItemType Directory -Path $parent -Force | Out-Null
      Copy-Item -LiteralPath $skillSource -Destination $target -Recurse -ErrorAction Stop
      New-Item -ItemType File -Path $receipt -ErrorAction Stop | Out-Null
    }
  }

  # 5. Prepend bootstrapped Node, Git, and PuppyOne bin to PATH (process + Machine).
  $pathAdditions = @(
    (Join-Path $ToolsDir 'node'),
    (Join-Path $ToolsDir 'git\cmd'),
    $BinDir
  )
  Prepend-PathEntries -Dirs $pathAdditions -UpdateMachine:(-not $SkipMachinePath)

  # 6. Register and start LocalSystem PuppyOneTaskHelper service from bundle-staged binary.
  $helperExe = Join-Path $BinDir 'PuppyOneTaskHelper.exe'
  $serviceStarted = $false
  if (-not $SkipServiceStart) {
    $scExe = Join-Path $env:SystemRoot 'System32\sc.exe'
    & $scExe stop $ServiceName 2>$null | Out-Null
    Start-Sleep -Milliseconds 300
    & $scExe delete $ServiceName 2>$null | Out-Null
    Start-Sleep -Milliseconds 300
    $scCreate = Start-Process -FilePath $scExe `
      -ArgumentList "create $ServiceName binPath= `"$helperExe`" start= auto obj= LocalSystem" `
      -RedirectStandardOutput (Join-Path $tmpDir 'sc-create.out') `
      -RedirectStandardError (Join-Path $tmpDir 'sc-create.err') `
      -Wait -NoNewWindow -PassThru
    if ($scCreate.ExitCode -ne 0) {
      $scErr = (Get-Content -LiteralPath (Join-Path $tmpDir 'sc-create.out') -Raw -ErrorAction SilentlyContinue) + (Get-Content -LiteralPath (Join-Path $tmpDir 'sc-create.err') -Raw -ErrorAction SilentlyContinue)
      throw "sc.exe create $ServiceName failed with exit code $($scCreate.ExitCode): $scErr"
    }
    $scStart = Start-Process -FilePath $scExe `
      -ArgumentList "start $ServiceName" `
      -RedirectStandardOutput (Join-Path $tmpDir 'sc-start.out') `
      -RedirectStandardError (Join-Path $tmpDir 'sc-start.err') `
      -Wait -NoNewWindow -PassThru
    if ($scStart.ExitCode -ne 0) {
      $scErr = (Get-Content -LiteralPath (Join-Path $tmpDir 'sc-start.out') -Raw -ErrorAction SilentlyContinue) + (Get-Content -LiteralPath (Join-Path $tmpDir 'sc-start.err') -Raw -ErrorAction SilentlyContinue)
      throw "sc.exe start $ServiceName failed with exit code $($scStart.ExitCode): $scErr"
    }
    if (-not (Wait-NamedPipe -Name $PipeName -TimeoutMs 15000)) {
      throw "PuppyOneTaskHelper named pipe \\.\pipe\$PipeName did not become ready"
    }
    $serviceStarted = $true
  }

  # 7. Write D10 artifact marker and agent-runtime.json layer receipt atomically.
  $finishedAt = (Get-Date).ToUniversalTime().ToString('yyyy-MM-ddTHH:mm:ssZ')
  $receiptObj = [ordered]@{
    id          = 'agent-runtime'
    version     = $Artifact
    state       = 'ready'
    finished_at = $finishedAt
    tools       = [ordered]@{
      node = [ordered]@{
        version        = $nodeMeta.version
        archive_sha256 = $nodeMeta.archive_sha256
        exe            = $nodeMeta.node_exe
      }
      git  = [ordered]@{
        version        = $gitMeta.version
        archive_sha256 = $gitMeta.archive_sha256
        exe            = $gitMeta.git_exe
      }
    }
  }
  $tmpReceipt = Join-Path $LayersDir ('.agent-runtime.json.tmp.' + $PID)
  $receiptObj | ConvertTo-Json -Depth 6 | Set-Content -LiteralPath $tmpReceipt -Encoding UTF8
  Move-Item -LiteralPath $tmpReceipt -Destination $ReceiptPath -Force

  Set-Content -LiteralPath $MarkerPath -Value $Artifact -Encoding UTF8

  [ordered]@{
    status          = 'bootstrapped'
    artifact        = $Artifact
    data_root       = $DataRoot
    node_exe        = $nodeMeta.node_exe
    node_version    = $nodeMeta.reported
    node_sha256     = $nodeMeta.archive_sha256
    git_exe         = $gitMeta.git_exe
    git_version     = $gitMeta.reported
    git_sha256      = $gitMeta.archive_sha256
    helper_exe      = $helperExe
    stream_exe      = (Join-Path $BinDir 'puppyone-stream.exe')
    service_started = $serviceStarted
    receipt_path    = $ReceiptPath
  } | ConvertTo-Json -Depth 6
} finally {
  Remove-Item -LiteralPath $tmpDir -Recurse -Force -ErrorAction SilentlyContinue
}
exit 0
