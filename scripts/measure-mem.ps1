# measure-mem.ps1 —— 对比 Node 版与 Rust 版的内存占用
# 用法: pwsh -File measure-mem.ps1 -Label "Rust" -Exe "D:\IDE\lgw-zip\LLM Gateway Rust.exe" -EngineHint "llm-gateway-rust"
param(
  [Parameter(Mandatory)][string]$Label,
  [Parameter(Mandatory)][string]$Exe,
  [Parameter(Mandatory)][string]$EngineHint,
  [int]$Port = 3091,
  [int]$WarmupSeconds = 6
)

$ErrorActionPreference = 'Stop'
$env:ELECTRON_RUN_AS_NODE = $null
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

function Stop-All {
  Get-Process | Where-Object {
    $_.ProcessName -like 'LLM Gateway*' -or $_.ProcessName -like 'LLMGateway*' -or $_.ProcessName -eq 'llm-gateway-rust'
  } | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
}

function Wait-Health([int]$timeoutSec) {
  $deadline = (Get-Date).AddSeconds($timeoutSec)
  while ((Get-Date) -lt $deadline) {
    try {
      $r = Invoke-WebRequest "http://127.0.0.1:$Port/health" -TimeoutSec 2 -UseBasicParsing
      if ($r.StatusCode -eq 200) { return $true }
    } catch { }
    Start-Sleep -Milliseconds 700
  }
  return $false
}

Stop-All
$out = Join-Path $env:TEMP "mem-$Label.log"
$err = Join-Path $env:TEMP "mem-$Label.err.log"
$p = Start-Process -FilePath $Exe -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
$ok = Wait-Health 45
if (-not $ok) { "!! $Label 网关未就绪，测不了"; Stop-All; exit 1 }
Start-Sleep -Seconds $WarmupSeconds

# 抓该应用相关的全部进程：必须落在应用目录内（避免把 DSH 自己 / pwsh 算进来）
$appDir = Split-Path -Parent $Exe
$procs = Get-CimInstance Win32_Process | Where-Object {
  $_.ExecutablePath -and ($_.ExecutablePath.StartsWith($appDir, [StringComparison]::OrdinalIgnoreCase))
}

$rows = foreach ($c in $procs) {
  $ps = Get-Process -Id $c.ProcessId -ErrorAction SilentlyContinue
  if (-not $ps) { continue }
  [pscustomobject]@{
    PID     = $c.ProcessId
    Name    = $ps.ProcessName
    Role    = if ($c.CommandLine -and $c.CommandLine -like '*model-gateway.mjs*') { 'ENGINE' } elseif ($c.CommandLine -and $c.CommandLine -like "*$EngineHint*") { 'ENGINE' } else { 'shell' }
    WS_MB   = [math]::Round($ps.WorkingSet64 / 1MB, 1)
    Priv_MB = [math]::Round($ps.PrivateMemorySize64 / 1MB, 1)
    Threads = $ps.Threads.Count
    Handles = $ps.HandleCount
  }
}

"===== $Label ====="
$rows | Sort-Object Role, WS_MB -Descending | Format-Table -AutoSize | Out-String

$shell = $rows | Where-Object Role -eq 'shell'
$engine = $rows | Where-Object Role -eq 'ENGINE'
"进程数：壳 $($shell.Count) + 引擎 $($engine.Count)"
"壳合计 :  WS {0} MB / 私有 {1} MB" -f [math]::Round(($shell | Measure-Object WS_MB -Sum).Sum,1), [math]::Round(($shell | Measure-Object Priv_MB -Sum).Sum,1)
"引擎   :  WS {0} MB / 私有 {1} MB / 线程 {2}" -f [math]::Round(($engine | Measure-Object WS_MB -Sum).Sum,1), [math]::Round(($engine | Measure-Object Priv_MB -Sum).Sum,1), (($engine | Measure-Object Threads -Sum).Sum)
"总计   :  WS {0} MB / 私有 {1} MB / 线程 {2}" -f [math]::Round(($rows | Measure-Object WS_MB -Sum).Sum,1), [math]::Round(($rows | Measure-Object Priv_MB -Sum).Sum,1), (($rows | Measure-Object Threads -Sum).Sum)

Stop-All
