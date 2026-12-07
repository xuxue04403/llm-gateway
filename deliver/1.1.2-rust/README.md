# LLM Gateway Rust 1.1.2 —— 交付说明

用 Rust 重写桌面外壳（Tauri 2）后的版本。**渲染层沿用原有界面**（未重写、未改样式），
外壳主进程从 Electron（11,845 行 JS）换成 Tauri + Rust（约 6,000 行 Rust）。

## 文件

| 文件 | 说明 |
|---|---|
| `LLMGateway-Setup-1.1.2-rust-x64.exe` | NSIS 安装包，2.2 MB。当前用户安装（不需要管理员） |
| `LLM-Gateway-Rust.exe` | 主程序（安装包内同一个文件，供免安装试用） |
| `llm-gateway-rust-engine.exe` | 网关引擎（安装后位于 `engine\` 子目录） |

三个 exe 均已用本机自签证书签名（`CN=LLM Gateway Rust (Local Build)`）。
**仅在本机有效** —— 别的机器没有这张根证书，SmartScreen 仍会提示未知发布者。

## 与原 Electron 版的关键区别

| 项 | Electron 版 1.1.1 | Tauri 版 1.1.2 |
|---|---|---|
| 安装包 | 110.4 MB | **2.2 MB** |
| 安装后占用 | 363 MB | **约 10 MB** |
| 外壳内存 | 424 MB 工作集 | **约 90–130 MB** |
| 运行时 | 自带 Chromium + Node | 用系统 WebView2（Win10 1803+ 自带） |
| 引擎 | Node 1.1.1 | Rust 1.1.2 |

数据目录、配置格式、`/health`、`/v1/*` 端点全部与旧版兼容 —— 可以直接指向旧配置。

## 已验证

- 引擎 96 个单元测试、外壳 72 个单元测试全绿。
- 装好的安装包用真实 28 家供应商配置启动：`/health` → `engine=rust version=1.1.2-rust providers=15 accounts=22`。
- **三种协议对真实上游全部 200**：`/v1/chat/completions`（2.2s）、`/v1/messages` 非流式（2.2s，`stop_reason=end_turn`）、
  `/v1/messages` 流式（12 帧含 `message_stop`）、`/v1/responses`（10.2s，`status=completed`）。
- 8 个页面（概览/供应商/模型/客户端接入/设置/使用记录/日志/帮助）逐页截图，0 个 JS 异常。
- 一键写入：**dsh / claude-code / codex / opencode / envscript 五个目标**的预览、写入、恢复都实跑过
  （含「用户指定的模型已不存在」的拦截路径）。预览显示的是**写完后的整份文件**（Key 已打码），
  能看清 gateway 段落在哪一层、其它供应商有没有被动到。
  恢复经验证**逐字节等于原文**，用户已有的其它配置（如 `kingrouter` 供应商、`KEEP_ME` 环境变量、
  TOML 注释与 `[other]` 表）全部原样保留。
- 连通性测试 / 目录抓取 / 模型列表 / 测速：用本地 mock 上游验证（不打真实供应商）。
- 三项防护（概览页「防护计数」）全部真实生效，用本地 mock 逐项触发过：
  - **循环守卫**：上游连吐 300 段相同的「正在思考。」→ 第 259 帧处切断并补 `loop_guard` 错误帧；
    非流式请求回 502 + 明确错误码。正常文本（含反复权衡的 reasoning）不误判。
  - **工具死循环拦截**：`/v1/chat/completions`、`/v1/responses`、`/v1/messages` 三种协议下，
    agent 连续 8 轮发起同一批调用且结果一致 → 本地作答、上游零请求；结果每轮不同的反例不拦。
  - **上下文窗口过滤**：4K 窗口的候选在 40K tokens 的请求下被排到 200K 窗口之后（不删除，
    全都失败时仍会轮到它）。

## 新增能力：同一家供应商配多个接入点

```json
{ "id": "multi", "baseURL": "https://a.example.com/v1",
  "baseURLs": ["https://b.example.com/v1", "https://c.example.com/v1"] }
```

原版没有这个 —— 原版的「出口轮换」换的是**代理 IP**（`proxy.outlets`），不是供应商地址；
那套按你的要求不做。

行为：首选连不上或返回 429 → 自动换下一个地址重试（同一请求最多试 3 个）；连续失败 2 次
或遇 429 的地址冷却 120s / 60s；全部冷却时仍会尝试失败最少的那个，不当场判死。
4xx（401/403/404/400）**不换** —— 上游明确拒绝，换镜像照样被拒。
429 时**先换地址、不立刻冷静 Key**，否则后面那条好地址会因为「没有可用账户」被跳过。

界面上：供应商卡片显示 `＋N 个备用地址`，编辑器里有「备用接入点」文本框（每行一个）；
概览的代理行尾显示 `N 家有备用地址`；`/health.baseURLs` 给出每家的可用数、当前生效地址与
每个地址的冷却剩余。

已实测：首选死/备用活 → 200 且日志有换址记录；429 → 200；全坏 → 502 且熔断只记 1 次；
`/reset-cooldowns` 能把地址冷却一并清掉（提示文案也从「出口冷却」改为「接入点冷却」）。

## 尚未移植（界面上会明确提示，不会静默失败）

- 代理出口轮换（`proxy.outlets`，换出口 IP）—— 按你的要求不做。

## 防护开关

`gateway.config.json` 里三个键，缺省全开，也可用环境变量覆盖：

| 配置键 | 环境变量 | 缺省 |
|---|---|---|
| `loopGuard` | `DSH_GATEWAY_LOOP_GUARD` | `true` |
| `toolLoop` | `DSH_GATEWAY_TOOL_LOOP` | `true` |
| `roomy` | `DSH_GATEWAY_ROOMY` | `true` |
| `roomyLearn` | `DSH_GATEWAY_ROOMY_LEARN` | `false` |

计数只在本进程内累计，重启归零 —— 它回答的是「这个进程替你拦了什么」，
历史记录看日志里的 `[loop]` 与 `[route] … 装不下的候选` 行。

## 两个必须知道的坑

1. **不要和 Electron 版共用同一个端口**。两版配置里 `port` 都是 3091，同时运行会有一个起不来。
   外壳会识别出「3091 是 Electron 版占着的」，记一条日志然后拒绝启动，**不会**去杀掉对方进程。
2. **放在 `D:\IDE\dsh` 目录树下的 exe 启动即退**（`0x80000003`）。这是该目录继承来的 ACL 标记
   导致 Chromium/WebView2 沙箱初始化失败，与产物无关；装到 `%LOCALAPPDATA%\Programs\...`
   或任何普通目录都正常。
