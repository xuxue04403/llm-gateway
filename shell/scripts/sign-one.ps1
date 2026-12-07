# sign-one.ps1 —— Tauri 的 bundle.windows.signCommand 入口
#
# 为什么单独一个脚本：sign-local.ps1 是"人手动批量签"的工具，它的参数是一个
# 文件数组；Tauri 只会用 `%1` 传**一个**文件路径，而且路径里可能带空格。
# 所以这里把"取证书 → 找 signtool → 签这一个文件"包成单文件入口。
param([Parameter(Mandatory = $true)][string]$File)

$ErrorActionPreference = 'Stop'

$storeDir = Join-Path $env:LOCALAPPDATA 'llm-gateway-rust-signing'
$pfx = Join-Path $storeDir 'local-code-signing.pfx'
$passFile = Join-Path $storeDir 'local-code-signing.pass'

if (-not (Test-Path $pfx)) { throw "找不到签名证书：$pfx（先跑 desktop\scripts\sign-local.ps1 生成一次）" }
if (-not (Test-Path $passFile)) { throw "找不到证书口令：$passFile" }
$pwdPlain = (Get-Content $passFile -Raw).Trim()

$signtool = $null
foreach ($r in @('C:\Program Files (x86)\Windows Kits\10\bin', 'C:\Program Files\Windows Kits\10\bin')) {
  if (-not (Test-Path $r)) { continue }
  $hit = Get-ChildItem $r -Recurse -Filter 'signtool.exe' -ErrorAction SilentlyContinue |
         Where-Object { $_.FullName -match '\\x64\\' } | Select-Object -First 1
  if ($hit) { $signtool = $hit.FullName; break }
}
if (-not $signtool) { throw '找不到 signtool.exe（需要 Windows SDK）' }

& $signtool sign /f $pfx /p $pwdPlain /fd sha256 /tr http://timestamp.digicert.com /td sha256 $File | Out-Null
if ($LASTEXITCODE -ne 0) {
  # 时间戳服务不可达时退回不带时间戳：本机自签只要签名本身有效即可
  & $signtool sign /f $pfx /p $pwdPlain /fd sha256 $File | Out-Null
}
if ($LASTEXITCODE -ne 0) { throw "签名失败：$File" }
Write-Host "signed: $File"
