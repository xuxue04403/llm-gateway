# out\LLM-Gateway —— 打包前的固定验证位

这个目录**不是**发布位。发布位是 `..\..\deliver\1.1.6-rust\`。

```
out\LLM-Gateway\
  LLM-Gateway-Rust.exe                 免安装主程序（引擎已嵌进 exe，首次启动释放）
  LLMGateway-Setup-1.1.6-rust-x64.exe  NSIS 安装包
  data\                                本机真实数据：配置 / 日志 / 用量 / 释放出来的引擎
  README.md                            就是本文件
```

## 为什么要有这个目录

`deliver\` 里的东西**验证过才能换**，而验证本身一定要把程序跑起来：真实请求、看日志页、
看托盘、看用量。跑一次就会在数据目录里留下 `data\logs\`、`data\engine\`、用量 jsonl。

放在 `out\` 里跑，`deliver\` 才能一直是「干净、验过、可直接分发」的状态 —— 用户打开交付目录
不会看到上一轮测试留下的日志和引擎副本。

## 发布流程（每个版本都照这个走）

1. **改版本号（两处，必须同步）**
   - `Cargo.toml` 的 `version`（引擎 `/health`、启动日志用它）
   - `shell\Cargo.toml` 的 `version` + `shell\src\ipc.rs` 的 `VERSION`（界面品牌位用它）

2. **构建引擎**
   ```powershell
   $env:PATH = "C:\Users\xuexu\.cargo\bin;" + $env:PATH
   cargo build --release --manifest-path "D:\IDE\llm-gateway-rust\Cargo.toml"
   ```
   ⚠ 必须先有 `target\release\llm-gateway-rust.exe`：`shell\build.rs` 在 release 构建时
   把引擎字节嵌进外壳，文件不存在会直接 panic。

3. **签引擎**（嵌进去的是**签名后**的字节，顺序不能反）
   ```powershell
   pwsh -NoProfile -File D:\IDE\llm-gateway-rust\shell\scripts\sign-one.ps1 `
        -File D:\IDE\llm-gateway-rust\target\release\llm-gateway-rust.exe
   ```

4. **构建外壳 + 出安装包**
   ```powershell
   cd D:\IDE\llm-gateway-rust\shell
   npx --yes @tauri-apps/cli@2 build
   ```
   ⚠ `npx` 找不到 cargo 时先 `$env:PATH = "$env:USERPROFILE\.cargo\bin;" + $env:PATH`。

5. **用已签名的主程序重出安装包**（关键，别跳过）
   ```powershell
   pwsh -NoProfile -ExecutionPolicy Bypass -File D:\IDE\llm-gateway-rust\shell\scripts\bundle-signed.ps1
   ```
   为什么必须有这一步：`tauri build` 会**自己重编主程序**（带 `custom-protocol` 特性）、
   往 PE 资源里写 bundle 信息、再 makensis 打包 —— 它产出的主程序是**未签名的**，安装包里嵌的
   就是这份未签名副本。之后单独去签 `LLM-Gateway-Rust.exe`，安装包里的副本不会跟着变。
   `bundle-signed.ps1` 做的正是正确顺序：签主程序 → 拿生成的 `installer.nsi` 重新 makensis →
   签安装包 → 换成 Tauri 的正式文件名。跑完两个文件都是 `Valid`。

6. **覆盖到本目录**
   ```powershell
   Copy-Item D:\IDE\llm-gateway-rust\shell\target\release\LLM-Gateway-Rust.exe `
             D:\IDE\llm-gateway-rust\out\LLM-Gateway\LLM-Gateway-Rust.exe -Force
   Copy-Item "D:\IDE\llm-gateway-rust\shell\target\release\bundle\nsis\LLM Gateway Rust_1.1.6_x64-setup.exe" `
             D:\IDE\llm-gateway-rust\out\LLM-Gateway\LLMGateway-Setup-1.1.6-rust-x64.exe -Force
   ```
   旧版本的安装包从这个目录删掉，别攒着。

7. **在这里验**
   - 启动 `LLM-Gateway-Rust.exe`，确认日志出现
     `==== LLM Gateway Rust 1.1.6-rust 启动`、
     `引擎已就绪：…\data\engine\llm-gateway-rust.exe（2.2 MB，sha256 …）`、
     `网关已就绪：http://127.0.0.1:<端口>/v1`。
   - `http://127.0.0.1:<端口>/health` 的 `version` 必须是本版号；
     `/v1/models` 带上 `gateway.config.json` 顶层的 `apiKey` 能列出全部模型。
   - 打一次真实请求，到「日志」页确认能看到
     `[req]` / `[route]` / `[call]` / `[usage]` 四行同一请求号，且 `dur` 与 `in/out` 有值。
   - 打开一个 workbuddy / codebuddy 供应商 → 「鉴权方式」选 workbuddy → 凭据方式切「账号池」→
     卡片列表有行（开关 / 账号 ID / 来源 / 整行凭据值 / 状态 / ▲▼✕），「刷新状态」不报错；
     点「🔑 扫码登录」会打开**官方登录页**（页面上自带二维码和短信验证，本工具不伪造登录接口），
     登录完成后凭据自动落到 `data\workbuddy-auth\<供应商>-<账号>.json` 并填进账户池。
   - 8 页 smoke（只在 **debug** 外壳上有 CDP）：
     ```powershell
     node D:\IDE\llm-gateway-rust\shell\scripts\smoke.mjs "D:\IDE\llm-gateway-rust\target\smoke-out" 9371
     ```
     （两个位置参数都要给；只给端口会把端口当输出目录、连默认 9333 然后超时。
     真跑之前要先 `cargo build` 出 debug 外壳并带 `DSH_GATEWAY_SMOKE_CDP=<端口>` 启动它。）

8. **验证通过才发 `deliver\`**
   ```powershell
   New-Item -ItemType Directory -Force D:\IDE\llm-gateway-rust\deliver\1.1.6-rust | Out-Null
   Copy-Item D:\IDE\llm-gateway-rust\out\LLM-Gateway\LLM-Gateway-Rust.exe `
             D:\IDE\llm-gateway-rust\deliver\1.1.6-rust\ -Force
   Copy-Item D:\IDE\llm-gateway-rust\out\LLM-Gateway\LLMGateway-Setup-1.1.6-rust-x64.exe `
             D:\IDE\llm-gateway-rust\deliver\1.1.6-rust\ -Force
   ```
   然后写 `deliver\1.1.6-rust\README.md`（体积/验证记录），更新 `STATUS.md`，再 commit。

## 两个必须知道的坑

- **端口**：本机 3091 常年被 Electron 版 `LLM Gateway.exe` 占着。Rust 版会自动让路
  （3092、3093…），界面顶栏显示 `运行中 · 端口 3092（3091 被占用）`。
  验证时以**界面/日志里的实际端口**为准，不要默认 3091。
- **数据目录**：免安装版把数据放在 exe 同级的 `data\`。想换位置用环境变量
  `LLM_GATEWAY_DATA_DIR`；独立跑 WebView2 调试时还要设 `WEBVIEW2_USER_DATA_FOLDER`，
  否则可能撞上 `HRESULT(0x800700AA)`（资源在使用中）。
  注意：**用空目录验证会重新生成 API Key**，别拿 `gateway.config.json` 里的旧 key 去测。
