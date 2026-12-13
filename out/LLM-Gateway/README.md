# LLM Gateway Rust 1.1.11 —— 免安装版说明

Rust 重写的桌面外壳（Tauri 2）+ Rust 网关引擎。渲染层沿用原有界面，
外壳从 Electron 换成 Tauri + Rust。**引擎已内嵌进主程序，单个 exe 即可运行。**

本目录就是「当前可直接日常使用」的那一份：

| 文件 | 说明 |
|---|---|
| `LLM-Gateway-Rust.exe` | 免安装主程序（约 7.2 MB，数字签名 Valid） |
| `LLMGateway-Setup-1.1.11-rust-x64.exe` | NSIS 安装包（当前用户安装，无需管理员） |
| `data\` | 运行数据（配置、日志、用量、账号池），首次启动自动生成 |

## 1.1.11 的变化（相对 1.1.10）

**只为 WorkBuddy 客户端 5.13.1 升级做的兼容修正，没有新增界面或配置项，直接覆盖即可。**

### 现象

WorkBuddy 从 5.12.3 自动升级到 5.13.1 后，走 WorkBuddy 车道的**非流式**请求一律报：

```
HTTP 400  {"code":11101,"msg":"Non-stream chat request is currently not supported"}
```

### 根因

5.13.1 服务端新增的硬性限制：官方客户端一直发 `stream: true`，所以上游没有兼容包袱。
网关此前只在供应商显式配了 `quirks: ["force-stream"]` 时才强制流式发车，
没配的家升级后整段不可用。

### 修法

`workbuddy` 车道（`auth: "workbuddy"` 或 id 为 `workbuddy`）现在**自动**按流式发车；
客户端要非流式时，网关内部收完 SSE 再聚合回一条完整 JSON，对外行为不变。
其它车道不受影响。

### 顺带加固

密钥探测失败时不再只报一句「取不到 atRestSecretKey」：候选目录扩到 4 个
（系统 TEMP → 当前目录 → `%LOCALAPPDATA%\llm-gateway-rust\probe` → 配置目录），
每个目录的失败原因都会写进网关日志。

## 5.13.1 核对结论（六项）

| 检查项 | 结论 |
|---|---|
| 安装位置 | `C:\Program Files\WorkBuddy\versions\5.13.1\`（`WorkBuddy-app.exe` 204,592,408 B） |
| 凭据文件格式 | **未变**，仍是 AES-256-GCM 信封 + 相同 AAD，5.13.1 新写的文件可正常解开 |
| 取密钥方式 | **未变**，`ELECTRON_RUN_AS_NODE=1` 跑 helper 仍能取到 `atRestSecretKey` |
| 接口地址 | **未变**，`https://copilot.tencent.com` 仍是主域（新增了两个 failover 备域） |
| 请求头 | **未变**，原国内版身份头照旧可用 |
| 非流式 | **变了** —— 就是上面那条 `11101` |

## 验证

- 引擎单测 **122 passed / 0 failed**（新增 `workbuddy_lane_is_forced_to_stream`）。
- **真实上游**：带网关同款国内头直打 `POST /v2/chat/completions`，
  `stream:false` → `400 code:11101`；`stream:true` → `200` 且 SSE 正常。
- **网关端到端**（mock 上游先拒非流式）：客户端发 `stream:false` → 上游收到 `stream:true`
  → 网关聚合回 `200 {"object":"chat.completion", "content":"流式聚合成功"}`。
- 免安装版启动：`/health.version = 1.1.11-rust`。

## 日志

网关日志在本目录 `data\gateway-rust.log`；外壳日志在同目录 `shell.log`。
排查「取不到密钥」时搜索 `密钥探测`。

## 回滚

用 `deliver\1.1.10-rust\` 覆盖回来即可，配置格式未变，双向兼容。
