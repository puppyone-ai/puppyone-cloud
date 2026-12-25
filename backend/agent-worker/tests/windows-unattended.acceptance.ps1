# Runs INSIDE the unattended interactive desktop (see platform/win32/run-in-desktop.ps1).
# Emits one JSON receipt on the last line and exits 0 only when every check passes.
# It uses no stored screenshots: pixel statistics come from images captured in this run.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [Text.Encoding]::UTF8
$OutputEncoding = [Text.Encoding]::UTF8
$data = Join-Path $env:ProgramData 'PuppyOne'
$env:Path = (Join-Path $data 'tools\node') + ';' + $env:Path
$cua = Join-Path $data 'bin\cua-driver-win.mjs'
$stream = Join-Path $data 'bin\puppyone-stream.exe'
Add-Type -AssemblyName System.Drawing

function Invoke-Cua([string]$Tool, [hashtable]$Arguments) {
  $Arguments['session'] = 'unattended-accept'
  $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { $raw = ($Arguments | ConvertTo-Json -Compress) | & node $cua call $Tool 2>&1 } finally { $ErrorActionPreference = $previous }
  $text = ($raw | Out-String)
  $start = $text.IndexOf('{')
  if ($start -lt 0) { throw "cua $Tool returned no JSON" }
  return $text.Substring($start) | ConvertFrom-Json
}

# Native stderr must not become a terminating error in Windows PowerShell 5.1.
function Capture-Desktop([string]$Path) {
  $previous = $ErrorActionPreference; $ErrorActionPreference = 'Continue'
  try { $null = '{}' | & node $cua call get_desktop_state --screenshot-out-file $Path 2>&1 } finally { $ErrorActionPreference = $previous }
}

function Get-PixelStats([string]$Path) {
  $image = [Drawing.Bitmap]::new($Path)
  try {
    $stepX = [Math]::Max(1, [int][Math]::Floor($image.Width / 64)); $stepY = [Math]::Max(1, [int][Math]::Floor($image.Height / 64))
    $samples = 0; $lit = 0; $colors = New-Object 'System.Collections.Generic.HashSet[int]'
    for ($y = 0; $y -lt $image.Height; $y += $stepY) {
      for ($x = 0; $x -lt $image.Width; $x += $stepX) {
        $c = $image.GetPixel($x, $y); $samples++
        if ($c.R -gt 4 -or $c.G -gt 4 -or $c.B -gt 4) { $lit++ }
        [void]$colors.Add(([int]$c.R -shl 16) -bor ([int]$c.G -shl 8) -bor [int]$c.B)
      }
    }
    return @{ width = $image.Width; height = $image.Height; sampled = $samples; non_black = $lit; unique_colors = $colors.Count }
  } finally { $image.Dispose() }
}

function Get-FrameFingerprint([string]$Path) {
  $image = [Drawing.Bitmap]::new($Path)
  try {
    $hash = [Security.Cryptography.SHA256]::Create(); $bytes = New-Object System.Collections.Generic.List[byte]
    for ($y = 0; $y -lt $image.Height; $y += 8) { for ($x = 0; $x -lt $image.Width; $x += 8) {
      $c = $image.GetPixel($x, $y); $bytes.Add($c.R); $bytes.Add($c.G); $bytes.Add($c.B) } }
    return [BitConverter]::ToString($hash.ComputeHash($bytes.ToArray())).Replace('-', '').Substring(0, 16)
  } finally { $image.Dispose() }
}

$receipt = [ordered]@{ checks = [ordered]@{} }
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
$isAdmin = [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
$receipt.identity = [ordered]@{ sid = $identity.User.Value; session = $session; admin = $isAdmin; system = $identity.IsSystem }
if ($identity.IsSystem -or $isAdmin -or $session -le 0) { throw 'not an unattended non-admin interactive desktop' }

# 1. A real, non-black desktop captured through the driver.
$before = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N') + '.png')
$after = $before.Replace('.png', '-after.png')
Capture-Desktop $before
if (-not (Test-Path $before)) { throw 'desktop screenshot was not written' }
$stats = Get-PixelStats $before
$receipt.checks.desktop_capture = [ordered]@{ ok = ($stats.non_black -gt 0 -and $stats.unique_colors -gt 3 -and $stats.width -ge 640); stats = $stats }

# 2. A real operation with read-back: type a random marker into Notepad.
Get-Process notepad -ErrorAction SilentlyContinue | Stop-Process -Force
$notepad = Start-Process notepad -PassThru
try {
  $window = $null
  for ($i = 0; $i -lt 20 -and -not $window; $i++) {
    Start-Sleep -Milliseconds 500
    $window = (Invoke-Cua 'list_windows' @{}).windows | Where-Object { $_.pid -eq $notepad.Id } | Select-Object -First 1
  }
  if (-not $window) { throw 'notepad window not found' }
  $state = Invoke-Cua 'get_window_state' @{ pid = [int]$window.pid; window_id = [int]$window.window_id }
  $edit = ($state.tree_markdown -split "`n") | Where-Object { $_ -match '^\s*- \[(\d+)\] Edit ' } | Select-Object -First 1
  if (-not $edit) { throw 'no editable control' }
  $index = [regex]::Match($edit, '\[(\d+)\]').Groups[1].Value
  $marker = 'po-' + [guid]::NewGuid().ToString('N').Substring(0, 12)
  $typed = Invoke-Cua 'type_text' @{ pid = [int]$window.pid; element_token = "$($state.snapshot_id):$index"; text = $marker }
  Start-Sleep -Milliseconds 800
  $read = Invoke-Cua 'get_window_state' @{ pid = [int]$window.pid; window_id = [int]$window.window_id }
  $readback = [bool]($read.tree_markdown -match [regex]::Escape($marker))
  Capture-Desktop $after
  $changed = (Get-FrameFingerprint $before) -ne (Get-FrameFingerprint $after)
  $receipt.checks.operation = [ordered]@{ ok = ($typed.effect -eq 'confirmed' -and $readback -and $changed); effect = $typed.effect; value_readback = $readback; frame_changed = $changed }
} finally { Stop-Process -Id $notepad.Id -Force -ErrorAction SilentlyContinue }

# 3. Real WebRTC loopback: RTP packets received, frames decoded, cursor moved by input injection.
$streamPng = $before.Replace('.png', '-stream.png')
$streamOut = $before.Replace('.png', '-stream.out'); $streamErr = $before.Replace('.png', '-stream.err')
$proc = Start-Process -FilePath $stream -ArgumentList '--loopback-verify', $streamPng -PassThru -WindowStyle Hidden `
  -RedirectStandardOutput $streamOut -RedirectStandardError $streamErr
$exited = $proc.WaitForExit(60000)
if (-not $exited) { Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue }
$streamExit = if ($exited) { $proc.ExitCode } else { $null }
$reportText = if (Test-Path $streamOut) { (Get-Content -LiteralPath $streamOut -Raw) } else { '' }
$report = $null
try { $report = $reportText.Substring($reportText.IndexOf('{')) | ConvertFrom-Json } catch { }
$streamOk = ($exited -and $report -and $report.ok -eq $true -and $report.rtp_packets_received -gt 0 -and
  $report.decoded_width -ge 16 -and $report.decoded_height -ge 16 -and $report.non_black_pixels -gt 0 -and $report.cursor_moved -eq $true)
$receipt.checks.streaming = [ordered]@{ ok = [bool]$streamOk; exit = $streamExit; report = $report }

foreach ($file in $before, $after, $streamPng, $streamOut, $streamErr) { Remove-Item -LiteralPath $file -Force -ErrorAction SilentlyContinue }
$receipt.passed = [bool](($receipt.checks.Values | Where-Object { -not $_.ok }).Count -eq 0)
'RECEIPT ' + ($receipt | ConvertTo-Json -Depth 6 -Compress)
exit $(if ($receipt.passed) { 0 } else { 1 })
