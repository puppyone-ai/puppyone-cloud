param([string]$AccountSid = '')
# Read-only, machine-level prerequisites. Never return user names or desktop data.
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class DesktopPreflight {
    [StructLayout(LayoutKind.Sequential)]
    struct Session { public int Id; public IntPtr Station; public int State; }
    [DllImport("wtsapi32.dll", EntryPoint="WTSEnumerateSessionsW")]
    static extern bool Enumerate(IntPtr server,int reserved,int version,out IntPtr entries,out int count);
    [DllImport("wtsapi32.dll", EntryPoint="WTSQuerySessionInformationW")]
    static extern bool Query(IntPtr server,int id,int kind,out IntPtr data,out int bytes);
    [DllImport("wtsapi32.dll", EntryPoint="WTSFreeMemory")]
    static extern void Free(IntPtr data);
    public static int ActiveUsers() {
        IntPtr entries; int count, active = 0;
        if (!Enumerate(IntPtr.Zero,0,1,out entries,out count)) throw new InvalidOperationException("WTS unavailable");
        try {
            for(int i=0;i<count;i++) {
                var s=(Session)Marshal.PtrToStructure(IntPtr.Add(entries,i*Marshal.SizeOf(typeof(Session))),typeof(Session));
                if (s.Id <= 0 || s.State != 0) continue;
                IntPtr data; int bytes;
                if (!Query(IntPtr.Zero,s.Id,5,out data,out bytes)) throw new InvalidOperationException("WTS query failed");
                try { if (bytes>2 && !String.IsNullOrEmpty(Marshal.PtrToStringUni(data))) active++; }
                finally { Free(data); }
            }
        } finally { Free(entries); }
        return active;
    }
}
'@
$bin = Join-Path $env:ProgramData 'PuppyOne\bin'
$missing = @(foreach ($file in @('puppyone-host.exe','puppyone-stream.exe','cua-driver.exe','cua-driver-win.mjs')) {
  if (-not (Test-Path -LiteralPath (Join-Path $bin $file) -PathType Leaf)) { $file }
})
$active = [DesktopPreflight]::ActiveUsers()
# With an expected account, only that account's own desktop shell counts, never another user's.
$accountSession = 0
if ($AccountSid) {
  $wanted = [Security.Principal.SecurityIdentifier]::new($AccountSid).Value
  foreach ($shell in Get-CimInstance Win32_Process -Filter "Name='explorer.exe'") {
    $owner = Invoke-CimMethod -InputObject $shell -MethodName GetOwnerSid
    if ($owner.Sid -eq $wanted -and $shell.SessionId -gt 0) { $accountSession = [int]$shell.SessionId; break }
  }
}
$ready = if ($AccountSid) { $accountSession -gt 0 } else { $active -gt 0 }
$stage = if ($missing.Count) { 'provisioning' } elseif (-not $ready) { 'sessionPreparing' } else { 'needsSeatVerification' }
@{activeUserSessions=$active; accountSession=$accountSession; missing=$missing; stage=$stage} | ConvertTo-Json -Compress
