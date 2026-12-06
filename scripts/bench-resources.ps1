# 资源占用对比：同一台机、同一份供应商配置、空闲稳态。
# 用法：pwsh -File bench-resources.ps1 -Label "Rust" -Exe "D:\IDE\lgw-bench\LLM Gateway Rust.exe" -EngineHint llm-gateway-rust
param(
  [Parameter(Mandatory = $true)][string]$Label,
  [Parameter(Mandatory = $true)][string]$Exe,
  [string]$EngineHint = '',
  [int]$Port = 3091,
  [int]$IdleSeconds = 30,
  [int]$CpuWindowSeconds = 15
)

$ErrorActionPreference = 'Continue'
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
$appDir = Split-Path -Parent $Exe

function Kill-App {
  Get-Process -ErrorAction SilentlyContinue |
    Where-Object { $_.Path -and $_.Path.StartsWith($appDir, [StringComparison]::OrdinalIgnoreCase) } |
    Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
}

function Snap {
  $rows = @()
  foreach ($c in (Get-CimInstance Win32_Process)) {
    if (-not $c.ExecutablePath) { continue }
    if (-not $c.ExecutablePath.StartsWith($appDir, [StringComparison]::OrdinalIgnoreCase)) { continue }
    $p = Get-Process -Id $c.ProcessId -ErrorAction SilentlyContinue
    if (-not $p) { continue }
    $rows += [pscustomobject]@{
      PID     = $p.Id
      Name    = $p.ProcessName
      Role    = if ($c.CommandLine -and ($c.CommandLine -like '*model-gateway.mjs*' -or ($EngineHint -and $c.CommandLine -like "*$EngineHint*"))) { 'ENGINE' } else { 'shell' }
      WS      = $p.WorkingSet64
      Priv    = $p.PrivateMemorySize64
      Threads = $p.Threads.Count
      Handles = $p.HandleCount
      Cpu     = $p.TotalProcessorTime.TotalSeconds
    }
  }
  return $rows
}

Kill-App

$sw = [System.Diagnostics.Stopwatch]::StartNew()
$proc = Start-Process -FilePath $Exe -PassThru -RedirectStandardOutput "$env:TEMP\bench-$Label-o.txt" -RedirectStandardError "$env:TEMP\bench-$Label-e.txt"

$ready = $false
while ($sw.Elapsed.TotalSeconds -lt 90) {
  try {
    $r = Invoke-WebRequest "http://127.0.0.1:$Port/health" -TimeoutSec 2 -UseBasicParsing
    if ($r.StatusCode -eq 200) { $ready = $true; break }
  } catch { }
  Start-Sleep -Milliseconds 250
}
$sw.Stop()
$startupMs = [int]$sw.Elapsed.TotalMilliseconds

if (-not $ready) { "!! $Label 未就绪，跳过"; Kill-App; exit 1 }

Start-Sleep -Seconds $IdleSeconds

$t1 = Snap
$cpu1 = ($t1 | Measure-Object Cpu -Sum).Sum
Start-Sleep -Seconds $CpuWindowSeconds
$t2 = Snap
$cpu2 = ($t2 | Measure-Object Cpu -Sum).Sum
$wall = $CpuWindowSeconds
$cores = [Environment]::ProcessorCount
$cpuPct = [math]::Round((($cpu2 - $cpu1) / $wall) * 100, 2)

$shell = $t2 | Where-Object Role -eq 'shell'
$engine = $t2 | Where-Object Role -eq 'ENGINE'

$disk = (Get-ChildItem $appDir -Recurse -File -ErrorAction SilentlyContinue | Measure-Object Length -Sum)
$engExe = $engine | ForEach-Object { (Get-Process -Id $_.PID).Path } | Select-Object -First 1
$engSize = if ($engExe -and (Test-Path $engExe)) { (Get-Item $engExe).Length } else { 0 }

"===== $Label ====="
"启动到 /health 200        : $startupMs ms"
"进程数                    : 壳 $($shell.Count) + 引擎 $($engine.Count)"
"壳 WS / 私有              : {0:N1} MB / {1:N1} MB" -f (($shell | Measure-Object WS -Sum).Sum / 1MB), (($shell | Measure-Object Priv -Sum).Sum / 1MB)
"引擎 WS / 私有            : {0:N1} MB / {1:N1} MB" -f (($engine | Measure-Object WS -Sum).Sum / 1MB), (($engine | Measure-Object Priv -Sum).Sum / 1MB)
"引擎线程 / 句柄           : {0} / {1}" -f (($engine | Measure-Object Threads -Sum).Sum), (($engine | Measure-Object Handles -Sum).Sum)
"总计 WS / 私有 / 线程     : {0:N1} MB / {1:N1} MB / {2}" -f (($t2 | Measure-Object WS -Sum).Sum / 1MB), (($t2 | Measure-Object Priv -Sum).Sum / 1MB), (($t2 | Measure-Object Threads -Sum).Sum)
"空闲 CPU（{0}s 采样，{1} 核）: {2} % 单核占用" -f $CpuWindowSeconds, $cores, $cpuPct
"安装体积（目录总字节）    : {0:N1} MB（{1} 文件）" -f ($disk.Sum / 1MB), $disk.Count
"引擎可执行文件            : {0}（{1:N2} MB）" -f $(if ($engExe) { Split-Path $engExe -Leaf } else { '(未识别)' }), ($engSize / 1MB)
""

Kill-App
