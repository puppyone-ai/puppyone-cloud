<#
.SYNOPSIS
  Run one script file inside the unattended interactive desktop and return its output.
  Elevated caller only. No password is handled: the task runs with Interactive logon of the
  already signed-in desktop account, limited token.
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory)][string]$ScriptPath,
  [Parameter(Mandatory)][string]$AccountSid,
  [int]$TimeoutSec = 120
)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not ($identity.IsSystem -or [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))) { throw 'elevated caller required' }
$sid = [Security.Principal.SecurityIdentifier]::new($AccountSid)
if (-not (Test-Path -LiteralPath $ScriptPath -PathType Leaf)) { throw 'script not found' }
$signedIn = $false
foreach ($shell in Get-CimInstance Win32_Process -Filter "Name='explorer.exe'") {
  $owner = Invoke-CimMethod -InputObject $shell -MethodName GetOwnerSid
  if ($owner.Sid -eq $sid.Value -and $shell.SessionId -gt 0) { $signedIn = $true; break }
}
if (-not $signedIn) { throw 'the desktop account is not signed in' }
$work = Join-Path $env:ProgramData ('PuppyOne\run\desktop-jobs\' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work -Force | Out-Null
$acl = Get-Acl $work
$acl.SetAccessRuleProtection($true, $false)
foreach ($id in @('S-1-5-18', 'S-1-5-32-544')) {
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($id), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
}
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'Modify', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
Set-Acl -LiteralPath $work -AclObject $acl
$copy = Join-Path $work 'job.ps1'
Copy-Item -LiteralPath $ScriptPath -Destination $copy
$out = Join-Path $work 'output.txt'
$done = Join-Path $work 'done.txt'
$name = 'PuppyOneDesktopJob-' + (Split-Path $work -Leaf)
$wrapper = "`$code = 1; try { & '$copy' *> '$out'; `$code = if (`$null -ne `$LASTEXITCODE) { `$LASTEXITCODE } else { 0 } } catch { `$_ | Out-String | Add-Content -LiteralPath '$out' } finally { `$code | Set-Content -LiteralPath '$done' }"
$shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $shell -Argument ('-NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "' + $wrapper.Replace('"', '\"') + '"')
$principal = New-ScheduledTaskPrincipal -UserId $sid.Value -LogonType Interactive -RunLevel Limited
$settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::FromSeconds($TimeoutSec + 30)) -MultipleInstances IgnoreNew
try {
  Register-ScheduledTask -TaskName $name -Action $action -Principal $principal -Settings $settings | Out-Null
  Start-ScheduledTask -TaskName $name
  $deadline = (Get-Date).AddSeconds($TimeoutSec)
  while (-not (Test-Path -LiteralPath $done) -and (Get-Date) -lt $deadline) { Start-Sleep -Milliseconds 500 }
  $finished = Test-Path -LiteralPath $done
  $text = if (Test-Path -LiteralPath $out) { [IO.File]::ReadAllText($out) } else { '' }
  @{ finished = $finished; exit_code = $(if ($finished) { [int](Get-Content -LiteralPath $done) } else { $null }); output = $text } | ConvertTo-Json -Compress
} finally {
  Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
  Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
  Remove-Item -LiteralPath $work -Recurse -Force -ErrorAction SilentlyContinue
}
