# LLM Gateway Rust 1.1.7 —— 交付说明

Rust 重写的桌面外壳（Tauri 2）+ Rust 网关引擎。渲染层沿用原有界面（未重写样式），
外壳从 Electron 换成 Tauri + Rust。

上一版是 `deliver\1.1.6-rust\`（账号池改成可视化配置）。1.1.7 只修 1.1.6 实战暴露的三个问题，
**没有新增功能**，可以直接覆盖安装。

## 1.1.7 的变化

### 1. 扫码登录：可以指定登录哪个平台

1.1.6 只按供应商的 Base URL 域名判断，`copilot.tencent.com` 一律当国内版 CodeBuddy ——
实际用户想登的是国际版 WorkBuddy，登录页就开错了。

现在账号池工具栏多一个下拉：

| 选项 | 登录页 |
|---|---|
| 自动（按 Base URL） | 域名含 `workbuddy.ai` → 国际版；否则国内版。默认 |
| WorkBuddy 国际版 | `https://www.workbuddy.ai/login?platform=workbuddy-ai&state=…` |
| CodeBuddy 国内版 | `https://copilot.tencent.com/login?platform=ide&state=…` |

选定的平台会一路带到轮询和取账号信息两步（`X-Domain`、`User-Agent` 都跟着变），
不会出现「登录页是国际版、换 token 用国内版头」的错位。

### 2. 不再闪命令窗口

1.1.6 用 `tauri-plugin-opener` 打开登录页，它在 Windows 上实际执行 `cmd /C start`，
GUI 程序里每调一次就闪一个控制台窗口（用户实测「不停打开命令窗口并很快关闭」）。
现在改成 `rundll32.exe url.dll,FileProtocolHandler` + `CREATE_NO_WINDOW`，全程无窗口。

### 3. 连点「扫码登录」只开一次

申请登录地址是一次网络往返，期间连点会开多个浏览器窗口。现在按钮在申请期间禁用并显示
「正在申请登录地址…」，另有 `wbLoginStarting` 兜底锁；实测连点 3 次只发起 1 次。

### 4. 账号池卡片列宽

`.acct-id` 120→130px、`.acct-src` 104→118px。「本地文件」原来被截成「本地文」。

### 版本号

`1.1.7-rust`，引擎 `/health`、窗口品牌位、安装包版本一致。

## 文件

| 文件 | 说明 |
|---|---|
| `LLMGateway-Setup-1.1.7-rust-x64.exe` | NSIS 安装包，2.31 MB（2,422,384 字节）。当前用户安装（不需要管理员） |
| `LLM-Gateway-Rust.exe` | 主程序**单文件**，6.88 MB（7,216,936 字节；免安装直接跑） |

**只有一个 exe。** 网关引擎（`llm-gateway-rust.exe`，2.2 MB）已经嵌进主程序，
首次启动时释放到数据目录的 `engine\` 子目录，之后用 sha256 判断是否已是最新，不再重写。

两个文件都验过 `Get-AuthenticodeSignature` = `Valid`（本机自签证书
`CN=LLM Gateway Rust (Local Build)`，仅本机有效）。安装包是用 `shell\scripts\bundle-signed.ps1`
以**已签名的主程序**重新打的 —— `tauri build` 的原始安装包里嵌的是未签名副本。

## 验证记录（1.1.7 实测）

| 项 | 结果 |
|---|---|
| 外壳单测 | `cargo test` → **93 passed / 0 failed**（新增 `product_key_overrides_host`） |
| 平台切换 | `wb_login_start('workbuddy','workbuddy')` → `www.workbuddy.ai` + `product=workbuddy`；`'codebuddy'` → `copilot.tencent.com` + `product=codebuddy` |
| 连点保护 | 连点 3 次「扫码登录」→ `openUrl` 只被调用 **1 次** |
| 免安装版启动 | `/health.version = 1.1.7-rust`、账号快照 26 条 |
| `/v1/models` | 带真实 key → **26 个模型** |

## 这个目录的分发约定

`deliver\<版本>\` 只放**该版本**的发布件：安装包 + 免安装主程序。
历史版本目录保留不动，便于回退对比。
