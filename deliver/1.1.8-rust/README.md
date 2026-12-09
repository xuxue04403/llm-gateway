# LLM Gateway Rust 1.1.8 —— 交付说明

Rust 重写的桌面外壳（Tauri 2）+ Rust 网关引擎。渲染层沿用原有界面（未重写样式），
外壳从 Electron 换成 Tauri + Rust。

上一版是 `deliver\1.1.7-rust\`。1.1.8 只修 1.1.7 实测暴露的两个问题，**没有新增功能**，
可以直接覆盖安装。

## 1.1.8 的变化

### 1. 国内版 WorkBuddy 的登录链接补齐了桌面端参数

1.1.7 打开的是 `https://www.workbuddy.cn/login?platform=workbuddy&state=…` ——
**少了四个桌面端必带的参数**，页面认不出是桌面客户端发起的登录，扫码/短信验证走不通。

现在按桌面端 5.12.3 的源码把参数补全，生成的链接形如：

```
https://www.workbuddy.cn/login/?platform=workbuddy&state=<uuid>
  &version=5.12.3
  &loginSessionId=<uuid v4>
  &traceparent=00-<32hex>-<16hex>-01
  &login_owner_id=<uuid v4>
  &ww_device_nonce=<32hex>
```

| 参数 | 作用 | 来源 |
|---|---|---|
| `version` | 客户端版本，服务端据此决定登录流程 | 档案里写死 5.12.3（与已装的桌面端一致） |
| `loginSessionId` | 一次登录的会话号，用于串起扫码/短信 | 每次新生成 uuid v4 |
| `traceparent` | W3C 链路追踪头，桌面端每次都带 | 每次新生成 |
| `login_owner_id` | 本次登录的所有者 | 每次新生成 uuid v4 |
| `ww_device_nonce` | **设备指纹**，同一台机器多次登录应一致 | 首次生成后存 `data\wb-device-nonce` 复用 |

服务端自己返回的同名参数一律**不覆盖**（两边都升级时不会出现双份）。

### 2. 启动和退出不再闪命令窗口

根因不止一处：外壳在启动时要读注册表代理（`reg query`）、清理上次残留的引擎进程
（`tasklist`）、退出时 `taskkill` 收摊；这些都是一次性的控制台小工具，GUI 进程直接
`Command::new()` 会**各弹一个黑框再瞬间消失** —— 就是用户看到的「不停打开命令窗口并很快关闭」。

现在新增 `shell\src\proc.rs`，给 `std::process::Command` 加统一扩展：

```rust
pub trait Quiet { fn quiet(&mut self) -> &mut Self; }
// Windows 下等价于 creation_flags(CREATE_NO_WINDOW)
```

`gateway.rs` 9 处 + `ipc.rs` 1 处全部改成 `.quiet()`，从启动到退出**一个控制台窗口都不再创建**。
（`open_url` 的 `rundll32` 在 1.1.7 已经这样处理了。）

### 3. 版本号改成四处

1.1.7 之前一直说「版本号要改两处」，实际漏了 `shell\tauri.conf.json`
—— 安装包的显示名一直是 `…_1.1.6_x64-setup.exe`，因为它读的是 tauri.conf.json 里写死的版本。
现在四处统一：根 `Cargo.toml`、`shell\Cargo.toml`、`shell\tauri.conf.json`、`shell\src\ipc.rs`。

## 文件

| 文件 | 说明 |
|---|---|
| `LLMGateway-Setup-1.1.8-rust-x64.exe` | NSIS 安装包，2.31 MB（2,426,016 字节）。当前用户安装（不需要管理员） |
| `LLM-Gateway-Rust.exe` | 主程序**单文件**，6.89 MB（7,224,616 字节；免安装直接跑） |

**只有一个 exe。** 网关引擎（`llm-gateway-rust.exe`，2.2 MB）已经嵌进主程序，
首次启动时释放到数据目录的 `engine\` 子目录，之后用 sha256 判断是否已是最新，不再重写。

两个文件都验过 `Get-AuthenticodeSignature` = `Valid`（本机自签证书
`CN=LLM Gateway Rust (Local Build)`，仅本机有效）。安装包是用 `shell\scripts\bundle-signed.ps1`
以**已签名的主程序**重新打的。

## 验证记录（1.1.8 实测）

| 项 | 结果 |
|---|---|
| 外壳单测 | `cargo test` → **96 passed / 0 failed**（新增 `decorate_adds_desktop_params`、`decorate_keeps_existing_params`、`quiet_still_runs_a_command`） |
| 国内版链接 | `wbLoginStart('workbuddy','workbuddy-cn')` → `www.workbuddy.cn/login/?platform=workbuddy&version=5.12.3&loginSessionId=…&traceparent=00-…-…-01&login_owner_id=…&ww_device_nonce=…`，五个参数齐全 |
| 平台判据 | `workbuddy-cn` / `workbuddy` / `codebuddy` 三个档案的域名、platform、UA 各自正确 |
| 免安装版启动 | `/health.version = 1.1.8-rust`、账号快照 26 条 |
| `/v1/models` | 带真实 key → **26 个模型** |

## 这个目录的分发约定

`deliver\<版本>\` 只放**该版本**的发布件：安装包 + 免安装主程序。
历史版本目录保留不动，便于回退对比。
