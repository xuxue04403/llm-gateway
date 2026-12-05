<#
  sign-local.ps1 —— 给本机构建的产物做一个"本地可信"的代码签名。

  为什么需要：electron-builder 在没有证书时会把 exe 留成未签名，Windows 11 的
  SmartScreen 会在首次运行时弹出"Windows 已保护你的电脑 / 发布者：发布者未知"。
  用一张**本机自签**的代码签名证书签上，并把该证书装进当前用户的
  「受信任的根证书颁发机构」与「受信任的发布者」，签名就能在**本机**验证通过，
  发布者显示为证书上的名字，SmartScreen 不再拦截。

  注意：这只在本机有效。别的机器没有这张根证书，仍会提示未知发布者——
  对外分发必须买正规代码签名证书（OV/EV）。

  用法：
    pwsh -File scripts\sign-local.ps1                      # 签 dist 下的安装包/便携包
    pwsh -File scripts\sign-local.ps1 -Files a.exe,b.exe   # 签指定文件
    pwsh -File scripts\sign-local.ps1 -RemoveTrust          # 撤销本机信任并删除证书
#>
[CmdletBinding()]
param(
  [string[]]$Files,
  [string]$Subject = 'CN=LLM Gateway Rust (Local Build), O=LLM Gateway Rust, C=CN',
  [string]$PfxPath,
  [securestring]$PfxPassword,
  [switch]$RemoveTrust,
  [switch]$SkipTrust
)

$ErrorActionPreference = 'Stop'

$storeDir = Join-Path $env:LOCALAPPDATA 'llm-gateway-rust-signing'
$pfxDefault = Join-Path $storeDir 'local-code-signing.pfx'
$passFile = Join-Path $storeDir 'local-code-signing.pass'

function Find-SignTool {
  $roots = @(
    'C:\Program Files (x86)\Windows Kits\10\bin',
    'C:\Program Files\Windows Kits\10\bin'
  )
  foreach ($r in $roots) {
    if (-not (Test-Path $r)) { continue }
    $hit = Get-ChildItem $r -Recurse -Filter 'signtool.exe' -ErrorAction SilentlyContinue |
           Where-Object { $_.FullName -match '\\x64\\' } | Select-Object -First 1
    if ($hit) { return $hit.FullName }
  }
  return $null
}

if ($RemoveTrust) {
  # 只删本脚本创建的证书，别碰用户其它证书
  $mine = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
          Where-Object { $_.Subject -like "*$($Subject.Split(',')[0].Replace('CN=',''))*" }
  foreach ($c in $mine) {
    foreach ($store in 'Root','TrustedPublisher','My') {
      $p = "Cert:\CurrentUser\$store\$($c.Thumbprint)"
      if (Test-Path $p) { Remove-Item $p -Force; "已从 $store 移除 $($c.Thumbprint)" }
    }
  }
  if (Test-Path $storeDir) { Remove-Item $storeDir -Recurse -Force; "已删除 $storeDir" }
  return
}

# ---------- 1. 取或建证书 ----------
$cert = Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert |
        Where-Object { $_.Subject -like "*LLM Gateway Rust*" -and $_.NotAfter -gt (Get-Date).AddDays(30) } |
        Sort-Object NotAfter -Descending | Select-Object -First 1

if (-not $cert) {
  Write-Host '未找到本地签名证书，正在生成…'
  New-Item -ItemType Directory -Force -Path $storeDir | Out-Null
  $cert = New-SelfSignedCertificate `
    -Type CodeSigningCert `
    -Subject $Subject `
    -KeyAlgorithm RSA -KeyLength 3072 -HashAlgorithm SHA256 `
    -KeyUsage DigitalSignature `
    -TextExtension @('2.5.29.37={text}1.3.6.1.5.5.7.3.3', '2.5.29.19={text}') `
    -NotAfter (Get-Date).AddYears(5) `
    -CertStoreLocation Cert:\CurrentUser\My
  Write-Host "已生成：$($cert.Thumbprint)  $($cert.Subject)"
} else {
  Write-Host "使用已有证书：$($cert.Thumbprint)  $($cert.Subject)"
}

# ---------- 2. 导出 pfx（供 signtool 使用） ----------
if (-not $PfxPath) { $PfxPath = $pfxDefault }
if (-not (Test-Path $PfxPath)) {
  New-Item -ItemType Directory -Force -Path (Split-Path $PfxPath) | Out-Null
  if (-not $PfxPassword) {
    $plain = [guid]::NewGuid().ToString('N')
    Set-Content -Path $passFile -Value $plain -Encoding ascii -NoNewline
    $PfxPassword = ConvertTo-SecureString -String $plain -AsPlainText -Force
  }
  Export-PfxCertificate -Cert $cert -FilePath $PfxPath -Password $PfxPassword | Out-Null
  Write-Host "已导出私钥：$PfxPath（口令见 $passFile）"
  Export-Certificate -Cert $cert -FilePath ($PfxPath -replace '\.pfx$','.cer') | Out-Null
}

# ---------- 3. 装进本机信任链 ----------
if (-not $SkipTrust) {
  $cerPath = $PfxPath -replace '\.pfx$', '.cer'
  if (-not (Test-Path $cerPath)) { Export-Certificate -Cert $cert -FilePath $cerPath | Out-Null }
  foreach ($store in 'Root','TrustedPublisher') {
    $target = "Cert:\CurrentUser\$store\$($cert.Thumbprint)"
    if (-not (Test-Path $target)) {
      Import-Certificate -FilePath $cerPath -CertStoreLocation "Cert:\CurrentUser\$store" | Out-Null
      Write-Host "已加入当前用户 $store"
    }
  }
}

# ---------- 4. 签名 ----------
if (-not $Files -or $Files.Count -eq 0) {
  $dist = Join-Path $PSScriptRoot '..\dist'
  $Files = @(Get-ChildItem $dist -File -Include '*.exe' -ErrorAction SilentlyContinue |
             Where-Object { $_.Name -notlike 'Uninstall*' } | ForEach-Object { $_.FullName })
  # Get-ChildItem -Include 需要 -Recurse 或通配路径，这里退化为过滤
  if (-not $Files -or $Files.Count -eq 0) {
    $Files = @(Get-ChildItem $dist -File -Filter '*.exe' -ErrorAction SilentlyContinue |
               Where-Object { $_.Name -notlike 'Uninstall*' } | ForEach-Object { $_.FullName })
  }
}
if (-not $Files -or $Files.Count -eq 0) { throw '没有找到要签名的文件（先构建，或传 -Files）' }

$signtool = Find-SignTool
if (-not $signtool) { throw '找不到 signtool.exe（需要 Windows SDK）' }

$plainPwd = $null
if (-not $PfxPassword) {
  if (Test-Path $passFile) { $plainPwd = (Get-Content $passFile -Raw).Trim() }
  else { throw "缺少 pfx 口令：$passFile" }
} else {
  $plainPwd = [Runtime.InteropServices.Marshal]::PtrToStringAuto(
    [Runtime.InteropServices.Marshal]::SecureStringToBSTR($PfxPassword))
}

foreach ($f in $Files) {
  if (-not (Test-Path $f)) { Write-Warning "跳过（不存在）：$f"; continue }
  Write-Host "签名：$f"
  # 先带时间戳；网络不通（或时间戳服务拒绝）就退回不带时间戳
  & $signtool sign /f $PfxPath /p $plainPwd /fd sha256 `
      /tr http://timestamp.digicert.com /td sha256 $f 2>&1 | Out-String | Write-Verbose
  if ($LASTEXITCODE -ne 0) {
    Write-Warning "带时间戳签名失败（exit=$LASTEXITCODE），改签不带时间戳"
    & $signtool sign /f $PfxPath /p $plainPwd /fd sha256 $f 2>&1 | Out-String | Write-Verbose
  }
  $v = Get-AuthenticodeSignature $f
  "{0}  ->  {1}  /  {2}" -f (Split-Path $f -Leaf), $v.Status, $(if ($v.SignerCertificate) { $v.SignerCertificate.Subject } else { '（无签名者）' })
}
