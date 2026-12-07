$ErrorActionPreference = "Stop"
# Start the installed Flutter application and attach only after identity checks.
# This entry never installs Electron, creates credentials or starts a second core.
& (Join-Path $PSScriptRoot 'use-formal-runtime.ps1') -StartIfNeeded -OpenBrowser
exit $LASTEXITCODE
