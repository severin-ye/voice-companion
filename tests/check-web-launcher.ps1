$ErrorActionPreference = 'Stop'
$launcher = Join-Path $PSScriptRoot '../scripts/use-formal-runtime.ps1'
# Integration check: start if needed, then verify repeated use keeps the same service.
$first = & $launcher -StartIfNeeded -Json | ConvertFrom-Json
$second = & $launcher -StartIfNeeded -Json | ConvertFrom-Json
if (-not $first.ok -or -not $second.ok -or $first.pid -ne $second.pid -or
    $first.dataIdentity -ne $second.dataIdentity -or $first.webUrl -ne $second.webUrl) {
  throw 'Web launcher failed to reuse the verified formal service.'
}
Write-Output 'Web launcher check passed: same PID, data identity and paired URL.'
