# What `cua-driver` means in PowerShell. Windows PowerShell drops the quotes inside a native
# program's arguments, so the JSON goes through stdin instead, as UTF-8 in both directions.
$OutputEncoding = [Text.UTF8Encoding]::new($false)
try { [Console]::OutputEncoding = $OutputEncoding } catch {}
$driver = Join-Path $PSScriptRoot 'cua-driver.exe'
$json, $rest = @($args).Where({ "$_" -match '^\s*\{' }, 'Split')
if ($json.Count -eq 1) { $json[0] | & $driver @rest }
elseif ($MyInvocation.ExpectingInput) { $input | & $driver @args }
else { & $driver @args }
exit $LASTEXITCODE
