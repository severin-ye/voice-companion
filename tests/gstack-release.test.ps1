param([switch]$Integration)
$ErrorActionPreference='Stop'
$project=Split-Path $PSScriptRoot -Parent
$helper=Join-Path $project 'scripts/gstack-check.ps1'
. $helper
foreach($file in @($helper,(Join-Path $project 'scripts/build-flutter.ps1'))){
  $errors=$null; $tokens=$null
  [void][Management.Automation.Language.Parser]::ParseFile($file,[ref]$tokens,[ref]$errors)
  if($errors.Count){throw ($errors | Out-String)}
}
$priorEvidence=$env:GSTACK_EVIDENCE
# Exercise the byte boundary in Windows PowerShell 5.1, including a literal
# CLIXML prefix followed by ordinary error text and a nonzero native exit.
$probeRoot=Join-Path ([IO.Path]::GetTempPath()) ('sumoer-gstack-stream-'+[guid]::NewGuid())
New-Item -ItemType Directory -Path $probeRoot | Out-Null
try {
  $native=Join-Path $probeRoot 'native output.ps1'
  $probe=Join-Path $probeRoot 'probe.ps1'
  [IO.File]::WriteAllText($native,'[Console]::Out.Write("ordinary stdout"); [Console]::Error.Write("#< CLIXML`nordinary stderr <broken xml>"); exit 7')
  $probeText=". '"+$helper.Replace("'","''")+"'`n" + '[Sumoer.GstackNativeProcess]::Run((Get-Command powershell.exe).Source,@("-NoProfile","-NonInteractive","-File",$args[0]),(Get-Location).ProviderPath) | ForEach-Object { exit $_ }'
  [IO.File]::WriteAllText($probe,$probeText)
  $start=New-Object Diagnostics.ProcessStartInfo
  $start.FileName=(Get-Command powershell.exe).Source
  $start.Arguments='-NoProfile -NonInteractive -File "'+$probe+'" "'+$native+'"'
  $start.UseShellExecute=$false
  $start.CreateNoWindow=$true
  $start.RedirectStandardOutput=$true
  $start.RedirectStandardError=$true
  $process=[Diagnostics.Process]::Start($start)
  try {
    $out=$process.StandardOutput.ReadToEndAsync()
    $err=$process.StandardError.ReadToEndAsync()
    $process.WaitForExit()
    if($process.ExitCode -ne 7){throw 'Native exit code was not preserved'}
    if($out.Result -cne 'ordinary stdout'){throw 'Native stdout changed'}
    if($err.Result -cne "#< CLIXML`nordinary stderr <broken xml>"){throw ('Native stderr changed: '+$err.Result)}
  } finally { $process.Dispose() }
} finally { Remove-Item -LiteralPath $probeRoot -Recurse -Force }
try {
  $env:GSTACK_EVIDENCE=Join-Path $project 'missing-gstack-evidence'
  $blocked=$false
  try { Invoke-GstackCheck -Label missing -Command "throw 'must never execute'" } catch { $blocked=$_.Exception.Message -match 'gstack-evidence is missing' }
  if(!$blocked){throw 'Missing gstack did not fail closed'}
} finally { $env:GSTACK_EVIDENCE=$priorEvidence }
$source=Get-Content (Join-Path $project 'scripts/build-flutter.ps1') -Raw
foreach($label in @('sumoer-typecheck','sumoer-flutter-analysis','sumoer-flutter-tests','sumoer-android-jvm-lint')){if(!$source.Contains("-Label '$label'")){throw "Missing evidence lane $label"}}
if($source -notmatch 'windows-build-provenance.mjs' -or $source -notmatch 'Native Windows memory render gate' -or $source -notmatch 'Release JNI contract'){throw 'Native protections missing'}
$android=Get-Content (Join-Path $project 'scripts/build-android.ps1') -Raw
if($android -notmatch 'Invoke-GstackCheck' -or $android -notmatch ':app:assemble'){throw 'Standalone Android gate bypass or packaging missing'}
$legacy=Get-Content (Join-Path $project 'scripts/release.ps1') -Raw
if($legacy -match 'release:verify' -or $legacy -notmatch 'build-flutter.ps1.*@PSBoundParameters'){throw 'Legacy release is still a parallel gate'}

if($Integration){
  # Owned, bounded fixture only; no app data, credentials, native build or release.
  $root=Join-Path $project '.agent-status/gstack-adapter-fixture'
  if(Test-Path -LiteralPath $root){throw "Fixture already exists: $root"}
  New-Item -ItemType Directory -Path $root -Force | Out-Null
  $priorState=$env:GSTACK_STATE_ROOT
  try {
    $env:GSTACK_STATE_ROOT=Join-Path $root 'ledger'
    [IO.File]::WriteAllText((Join-Path $root '.gitignore'),"ledger/`n")
    [IO.File]::WriteAllText((Join-Path $root 'sample.test.js'),"import {test,expect} from 'bun:test'; test('controlled evidence fixture',()=>expect(2+2).toBe(4));")
    Push-Location $root
    try {
      & git init --quiet; if($LASTEXITCODE){throw 'fixture git init'}
      & git add .gitignore sample.test.js
      & git -c user.name=AdapterFixture -c user.email=fixture@example.invalid commit --quiet -m fixture
      if($LASTEXITCODE){throw 'fixture commit'}
      Invoke-GstackCheck -Label adapter-fixture -Command 'bun test sample.test.js'
      Invoke-GstackCheck -Label adapter-fixture -Command 'bun test sample.test.js'
      $blocked=$false
      try { Invoke-GstackCheck -Label adapter-failure -Command 'exit 7' } catch { $blocked=$_.Exception.Message -match 'gstack check failed' }
      if(!$blocked){throw 'Nonzero child was accepted'}
    } finally { Pop-Location }
  } finally { $env:GSTACK_STATE_ROOT=$priorState }
  Write-Output "PASS real evidence fixture (retained for coordinator review): $root"
}
Write-Output 'PASS gstack release adapter parsing, missing-tool refusal and release wiring'
