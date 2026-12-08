# out\LLM-Gateway —— 打包前的固定验证位

这个目录**不是**发布位。发布位是 `..\..\deliver\1.1.3-rust\`。

```
out\LLM-Gateway\
  LLM-Gateway-Rust.exe                 免安装主程序（引擎已嵌进 exe，首次启动释放）
  LLMGateway-Setup-1.1.3-rust-x64.exe  NSIS 安装包
  data\                                本机真实数据：配置 / 日志 / 用量 / 释放出来的引擎
  README.md                            就是本文件
```

## 为什么要有这个目录

`deliver\` 里的东西**验证过才能换**，而验证本身一定要把程序跑起来：真实请求、看日志页、
看托盘、看用量。跑一次就会在数据目录里留下 `data\logs\`、`data\engine\`、用量 jsonl。

放在 `out\` 里跑，`deliver\` 才能一直是「干净、验过、可直接分发」的状态 —— 用户打开交付目录
不会看到上一轮测试留下的日志和引擎副本。

## 发布流程（每个版本都照这个走）

1. **构建引擎**
   ```powershell
   $env:PATH = "C:\Users\xuexu\.cargo\bin;" + $env:PATH
   cargo build --release --manifest-path "D:\IDE\llm-gateway-rust\Cargo.toml"
   ```
   ⚠ 必须先有 `target\release\llm-gateway-rust.exe`：`shell\build.rs` 在 release 构建时
   把引擎字节嵌进外壳，文件不存在会直接 panic。

2. **构建外壳**（会重新校验引擎并嵌入）
   ```powershell
   cargo build --release --manifest-path "D:\IDE\llm-gateway-rust\shell\Cargo.toml"
   ```

3. **出安装包**
   ```powershell
   cd D:\IDE\llm-gateway-rust\shell
   npx --yes @tauri-apps/cli@2 build
   ```
   产物：`shell\target\release\bundle\nsis\LLM Gateway Rust_1.1.3_x64-setup.exe`。
   ⚠ Tauri 只签安装包与它自己的资源，`shell\target\release\LLM-Gateway-Rust.exe` 是
   NotSigned，交付前要补签：
   ```powershell
   pwsh -NoProfile -File D:\IDE\llm-gateway-rust\shell\scripts\sign-one.ps1 -File <exe 绝对路径>
   ```

4. **覆盖到本目录**
   ```powershell
   Copy-Item D:\IDE\llm-gateway-rust\shell\target\release\LLM-Gateway-Rust.exe `
             D:\IDE\llm-gateway-rust\out\LLM-Gateway\LLM-Gateway-Rust.exe -Force
   Copy-Item "D:\IDE\llm-gateway-rust\shell\target\release\bundle\nsis\LLM Gateway Rust_1.1.3_x64-setup.exe" `
             D:\IDE\llm-gateway-rust\out\LLM-Gateway\LLMGateway-Setup-1.1.3-rust-x64.exe -Force
   ```
   若 `deliver\1.1.2-rust\data\gateway.config.json`（上一版留下的真实配置）还是最新的，也一并拷进来
   （`data\` 已被 gitignore，不会入库）。

5. **在这里验**
   - 启动 `LLM-Gateway-Rust.exe`，确认日志出现
     `引擎已就绪：…\data\engine\llm-gateway-rust.exe（2.2 MB，sha256 …）`、
     `托盘状态：… 运行中 :<端口>（图标原色）`、`网关已就绪：http://127.0.0.1:<端口>/v1`。
   - 打一次真实请求，到「日志」页确认能看到
     `[req]` / `[route]` / `[call]` / `[usage]` 四行同一请求号，且 `dur` 与 `in/out` 有值。
   - 8 页 smoke：
     ```powershell
     node D:\IDE\llm-gateway-rust\shell\scripts\smoke.mjs "D:\IDE\llm-gateway-rust\target\smoke-out" 9371
     ```
     （两个位置参数都要给；只给端口会把端口当输出目录、连默认 9333 然后超时。）

6. **验证通过才发 `deliver\`**
   ```powershell
   Copy-Item D:\IDE\llm-gateway-rust\out\LLM-Gateway\LLM-Gateway-Rust.exe `
             D:\IDE\llm-gateway-rust\deliver\1.1.3-rust\ -Force
   Copy-Item D:\IDE\llm-gateway-rust\out\LLM-Gateway\LLMGateway-Setup-1.1.3-rust-x64.exe `
             D:\IDE\llm-gateway-rust\deliver\1.1.3-rust\ -Force
   ```
   然后更新 `deliver\1.1.3-rust\README.md` 里的体积/校验值与 `STATUS.md`，再 commit。

## 两个必须知道的坑

- **端口**：本机 3091 常年被 Electron 版 `LLM Gateway.exe` 占着。Rust 版会自动让路
  （3092、3093…），界面顶栏显示 `运行中 · 端口 3092（3091 被占用）`。
  验证时以**界面/日志里的实际端口**为准，不要默认 3091。
- **数据目录**：免安装版把数据放在 exe 同级的 `data\`。想换位置用环境变量
  `LLM_GATEWAY_DATA_DIR`；独立跑 WebView2 调试时还要设 `WEBVIEW2_USER_DATA_FOLDER`，
  否则可能撞上 `HRESULT(0x800700AA)`（资源在使用中）。
