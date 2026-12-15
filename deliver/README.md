# 交付物

每次发版在这里放一个版本目录，**只保留当前版本与上一版**（上一版留着方便回滚），
更早的版本随发布说明归档即可。

```
deliver\
  1.1.14-rust\                          ← 当前版本
    LLMGateway-Setup-1.1.14-rust-x64.exe   NSIS 安装包（当前用户安装，无需管理员）
    LLM-Gateway-Rust.exe                   免安装主程序（引擎已内嵌，单文件即可）
    README.md                              本版本的交付说明
  1.1.13-rust\                          ← 上一版，留作回滚
```

## 为什么放在工程目录里

早期把交付物放在 `D:\LLM-Gateway-Rust-1.1.2\`，结果换机器/换版本时容易和源码失联；
也出现过"工程改了但跑的是外面那份旧 exe"的排查事故。现在一律在工程树内，
与源码同源、同一次提交可追溯。

## 免安装用法

`LLM-Gateway-Rust.exe` 是单文件程序：**引擎已内嵌**（1.1.3 起），
不再需要 `engine\` 子目录或额外的引擎 exe。放到任意目录双击即可，
首次启动会在同目录生成 `data\`。

## 重新构建

```powershell
cd D:\IDE\llm-gateway-rust
$env:PATH = "C:\Users\xuexu\.cargo\bin;" + $env:PATH
cargo build --release                    # 引擎
cd shell
cargo build --release                    # 外壳（build.rs 会把引擎字节嵌进主程序）
npx --yes @tauri-apps/cli@2 build        # 出 NSIS 安装包
pwsh -File scripts\bundle-signed.ps1     # 签主程序 → 重打安装包 → 签安装包
```

产物：

- 主程序 `shell\target\release\LLM-Gateway-Rust.exe`
- 安装包 `shell\target\release\bundle\nsis\LLM Gateway Rust_<版本>_x64-setup.exe`

复制到 `deliver\<版本>\` 并按上面的命名摆放即可。

## 发版后同步

`out\LLM-Gateway\` 是「当前可日常使用」的免安装副本，发版后要把新的主程序与安装包
覆盖进去，并同步 `out\LLM-Gateway\README.md` 的版本号与说明。
