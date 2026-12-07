param(
  [string]$FlutterRoot = "$env:USERPROFILE/.codex/sumoer-dev/flutter",
  [string]$MsvcRoot = 'C:/Program Files (x86)/Microsoft Visual Studio/2022/BuildTools/VC/Tools/MSVC/14.44.35207',
  [string]$SdkRoot = 'C:/Program Files (x86)/Windows Kits/10',
  [string]$SdkVersion = '10.0.26100.0'
)
$ErrorActionPreference = 'Stop'
# Owned scratch artifacts: this invocation only; no Flutter/Gradle build, COM
# activation, microphone access, registry, driver, or system setting changes.
# Keep the log/receipt for review; remove compiler outputs after completion.
$scratchRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '../../..'))
$scratch = Join-Path (Join-Path $scratchRoot '.runtime/native-audio') ('d25-native-audio-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $scratch | Out-Null
$log = Join-Path $scratch 'check.log'
$receipt = Join-Path $scratch 'result.json'
$compiler = Join-Path $MsvcRoot 'bin/Hostx64/x64/cl.exe'
$linker = Join-Path $MsvcRoot 'bin/Hostx64/x64/link.exe'
$includes = @(
  (Join-Path $MsvcRoot 'include'),
  (Join-Path $SdkRoot "Include/$SdkVersion/ucrt"),
  (Join-Path $SdkRoot "Include/$SdkVersion/shared"),
  (Join-Path $SdkRoot "Include/$SdkVersion/um"),
  (Join-Path $SdkRoot "Include/$SdkVersion/winrt"),
  (Join-Path $FlutterRoot 'engine/src/flutter/shell/platform/common/public'),
  (Join-Path $FlutterRoot 'engine/src/flutter/shell/platform/common/client_wrapper/include')
)
$flags = @('/nologo', '/std:c++17', '/EHsc', '/W4', '/WX', '/wd4100', '/Gy',
  '/DSUMOER_AUDIO_TESTING', '/DUNICODE', '/D_UNICODE', '/DNOMINMAX', '/D_HAS_EXCEPTIONS=0')
foreach ($include in $includes) { $flags += '/I' + $include }
$bridgeObject = Join-Path $scratch 'bridge.obj'
$testObject = Join-Path $scratch 'test.obj'
$codecObject = Join-Path $scratch 'codec.obj'
$coreObject = Join-Path $scratch 'core.obj'
$executable = Join-Path $scratch 'audio_pcm_test.exe'
$flutterRuntime = Join-Path $PSScriptRoot '../flutter/ephemeral'
if (!(Test-Path (Join-Path $flutterRuntime 'flutter_windows.dll.lib'))) { $flutterRuntime = Join-Path $FlutterRoot 'bin/cache/artifacts/engine/windows-x64' }
$result = [ordered]@{ owner = 'flutter_windows_audio'; scratch = $scratch; bridgeCompile = 'Not Run'; tests = 'Not Run'; hardware = 'Not Run'; outputsRemoved = $false }
try {
  & $compiler @flags /c ('/Fo' + $bridgeObject) (Join-Path $PSScriptRoot 'sumoer_audio.cpp') *> $log
  if ($LASTEXITCODE -ne 0) { throw "Bridge compile failed ($LASTEXITCODE)" }
  $result.bridgeCompile = 'PASS'
  & $compiler @flags /c ('/Fo' + $testObject) (Join-Path $PSScriptRoot 'audio_pcm_test.cpp') *>> $log
  if ($LASTEXITCODE -ne 0) { throw "Test compile failed ($LASTEXITCODE)" }
  & $compiler @flags /c ('/Fo' + $codecObject) (Join-Path $FlutterRoot 'engine/src/flutter/shell/platform/common/client_wrapper/standard_codec.cc') *>> $log
  if ($LASTEXITCODE -ne 0) { throw "Flutter codec compile failed ($LASTEXITCODE)" }
  & $compiler @flags /c ('/Fo' + $coreObject) (Join-Path $FlutterRoot 'engine/src/flutter/shell/platform/common/client_wrapper/core_implementations.cc') *>> $log
  if ($LASTEXITCODE -ne 0) { throw "Flutter wrapper core compile failed ($LASTEXITCODE)" }
  & $linker /nologo /OPT:REF /INCREMENTAL:NO ('/OUT:' + $executable) $testObject $bridgeObject $codecObject $coreObject `
    (Join-Path $flutterRuntime 'flutter_windows.dll.lib') `
    ole32.lib uuid.lib kernel32.lib user32.lib wmcodecdspuuid.lib dmoguids.lib strmiids.lib `
    ('/LIBPATH:' + (Join-Path $MsvcRoot 'lib/x64')) `
    ('/LIBPATH:' + (Join-Path $SdkRoot "Lib/$SdkVersion/um/x64")) `
    ('/LIBPATH:' + (Join-Path $SdkRoot "Lib/$SdkVersion/ucrt/x64")) *>> $log
  if ($LASTEXITCODE -ne 0) { throw "Test link failed ($LASTEXITCODE)" }
  $priorPath = $env:PATH
  $env:PATH = $flutterRuntime + ';' + $priorPath
  try { & $executable *>> $log } finally { $env:PATH = $priorPath }
  if ($LASTEXITCODE -ne 0) { throw "Native tests failed ($LASTEXITCODE)" }
  $result.tests = 'PASS'
} finally {
  # These are exact paths created above, never a recursive computed deletion.
  foreach ($artifact in @($bridgeObject, $testObject, $codecObject, $coreObject, $executable)) {
    if (Test-Path -LiteralPath $artifact) { Remove-Item -LiteralPath $artifact }
  }
  $result.outputsRemoved = -not ((Test-Path -LiteralPath $bridgeObject) -or
    (Test-Path -LiteralPath $testObject) -or (Test-Path -LiteralPath $codecObject) -or (Test-Path -LiteralPath $coreObject) -or
    (Test-Path -LiteralPath $executable))
  $result | ConvertTo-Json | Set-Content -LiteralPath $receipt -Encoding utf8
  Write-Output "Native audio evidence: $receipt"
  Get-Content -LiteralPath $log
}
