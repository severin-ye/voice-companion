param([ValidateSet('Debug','Release')][string]$Configuration='Release')
$ErrorActionPreference='Stop'
. (Join-Path $PSScriptRoot 'gstack-check.ps1')
$taskRoot=Split-Path $PSScriptRoot -Parent
Push-Location $taskRoot
try {
  if (!$env:JAVA_HOME -or !(Test-Path -LiteralPath (Join-Path $env:JAVA_HOME 'bin/java.exe'))) { throw 'Set JAVA_HOME to JDK17 before building Android.' }
  if (!$env:ANDROID_HOME -and !$env:ANDROID_SDK_ROOT) { throw 'Set ANDROID_HOME or ANDROID_SDK_ROOT to an installed Android SDK.' }
  & node (Join-Path $PSScriptRoot 'prepare-android-assets.mjs')
  if ($LASTEXITCODE -ne 0) { throw 'Android asset preparation failed.' }
  $taskGradle=if($env:SUMOER_GRADLE_HOME) { Join-Path $env:SUMOER_GRADLE_HOME 'bin/gradle.bat' } else { Join-Path $taskRoot 'android/gradlew.bat' }
  $quotedGradle=$taskGradle.Replace("'","''")
  $quotedAndroid=(Join-Path $taskRoot 'android').Replace("'","''")
  Invoke-GstackCheck -Label "sumoer-android-$Configuration-unit" -Command "& '$quotedGradle' -p '$quotedAndroid' :app:test${Configuration}UnitTest --no-daemon --max-workers=2"
  & $taskGradle -p (Join-Path $taskRoot 'android') ":app:assemble${Configuration}" --no-daemon --max-workers=2
  if ($LASTEXITCODE -ne 0) { throw 'Android packaging failed.' }
  $taskVersion=(Get-Content (Join-Path $taskRoot 'package.json') -Raw | ConvertFrom-Json).version
  $taskVariant=$Configuration.ToLowerInvariant()
  $taskApk=Join-Path $taskRoot "android/app/build/outputs/apk/$taskVariant/app-$taskVariant.apk"
  if (!(Test-Path -LiteralPath $taskApk)) { throw 'A signed installable APK was not produced.' }
  $taskOutput=Join-Path $taskRoot 'release'
  New-Item -ItemType Directory -Force $taskOutput | Out-Null
  $taskTarget=Join-Path $taskOutput "语音陪伴助手 Android $taskVersion $Configuration.apk"
  Copy-Item -LiteralPath $taskApk -Destination $taskTarget
  Get-FileHash -LiteralPath $taskTarget -Algorithm SHA256 | Format-List
} finally { Pop-Location }
