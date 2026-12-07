param(
  [switch]$OpenBrowser,
  [switch]$Json,
  [switch]$StartIfNeeded,
  [string]$FormalRoot
)

$ErrorActionPreference = 'Stop'

function Assert-ReadableNonEmptyFile([string]$Path, [string]$Label) {
  if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) {
    throw "$Label 不存在：$Path"
  }
  if ((Get-Item -LiteralPath $Path).Length -le 0) {
    throw "$Label 为空：$Path"
  }
}

if ([string]::IsNullOrWhiteSpace($FormalRoot)) {
  if ([string]::IsNullOrWhiteSpace($env:USERPROFILE) -or $env:USERPROFILE -notmatch '^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)') {
    throw 'USERPROFILE 必须是绝对路径，拒绝猜测正式数据目录。'
  }
  $FormalRoot = Join-Path $env:USERPROFILE '.sumoer-companion'
}
$FormalRoot = [IO.Path]::GetFullPath($FormalRoot)
$dataRoot = Join-Path $FormalRoot 'data'
$runtimePath = Join-Path $FormalRoot 'runtime.json'
$envPath = Join-Path $FormalRoot '.env.local'
$projectRoot = Split-Path -Parent $PSScriptRoot
$expectedVersion = [string](Get-Content (Join-Path $projectRoot 'package.json') -Raw | ConvertFrom-Json).version

if ($StartIfNeeded) {
  try {
    & $PSCommandPath -FormalRoot $FormalRoot -OpenBrowser:$OpenBrowser -Json:$Json
    return
  } catch { $lastFailure = $_.Exception.Message }

  $defaultRoot = Join-Path $env:USERPROFILE '.sumoer-companion'
  if ($FormalRoot -ne [IO.Path]::GetFullPath($defaultRoot)) {
    throw '自动启动只支持默认正式数据目录。'
  }
  $candidates = @(
    (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs\sumoer-companion-flutter\sumoer.exe'),
    (Join-Path $projectRoot "release\$expectedVersion\win-unpacked\语音陪伴助手.exe"),
    (Join-Path $projectRoot 'release\win-unpacked\语音陪伴助手.exe'),
    (Join-Path $projectRoot ".worktrees\release-$expectedVersion\release\win-unpacked\语音陪伴助手.exe"),
    (Join-Path ([Environment]::GetFolderPath('LocalApplicationData')) 'Programs\sumoer-companion\语音陪伴助手.exe')
  )
  $exe = $candidates | Where-Object {
    (Test-Path -LiteralPath $_ -PathType Leaf) -and
    ((Get-Item -LiteralPath $_).VersionInfo.ProductVersion -replace '[+].*$', '') -eq $expectedVersion
  } | Select-Object -First 1
  if (-not $exe) { throw "找不到当前版本 $expectedVersion 的可执行文件，请先完成打包或安装。" }
  if (-not (Test-Path -LiteralPath $exe -PathType Leaf)) {
    throw "找不到已安装的语音陪伴助手：$exe。请先安装应用。原服务检查结果：$lastFailure"
  }
  Start-Process -FilePath $exe -ArgumentList '--background' -WindowStyle Hidden
  $deadline = [DateTime]::UtcNow.AddSeconds(30)
  do {
    Start-Sleep -Milliseconds 500
    try {
      & $PSCommandPath -FormalRoot $FormalRoot -OpenBrowser:$OpenBrowser -Json:$Json
      return
    } catch { $lastFailure = $_.Exception.Message }
  } while ([DateTime]::UtcNow -lt $deadline)
  throw "语音陪伴助手未能在30秒内就绪：$lastFailure"
}

Assert-ReadableNonEmptyFile $envPath '正式配置'
foreach ($name in @(
  'conversations.db',
  'mem0-history.db',
  'mem0-vectors.db',
  'mem0-vectors_entities.db',
  'persona.md'
)) {
  Assert-ReadableNonEmptyFile (Join-Path $dataRoot $name) "正式数据 $name"
}
Assert-ReadableNonEmptyFile (Join-Path $dataRoot '.store-identity.json') '正式迁移标识'
Assert-ReadableNonEmptyFile $runtimePath '正式运行记录'

try {
  $store = Get-Content -LiteralPath (Join-Path $dataRoot '.store-identity.json') -Raw | ConvertFrom-Json
  if ($store.schemaVersion -ne 1 -or [string]$store.storeId -notmatch '^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$' -or [string]$store.dataIdentity -notmatch '^[0-9a-fA-F]{16}$') { throw '正式迁移标识无效。' }
  $runtime = Get-Content -LiteralPath $runtimePath -Raw | ConvertFrom-Json
} catch {
  throw "正式运行记录不是有效 JSON：$runtimePath`n$($_.Exception.Message)"
}

if ([string]$runtime.storeId -ne [string]$store.storeId -or [string]$runtime.dataIdentity -ne [string]$store.dataIdentity -or [string]$runtime.dataRoot -ne $dataRoot) {
  throw '正式运行记录与已迁移物理仓库不一致。'
}
if ($runtime.state -ne 'ready') {
  throw "正式实例尚未就绪：runtime.state=$($runtime.state)"
}
if ($runtime.runtimeMode -ne 'desktop') {
  throw "拒绝连接非正式桌面实例：runtimeMode=$($runtime.runtimeMode)"
}
if ([string]::IsNullOrWhiteSpace([string]$runtime.instanceToken) -or
    [string]::IsNullOrWhiteSpace([string]$runtime.dataIdentity)) {
  throw '正式运行记录缺少实例令牌或数据身份。'
}

# PowerShell 7.5+ materializes ISO JSON timestamps as DateTime. Casting that
# value to string loses its UTC kind; preserve it before comparing the heartbeat.
$heartbeat = if ($runtime.heartbeatAt -is [DateTime]) {
  [DateTimeOffset]$runtime.heartbeatAt
} else {
  [DateTimeOffset]::Parse([string]$runtime.heartbeatAt, [Globalization.CultureInfo]::InvariantCulture, [Globalization.DateTimeStyles]::RoundtripKind)
}
$heartbeatAge = [DateTimeOffset]::UtcNow - $heartbeat.ToUniversalTime()
if ($heartbeatAge.TotalSeconds -gt 10 -or $heartbeatAge.TotalSeconds -lt -2) {
  throw "正式运行记录已经过期：heartbeatAt=$($runtime.heartbeatAt)"
}

$serviceUri = [Uri]([string]$runtime.serviceUrl)
if ($serviceUri.Scheme -ne 'http' -or
    @('127.0.0.1', 'localhost', '::1') -notcontains $serviceUri.Host) {
  throw "正式服务地址不是本机 HTTP 地址：$($runtime.serviceUrl)"
}

$process = Get-Process -Id ([int]$runtime.pid) -ErrorAction Stop
try {
  $processPath = $process.Path
} catch {
  $processPath = $null
}
if ([string]::IsNullOrWhiteSpace([string]$processPath)) {
  throw "无法确认正式进程的可执行文件路径：PID=$($runtime.pid)"
}
$processName = Split-Path -Leaf $processPath
if ($processName -eq '语音陪伴助手.exe' -and
    ((Get-Item -LiteralPath $processPath).VersionInfo.ProductVersion -replace '[+].*$', '') -ne $expectedVersion) {
  throw "正在运行旧版本，请退出旧实例后重新启动当前版本 $expectedVersion。"
}
if (@('语音陪伴助手.exe', 'electron.exe', 'node.exe') -notcontains $processName) {
  throw "运行记录指向了非语音陪伴助手桌面进程：$processPath"
}

try {
  $health = Invoke-RestMethod -Headers @{ 'X-Sumoer-Access' = [string]$runtime.accessToken } "$($runtime.serviceUrl.TrimEnd('/'))/api/health" -TimeoutSec 5
} catch {
  throw "正式核心服务无法访问：$($runtime.serviceUrl)`n$($_.Exception.Message)"
}

if ([string]$health.instanceToken -ne [string]$runtime.instanceToken) {
  throw '端口上的服务实例令牌与正式运行记录不一致，已拒绝连接。'
}
if ([int]$health.instance.pid -ne [int]$runtime.pid) {
  throw '端口上的服务 PID 与正式运行记录不一致，已拒绝连接。'
}
if ([string]$health.instance.storeId -ne [string]$store.storeId -or [string]$health.instance.dataRoot -ne $dataRoot) {
  throw '端口上的服务与正式物理仓库不一致，已拒绝连接。'
}
if ([string]$health.instance.dataIdentity -ne [string]$runtime.dataIdentity) {
  throw '端口上的服务数据身份与正式运行记录不一致，已拒绝连接。'
}
if ([string]$health.instance.mode -ne 'desktop') {
  throw "健康接口返回的不是正式桌面模式：$($health.instance.mode)"
}

$webUrl = "$($runtime.serviceUrl.TrimEnd('/'))/?instance=$([Uri]::EscapeDataString([string]$runtime.instanceToken))"
if ($runtime.accessToken) { $webUrl += "#access=$([uri]::EscapeDataString([string]$runtime.accessToken))" }
$result = [ordered]@{
  ok = $true
  formalRoot = $FormalRoot
  dataRoot = $dataRoot
  runtimePath = $runtimePath
  pid = [int]$runtime.pid
  processPath = $processPath
  serviceUrl = [string]$runtime.serviceUrl
  webUrl = $webUrl
  instanceTokenMatches = $true
  dataIdentity = [string]$runtime.dataIdentity
  runtimeMode = [string]$runtime.runtimeMode
  turnCount = [int]$health.instance.turnCount
  memoryAvailable = [bool]$health.memory.available
  heartbeatAt = [string]$runtime.heartbeatAt
}

if ($Json) {
  $result | ConvertTo-Json -Depth 5
} else {
  Write-Output '正式运行实例校验通过。'
  Write-Output "服务：$($result.serviceUrl)"
  Write-Output "进程：$($result.pid) $($result.processPath)"
  Write-Output "数据：$($result.dataRoot)"
  Write-Output "数据身份：$($result.dataIdentity)"
  Write-Output "原话数量：$($result.turnCount)"
  Write-Output "Mem0：$(if ($result.memoryAvailable) { '可用' } else { '不可用' })"
}

if ($OpenBrowser) {
  $edge = @(
    (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe'),
    (Join-Path $env:LOCALAPPDATA 'Microsoft\Edge\Application\msedge.exe')
  ) | Where-Object { Test-Path -LiteralPath $_ } | Select-Object -First 1
  if (-not $edge) { throw '找不到 Microsoft Edge，无法打开网页版。' }
  Start-Process -FilePath $edge -ArgumentList @('--new-window', $webUrl)
  Write-Output "已用正式实例令牌打开网页版：$webUrl"
}
