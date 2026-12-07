param([ValidateSet('Windows','Android','All')][string]$Platform='All', [string]$ToolRoot="$env:USERPROFILE/.codex/sumoer-dev", [switch]$PackageOnly, [switch]$BuildOnly)
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'gstack-check.ps1')
$taskRoot=[IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..'))
$flutter=Join-Path $ToolRoot 'flutter/bin/flutter.bat'
$env:ANDROID_HOME=Join-Path $ToolRoot 'android-sdk'
$env:JAVA_HOME=Join-Path $ToolRoot 'jdk17'
$env:GRADLE_USER_HOME=Join-Path $ToolRoot 'gradle-home'
function Assert-NativeExit([string]$Step) { if($LASTEXITCODE -ne 0) { throw "$Step failed: $LASTEXITCODE" } }
Push-Location $taskRoot
try {
  $env:SUMOER_EASYTIER_ROOT=Join-Path $ToolRoot 'easytier/2.6.4'
  & node scripts/prepare-easytier.mjs --platform $Platform --runtime-root $env:SUMOER_EASYTIER_ROOT; Assert-NativeExit 'EasyTier preparation'
  & node scripts/sync-flutter-version.mjs; Assert-NativeExit 'Version sync'
  $version=(Get-Content package.json -Raw | ConvertFrom-Json).version
  if(!$PackageOnly) {
  Invoke-GstackCheck -Label 'sumoer-typecheck' -Command 'npm.cmd run typecheck'
  & npm run build:server; Assert-NativeExit 'Backend build'
  Push-Location client
  try {
    & $flutter pub get; Assert-NativeExit 'Flutter dependencies'
    Invoke-GstackCheck -Label 'sumoer-flutter-analysis' -Command 'node ../scripts/analyze-flutter.mjs'
    $quotedFlutter=$flutter.Replace("'","''")
    Invoke-GstackCheck -Label 'sumoer-flutter-tests' -Command "& '$quotedFlutter' test --no-pub --concurrency=2"
    # The SDK regenerates mode-specific registrants only with pub enabled.
    # --no-pub can leave debug integration-test registration in a release build.
    if($Platform -in @('Windows','All')) {
      # Run the actual Windows renderer in a separate, backend-free test app.
      # The data-root argument isolates its native single-instance window mutex.
      & $flutter drive -d windows --profile --target integration_test/memory_render_windows_test.dart --driver test_driver/integration_driver.dart --dart-entrypoint-args=--background "--dart-entrypoint-args=--sumoer-user-data-dir=$taskRoot/.runtime/windows-memory-render/build-gate"
      Assert-NativeExit 'Native Windows memory render gate'
      $flutterIdentity = & $flutter --version --machine; Assert-NativeExit 'Flutter SDK identity'
      $flutterIdentity | & node ../scripts/windows-build-provenance.mjs begin; Assert-NativeExit 'Windows build input capture'
      & $flutter build windows --release --target lib/main.dart; Assert-NativeExit 'Windows release'
      & node ../scripts/windows-build-provenance.mjs complete; Assert-NativeExit 'Windows build provenance'
    }
    if($Platform -in @('Android','All')) {
      $env:SUMOER_ANDROID_KEYSTORE="$env:LOCALAPPDATA/sumoer-companion-signing/android/sumoer-release.jks"
      $env:SUMOER_ANDROID_PASSWORD_FILE="$env:LOCALAPPDATA/sumoer-companion-signing/android/keystore-password.txt"
      & $flutter build apk --release --target lib/main.dart; Assert-NativeExit 'Signed Android release'
      & node ../scripts/verify-android-jni.mjs; Assert-NativeExit 'Release JNI contract'
      Push-Location android
      try {
        Invoke-GstackCheck -Label 'sumoer-android-jvm-lint' -Command '& ./gradlew.bat :app:testDebugUnitTest :app:lintRelease'
      } finally { Pop-Location }
    }
  } finally { Pop-Location }
  }
  # Validate before creating or modifying any candidate directory, including resume.
  $out=Join-Path $taskRoot "release/flutter-$version"
  if($Platform -in @('Windows','All')) {
    $provenanceArgs = @('scripts/windows-build-provenance.mjs', 'verify')
    if(!$BuildOnly) { $provenanceArgs += $out }
    & node @provenanceArgs; Assert-NativeExit 'Windows packaging source/payload verification'
  }
  if($BuildOnly) { return }
  if((Test-Path -LiteralPath $out) -and !$PackageOnly) { throw "Candidate directory already exists: $out. Use PackageOnly only to resume the same built candidate." }
  New-Item -ItemType Directory -Path $out -Force | Out-Null
  if($Platform -in @('Windows','All')) {
    Copy-Item -LiteralPath 'client/build/windows/sumoer-build-provenance.json' -Destination (Join-Path $out 'windows-build-provenance.json')
    $app=Join-Path $out 'app'
    $binary=Get-Item 'client/build/windows/x64/runner/Release/sumoer.exe'
    if(!$binary.VersionInfo.ProductVersion.StartsWith("$version+")) { throw 'Built Windows version does not match package.json' }
    New-Item -ItemType Directory -Path $app -Force | Out-Null
    Get-ChildItem 'client/build/windows/x64/runner/Release' | Copy-Item -Destination $app -Recurse -Force
    & node scripts/stage-flutter-backend.mjs (Join-Path $app 'backend') --resume; Assert-NativeExit 'Backend staging'
    & node scripts/write-flutter-agent-launcher.mjs $app; Assert-NativeExit 'Installed Agent entry staging'
    $zip=Join-Path $out "语音陪伴助手 $version Windows 便携版.zip"
    # One owned candidate archive; do not recurse through any user data.
    if(Test-Path -LiteralPath $zip) { Remove-Item -LiteralPath $zip }
    Add-Type -AssemblyName System.IO.Compression.FileSystem
    [IO.Compression.ZipFile]::CreateFromDirectory($app,$zip,[IO.Compression.CompressionLevel]::Optimal,$false)
    & node scripts/write-flutter-uninstall-manifest.mjs $app (Join-Path $out 'uninstall-payload.nsh'); Assert-NativeExit 'Uninstall manifest'
    $nsis=Get-ChildItem "$env:LOCALAPPDATA/electron-builder/Cache/nsis-*/**/makensis.exe" | Select-Object -First 1
    if(!$nsis) { throw 'Existing NSIS compiler not found; portable candidate remains available.' }
    & $nsis.FullName /INPUTCHARSET UTF8 "/DPRODUCT_VERSION=$version" "/DAPP_SOURCE=$app" "/DOUTPUT_DIR=$out" scripts/flutter-installer.nsi; Assert-NativeExit 'Windows installer'
  }
  if($Platform -in @('Android','All')) { Copy-Item -LiteralPath 'client/build/app/outputs/flutter-apk/app-release.apk' -Destination (Join-Path $out "语音陪伴助手 $version Android.apk") }
  Get-ChildItem -LiteralPath $out -File | Where-Object Name -ne 'artifact-hashes.json' | Get-FileHash -Algorithm SHA256 | Select-Object Path,Hash | ConvertTo-Json | Set-Content (Join-Path $out 'artifact-hashes.json') -Encoding utf8
} finally { Pop-Location }
