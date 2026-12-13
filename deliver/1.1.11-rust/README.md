# LLM Gateway Rust 1.1.11 —— 交付说明

Rust 重写的桌面外壳（Tauri 2）+ Rust 网关引擎。渲染层沿用原有界面，外壳从 Electron 换成 Tauri + Rust。

上一版是 `deliver\1.1.10-rust\`。1.1.11 只为 **WorkBuddy 客户端 5.13.1 升级**做的兼容修正，
**没有新增界面或配置项，直接覆盖安装即可，配置无需改动**。

---

## 为什么必须升级：WorkBuddy 5.13 不再接受「非流式」请求

**现象**：WorkBuddy 从 5.12.3 自动升级到 **5.13.1** 之后，凡是走 WorkBuddy 车道的请求，
只要客户端发的是非流式，上游一律回：

```
HTTP 400  {"code":11101,"msg":"Non-stream chat request is currently not supported"}
```

**根因**：这是 5.13.1 服务端新增的硬性限制。官方客户端本身一直发 `stream: true`，
所以腾讯那边没有兼容包袱。而网关此前只在供应商显式配了 `quirks: ["force-stream"]`
时才把非流式请求改成流式发车 —— 没配的家升级后整段不可用。

**修法**：`workbuddy` 车道（`auth: "workbuddy"` 或 id 为 `workbuddy`）现在**自动**按流式发车，
不再需要手写 quirks；客户端要非流式时，网关会先在内部收完 SSE，再聚合回一条完整 JSON 返回，
对外行为不变。其它车道不受影响，显式配 `force-stream` 的仍然生效。

---

## 这次实际核对了 5.13.1 的哪些东西（结论：只变了这一处）

| 检查项 | 结论 |
|---|---|
| 安装位置与版本 | `C:\Program Files\WorkBuddy\versions\5.13.1\`，`WorkBuddy-app.exe` 204,592,408 B，`app.asar` 198,399,282 B（2026-12-13 12:12） |
| 凭据文件 | **格式未变**：`…\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info` 仍是 `{auth:{accessToken,refreshToken,…}, account, accounts, allAccounts}`，AES-256-GCM 信封（suite / keyId / nonce / authTag / ciphertext）与 AAD 逐字节一致 |
| 取密钥的方式 | **未变**：`ELECTRON_RUN_AS_NODE=1 WorkBuddy-app.exe helper.js` 仍能取到 `atRestSecretKey`，推导出的 keyId 仍是 `9127dea1b44020a7`，用它解 5.13.1 新写的凭据**成功**（8 个加密字段全解开） |
| 接口地址 | **未变**，`https://copilot.tencent.com` 仍为主域；5.13 只是加了 failover 备域（`www.workbuddy.cn` / `wb.tencentbuddy.com`） |
| 请求头 | **未变**，原国内版身份头集合照旧可用 |
| 非流式 | **变了** —— 就是上面那条 `11101` |

---

## 顺带加固：密钥探测失败时更容易自查

以前 `probe()` 只试两个目录（系统 TEMP、进程当前目录），失败后统一报一句
「取不到 atRestSecretKey」，用户完全没法定位。现在：

- 候选目录扩到 4 个：系统 TEMP → `当前目录\workbuddy-probe` → `%LOCALAPPDATA%\llm-gateway-rust\probe` → `<配置目录>\workbuddy-probe`；
- 每个目录失败的具体原因（errno）都会写进网关日志；
- 503 文案补上「详见网关日志里的探测失败原因」，不再让人猜。

---

## 验证

| 项 | 结果 |
|---|---|
| 引擎单测 | `cargo test --release` → **122 passed / 0 failed**（新增回归 `workbuddy_lane_is_forced_to_stream`） |
| 真实上游（5.13.1） | 用 5.13.1 的密钥解出桌面 token，带网关同款国内头直打 `POST /v2/chat/completions`：`stream:false` → `400 code:11101`；`stream:true`（含 `stream_options.include_usage`）→ `200`，SSE 正常返回「正常」 |
| 外壳 | `cargo build --release` 通过；NSIS 安装包重新打包并签名 |

---

## 文件

| 文件 | 说明 |
|---|---|
| `LLM-Gateway-Rust.exe` | 免安装单文件（引擎已内嵌，约 7.2 MB），双击即用 |
| `LLMGateway-Setup-1.1.11-rust-x64.exe` | NSIS 安装包 |

数据目录默认在 `%LOCALAPPDATA%\llm-gateway-rust`（可用 `LLM_GATEWAY_DATA_DIR` 覆盖），
与 1.1.10 相同，覆盖安装不会丢配置。
