# One interactive account per VM. No stored password, no SYSTEM Agent process.
$ErrorActionPreference = 'Stop'
& (Join-Path $PSScriptRoot 'check.ps1') -AssetsOnly
$sid = [Security.Principal.SecurityIdentifier]::new($env:PUPPYONE_HOST_USER_SID)
$user = Get-LocalUser -SID $sid
if (-not $user.Enabled -or $sid.Value -match '-500$') { throw 'Non-admin Host account required' }
$agent = Split-Path (Split-Path $PSScriptRoot)
$launcher = Join-Path $agent 'platform\win32\host.ps1'
$pwsh = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$action = New-ScheduledTaskAction -Execute $pwsh -Argument "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$launcher`""
$principal = New-ScheduledTaskPrincipal -UserId $sid.Value -LogonType Interactive -RunLevel Limited
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $sid.Value
$settings = New-ScheduledTaskSettingsSet -MultipleInstances IgnoreNew -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$name = 'PuppyOneCloudHost'
Register-ScheduledTask -TaskName $name -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
Start-ScheduledTask -TaskName $name
