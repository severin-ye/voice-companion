param()

$ErrorActionPreference = 'Stop'
Write-Warning 'start-formal-web-fallback.ps1 已废弃：不再启动第二套服务。现在只允许网页版附着到已经校验的正式桌面实例。'
& (Join-Path $PSScriptRoot 'use-formal-runtime.ps1') -OpenBrowser
exit $LASTEXITCODE
