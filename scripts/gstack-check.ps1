# Windows boundary only: gstack owns execution, freshness and reuse policy.
# Copy native bytes without PowerShell's native-command CLIXML deserializer.
# Bun can relay a nested PowerShell progress stream mixed with test stderr.
if (-not ('Sumoer.GstackNativeProcess' -as [type])) {
  Add-Type -TypeDefinition @'
using System;
using System.Diagnostics;
using System.Text;
using System.Threading.Tasks;
namespace Sumoer {
  public static class GstackNativeProcess {
    static string Quote(string value) {
      var result = new StringBuilder("\"");
      int slashes = 0;
      foreach (char c in value) {
        if (c == '\\') { slashes++; continue; }
        if (c == '"') { result.Append('\\', slashes * 2 + 1); result.Append(c); }
        else { result.Append('\\', slashes); result.Append(c); }
        slashes = 0;
      }
      result.Append('\\', slashes * 2); result.Append('"');
      return result.ToString();
    }
    public static int Run(string executable, string[] arguments, string directory) {
      var command = new StringBuilder();
      foreach (string argument in arguments) {
        if (command.Length > 0) command.Append(' ');
        command.Append(Quote(argument));
      }
      var start = new ProcessStartInfo(executable, command.ToString());
      start.UseShellExecute = false;
      start.CreateNoWindow = true;
      start.WorkingDirectory = directory;
      start.RedirectStandardOutput = true;
      start.RedirectStandardError = true;
      using (var process = Process.Start(start)) {
        var output = process.StandardOutput.BaseStream.CopyToAsync(Console.OpenStandardOutput());
        var error = process.StandardError.BaseStream.CopyToAsync(Console.OpenStandardError());
        process.WaitForExit();
        Task.WaitAll(output, error);
        return process.ExitCode;
      }
    }
  }
}
'@
}
function Invoke-GstackCheck {
  param([Parameter(Mandatory=$true)][string]$Label, [Parameter(Mandatory=$true)][string]$Command)
  $ErrorActionPreference='Stop'
  $evidence=Join-Path $env:USERPROFILE '.codex/skills/gstack/bin/gstack-evidence'
  if($env:GSTACK_EVIDENCE) { $evidence=$env:GSTACK_EVIDENCE }
  if(!(Test-Path -LiteralPath $evidence -PathType Leaf)) { throw "gstack-evidence is missing: $evidence. Restore the installed gstack tool; no local check bypass is available." }
  $bun=Get-Command bun -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if(!$bun) { throw 'Bun is required by the installed gstack-evidence tool.' }
  # gstack executes shell strings through Git Bash. Encode the PowerShell child
  # to preserve Windows/Unicode paths and quotes without shell interpolation.
  # Git Bash prepends its GNU tools to PATH. Native Windows commands (notably
  # tar with drive-letter paths) must keep their normal Windows resolution.
  $scriptText='$ErrorActionPreference="Stop"; $global:LASTEXITCODE=0; $env:Path=(Join-Path $env:SystemRoot "System32")+[IO.Path]::PathSeparator+$env:Path; ' + $Command + "`n" + 'if($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }'
  $encoded=[Convert]::ToBase64String([Text.Encoding]::Unicode.GetBytes($scriptText))
  $exactCommand="powershell.exe -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand $encoded"
  $global:LASTEXITCODE=[Sumoer.GstackNativeProcess]::Run($bun.Source, @('--no-env-file','--config=NUL',$evidence,'run','--reuse','--label',$Label,'--',$exactCommand), (Get-Location).ProviderPath)
  if($LASTEXITCODE -ne 0) { throw "gstack check failed: $Label ($LASTEXITCODE)" }
  # run is transparent on bookkeeping failures, so the explicit freshness check
  # is necessary before the caller may package or publish.
  $global:LASTEXITCODE=[Sumoer.GstackNativeProcess]::Run($bun.Source, @('--no-env-file','--config=NUL',$evidence,'check','--label',$Label,'--max-age','24','--expect-cmd',$exactCommand), (Get-Location).ProviderPath)
  if($LASTEXITCODE -ne 0) { throw "gstack evidence is missing or stale: $Label" }
}
