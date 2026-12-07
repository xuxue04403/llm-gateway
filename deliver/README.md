# 交付物

每次发版在这里放一个版本目录，**只保留当前版本**，旧版本随发布说明归档即可。

```
deliver\<版本>\
  LLMGateway-Setup-<版本>-rust-x64.exe   NSIS 安装包（当前用户安装，无需管理员）
  LLM-Gateway-Rust.exe                   主程序（免安装直接用，需同目录有 engine\）
  llm-gateway-rust-engine.exe            网关引擎（安装后位于 engine\ 子目录）
  README.md                              本版本的交付说明
```

## 为什么放在工程目录里

早期把交付物放在 `D:\LLM-Gateway-Rust-1.1.2\`，结果换机器/换版本时容易和组织混乱；
也出现过"工程改了但跑的是外面那份旧 exe"的排查事故。现在一律在工程树内，
与源码同源、同一次提交可追溯。

## 免安装用法

把这三个文件按下面摆好，双击主程序即可（数据目录会建在同级的 `data\`）：

```
任意目录\
  LLM-Gateway-Rust.exe
  engine\llm-gateway-rust-engine.exe   ← 必须改名为 llm-gateway-rust.exe
  engine\gateway.config.example.json
```

引擎默认按 `engine\llm-gateway-rust.exe` 找；交付目录里的引擎文件名带 `-engine` 后缀，
是为了避免和主程序混淆，摆进 `engine\` 时改回原名即可。

## 重新构建

```powershell
cd D:\IDE\llm-gateway-rust
$env:PATH = "C:\Users\xuexu\.cargo\bin;" + $env:PATH
cargo build --release
cd shell
npx --yes @tauri-apps/cli@2 build
```

产物在 `shell\target\release\bundle\nsis\`，复制到 `deliver\<版本>\` 并按上面的命名摆放。
三份 exe 需要用 `shell\scripts\sign-one.ps1` 逐个签名（Tauri 只签安装包和引擎）。
