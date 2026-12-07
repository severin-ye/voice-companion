param(
  [Parameter(Mandatory = $true)]
  [string]$PackagedExePath,
  [ValidateRange(1, 20)]
  [int]$RestartCount = 3
)

$ErrorActionPreference = "Stop"
$projectRoot = Split-Path -Parent $PSScriptRoot
$isolatedRoot = Join-Path $env:TEMP "sumoer-isolated-release-$([guid]::NewGuid().ToString('N'))"
$runtimePath = Join-Path $isolatedRoot "runtime.json"
$shortcutPath = Join-Path $isolatedRoot "用户点击语音陪伴助手.lnk"
$sentinelSessionId = "SUMOER_ISOLATED_SENTINEL-$([guid]::NewGuid().ToString('N'))"
$startedPids = [Collections.Generic.List[int]]::new()

function Read-ReadyRuntime {
  $deadline = (Get-Date).AddSeconds(45)
  do {
    if (Test-Path -LiteralPath $runtimePath) {
      try {
        $runtime = Get-Content -LiteralPath $runtimePath -Raw | ConvertFrom-Json
        $health = Invoke-RestMethod -Headers @{ 'X-Sumoer-Access' = [string]$runtime.accessToken } "$($runtime.serviceUrl)/api/health" -TimeoutSec 3
        if ($runtime.state -eq "ready" -and
            $health.instanceToken -eq $runtime.instanceToken -and
            $health.instance.dataIdentity -eq $runtime.dataIdentity -and
            $health.instance.mode -eq "isolated-test") {
          return @{ Runtime = $runtime; Health = $health }
        }
      } catch {}
    }
    Start-Sleep -Milliseconds 500
  } while ((Get-Date) -lt $deadline)
  throw "隔离便携版未能在 45 秒内启动并通过实例身份校验。"
}

function Start-IsolatedApp([switch]$EnforceFormalDataGuard) {
  $arguments = @("--sumoer-user-data-dir=$isolatedRoot", "--sumoer-port=0")
  if ($EnforceFormalDataGuard) { $arguments += "--sumoer-enforce-formal-data-guard=1" }
  if ($EnforceFormalDataGuard) {
    # ShellExecute the same .lnk shape that Explorer uses for a real user click.
    $launcher = Start-Process -FilePath $shortcutPath -PassThru -WindowStyle Hidden
  } else {
    $launcher = Start-Process -FilePath $PackagedExePath -ArgumentList $arguments -PassThru -WindowStyle Hidden
  }
  $startedPids.Add($launcher.Id)
  return Read-ReadyRuntime
}

function Stop-IsolatedApp([object]$runtime) {
  foreach ($round in 1..5) {
    $isolatedProcesses = @(Get-CimInstance Win32_Process | Where-Object {
      $commandLine = [string]$_.CommandLine
      $commandLine -and $commandLine.IndexOf($isolatedRoot, [StringComparison]::OrdinalIgnoreCase) -ge 0
    })
    if ($isolatedProcesses.Count -eq 0) { break }
    foreach ($process in $isolatedProcesses) {
      Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Milliseconds 300
  }
  $remaining = @(Get-CimInstance Win32_Process | Where-Object {
    $commandLine = [string]$_.CommandLine
    $commandLine -and $commandLine.IndexOf($isolatedRoot, [StringComparison]::OrdinalIgnoreCase) -ge 0
  })
  if ($remaining.Count -gt 0) {
    throw "隔离测试进程树没有完全退出：$(@($remaining.ProcessId) -join ', ')"
  }
  Start-Sleep -Milliseconds 500
}

function Invoke-PythonCheck([string]$script) {
  $previous = $env:SUMOER_E2E_BASE_URL
  $previousAppPid = $env:SUMOER_E2E_APP_PID
  $previousAccess = $env:SUMOER_E2E_ACCESS_TOKEN
  try {
    $runtime = Get-Content -LiteralPath $runtimePath -Raw | ConvertFrom-Json
    $env:SUMOER_E2E_BASE_URL = $runtime.serviceUrl
    $env:SUMOER_E2E_APP_PID = [string]$runtime.pid
    $env:SUMOER_E2E_ACCESS_TOKEN = [string]$runtime.accessToken
    & python.exe (Join-Path $projectRoot $script)
    if ($LASTEXITCODE -ne 0) { throw "$script 未通过，退出码：$LASTEXITCODE" }
  } finally {
    if ($null -eq $previousAccess) { Remove-Item Env:SUMOER_E2E_ACCESS_TOKEN -ErrorAction SilentlyContinue }
    else { $env:SUMOER_E2E_ACCESS_TOKEN = $previousAccess }
    if ($null -eq $previous) { Remove-Item Env:SUMOER_E2E_BASE_URL -ErrorAction SilentlyContinue }
    else { $env:SUMOER_E2E_BASE_URL = $previous }
    if ($null -eq $previousAppPid) { Remove-Item Env:SUMOER_E2E_APP_PID -ErrorAction SilentlyContinue }
    else { $env:SUMOER_E2E_APP_PID = $previousAppPid }
  }
}

if (-not (Test-Path -LiteralPath $PackagedExePath)) { throw "打包主程序不存在：$PackagedExePath" }
New-Item -ItemType Directory -Path $isolatedRoot | Out-Null
$shell = New-Object -ComObject WScript.Shell
$shortcut = $shell.CreateShortcut($shortcutPath)
$shortcut.TargetPath = [IO.Path]::GetFullPath($PackagedExePath)
$shortcut.Arguments = "--sumoer-user-data-dir=`"$isolatedRoot`" --sumoer-port=0 --sumoer-enforce-formal-data-guard=1"
$shortcut.WorkingDirectory = Split-Path -Parent ([IO.Path]::GetFullPath($PackagedExePath))
$shortcut.Save()

$first = $null
$current = $null
try {
  $bootstrap = Start-IsolatedApp
  Stop-IsolatedApp $bootstrap.Runtime
  Set-Content -LiteralPath (Join-Path $isolatedRoot ".env.local") -Value "SUMOER_ISOLATED_CONFIG=present" -Encoding utf8 -NoNewline
  foreach ($dbName in @("mem0-history.db", "mem0-vectors.db", "mem0-vectors_entities.db")) {
    $dbPath = Join-Path $isolatedRoot "data\$dbName"
    & python.exe -c "import sqlite3, sys; connection = sqlite3.connect(sys.argv[1]); connection.execute('PRAGMA user_version = 1'); connection.commit(); connection.close()" $dbPath
    if ($LASTEXITCODE -ne 0) { throw "无法初始化隔离正式守卫数据库：$dbPath" }
  }
  $requiredGuardFiles = @(
    (Join-Path $isolatedRoot ".env.local"),
    (Join-Path $isolatedRoot "data\persona.md"),
    (Join-Path $isolatedRoot "data\conversations.db"),
    (Join-Path $isolatedRoot "data\mem0-history.db"),
    (Join-Path $isolatedRoot "data\mem0-vectors.db"),
    (Join-Path $isolatedRoot "data\mem0-vectors_entities.db")
  )
  $missingGuardFiles = @($requiredGuardFiles | Where-Object {
    -not (Test-Path -LiteralPath $_ -PathType Leaf) -or (Get-Item -LiteralPath $_).Length -le 0
  })
  if ($missingGuardFiles.Count -gt 0) {
    throw "隔离正式守卫前置数据不完整：$($missingGuardFiles -join ', ')"
  }

  $first = Start-IsolatedApp -EnforceFormalDataGuard
  $firstToken = [string]$first.Runtime.instanceToken
  $dataIdentity = [string]$first.Runtime.dataIdentity
  $sentinelBody = @{
    sessionId = $sentinelSessionId
    user = "隔离重启前哨兵"
    assistant = "隔离重启后必须原样存在"
  } | ConvertTo-Json
  Invoke-RestMethod -Headers @{ 'X-Sumoer-Access' = [string]$first.Runtime.accessToken } "$($first.Runtime.serviceUrl)/api/turns" -Method Post -ContentType "application/json" -Body $sentinelBody | Out-Null

  $current = $first
  $previousToken = $firstToken
  foreach ($attempt in 1..$RestartCount) {
    Write-Output "隔离异常重启验证：$attempt / $RestartCount"
    Stop-IsolatedApp $current.Runtime
    $current = Start-IsolatedApp -EnforceFormalDataGuard
    if ([string]$current.Runtime.instanceToken -eq $previousToken) { throw "第 $attempt 次重启错误复用了旧实例令牌。" }
    if ([string]$current.Runtime.dataIdentity -ne $dataIdentity) { throw "第 $attempt 次重启后隔离数据身份发生变化。" }
    $history = Invoke-RestMethod -Headers @{ 'X-Sumoer-Access' = [string]$current.Runtime.accessToken } "$($current.Runtime.serviceUrl)/api/history?limit=200" -TimeoutSec 10
    $sentinelTurns = @($history.turns | Where-Object { $_.sessionId -eq $sentinelSessionId })
    if ($sentinelTurns.Count -ne 2) { throw "第 $attempt 次重启后没有读回完整哨兵对话。" }
    $previousToken = [string]$current.Runtime.instanceToken
  }

  $duplicate = Start-Process -FilePath $PackagedExePath -ArgumentList @("--sumoer-user-data-dir=$isolatedRoot", "--sumoer-port=0", "--sumoer-enforce-formal-data-guard=1") -PassThru -WindowStyle Hidden
  $duplicate.WaitForExit(15000) | Out-Null
  $afterDuplicate = Get-Content -LiteralPath $runtimePath -Raw | ConvertFrom-Json
  if ([string]$afterDuplicate.instanceToken -ne [string]$current.Runtime.instanceToken) {
    throw "第二次启动覆盖了现有正式实例的运行标记。"
  }

  Invoke-PythonCheck "tests/e2e-service-recovery.py"
  Invoke-PythonCheck "tests/e2e-smoke.py"
  Invoke-PythonCheck "tests/e2e-tray-close.py"
  Write-Output "隔离打包版经 Windows 快捷方式启动并连续 $RestartCount 次异常重启、单实例、关窗驻留托盘和界面回归通过；正式服务、正式安装和正式数据均未被停止或改写。"
} finally {
  if ($null -ne $current) { Stop-IsolatedApp $current.Runtime }
  elseif ($null -ne $first) { Stop-IsolatedApp $first.Runtime }
  $resolvedRoot = [IO.Path]::GetFullPath($isolatedRoot)
  $resolvedTemp = [IO.Path]::GetFullPath($env:TEMP)
  if ($resolvedRoot.StartsWith($resolvedTemp, [StringComparison]::OrdinalIgnoreCase)) {
    Remove-Item -LiteralPath $resolvedRoot -Recurse -Force -ErrorAction SilentlyContinue
  }
}
