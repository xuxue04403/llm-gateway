# LLM Gateway Rust 1.1.3 —— 交付说明

用 Rust 重写桌面外壳（Tauri 2）后的版本。**渲染层沿用原有界面**（未重写、未改样式），
外壳主进程从 Electron（11,845 行 JS）换成 Tauri + Rust（约 6,000 行 Rust）。

## 1.1.3 的变化

- **修复：一键获取全部模型失效**。1.1.2 把「模型目录」请求打到了 `/v1/chat/completions`
  （这是 1.0.3 的旧行为），上游按普通对话解析一个 GET 响应体，于是报
  `invalid character '<' looking for beginning of value` → 模型列表永远拿不到、参数无从回填。
  现在三种模式各归其位：完整目录 → `/v1/models`；「仅拉取 ID 列表」→ `/v1/models`（只取 `id`）；
  模型参数探测仍是逐条发最小请求。实测 opencode 一次拿到 **36 个模型**，上下文 / 最大输出 /
  图片支持自动回填（`deepseek-v4.1-flash` → 1,048,576 / 384,000 / ✔），已知表里没有的留空。
- **统一可执行文件名**：安装后目录里的主程序就叫 `LLM-Gateway-Rust.exe`，不再是构建名
  `llm-gateway-shell.exe`。发布目录、安装目录、快捷方式、窗口标题四处一致。
- 版本号 `1.1.3-rust`（引擎 /health 与界面品牌位同步）。

## 文件

| 文件 | 说明 |
|---|---|
| `LLMGateway-Setup-1.1.3-rust-x64.exe` | NSIS 安装包，2.3 MB。当前用户安装（不需要管理员） |
| `LLM-Gateway-Rust.exe` | 主程序**单文件**（免安装直接跑；安装包里也是同一个文件，装好后同名） |

**只有一个 exe。** 网关引擎（`llm-gateway-rust.exe`，2.2 MB）已经嵌进主程序，
首次启动时释放到数据目录的 `engine\` 子目录，之后不再重写（用 sha256 判断是否已是最新）。
安装包里没有单独的引擎文件 —— 这是 1.1.2 起的变化。

两个 exe 均已用本机自签证书签名（`CN=LLM Gateway Rust (Local Build)`）。
**仅在本机有效** —— 别的机器没有这张根证书，SmartScreen 仍会提示未知发布者。

> 发布前验证在 `..\..\out\LLM-Gateway\` 做（同一份 exe + 真实数据），验证通过才覆盖到本目录。
> 这样交付目录里不会留下测试日志、释放出来的引擎副本。

## 与原 Electron 版的关键区别

| 项 | Electron 版 1.1.1 | Tauri 版 1.1.3 |
|---|---|---|
| 安装包 | 110.4 MB | **2.3 MB** |
| 安装后占用 | 363 MB | **约 10 MB** |
| 分发文件数 | 多个 exe + 资源目录 | **1 个 exe** |
| 外壳内存 | 424 MB 工作集 | **约 90–130 MB** |
| 运行时 | 自带 Chromium + Node | 用系统 WebView2（Win10 1803+ 自带） |
| 引擎 | Node 1.1.1 | Rust 1.1.3 |

数据目录、配置格式、`/health`、`/v1/*` 端点全部与旧版兼容 —— 可以直接指向旧配置。

## 已验证

- 引擎 **97** 个单元测试、外壳 **85** 个单元测试全绿。
- 用真实 28 家供应商配置启动免安装版（`out\LLM-Gateway`，端口 3097 隔离验证）：
  `/health` → `engine=rust version=1.1.3-rust providers=15`；界面品牌位显示 `v1.1.3-rust`。
- **1.1.3 修复项在 release 版上复验**：供应商页 → opencode → 「一键获取全部模型」→ 36 行
  （`已选 36 / 36`），`deepseek-v4.1-flash` 回填 1,048,576 / 384,000 / 图片 ✔，
  `grok-4.7` 等未知参数的留空；验证后 `gateway.config.json` 未被改写。
- 安装包内 `MAINBINARYNAME` 已确认为 `LLM-Gateway-Rust`（见打包产物 `installer.nsi`），
  装好后目录里就是 `LLM-Gateway-Rust.exe`。
- **三种协议对真实上游全部 200**：`/v1/chat/completions`（2.2s）、`/v1/messages` 非流式（2.2s，`stop_reason=end_turn`）、
  `/v1/messages` 流式（12 帧含 `message_stop`）、`/v1/responses`（10.2s，`status=completed`）。
- 8 个页面（概览/供应商/模型/客户端接入/设置/使用记录/日志/帮助）逐页截图，0 个 JS 异常。
- 一键写入：**dsh / claude-code / codex / opencode / envscript 五个目标**的预览、写入、恢复都实跑过
  （含「用户指定的模型已不存在」的拦截路径）。预览显示的是**写完后的整份文件**（Key 已打码），
  能看清 gateway 段落在哪一层、其它供应商有没有被动到。
  恢复经验证**逐字节等于原文**，用户已有的其它配置（如 `kingrouter` 供应商、`KEEP_ME` 环境变量、
  TOML 注释与 `[other]` 表）全部原样保留。
- 连通性测试 / 目录抓取 / 模型列表 / 测速：用本地 mock 上游验证（不打真实供应商）。
- **「一键获取全部模型」对真实上游实测可用**：16 家配了 `baseURL` 的供应商逐家拉取，
  14 家成功（最大 628 个模型），模型参数（上下文 / 最大输出 / 图片支持）自动回填 ——
  已知表里没有的**留空**，不会替你编一个数字。剩下 2 家是上游自己不提供服务：
  `workbuddy`（`copilot.tencent.com/v2` 没有 `/models`，404）、
  `freebuff`（`www.codebuff.com` 返回 HTML 而非 JSON）。
- **日志可分析**：一次请求在日志里留下四行同一请求号 ——
  ```
  [req]   r000001 POST /chat/completions mock-alpha stream=0 msgs=1 tools=1 ~11tok max_tokens=60
  [route] r000001 mock-alpha → mockprov / mock-alpha
  [call]  r000001 mock-alpha mockprov status=ok stream=0 dur=5ms url=http://… from=local
  [usage] r000001 mock-alpha mockprov /chat/completions status=ok stream=0 in=51 out=12 dur=5ms
  ```
  以前只有一行 `[call] … status=ok dur=1987ms cred=key1`，看不出带了几条消息、几个工具、
  多长上下文、花在输入/输出各多少 token。日志页把 `[时间] [来源] 正文` 分色显示。
  日志页**累积**显示本次运行的全部日志（以前每来一段增量就整段替换，页面永远只剩最新一行）；
  每次「启动 / 重启」会自动清空上一轮，文件 `logs\gateway.log` 也同步清空。
- **`/health` 带 `port` 字段**：报的是引擎**实际监听**的端口（端口被占自动让路到 3092 时也是 3092，
  不再只是配置里写的那个）。
- **托盘图标随状态变色**：运行中显示原色 Rust 橙，停止时显示灰色，tooltip 同步
  `运行中 :3091` / `已停止`（以前 tooltip 只在启动时设一次，网关后来起来了仍显示「已停止」）。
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

1. **和 Electron 版同时运行会自动让路，但你得知道它让到了哪个端口**。两版配置里 `port` 都是 3091。
   若 3091 被占（最常见就是常驻的 Electron 版），外壳会**自动改用 3092（或后续空闲端口）启动**，
   日志记一条 `端口 3091 被占用，本次改用 3092 启动（配置未改动；客户端请临时指向 3092）`，
   界面状态栏显示 `运行中 · 端口 3092（3091 被占用）`。
   **配置里的 `port` 不会被改** —— 所以你把客户端指到 3091 会连到另一个版本的网关上。
   想固定端口就去设置里改一个互不冲突的值。外壳**不会**去杀占用端口的进程。
2. **放在 `D:\IDE\dsh` 目录树下的 exe 启动即退**（`0x80000003`）。这是该目录继承来的 ACL 标记
   导致 Chromium/WebView2 沙箱初始化失败，与产物无关；装到 `%LOCALAPPDATA%\Programs\...`
   或任何普通目录都正常。
