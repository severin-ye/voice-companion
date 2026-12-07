param(
  [Parameter(Mandatory=$true)][string]$BuildRoot,
  [Parameter(Mandatory=$true)][string]$NdkRoot,
  [Parameter(Mandatory=$true)][string]$RuntimeRoot,
  [ValidateSet('x86_64-linux-android','aarch64-linux-android')][string]$Target='x86_64-linux-android'
)
$ErrorActionPreference='Stop'
Copy-Item -LiteralPath "$BuildRoot/source.zip" -Destination "$RuntimeRoot/source.zip"
$abi=if($Target -eq 'aarch64-linux-android') {'arm64-v8a'} else {'x86_64'}
$out=Join-Path $RuntimeRoot "android/$abi"
New-Item -ItemType Directory -Force -Path $out | Out-Null
Copy-Item -LiteralPath "$BuildRoot/target/$Target/release/easytier-core" -Destination "$out/libeasytier.so"
& "$NdkRoot/toolchains/llvm/prebuilt/windows-x86_64/bin/llvm-readelf.exe" --file-header --program-headers --dynamic --notes "$out/libeasytier.so" | Set-Content "$out/readelf.txt"
if($LASTEXITCODE -ne 0) { throw 'ELF inspection failed' }
Copy-Item -LiteralPath "$PSScriptRoot/LICENSE-EasyTier-LGPL-3.0.txt" -Destination $out
$expected=(Get-Content "$PSScriptRoot/provenance.json" -Raw | ConvertFrom-Json).artifacts | Where-Object { $_.source -eq "android/$abi/libeasytier.so" }
$actual=(Get-FileHash "$out/libeasytier.so").Hash.ToLower()
@{artifact="android/$abi/libeasytier.so";sha256=$actual;target=$Target;sourceCommit='8428a89d2dabc94c97d370ec607c6ca142473626';rust='1.99.1';ndk='28.2.13676358';api=26;runtimeAcceptance='Not Run';matchesRecordedArtifact=($actual -eq $expected.sha256)} | ConvertTo-Json | Set-Content "$out/build-receipt.json"
if($actual -ne $expected.sha256) { throw 'Rebuild differs from recorded artifact; retain receipt and investigate before changing provenance or packaging.' }
