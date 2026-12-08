# 用「已签名的主程序」重新生成安装包，并把安装包也签上。
#
# 为什么需要这一步：
#   `npx @tauri-apps/cli@2 build` 会先 cargo 编译（带 custom-protocol 特性）、再往主程序 PE 资源里
#   写 bundle 类型信息、最后 makensis 打包。也就是说**它产出的主程序是未签名的**，安装包里嵌的也是
#   这个未签名副本。若在 build 之后手动签主程序，安装包里的副本不会跟着变。
#   所以正确顺序是：tauri build → 签主程序 → 用生成的 installer.nsi 重新 makensis → 签安装包。
#
# 用法：pwsh -File shell\scripts\bundle-signed.ps1
param(
    [string]$Version = "",
    [switch]$SkipSign
)

$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$release = Join-Path $repo 'shell\target\release'
$main = Join-Path $release 'LLM-Gateway-Rust.exe'
$nsi = Join-Path $release 'nsis\x64\installer.nsi'
$makensis = Join-Path $env:LOCALAPPDATA 'tauri\NSIS-3.13\Bin\makensis.exe'

if (-not (Test-Path $main)) { throw "主程序不存在，先跑 npx @tauri-apps/cli@2 build：$main" }
if (-not (Test-Path $nsi)) { throw "安装脚本不存在，先跑 npx @tauri-apps/cli@2 build：$nsi" }
if (-not (Test-Path $makensis)) { throw "找不到 makensis（Tauri 自带 NSIS）：$makensis" }

# 1) 签主程序
if (-not $SkipSign) {
    & pwsh -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'sign-one.ps1') -File $main
    $st = (Get-AuthenticodeSignature $main).Status
    if ($st -ne 'Valid') { throw "主程序签名无效：$st" }
    Write-Host "main signed: $st" -ForegroundColor Green
}

# 2) 用生成的 installer.nsi 重新打包（此时它嵌的是刚签好的主程序）
Push-Location (Join-Path $repo 'shell')
try {
    $out = & $makensis /INPUTCHARSET UTF8 $nsi 2>&1
    $out | Select-Object -Last 3 | ForEach-Object { Write-Host $_ }
} finally { Pop-Location }
$raw = Join-Path $release 'nsis\x64\nsis-output.exe'
if (-not (Test-Path $raw)) { throw "makensis 没产出：$raw" }

# 3) 签安装包
if (-not $SkipSign) {
    & pwsh -NoProfile -ExecutionPolicy Bypass -File (Join-Path $PSScriptRoot 'sign-one.ps1') -File $raw
    $st = (Get-AuthenticodeSignature $raw).Status
    if ($st -ne 'Valid') { throw "安装包签名无效：$st" }
    Write-Host "installer signed: $st" -ForegroundColor Green
}

# 4) 换成 Tauri 的正式文件名
if (-not $Version) {
    $Version = (Select-String -Path (Join-Path $repo 'shell\src\ipc.rs') -Pattern 'VERSION[^"]*"([^"]+)"').Matches[0].Groups[1].Value
}
$plain = $Version -replace '-rust$', ''
$dest = Join-Path $release "bundle\nsis\LLM Gateway Rust_${plain}_x64-setup.exe"
New-Item -ItemType Directory -Force (Split-Path $dest) | Out-Null
Move-Item -Force $raw $dest
Add-Type -AssemblyName System.Drawing -ErrorAction SilentlyContinue
$size = [math]::Round((Get-Item $dest).Length / 1MB, 2)
Write-Host ("installer: {0}  ({1} MiB)" -f $dest, $size) -ForegroundColor Green
Write-Host ("main exe : {0} bytes" -f (Get-Item $main).Length) -ForegroundColor Green
