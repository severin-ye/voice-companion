param(
  [Parameter(Mandatory=$true)][string]$BuildRoot,
  [Parameter(Mandatory=$true)][string]$NdkRoot,
  [ValidateSet('x86_64-linux-android','aarch64-linux-android')][string]$Target='x86_64-linux-android',
  [string]$VcVars
)
$ErrorActionPreference='Stop'
$BuildRoot=[IO.Path]::GetFullPath($BuildRoot)
$NdkRoot=[IO.Path]::GetFullPath($NdkRoot)
New-Item -ItemType Directory -Force -Path $BuildRoot | Out-Null
function Assert-Exit([string]$Step) { if($LASTEXITCODE -ne 0) { throw "$Step failed: $LASTEXITCODE" } }
function Check-Hash([string]$File,[string]$Hash) { if((Get-FileHash -LiteralPath $File -Algorithm SHA256).Hash -ne $Hash) { throw "SHA256 mismatch: $File" } }
$downloads=Get-Content (Join-Path $PSScriptRoot 'downloads.json') -Raw | ConvertFrom-Json
foreach($item in $downloads.downloads) {
  $file=Join-Path $BuildRoot $item.name
  if(!(Test-Path -LiteralPath $file)) {
    $url=$item.url
    # Pin the bootstrap version instead of following the mutable latest URL.
    if($item.name -eq 'rustup-init.exe') { $url='https://static.rust-lang.org/rustup/archive/1.29.1/x86_64-pc-windows-msvc/rustup-init.exe' }
    Invoke-WebRequest -Uri $url -OutFile $file
  }
  Check-Hash $file $item.sha256
}
if(!(Test-Path "$BuildRoot/source")) { Expand-Archive -LiteralPath "$BuildRoot/source.zip" -DestinationPath "$BuildRoot/source" }
if(!(Test-Path "$BuildRoot/protoc/bin/protoc.exe")) { Expand-Archive -LiteralPath "$BuildRoot/protoc-33.0-win64.zip" -DestinationPath "$BuildRoot/protoc" }
$source=(Get-ChildItem "$BuildRoot/source" -Directory | Where-Object { Test-Path (Join-Path $_.FullName 'Cargo.lock') } | Select-Object -First 1).FullName
if(!$source) { throw 'EasyTier source root not found' }
$checks=Get-Content (Join-Path $PSScriptRoot 'source-checksums.json') -Raw | ConvertFrom-Json
Check-Hash "$source/Cargo.lock" $checks.cargoLockSha256
Check-Hash "$PSScriptRoot/android-no-tun.patch" $checks.portablePatchSha256
Push-Location $source
try {
  & git apply --reverse --check "$PSScriptRoot/android-no-tun.patch" 2>$null
  if($LASTEXITCODE -ne 0) { & git apply --check "$PSScriptRoot/android-no-tun.patch"; Assert-Exit 'Patch check'; & git apply "$PSScriptRoot/android-no-tun.patch"; Assert-Exit 'Patch application' }
} finally { Pop-Location }
$env:RUSTUP_HOME=Join-Path $BuildRoot 'rustup'
$env:CARGO_HOME=Join-Path $BuildRoot 'cargo'
$env:CARGO_TARGET_DIR=Join-Path $BuildRoot 'target'
$env:CARGO_PROFILE_RELEASE_LTO='false'
$env:CARGO_PROFILE_RELEASE_DEBUG='0'
$env:CARGO_PROFILE_RELEASE_CODEGEN_UNITS='16'
$env:CARGO_INCREMENTAL='0'
$env:PROTOC=Join-Path $BuildRoot 'protoc/bin/protoc.exe'
$env:PROTOC_INCLUDE=Join-Path $BuildRoot 'protoc/include'
$ndkBin=Join-Path $NdkRoot 'toolchains/llvm/prebuilt/windows-x86_64/bin'
if(!(Test-Path "$ndkBin/llvm-ar.exe")) { throw 'NDK 28.2.13676358 required' }
if((Get-Content "$NdkRoot/source.properties" -Raw) -notmatch '28\.2\.13676358') { throw 'Incorrect NDK version' }
if(!$VcVars) {
  $vswhere=Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
  if(!(Test-Path $vswhere)) { throw 'Supply -VcVars for Visual Studio C++ Build Tools vcvars64.bat' }
  $vs=& $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
  $VcVars=Join-Path $vs 'VC/Auxiliary/Build/vcvars64.bat'
}
if(!(Test-Path $VcVars)) { throw 'Visual Studio C++ Build Tools required' }
cmd /d /s /c "`"`"$VcVars`" >nul && set`"" | ForEach-Object { if($_ -match '^([^=]+)=(.*)$') { [Environment]::SetEnvironmentVariable($matches[1],$matches[2],'Process') } }
Assert-Exit 'MSVC environment'
$env:Path="$BuildRoot/cargo/bin;$ndkBin;$env:Path"
if(!(Test-Path "$BuildRoot/cargo/bin/rustup.exe")) { & "$BuildRoot/rustup-init.exe" -y --no-modify-path --profile minimal --default-toolchain 1.99.1; Assert-Exit 'Portable Rust installation' }
& "$BuildRoot/cargo/bin/rustup.exe" toolchain install 1.99.1 --profile minimal; Assert-Exit 'Pinned compiler'
& "$BuildRoot/cargo/bin/rustup.exe" target add --toolchain 1.99.1 $Target; Assert-Exit 'Android Rust target'
$targetEnv=$Target.Replace('-','_').ToUpper()
$clangTarget=if($Target -eq 'aarch64-linux-android') {'aarch64-linux-android'} else {'x86_64-linux-android'}
[Environment]::SetEnvironmentVariable("CARGO_TARGET_${targetEnv}_LINKER", "$ndkBin/$($clangTarget)26-clang.cmd", 'Process')
[Environment]::SetEnvironmentVariable("CC_$($Target.Replace('-','_'))", "$ndkBin/$($clangTarget)26-clang.cmd", 'Process')
[Environment]::SetEnvironmentVariable("AR_$($Target.Replace('-','_'))", "$ndkBin/llvm-ar.exe", 'Process')
[Environment]::SetEnvironmentVariable("CARGO_TARGET_${targetEnv}_RUSTFLAGS", '-C link-arg=-Wl,-z,max-page-size=16384', 'Process')
Push-Location $source
try {
  & "$BuildRoot/cargo/bin/cargo.exe" +1.99.1 build --locked -p easytier --bin easytier-core --release --target $Target --no-default-features --features smoltcp,socks5,aes-gcm -j 3
  Assert-Exit 'EasyTier Android core'
} finally { Pop-Location }
