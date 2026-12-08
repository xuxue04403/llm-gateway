# check-version.ps1 — 版本同步断言（借鉴 dsh-xdpool card-shell.test.ts 的
# POOL_VERSION == package.json version 检查）：四处版本号必须一致，防止漂移。
# 用法：pwsh -File scripts\check-version.ps1  （不匹配时 exit 1）
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$tauri = (Get-Content "$root\shell\tauri.conf.json" -Raw | ConvertFrom-Json).version
$shellCargo = ((Select-String -Path "$root\shell\Cargo.toml" -Pattern '^version = "(.+)"').Matches[0].Groups[1].Value)
$ipcVer = ((Select-String -Path "$root\shell\src\ipc.rs" -Pattern 'pub const VERSION: &str = "(.+)-rust"').Matches[0].Groups[1].Value)
$engineCargo = ((Select-String -Path "$root\Cargo.toml" -Pattern '^version = "(.+)-rust"').Matches[0].Groups[1].Value)

$fail = $false
foreach ($pair in @(
  @("shell\tauri.conf.json", $tauri),
  @("shell\Cargo.toml", $shellCargo),
  @("shell\src\ipc.rs VERSION", $ipcVer),
  @("Cargo.toml (engine)", $engineCargo)
)) {
  if ($pair[1] -ne $tauri) {
    Write-Host "✗ 版本漂移：$($pair[0]) = $($pair[1])，期望 $tauri" -ForegroundColor Red
    $fail = $true
  } else {
    Write-Host "✓ $($pair[0]) = $($pair[1])"
  }
}
if ($fail) { exit 1 }
Write-Host "版本同步 OK：v$tauri"
