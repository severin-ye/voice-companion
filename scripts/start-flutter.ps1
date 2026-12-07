param([string]$Device='windows',[string]$ToolRoot="$env:USERPROFILE/.codex/sumoer-dev")
$ErrorActionPreference='Stop'
$taskRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
Push-Location $taskRoot
try {
  & node scripts/sync-flutter-version.mjs
  if($LASTEXITCODE -ne 0) { throw 'Version sync failed' }
  & npm run build:server
  if($LASTEXITCODE -ne 0) { throw 'Backend build failed' }
  $env:SUMOER_FLUTTER_BACKEND_ROOT=$taskRoot
  $env:ANDROID_HOME=Join-Path $ToolRoot 'android-sdk'
  $env:JAVA_HOME=Join-Path $ToolRoot 'jdk17'
  $env:GRADLE_USER_HOME=Join-Path $ToolRoot 'gradle-home'
  Set-Location client
  & (Join-Path $ToolRoot 'flutter/bin/flutter.bat') run -d $Device
  if($LASTEXITCODE -ne 0) { throw 'Flutter launch failed' }
} finally { Pop-Location }
