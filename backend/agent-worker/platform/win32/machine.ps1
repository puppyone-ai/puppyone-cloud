<#
.SYNOPSIS
  Boot service of a Windows Cloud Computer: the file service and the outbound tunnel.
.DESCRIPTION
  -Install registers the SYSTEM startup task (baked into the machine image).
  -Configure reads the boot settings as JSON on stdin, stores them where only SYSTEM and
  Administrators can read, and restarts the task. Without a switch it is the task itself.
#>
[CmdletBinding()]
param([switch]$Install, [switch]$Configure)
$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
if (-not ($identity.IsSystem -or [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator))) { throw 'machine.ps1 must run elevated' }
$name = 'PuppyOneMachine'
$agent = Split-Path (Split-Path $PSScriptRoot)
$root = Split-Path $agent
$dir = Join-Path $root 'run\machine'
$settingsFile = Join-Path $dir 'settings.json'

if ($Install) {
  $shell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
  $action = New-ScheduledTaskAction -Execute $shell -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$PSCommandPath`""
  $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-18' -LogonType ServiceAccount -RunLevel Highest
  $options = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
  Register-ScheduledTask -TaskName $name -Action $action -Trigger (New-ScheduledTaskTrigger -AtStartup) -Principal $principal -Settings $options -Force | Out-Null
  exit 0
}

if ($Configure) {
  $text = [Console]::In.ReadToEnd()
  $text | ConvertFrom-Json | Out-Null
  if (-not (Test-Path -LiteralPath $dir)) { New-Item -ItemType Directory -Path $dir | Out-Null }
  $acl = [Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true, $false)
  foreach ($id in 'S-1-5-18', 'S-1-5-32-544') {
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($id), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
  }
  Set-Acl -LiteralPath $dir -AclObject $acl
  [IO.File]::WriteAllText($settingsFile, $text)
  Stop-ScheduledTask -TaskName $name
  # Stopping the task ends its shell only; the service it started must not outlive it.
  Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*workbench-machine.mjs*' } |
    ForEach-Object { & taskkill.exe /PID $_.ProcessId /T /F | Out-Null }
  Start-ScheduledTask -TaskName $name
  exit 0
}

# An image has no settings until its provider hands the new computer its own.
if (-not (Test-Path -LiteralPath $settingsFile)) { exit 0 }
$settings = [IO.File]::ReadAllText($settingsFile) | ConvertFrom-Json
foreach ($item in $settings.PSObject.Properties) {
  if ($item.Name -notmatch '^PUPPYONE_[A-Z_]+$') { throw 'Unexpected machine setting' }
  [Environment]::SetEnvironmentVariable($item.Name, [string]$item.Value, 'Process')
}
& (Join-Path $root 'tools\node\node.exe') (Join-Path $agent 'workbench-machine.mjs')
exit $LASTEXITCODE
