# Administrator-owned inbox under the protected installation root. Only the named
# interactive account may read it and remove the spent code; it cannot redirect writes.
$ErrorActionPreference = 'Stop'
$payload = [Console]::In.ReadToEnd() | ConvertFrom-Json
$sid = [Security.Principal.SecurityIdentifier]::new($env:PUPPYONE_HOST_USER_SID)
if (-not $sid.IsAccountSid()) { throw 'Host account SID required' }
$root = Split-Path (Split-Path (Split-Path $PSScriptRoot))
$dir = Join-Path $root 'host-enrollment'
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))
$acl.SetAccessRuleProtection($true, $false)
foreach ($id in @('S-1-5-18', 'S-1-5-32-544', $sid.Value)) {
  $rights = if ($id -eq $sid.Value) { 'ReadAndExecute' } else { 'FullControl' }
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new(
    [Security.Principal.SecurityIdentifier]::new($id), $rights, 'ContainerInherit,ObjectInherit', 'None', 'Allow'))
}
if (-not (Test-Path -LiteralPath $dir)) {
  $info = [IO.DirectoryInfo]::new($dir)
  if ($PSVersionTable.PSVersion.Major -ge 7) { [IO.FileSystemAclExtensions]::Create($info, $acl) }
  else { $info.Create($acl) }
}
$item = Get-Item -LiteralPath $dir -Force
if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'Invalid Host inbox' }
$existing = Get-Acl -LiteralPath $dir
if ($existing.GetOwner([Security.Principal.SecurityIdentifier]).Value -notin @('S-1-5-18','S-1-5-32-544')) { throw 'Untrusted Host inbox' }
# Never widen a previous user's permissions, even on a rejected retry.
if ($existing.GetSecurityDescriptorSddlForm('Access') -cne $acl.GetSecurityDescriptorSddlForm('Access')) {
  throw 'Unexpected Host inbox ACL or account change'
}
$owner = Join-Path $dir 'owner'
$deployment = Join-Path $dir 'deployment'
$code = Join-Path $dir 'enroll-code'
function Write-New([string]$path, [string]$value) {
  $stream = [IO.File]::Open($path, 'CreateNew', 'Write', 'None')
  try { $bytes = [Text.Encoding]::UTF8.GetBytes($value); $stream.Write($bytes, 0, $bytes.Length) }
  finally { $stream.Dispose() }
}
foreach ($pair in @(@($owner, $sid.Value), @($deployment, $payload.deployment))) {
  if (-not [IO.File]::Exists($pair[0])) { Write-New $pair[0] $pair[1] }
  if ([IO.File]::ReadAllText($pair[0]) -cne $pair[1]) { throw 'Rebinding requires a clean machine' }
}
$tmp = Join-Path $dir ([IO.Path]::GetRandomFileName())
try {
  Write-New $tmp $payload.code
  $fileAcl = Get-Acl -LiteralPath $tmp
  $fileAcl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'Delete', 'Allow'))
  Set-Acl -LiteralPath $tmp -AclObject $fileAcl
  if ([IO.File]::Exists($code)) { [IO.File]::Delete($code) }
  [IO.File]::Move($tmp, $code)
} finally { [IO.File]::Delete($tmp) }
