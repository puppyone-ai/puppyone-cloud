# Run inside a dedicated test desktop. Emits readiness only, never the screen.
param([Parameter(Mandatory)][string]$ExpectedSid, [Parameter(Mandatory)][int]$ExpectedSession)
$ErrorActionPreference = 'Stop'
$id = [Security.Principal.WindowsIdentity]::GetCurrent()
$session = [Diagnostics.Process]::GetCurrentProcess().SessionId
if ($session -le 0 -or $session -ne $ExpectedSession -or $id.User.Value -ne $ExpectedSid -or
    $id.IsSystem -or [Security.Principal.WindowsPrincipal]::new($id).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
  throw 'Wrong interactive account or session'
}
$bin = Join-Path $env:ProgramData 'PuppyOne\bin'
if ($env:PUPPYONE_CUA_SOCKET -or $env:PUPPYONE_CUA_BIN) { throw 'Unexpected driver override' }
Add-Type -AssemblyName System.Drawing
$shot = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString() + '.png')
try {
  & node.exe (Join-Path $bin 'cua-driver-win.mjs') call get_desktop_state '{}' --screenshot-out-file $shot *> $null
  if ($LASTEXITCODE -ne 0) { throw 'Desktop observation failed' }
  $image = [Drawing.Bitmap]::new($shot)
  try {
    $visible = $false
    for ($x = 0; $x -lt $image.Width; $x += 32) {
      for ($y = 0; $y -lt $image.Height; $y += 32) {
        if ($image.GetPixel($x,$y).GetBrightness() -gt 0.05) { $visible = $true; break }
      }
      if ($visible) { break }
    }
    if (-not $visible) { throw 'No visible desktop' }
    @{session=$session; driverReady=$true; width=$image.Width; height=$image.Height} | ConvertTo-Json -Compress
  } finally { $image.Dispose() }
} finally { [IO.File]::Delete($shot) }
