param([Parameter(Mandatory=$true)][string]$OutputDirectory, [switch]$Probe)
$ErrorActionPreference = 'Stop'
$client = (Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$vcvars = 'C:/Program Files (x86)/Microsoft Visual Studio/2022/BuildTools/VC/Auxiliary/Build/vcvars64.bat'
if (-not (Test-Path -LiteralPath $vcvars)) { throw 'Existing VS2022 BuildTools is required; this script never installs it.' }
New-Item -ItemType Directory -Force -Path $OutputDirectory | Out-Null
$output = (Resolve-Path -LiteralPath $OutputDirectory).Path
$source = Join-Path $PSScriptRoot 'sumoer_bluetooth_native_test.cpp'
$native = Join-Path $client 'windows/runner/sumoer_bluetooth.cpp'
$wrapper = Join-Path $client 'windows/flutter/ephemeral/cpp_client_wrapper/include'
$ephemeral = Join-Path $client 'windows/flutter/ephemeral'
$batch = Join-Path $output 'compile.cmd'
$lines = @(
  '@echo off',
  "call `"$vcvars`" >nul",
  "cl /nologo /std:c++17 /EHsc /W4 /WX /DUNICODE /D_UNICODE /DNOMINMAX /c /I`"$wrapper`" /I`"$ephemeral`" `"$native`" /Fo`"$output/bridge.obj`"",
  'if errorlevel 1 exit /b %errorlevel%',
  "cl /nologo /std:c++17 /EHsc /W4 /WX /DUNICODE /D_UNICODE /DNOMINMAX `"$source`" /Fo`"$output/test.obj`" /Fe`"$output/native-test.exe`" /link Ws2_32.lib bthprops.lib user32.lib",
  'exit /b %errorlevel%'
)
[IO.File]::WriteAllLines($batch, $lines, [Text.Encoding]::Default)
& cmd.exe /d /c "`"$batch`"" 2>&1 | Tee-Object -FilePath (Join-Path $output 'compile.log')
if ($LASTEXITCODE -ne 0) { throw "Native compile failed ($LASTEXITCODE)" }
& (Join-Path $output 'native-test.exe') 2>&1 | Tee-Object -FilePath (Join-Path $output 'protocol.log')
if ($LASTEXITCODE -ne 0) { throw "Native protocol checks failed ($LASTEXITCODE)" }
if ($Probe) {
  & (Join-Path $output 'native-test.exe') --probe 2>&1 | Tee-Object -FilePath (Join-Path $output 'probe.log')
  if ($LASTEXITCODE -ne 0) { throw "Native probe failed ($LASTEXITCODE)" }
}
