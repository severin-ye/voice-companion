# Embedded EasyTier 2.6.4

`provenance.json` pins all four runtime files and their SHA256 values. Generated binaries are ignored by Git. The preparation script verifies inputs before copying and rechecks outputs. It never starts EasyTier, installs a driver or changes routes. Windows backend staging copies only easytier-core.exe, Packet.dll and the source license into backend/vendor/easytier/windows.

Android libeasytier.so is a bionic PIE CLI executable, named .so to use Android's nativeLibraryDir extraction. It is not a JNI shared object. Gradle enables legacy JNI packaging and preserves its symbols; the manifest requests extraction. APK byte preservation and execution still require product acceptance. No UPX command or decompression is part of this recipe.

## Source and license

Source: https://github.com/EasyTier/EasyTier/tree/8428a89d2dabc94c97d370ec607c6ca142473626

Corresponding source archive: https://api.github.com/repos/EasyTier/EasyTier/zipball/8428a89d2dabc94c97d370ec607c6ca142473626

Source license: LGPL-3.0, copied unchanged in LICENSE-EasyTier-LGPL-3.0.txt. Obtain the complete corresponding source using that fixed commit/archive; keep it and this patch available with binary distribution. Android uses precisely three mobile TUN callback guards narrowed to `cfg(all(mobile, feature = "tun"))`. The portable patch changes only headers from the original build record; source-checksums.json records both patch hashes and the unchanged upstream Cargo.lock hash. The two Android receipts record actual build results, not runtime acceptance. Windows files are unmodified official release files, including Packet.dll; this copy operation does not install its driver.

## Clean Windows machine

Prerequisites: Node.js, PowerShell, Git, Visual Studio C++ Build Tools with Windows SDK, and Android NDK 28.2.13676358. Install NDK through an existing Android SDK's `sdkmanager.bat "ndk;28.2.13676358"`; this is a prerequisite, not a step run by preparation. The recipe uses portable Rust/protoc under a chosen build directory, sets environment variables only in its process, and never modifies global PATH. Use a fresh PowerShell process for this recipe. Allow several GiB for Cargo caches and both target builds.

From repository root, choose paths (examples use only the current user's home):

```powershell
$runtime = Join-Path $HOME '.codex/sumoer-dev/easytier/2.6.4'
$build = Join-Path $HOME '.codex/sumoer-dev/easytier/android-build'
$ndk = Join-Path $HOME '.codex/sumoer-dev/android-sdk/ndk/28.2.13676358'
New-Item -ItemType Directory -Force $runtime | Out-Null
$archive = Join-Path $runtime 'easytier-windows-x86_64-v2.6.4.zip'
Invoke-WebRequest 'https://github.com/EasyTier/EasyTier/releases/download/v2.6.4/easytier-windows-x86_64-v2.6.4.zip' -OutFile $archive
Expand-Archive -LiteralPath $archive -DestinationPath (Join-Path $runtime 'windows-release')
foreach ($name in @('easytier-core.exe','Packet.dll')) {
  $files = @(Get-ChildItem (Join-Path $runtime 'windows-release') -Recurse -File -Filter $name)
  if ($files.Count -ne 1) { throw "Expected exactly one $name" }
  Copy-Item -LiteralPath $files[0].FullName -Destination (Join-Path $runtime $name)
}
./third_party/easytier/build.ps1 -BuildRoot $build -NdkRoot $ndk -Target x86_64-linux-android
./third_party/easytier/finalize.ps1 -BuildRoot $build -NdkRoot $ndk -RuntimeRoot $runtime -Target x86_64-linux-android
./third_party/easytier/build.ps1 -BuildRoot $build -NdkRoot $ndk -Target aarch64-linux-android
./third_party/easytier/finalize.ps1 -BuildRoot $build -NdkRoot $ndk -RuntimeRoot $runtime -Target aarch64-linux-android
node scripts/prepare-easytier.mjs --platform All --runtime-root $runtime
```

`build.ps1` downloads and verifies the recorded archive and portable tools, extracts source/protoc, verifies Cargo.lock, applies the patch idempotently, installs exact Rust 1.99.1 and Android targets in local homes, discovers MSVC (or accepts `-VcVars`), then builds with `--locked --no-default-features --features smoltcp,socks5,aes-gcm`, API26, 16 KiB page alignment, LTO off, debug0, 16 codegen units and three jobs. It pins rustup-init 1.29.1 rather than the mutable latest URL recorded in the historical downloads receipt. Finalization records a new receipt and rejects different bytes before preparation can package them. This is a reproducible command recipe; cross-machine bit identity has not been established, and differing paths/toolchains may require investigating a different hash rather than silently replacing the trusted manifest. No source tree, downloaded tool, archive, target cache or private path belongs in Git.

Normal product builds call preparation using `-ToolRoot/easytier/2.6.4`, selecting Windows, Android or All. Direct preparation can instead set `SUMOER_EASYTIER_ROOT` or `--runtime-root`. Backend staging requires prepared, verified Windows files and rejects missing/mismatched inputs. It does not require source/toolchains after preparation.

Product distributions include the verified upstream source.zip (SHA256 57eb069465ad52bc328bec597c820163afc94d85469e9299f2b8b210c71897b4), patch, license and build recipe: Android assets/easytier and Windows backend/vendor/easytier/windows/source. Preparation requires RuntimeRoot/source.zip; finalization copies it from the verified build download.
