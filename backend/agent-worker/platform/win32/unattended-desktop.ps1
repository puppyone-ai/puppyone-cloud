<#
.SYNOPSIS
  Prepare an unattended interactive desktop: one non-admin local account that Windows logs
  into automatically at boot. Run elevated (Administrator or SYSTEM) on a bootstrapped VM.
.DESCRIPTION
  The password is random, never printed or written to a file, and stored only as the Winlogon
  LSA secret (the same location the Sysinternals Autologon tool uses). A plaintext
  DefaultPassword registry value is removed. Re-running rotates the password.
#>
[CmdletBinding()]
param(
  [ValidatePattern('^po_desktop_[a-z0-9]{1,8}$')]
  [string]$AccountName = 'po_desktop_1',
  [switch]$Restart
)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$admin = [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not ($admin -or $identity.IsSystem)) { throw 'unattended-desktop.ps1 must run elevated' }

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class PuppyOneLsaSecret {
  [StructLayout(LayoutKind.Sequential)] struct LsaString { public ushort Length; public ushort MaximumLength; public IntPtr Buffer; }
  [StructLayout(LayoutKind.Sequential)] struct LsaAttributes { public int Length; public IntPtr Root; public IntPtr Name; public uint Attributes; public IntPtr Descriptor; public IntPtr Quality; }
  [DllImport("advapi32.dll")] static extern uint LsaOpenPolicy(IntPtr system, ref LsaAttributes attributes, uint access, out IntPtr policy);
  [DllImport("advapi32.dll")] static extern uint LsaStorePrivateData(IntPtr policy, ref LsaString key, ref LsaString data);
  [DllImport("advapi32.dll")] static extern uint LsaClose(IntPtr policy);
  [DllImport("advapi32.dll")] static extern int LsaNtStatusToWinError(uint status);
  static LsaString Make(string value, out IntPtr memory) {
    memory = Marshal.StringToHGlobalUni(value);
    return new LsaString { Length = (ushort)(value.Length * 2), MaximumLength = (ushort)(value.Length * 2 + 2), Buffer = memory };
  }
  public static void Store(string name, string value) {
    var attributes = new LsaAttributes { Length = Marshal.SizeOf(typeof(LsaAttributes)) };
    IntPtr policy; uint status = LsaOpenPolicy(IntPtr.Zero, ref attributes, 0x20, out policy);
    if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status));
    IntPtr keyMemory = IntPtr.Zero, dataMemory = IntPtr.Zero;
    try {
      var key = Make(name, out keyMemory); var data = Make(value, out dataMemory);
      status = LsaStorePrivateData(policy, ref key, ref data);
      if (status != 0) throw new Win32Exception(LsaNtStatusToWinError(status));
    } finally {
      if (keyMemory != IntPtr.Zero) Marshal.FreeHGlobal(keyMemory);
      if (dataMemory != IntPtr.Zero) { Marshal.ZeroFreeGlobalAllocUnicode(dataMemory); }
      LsaClose(policy);
    }
  }
}
'@

function New-RandomSecret {
  $bytes = New-Object byte[] 30
  $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
  # Fixed class prefix satisfies any complexity policy; the rest is random.
  return 'Aa1!' + [Convert]::ToBase64String($bytes).Replace('+', 'x').Replace('/', 'y').Replace('=', 'z')
}

$secret = New-RandomSecret
$secure = ConvertTo-SecureString $secret -AsPlainText -Force
$existing = Get-LocalUser -Name $AccountName -ErrorAction SilentlyContinue
if ($existing) {
  Set-LocalUser -Name $AccountName -Password $secure
  Enable-LocalUser -Name $AccountName
} else {
  New-LocalUser -Name $AccountName -Password $secure -PasswordNeverExpires -UserMayNotChangePassword `
    -AccountNeverExpires -FullName 'PuppyOne unattended desktop' | Out-Null
}
$user = Get-LocalUser -Name $AccountName
if ($user.SID.Value -match '-500$') { throw 'The built-in Administrator is not allowed' }
foreach ($group in 'Administrators', 'Remote Desktop Users') {
  Remove-LocalGroupMember -Group $group -Member $AccountName -ErrorAction SilentlyContinue
}
# PuppyOneTasks (created by PuppyOneTaskHelper) is who may use the project's files. The Host
# and its Agents run as this account; a sign-in only carries groups it had before it began.
if (-not (Get-LocalGroup -Name 'PuppyOneTasks' -ErrorAction SilentlyContinue)) {
  New-LocalGroup -Name 'PuppyOneTasks' -Description 'PuppyOne isolated low-privilege task accounts' | Out-Null
}
foreach ($group in 'Users', 'PuppyOneTasks') {
  if (-not (Get-LocalGroupMember -Group $group -Member $AccountName -ErrorAction SilentlyContinue)) {
    Add-LocalGroupMember -Group $group -Member $AccountName
  }
}

$logon = 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion\Winlogon'
Set-ItemProperty -Path $logon -Name AutoAdminLogon -Value '1' -Type String
Set-ItemProperty -Path $logon -Name DefaultUserName -Value $AccountName -Type String
Set-ItemProperty -Path $logon -Name DefaultDomainName -Value $env:COMPUTERNAME -Type String
Remove-ItemProperty -Path $logon -Name DefaultPassword -ErrorAction SilentlyContinue
Remove-ItemProperty -Path $logon -Name AutoLogonCount -ErrorAction SilentlyContinue
[PuppyOneLsaSecret]::Store('DefaultPassword', $secret)
$secret = $null; $secure.Dispose()

# Keep the console desktop unlocked and awake without a person.
$policies = 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Policies\System'
Set-ItemProperty -Path $policies -Name DisableCAD -Value 1 -Type DWord
Set-ItemProperty -Path $policies -Name InactivityTimeoutSecs -Value 0 -Type DWord -ErrorAction SilentlyContinue
$personalization = 'HKLM:\SOFTWARE\Policies\Microsoft\Windows\Personalization'
if (-not (Test-Path -LiteralPath $personalization)) { New-Item -Path $personalization | Out-Null }
Set-ItemProperty -Path $personalization -Name NoLockScreen -Value 1 -Type DWord
if (-not (Test-Path -LiteralPath 'HKLM:\SOFTWARE\Microsoft\ServerManager')) { New-Item -Path 'HKLM:\SOFTWARE\Microsoft\ServerManager' | Out-Null }
Set-ItemProperty -Path 'HKLM:\SOFTWARE\Microsoft\ServerManager' -Name DoNotOpenServerManagerAtLogon -Value 1 -Type DWord
powercfg.exe /change monitor-timeout-ac 0 | Out-Null
powercfg.exe /change standby-timeout-ac 0 | Out-Null

@{ account = $AccountName; sid = $user.SID.Value; restart = [bool]$Restart } | ConvertTo-Json -Compress
if ($Restart) { Restart-Computer -Force }
