<p align="center"><img src="assets/llm-gateway.png" width="120" alt="LLM Gateway 图标"></p>

# LLM Gateway

[![Release](https://img.shields.io/github/v/release/xuxue04403/llm-gateway?label=%E4%B8%8B%E8%BD%BD&color=2ea043)](https://github.com/xuxue04403/llm-gateway/releases/latest)
[![License](https://img.shields.io/github/license/xuxue04403/llm-gateway?color=blue)](LICENSE)
[![Tests](https://img.shields.io/badge/tests-487%20passed-2ea043)](#测试与校验)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-0078d4)](#下载)

通用桌面版 LLM 网关。把十几种上游模型服务（OpenAI / Anthropic / 各家中转）聚合成**一个本地端点 + 一把 Key**，
并支持**一键写入** dsh / Claude Code / Codex / OpenCode 等客户端的配置。

从 `dsh-app` 的模型网关部分拆分而来。引擎最初的副本是逐行一致的，后来为提升客户端仿真
与防封禁能力改过若干处 —— 这些改动**全部登记在案、可机器复核**（见下文「引擎差异校验」），
不是"悄悄改过"。校验的粒度是块，能保证什么、不能保证什么那里写得很明白。

---

## 下载

到 **[Releases](https://github.com/xuxue04403/llm-gateway/releases/latest)** 页面下载，三种形态按需选：

| 文件 | 适合 | 数据位置 |
|---|---|---|
| `LLMGateway-Portable-<版本>-x64.exe` | **单文件绿色版**：丢进 U 盘或任意目录双击就跑 | exe 同级的 `data\` |
| `LLMGateway-Setup-<版本>-x64.exe` | 安装版：可选安装目录、带开始菜单项 | 安装目录下的 `data\` |
| `LLM-Gateway-<版本>.zip` | 绿色目录压缩包：解压即用，便于团队分发 | 目录内的 `data\` |

**不需要预装 Node.js，也不需要 .NET 或任何运行库。** Windows x64。

> 从 Releases 下载的 exe 建议核对 SHA256 —— 每个 Release 的说明里都附了校验和：
> ```powershell
> Get-FileHash .\LLMGateway-Portable-0.5.0-x64.exe -Algorithm SHA256
> ```

### 三步跑起来

1. 双击运行 → 左侧「**供应商**」→ 添加你的上游：填 **Base URL** + **API Key**
2. 点「**⚡ 一键获取全部模型**」→ 勾选要用的 → 应用到模型表
3. 顶栏点「**启动网关**」→ 再到「**客户端接入**」页选目标 → **预览** 看 diff → **写入**

首次启动会**自动尝试导入** dsh-app / DSH 桌面助手已有的 `gateway.config.json`（那里面是你的真实供应商与密钥），
找不到就是空配置，自己加即可。

---

## 从源码构建

```powershell
# 开发运行（源码树）
npm install
npm start

# 打安装包 + 单文件便携 exe（electron-builder）
npm run dist
#   dist\LLMGateway-Setup-<版本>-x64.exe      安装版（NSIS，可选安装目录）
#   dist\LLMGateway-Portable-<版本>-x64.exe   单文件绿色版：双击即用，无需安装
#   dist\win-unpacked\                        未打包的解包目录

# 打绿色免安装目录（解压即用，数据随目录走）+ zip
npm run portable
#   out\LLM-Gateway\LLM Gateway.exe           绿色目录
#   out\LLM-Gateway-<版本>.zip                分发用 zip

npm run icon     # 仅生成图标（程序化绘制，零外部素材）

npm test         # 487 项测试，应全绿
npm run parity   # 引擎差异校验：清单已腐烂、恒 FAIL（45 条历史欠债，详见下文）
```

要求 Node.js ≥ 20。

两种绿色形态都满足"免安装"，按需选：

| 形态 | 适合 | 数据位置 |
|---|---|---|
| **单文件便携 exe** | 丢进 U 盘/任意目录双击就跑 | exe 同级的 `data\`（靠 electron-builder 注入的 `PORTABLE_EXECUTABLE_DIR` 定位——它会把程序自解压到临时目录，直接用 `process.execPath` 会把数据丢在临时目录里，这点已专门处理） |
| **绿色目录 / zip** | 团队分发、想看清里面有什么 | 目录内的 `data\` |

两者都不需要目标机器预装 Node.js，也不需要安装 .NET/运行库。

首次启动会**自动尝试导入** dsh-app / DSH 桌面助手已有的 `gateway.config.json`（那里面是你的真实供应商与密钥），
免得重填一遍。绿目录被复制到别处后自动探测找不到，可在「设置 → 配置文件 → 从文件导入…」手动指路。

---

## 它能做什么

### 一个端点，一把 Key

| 项 | 值 |
|---|---|
| OpenAI 兼容 | `http://127.0.0.1:<端口>/v1` |
| Anthropic 兼容 | `http://127.0.0.1:<端口>` ← **不带 /v1** |
| 统一 Key | 界面「概览」页一键复制 |

支持的协议：`POST /v1/chat/completions`、`POST /v1/responses`（含取回 / 取消 / 删除 / input_items 子路由）、
`POST /v1/messages`、`GET /v1/models`、`GET /health`；另有 `POST /reset-cooldowns`（一键清空全部冷却/熔断状态，
**需统一 Key**，界面「概览 → 账户池与冷却 → 恢复」按钮调的就是它）。

### 网关引擎能力（全部保留自 dsh-app）

- **多供应商路由**：按 `priority` 升序，同级内按列表顺序；支持「主备」与「负载均衡（轮询）」两种策略
- **自动故障切换 + 分级熔断**：401/403 与「余额/额度」类拒绝断 30 分钟；网络/5xx 连续 3 次断 90 秒，指数退避
- **半开探测**：冷却后放**一个**探测请求试上游；供应商显式声明 `timeoutMs` 时探测也按它执行
- **账户池**：同一供应商多把 Key 轮换；额度耗尽（账户级）/ 登录失效（账户级）/ **账号被上游封禁（账户级，12 小时）** / 限流（**模型级**）分别冷却
- **WorkBuddy 接入**：直接读腾讯 CodeBuddy 桌面版的登录凭据并自动刷新，多账号池
- **WorkBuddy 凭据自愈**：同一个账号的 token 会被**桌面端与网关两边各自刷新**，任一方刷新后另一方的旧 token 立刻失效 —— 上游回 `401/403`、`12153` 或 `11128`。这类失败与"额度耗尽/限流"处置完全相反：换账户没用（同一台机器的凭据是同一套），正确做法是**作废缓存、强制刷新（不看本地 `expiresAt`）、用新 token 原地重发同一个账户**，每账户最多一次；刷新也拿不到新凭据才冷却账户。2026-10-30 前这里直接 `markAccountFailure(...,'session')` 冷却 60 分钟，现象是"WorkBuddy 时不时整家挂一小时"。直通（chat）与 Anthropic 翻译两条路径都覆盖，日志会打出 `凭据被上游拒绝 → … 原地重试同一账户一次`
- **WorkBuddy 渠道指纹改写**：2026-10-20 起腾讯网关对**请求体文本**做渠道校验（`system` 里出现 `You are an AI agent powered by DeepSeek Harness.` 就回 `400 / 11128`）。网关在发上游前把身份句换成中性开场白、并抹掉残留品牌词，默认只动 `system`（实测 `user` 里同一句不触发），`identityScrub: "all"` 可全角色改写；三条协议（chat / Anthropic 翻译 / Responses）都覆盖
- **WorkBuddy 句式指纹改写（2026-10-30）**：身份句改完之后仍有 `11128`。二分实测把触发面缩到**两句连写**——`Tokens prefixed with @ are paths the user explicitly referenced.` 紧跟 `Relative paths resolve from the workspace root; absolute paths identify files or directories on the host.`：单发任一句是 200，两句连写就是 `11128`（把那个 `@` 删掉、或换成 `at`、或整段换说法即 200；长度、工具数量、请求体量全部排除）。网关发上游前把这类「像 Claude Code 的提示词句式」换成等价说法（语义不动），日志打 `渠道**句式**改写：N 处`
- **WorkBuddy 11128 自救（同上）**：身份句与句式两道改写都做完**仍**被拒 → 换一份没有任何客户端特征的中性 `system`，**原地重发一次**（每家每轮最多一次），而不是直接 failover。理由：`system` 是每轮都带的，认得出来就等于这家**永远**用不上。代价是这次请求丢了 `system` 里的细节指令（工具声明与工具调用不受影响）。日志打 `把 system 换成中性说明（N 字符）后再发一次`。⚠ 这一级目前只做在 **Anthropic 翻译路径**（DSH / Claude Code 走的这条）；直通 chat 路径（Codex 类客户端）只有前两级改写，仍失败即换家 —— 原因是那里的 body 由调用方在候选循环外构建，改它会影响别的家
- **WorkBuddy 头指纹对齐**：会话头用官方那种 **32 位 hex**（不是 UUID），补国内 IDE 专属的 `x-agent-intent` / `x-model-id` / `x-product-code` / `x-product-version` / `x-env-id`，**不再发** `x-no-user-id` 一类官方根本没有的哨兵头；国内与国际是**两套头集**，国际版额外带 `x-root-request-id`、且一个国内专属头都不能漏过去。这条通道**不继承客户端透传头**——`fetch` 会自动补 `accept-language: *` / `sec-fetch-mode: cors`，让它们覆盖官方值恰恰是非官方渠道的指纹
- **Freebuff 免费车道（2026-12-04）**：把 Codebuff / Freebuff 的免费额度接成普通 OpenAI 兼容上游。凭据复用本机 Codebuff CLI 登录态（`~/.config/manicode/credentials.json` + `device-key.json`，也可用 `FREEBUFF_TOKEN` 或该家 `apiKey` 覆盖），网关自动完成「拉目录 → 设备公钥注册 → 申请会话（admission）→ START run → 注入 `codebuff_metadata` → Ed25519 设备签名」整套流程，再把只回 SSE 的上游按客户端要求聚合/透传。模型清单**动态发现**（chat 必须发目录里的 `handle`，写死 `key` 会被拒），`auth` 填 `freebuff` 即可。⚠ 一个账号同时只能有一个会话，和桌面版/网页版同时用会互踢（上游 409 `session_superseded`），网关内部已按供应商串行化；免费额度按 freebucks 计，标价 &gt;0 的模型会扣每日额度。头集合是**精确指纹**（多一个 `sec-fetch-mode` 就 403 `free_mode_cli_required`），所以这条车道用一个包了默认 dispatcher 的 fetch 把 undici 自动补的 `sec-fetch-mode` 抹掉——不改用 `node:https`，因为那会绕过 `NODE_USE_ENV_PROXY` 代理。**入场券**：上游按 `messages[0]` 的 system 提示词判定"是不是官方 CLI"——必须以 `You are Buffy, the coding agent behind Codebuff.` 开头，缺这句/改写一个字符一律 403 `free_mode_cli_required`（2026-12-04 实测；与头集合、元数据、模型无关）。网关会在 `messages[0]` 前补上这句、同时保留客户端原有 system 内容。**会话名额**：账号上已有别的实例占名额时 admission 回 409 `premium_slot_taken`，必须把 `currentInstanceId` 当 `x-freebuff-takeover-instance-id` **再 POST 一次**接管（只复用旧会话 chat 会 428/403）；模型不在本账户开放列表则回 409 `model_unavailable`（带 `withdrawn` 的已下架），换模型才有用。**计费与排队**：免费车按 freebucks 记每日额度，429 `rate_limited` 会在错误信息里给出重置时间；428 `waiting_room_required` 是免费车满员/地区受限时的等待室（`countryBlockReason:"country_not_allowed"` 时尤其常见），官方 CLI 同样会遇到
- **WorkBuddy 5.12+ 版本化安装的凭据探测（2026-12-04）**：新版 WorkBuddy 把 Electron 主体装进 `versions\<版本>\WorkBuddy-app.exe`（安装根的 `WorkBuddy.exe` 只是 0.5 MB 启动器，`share-target\WorkBuddyShareTarget.exe` 是辅助程序）。旧探测只扫一层子目录，于是把 88 MB 的辅助程序当主程序 spawn，报「取不到 WorkBuddy 静态加密密钥」并冷却整个账户。现在会再展开一层 `versions/*`、要求同目录有 `resources\app.asar` 才认，且启动器与辅助程序排在后面。装在非默认目录时仍可用 `WORKBUDDY_ELECTRON_BIN` 指向 `WorkBuddy-app.exe`
- **客户端仿真**：`claude` / `codex` / `cline` 三档，按主机名自动推断，也可逐家覆盖
- **循环守卫（吸收自 [magpie](https://github.com/yetone/magpie)）**：流式答复边转发边切片，最近 256 个片段里只剩 ≤24 种内容就判定「模型陷进重复」并主动切断、明确告知客户端（`loop_detected`），而不是让客户端干等 token 上限。三条流式路径全覆盖；reasoning 不参与判定（模型反复权衡时它天然高重复，会把正常回复切掉）
- **工具死循环拦截（同上）**：agent 连续 8 轮发起**完全相同**的一批工具调用（调用 + 参数 + 结果都归一后相等，运行噪声如 `Wall time`/`Chunk ID` 先抹掉）→ 网关**本地作答、一次上游都不发**，这一轮不消耗任何额度。判在**请求体**上：agent 每轮都携带整段对话，等上游回话再判等于钱已经花了
- **上下文窗口过滤（同上）**：候选对该模型声明的 `contextWindow` 装不下这次请求（按字节/4 估算）时，把该候选**排到最后而不是删掉** —— 装得下的先跑，全失败后仍会轮到它们。窗口未声明、只有一个候选、没有候选装得下时**什么都不做**（零误动的边界）。窗口来源：① 配置里声明的 `contextWindow`（最权威，同一逻辑名的多条映射任一填了都算）② 可选地从上游 `/models` 的 `context_length` **学**（`roomyLearn`，**默认关闭**）。默认关是因为实测 15 家启用家里只有 commandcode / commandcode-haiku / sensenova / amd 四家的目录带这个字段，其余 11 家只回 `{id,object,created,owned_by}`——对多数家是白跑一趟真实上游请求，也与「配置齐全时请求路径零探测」的既有约定相冲。**任何情况下都不猜数字**：猜大了会把请求发给装不下的家，猜小了会把好模型永久排到最后，两种都比不做更糟
- **用量口径对齐（2026-11-04）**：Anthropic 的 `usage` 是**三桶互斥**（`input_tokens` + `cache_read_input_tokens` + `cache_creation_input_tokens` = 总输入），客户端正是拿这三者算缓存命中率；而 OpenAI chat 的 `prompt_tokens`（Responses 的 `input_tokens`）**包含**缓存命中。旧实现把 `prompt_tokens` 直接当 Anthropic 的 `input_tokens` 报出去，缓存段被算两遍 —— 实测真实 96%（4224/4386）被显示成 **49%**（用户截图那个数）。现在按**形状**判定后相减（Anthropic 直通不动，再减会变 0），非流式、流式 `message_delta`、矩阵路径编码器三处口径一致；OpenAI 形状的客户端（chat / Responses）反而补齐了此前缺失的 `prompt_tokens_details.cached_tokens`
- **SSE 透传**、**密钥打码**、**thinking 能力自动学习**、**图片（vision）路由**、**模型映射（上游 ID ↔ 逻辑名）**

### 界面（相对原设置页重做）

- **概览**：运行状态、接入信息（点一下即复制）、**账户池与冷却可视化**（原界面从未展示过 `/health` 的这些数据）、**一键恢复**（把冷却/熔断/受限的供应商立刻放行 —— 冷却状态存在网关进程内存里，以前只能靠重启网关或干等，最长要等 12 小时）、**防护计数**（循环守卫 / 工具死循环拦截 / 上下文窗口过滤各自生效过几次 —— 刻意区分「已关闭」与「已开启但未触发」，两种 0 不能长一样）
- **供应商**：**三种方式调序**（点 `#序号` 直接输入目标位次，一步到位 / 拖拽 / ▲▼ 单步）、内联启用开关、**逐家连通性测试**、**从上游拉取模型目录**、抽屉式编辑器（含协议/quirks/请求头/超时/账户池等全部高级字段）。「测试」的结论分**三档**而不是"通/不通"：可用（绿）／**判不出来**（黄：限流、模型级限制、本机代理没开、连接超时）／明确不可用（红：凭据被上游拒、连目录都进不去）。遇到模型级失败会自动**换配置里其余已声明模型再试**（第一个模型没渠道 ≠ 这家坏了）；本机代理连不上时列表上方会写明"本次已降级直连"，而不是让一排红点冒充"渠道全挂"
- **模型**：汇总所有客户端可选的逻辑模型，标出「只有一家提供」的单点风险
- **客户端接入**：每个目标都有 **检测状态 → 预览 diff → 写入 → 一键恢复备份**
- **设置**：端口、路由策略、客户端仿真、**工具裁剪开关与上限**（默认关闭）、代理（含直连清单）、应用偏好、配置导入导出、原始 JSON 编辑
- **日志**：关键字过滤、级别着色、自动滚动

---

## 一键写入：端点约定（最容易填错的地方）

各个客户端对 `baseURL` 的要求**恰好相反**，这是实测与官方文档共同确认的：

| 客户端 | 配置文件 | baseURL | 说明 |
|---|---|---|---|
| **dsh** | `~/.dsh/settings.yaml` + `.credentials.yaml` | 由「客户端仿真」决定 | `claude` → `http://127.0.0.1:PORT`（不带 /v1）；其余 → 带 /v1 |
| **Claude Code** | `~/.claude/settings.json` 的 `env` 段 | `http://127.0.0.1:PORT`（**不带 /v1**） | 客户端自己拼 `/v1/messages`；写成带 /v1 会变 `/v1/v1/messages` → 404 |
| **Codex** | `~/.codex/config.toml`（+ `auth.json`） | `http://127.0.0.1:PORT/v1`（**要带**） | Codex 把 `/responses` 拼在其后 |
| **OpenCode** | `~/.config/opencode/opencode.json` | `http://127.0.0.1:PORT/v1` | 新增一个 `@ai-sdk/openai-compatible` provider |
| **通用** | `<数据目录>\clients\` | 两种都生成 | 环境变量脚本 + 端点速查，覆盖 Aider / Continue / Cline / Roo / Chatbox / Qoder CLI 等 |

> **iFlow CLI 已于 2026-04 停止服务**（官方 2026-03-20 停止维护、04-17 正式关闭，API 与模型库同步关停），
> 因此不再作为写入目标。若你此前用它写入过，备份仍在 `~/.iflow/settings.json.bak-llmgateway`，
> 那是一份普通 JSON，手工改回 `.iflow/settings.json` 即可。官方建议迁往 Qoder —— 用上面的「通用」端点即可接。

### 三条硬保障

1. **写前必备份**：原文件复制为 `.bak-llmgateway`（已存在则不覆盖，保留最原始那份）；备份失败**中止写入**。
2. **只动自己那一块**：JSON 用「读-改-写」、TOML 用定点表替换。你 `settings.json` 里的几十个插件、
   `config.toml` 里的 `[mcp_servers.*]` / `[projects.*]`、`opencode.json` 里其它 provider 全部原样保留。
3. **可一键恢复**：界面上每个目标都有「恢复备份」，恢复后与原始内容**逐字节一致**（有测试锁死）。

### 哪些不做

- **Cline / Roo Code**：它们的 API Key 存在 VS Code 凭据库（DPAPI `v10` 密文）里，且 3.78 起改用 protobuf
  状态层——外部写入既不可靠也不安全。这类客户端只在「通用」目标里给出字段值，请手工填。
- **Gemini CLI**：走 Gemini 原生 API（`/v1beta`），本网关不提供该协议；官方也没给在 `settings.json` 里写
  baseURL 的键。接不进来。

---

## 数据与配置

| 项 | 位置 |
|---|---|
| 数据目录 | 优先 `<exe 所在目录>\data\`（绿目录，复制即迁移）；源码直跑用 `<项目根>\data\`；回退 `%APPDATA%\llm-gateway\` |
| 网关配置 | `<数据目录>\gateway.config.json` |
| 应用设置 | `<数据目录>\settings.json` |
| 网关日志 | `<数据目录>\logs\gateway.log`（引擎写；超过 5MB 轮转为 `.1`/`.2`/`.3`，共留 3 份历史，**不清空**） |
| 应用日志 | `<数据目录>\logs\app.log`（界面报错也会进这里） |
| 崩溃现场 | `<数据目录>\crash\`（网关反复异常退出时固化，含脱敏后的配置摘要） |
| 用量记录 | `<数据目录>\logs\usage\YYYY-MM-DD.jsonl`（按天一个文件，只记 token 数量，不记正文；**保留 90 天**，对齐界面能选的最长区间，可用 `DSH_GATEWAY_USAGE_KEEP_DAYS` 覆盖） |

环境变量覆盖：`LLM_GATEWAY_DATA_DIR`（数据目录）、`LLM_GATEWAY_IMPORT_CONFIG`（指定导入来源）、
`DSH_GATEWAY_*`（引擎的端口/超时/熔断等旋钮）。

---

## 测试与校验

```powershell
npm test                    # 487 项，全绿
npm run parity              # 引擎相对 dsh-app 版本的差异是否与"声明清单"一致
npm run check               # 语法检查（注意：只覆盖宿主层 4 个文件，不含 14000 行的引擎）
```

> ⚠ 两点容易误解（2026-11-12 审计 M3/M8）：
> ① `npm test` 里 `gateway.test.js` 那组是**端到端**的：它会真的 spawn 一个引擎。若引擎 20 秒内没就绪，现在会**以退出码 1 失败**（旧版本是打印 `[SKIP]` 然后 `exit 0`，等于 238 条一条没跑还报绿）。确实需要在残缺环境里跳过，显式设 `LLM_GATEWAY_TEST_ALLOW_SKIP=1`，并明确知道"这次的绿不算数"。
> ② 这些用例里有一部分依赖**本机 WorkBuddy 登录态**（`auth: "workbuddy"` 的夹具）。旧版本 fixture 用顶层 `apiKey` 想"短路凭据解析"，但那在引擎里根本不生效 —— 干净机器/CI 上会 503。现已修到顶层 `apiKey` 也能用，但如果你在 CI 上跑，仍建议用显式 `accounts: [{ id, authFile }]` 的写法。

| 套件 | 项数 | 覆盖 |
|---|---|---|
| `tests/unit.js` | 107 | 纯函数与文件读写：原子写/备份/恢复、TOML 词法、脱敏、模型清单推导、**模型元数据与自动映射**、配置校验、代理解析、Settings、**TOML 行形状自检**、**日志着色分级**、**引擎鉴权的恒定时间比较（源码级守卫，黑盒测不到）**、**探测超时归因（三情形各报各的话，不许断言没验证过的原因）** |
| `tests/probe.test.js` | 18 | 「测试」的**归因与聚合**（本地假上游复现）：429 tpm/rpm 判限流、`No available channel … under group` 判模型级、`only available via … product surfaces` 判产品面、403 `Authorization failed` 才判凭据、**`max_tokens or model output limit` 判成"探测请求太小"而不是渠道坏**；**第一个模型不可用 → 换下一个已声明模型，任一出字即判可用**；本机代理不通判 `proxyDown`（http / https 两条隧道都要认）；限流时不得继续打其余模型；`deepProbe:false` 时只报目录；**多 Key 聚合**（全限流→黄、一把能用→绿、全被拒→红、被拒+其余判不出来→黄且点名该换哪把、跳过的不许算被拒） |
| `tests/writers.test.js` | 50 | 5 个一键写入目标的 preview → apply → restore 全流程；"只动自己那一块"；baseURL 形态；**原文件已损坏时拦下**、**失败时仍带出备份路径**、**恢复部分失败要报出原因** |
| `tests/edge.test.js` | 29 | 边界与降级：无供应商/全停用/无模型/空 Key/坏 JSON/目标是目录/引擎缺失；dsh 预览与引擎落盘逐字一致 |
| `tests/renderer.test.js` | 26 | 界面（渲染层）：用最小 DOM 桩**真实执行** `core.js`/`providers.js`；一键获取模型的选择器、编辑抽屉的监听器生命周期、数字列转义、双击行为、**供应商序号输入跳转（插入语义 / 越界不动 / Escape 还原）**、**序号框里拖选不得拖走整行**、**工具裁剪默认关闭 / 关掉要删键而不是写 0 / 上限越界要拦下**、**日志分级（drop-thinking 说明行必须是正常色）**、**「恢复」按钮（二次确认 → 回显恢复数量 / 零恢复要如实说 / 失败必须说出来）**、**代理降级横幅（「连不上」要说明是本机代理没开；`ok:null` 不许混进"异常"计数）**、**使用帮助页底部「关于与许可」（版权/许可与 `package.json` 一致、外链必须 `target=_blank`+`rel=noopener`、版本号走运行时）** |
| `tests/security.test.js` | 19 | **每条都对应一次实跑确认过的真实缺陷**：TOML 写坏形态、读不到就中止、占位 Key、空 Key 不覆盖凭据、脚本注入、密钥脱敏 |
| `tests/gateway.test.js` | 238 | 网关引擎端到端：鉴权、SSE、三协议翻译、熔断、账户池、客户端仿真、**逐模型超时**、**仿真头镜像防漂移**、gzip 压缩 SSE、地区受限 403 不连坐、客户端指纹被拒、Retry-After 遵循、**用量口径（chat 的 prompt_tokens 含缓存 → 报 Anthropic 前必须减；直通不得再减一次）**、**WorkBuddy 渠道身份改写（chat / Anthropic 翻译 / Responses 三协议 + 路径语境不得改写 + 非本家不得改写）**、**循环守卫（三条流式路径 + 正常答复不得误切）**、**工具死循环拦截（chat 与 Anthropic 两入口）**、**上下文窗口过滤（排到最后而非删除 + 零误动边界 + 同名映射第二条也算 + 从目录学窗口 + 学不到不得猜）**、**11128 现场转储（开关关着不落盘 + 错误体打码）**、**用量保留期覆盖界面最长期（90 天，可 env 覆盖）**、**账号被封禁（11140）单独成类而非"登录失效"**、**/health 的防护计数（只增对应那一项）**、**11128 转储保留上限（打 26 次只留 20 份）**、**裸高熵凭据兜底脱敏（无前缀无关键词）**、**网关 apiKey 不足 16 字符必须 401**、**一键恢复 `POST /reset-cooldowns`（真清掉账户冷却；无 Key 401 / GET 405 且都不得有副作用）**、**WorkBuddy 头指纹对齐（会话头 32hex / 国内补 5 个官方头 / 不得发哨兵头 / 国内专属头不许漏到国际）**、**WorkBuddy 凭据自愈（401/403 → 强制刷新后原地重试同一账户、不得把账号冷却 60 分钟；直通与 Anthropic 翻译两条路径；刷新也救不了时才冷却并换家）**、**WorkBuddy 句式指纹（两句连写才触发 —— 单发任一句 200、删掉那个 `@` 或换说法 200，长度/工具数全部排除）**、**11128 三级自救（换中性 system 原地重发，每家每轮一次；改的必须是本轮真正发出去的 body）**、**分销商 503「No available channel … under group」（判模型级：继续 failover、不熔断整家、记忆后不再白试）** |

### 超时怎么定（三级，就近优先）

```
模型条目上的 timeoutMs   →   供应商的 timeoutMs   →   全局默认 60s
```

**为什么需要逐模型这一级**：同一家供应商里不同模型的速度能差一个数量级 ——
实测 amd 的 `DeepSeek-V4.1-Flash` 首字节 13.7–15.5s，而同家 `DeepSeek-V4-Flash` 只要 0.7–1.1s。
只配供应商级时只能按最慢的那个定（否则慢模型永远选不上），于是一个**挂住**的慢模型
就能吃掉整个客户端预算，把该家快的模型一起拖累。

在「供应商 → 模型映射」表里，每行都有一个"超时(ms)"列，留空即用供应商级。

### 一键获取全部模型

「供应商」页 → 编辑某家 → **⚡ 一键获取全部模型**：

1. 拉上游 `/models` 目录（**带与网关转发时相同的客户端仿真头** —— 少了这个，cline 这类
   按客户端白名单放行的上游会一律 403，一个模型都拉不到）；
2. 为每个模型尽量补齐参数：上下文长度、最大输出、是否支持图片；
3. 自动映射短名：`deepseek-ai/deepseek-v4.1-flash` → `deepseek-v4.1-flash`
   （去掉厂商前缀，但**保留** `:free` 这类有语义的后缀）；
4. 摆出来让你**勾选删减**（默认全选），可选"顺便实测超时"；
5. 应用到模型表，再点「应用」保存。

**参数补不齐就留空，不编数字。** 上游 `/models` 只回 `{id, object, created, owned_by}` 时
（new-api/one-api 中转的常见形态），我们并不知道上下文长度 —— 填一个看起来合理的值会让客户端
真的按那个数字发包（有前车之鉴：dsh 写入曾因拿不到值而退回默认 1024000，等于向上游虚报 5 倍）。
所以界面上会把这些模型单独列出来，由你决定。

### 引擎差异校验（不是"零差异"，是"差异全部有据"）

引擎最初是 dsh-app 版本的**原样副本**，靠"逐行完全一致"证明"现有网关功能全部保留"。
后来为了提升客户端仿真/防封禁能力确实改了若干处，于是那句话不再成立 —— 与其让它继续挂着，
不如换成**可机器复核的声明式差异**：

`scripts/check-engine-parity.mjs` 逐块（顶层 function/const/class）比对两个文件，要求：
- 所有变化过的块**必须**在脚本内的 `DECLARED` 清单里，且每条写明"改了什么、为什么"；
- 清单里挂着但实际没变的条目也会报错（防止清单腐烂成历史遗留）。

当前清单**已腐烂，脚本恒报 FAIL**：`DECLARED` 停在 v1.0.7 附近，v1.0.8–v1.0.18 的
改动（OpenCode 车道、出口轮换、magpie 三项、WorkBuddy 身份改写等）大量未登记，
白名单外还剩 **45 条**未声明块。这是**清单维护欠债**，不是功能回退 —— 已用
`git show <tag>:src/gateway/model-gateway.mjs` 做基线快照逐块复核过：那些块对应的
功能都是有意加的，只是当时没补理由。要恢复绿色，需要单独做一次全量登记（逐块写清
"改了什么、为什么"），不能靠脚本放水。`--verbose` 可打印已声明的每一条理由。
找不到 dsh-app 基线时会明确说明并跳过（不算失败）。

#### 这个校验**能**保证什么、**不能**保证什么

粒度是**块**，不是行 —— 这一点必须说清楚，否则容易被读成比实际更强的承诺：

| | |
|---|---|
| ✅ **能**保证 | 除 `DECLARED` 里列出的那些块之外，**没有别的块发生变化**。偷偷加函数、改别的模块、删没人管的常量，都会被抓出来。 |
| ❌ **不能**保证 | 某个块**内部**改了什么。一个块一旦进了 `DECLARED`，之后对它的任何修改（**包括整段删掉功能**）都不会再被发现。 |

实测验证过这条边界：在已声明的 `forward` 里整段删除"地区受限 403 不豁免账户"那 1632 个字符，
校验脚本照样输出 `[OK] 差异与声明一致`。（`docs/AUDIT.md` 的 K 节记录了这次对抗性实验。）

所以"功能没被删"这件事**不是靠这个脚本守的，是靠测试守的**：
`tests/gateway.test.js` 里"地区受限 403 只算这家不提供该模型、不熔断整家、不冷却账户"那几条用例，
才是真正钉住这段逻辑的东西。脚本的职责只有一件：**让"引擎相对 dsh-app 改过哪里"这件事可复核、不腐烂**。

### 模型全量体检

`scripts/test-models.mjs` 把"网关到底能不能用某个模型"从"用户遇到再说"变成可以主动跑一遍的事：

- **阶段一**：逐个逻辑模型经**正常路由**发一次最小请求 —— 回答"这个模型能用吗"。
- **阶段二**：对失败的模型，**逐个供应商单独起一个只启用该家的网关**再试 ——
  回答"到底是谁的问题"。正常路由只会说"全部失败"，分不出是某一家挂了还是所有家都挂了。

分类做得细，因为不同失败对应的处置完全不同：超时 / 凭据被拒 / 额度 / 限流 /
该家没有此模型 / 上游故障 / 空响应 / 非 JSON 响应。失败时会把**网关日志的关键行**一并打出来。

```powershell
node scripts/test-models.mjs                  # 两阶段全跑
node scripts/test-models.mjs --phase1         # 只跑阶段一（快）
node scripts/test-models.mjs --model glm-5.2  # 只测指定模型（可多次）
node scripts/test-models.mjs --json out.json  # 落一份机器可读结果
```

### 审计记录

`docs/AUDIT.md` 记录了两轮审计：第一轮是拆分审计（能力清单、拆分边界、
dsh 0.2.0 的 `settings.yaml` 迁移行为），第二轮是**全代码审计复核**——
31 项真实缺陷的机制与修法（其中 6 项会导致用户数据损坏或不可逆破坏）。
第三轮（对抗性验证 + 客户端仿真专项）的结论见 `docs/ANTIBAN.md`。

### 界面无头冒烟（开发用）

```powershell
$env:LLM_GATEWAY_DATA_DIR = "$PWD\out\_smoke-data"
$env:LLM_GATEWAY_SMOKE = "$PWD\out\smoke.png"
node_modules\electron\dist\electron.exe .
```

会逐个视图截屏到 `out\smoke-<视图>.png`，并落一份 `smoke.png.json`（含网关状态、`/health` 原始数据、
模型清单），用于核验"网关真的起来了、配置真的导入了"。仅 `!app.isPackaged` 时生效。

---

## 架构

```
src/
  main.js              Electron 主进程：窗口 / 托盘 / IPC / 生命周期
  preload.js           contextIsolation 安全桥（只暴露具名动作）
  gateway-manager.js   网关进程托管、配置读写与校验、代理解析、健康快照
  gateway/
    model-gateway.mjs  网关引擎（dsh-app 版本的逐行副本，零依赖单文件）
    gateway.config.example.json
  writers/             一键写入
    index.js           目标注册表与统一入口
    util.js            原子写 / 备份 / 恢复 / 脱敏 / 最小 TOML 定点编辑
    models.js          从网关配置推导"客户端能选到的模型清单"
    target-dsh.js      交给引擎的 --write-dsh 执行
    target-claude-code.js / target-codex.js / target-opencode.js / target-envscript.js
  probe.js             供应商连通性探测（直连 / HTTP 代理隧道，零依赖）
  datadir.js           数据目录解析 + 从既有安装导入配置
  settings.js / logger.js / crash-report.js / icon.js / paths.js / winutil.js / fs-safe.js
renderer/              界面（原生 HTML/CSS/JS，无框架、无构建步骤）
tests/                 单元 / 写入器 / 网关端到端
scripts/               引擎一致性校验 / 绿色目录打包
```

几条刻意的设计选择：

- **网关跑在子进程里**。引擎带 self-watchdog（连续 3 次 `/health` 自检失败即 `process.exit(1)` 自愈）；
  在主进程内跑，这个 exit 会把整个桌面程序带走。
- **用本程序自己的 exe 当 Node 运行时**（`ELECTRON_RUN_AS_NODE=1`）。Electron 二进制本身就是纯 Node，
  于是目标机器**不需要预装 Node**，也不会踩到"用户装的是 Node 16 而引擎要求 ≥18"这类地雷。
- **引擎不引入任何新依赖、不改一行逻辑**。界面侧的便利功能（模型清单推导、预览）在 `writers/models.js`
  里重写了几十行纯函数，并用测试钉死"与引擎 `--write-dsh` 的实际输出一致"——代价远小于破坏"零差异"这个可验证性。
- **配置编辑用内存工作副本**，点「保存并生效」才落盘并重启网关。有未保存改动时，写入客户端会明确警告
  （写入读的是磁盘上的配置）。

---

## 已知边界

写在这里是为了让你**少踩坑**，不是为了免责。

| 边界 | 说明 |
|---|---|
| **`timeoutMs` 硬上限 600000（10 分钟）** | 这不是"够不够用"，而是**下溢**：`setTimeout` 的延时上限是 2^31-1，超出的值会被 Node 悄悄改成 **1ms**。一旦配上这种值，该模型每个请求瞬间被 abort，而 AbortError 明确不重试 → 反复失败最终把**整家熔断**。配置校验会直接拒掉超限值。 |
| **无法伪装 TLS / HTTP 客户端指纹** | 程序跑在 Node 上。少数上游在连接层做指纹校验，这类拒绝换 Key、换账户、重试**全都没用**，而且继续打只会加剧风控。程序会识别出来、停止重试并说明原因 —— 但做不到"骗过去"。这是已知上限。 |
| **`/models` 目录不保证完整，也不代表你有权限** | 目录是**平台级清单**，与这把 Key 的分组、套餐、余额都无关。2026-10-27 全量实测：x666 与 sensenova 声明的模型**在目录里全都在**，生成却照样 `503 model_not_found` / `403 model is not available in the current token plan`；反过来也有目录里没有、实际能用的。所以「一键获取」拿到的清单**只是参考**，真实可用性只能靠「测试」或实测超时 —— 目录比对本身判定不了可用性。 |
| **单次「测试」的结论会翻转（实测 13.3%）** | 同一份配置、同一个脚本连跑三轮，45 个 (供应商, 模型) 组合里有 6 个结论前后不一致。成因各不相同：上游按时间片调度、限流窗口、代理侧抖动、临时无渠道。**别拿一次「测试」的红色当定论** —— 判"这家该不该删"至少跑两轮，且要区分「确定性失败」（两轮都挂，且错误文案是 `model_not_found` / `计划不含` / `余额为 0`）与「偶发」（一轮通一轮不通，多半是 `No available channel` / 超时 / `bulk_probe_detected`）。 |
| **「测试」报黄色 ≠ 这家坏了** | 黄色 = **判不出来**：限流（`429 tpm/rpm`、`concurrency limit`）、模型级限制（`No available channel … under group`、`only available via … product surfaces`、套餐不含该模型）、本机代理没开、试生成超时、上游 5xx（`high demand` / 过载 / 维护）、**试生成被 `max_tokens` 卡住**（带推理的模型会把那点额度全花在思考上 —— 这是探测请求本身太小，不是渠道坏）。红色只有两种：**所有 Key 都被上游按凭据拒（401/403）**、或**余额/额度为 0（402）**；**部分 Key 被拒、其余判不出来 → 也是黄色**，结论会点名哪把该换。黄色条目的正文会直接写下一步该做什么（等一两分钟重测 / 换模型 / 先把代理开起来），照它做即可 —— 2026-11-03 的现场就是四家被误报成红色，而它们的真实调用成功率是 137/140、37/37、9/9、37/37。 |
| **参数拿不到就留空，不编数字** | 上游只回 `{id, object, created, owned_by}` 时，我们**不知道**上下文长度。填一个看起来合理的值会让客户端真的按那个数字发包（有前车之鉴：某次写入因拿不到值而退回默认 1024000，等于向上游虚报 5 倍上下文）。这些模型会在界面上单独列出来由你决定。 |
| **上游中途断流时，两条路径的收尾方式不一样** | `forward`（字节透传：供应商协议与客户端请求的协议一致时走这条）是**纯搬运**：客户端已经收到 `HTTP 200` 和半截 SSE，上游 socket 被掐断时我们只能结束响应 —— 客户端看到的是"流突然没了"，**没有 `[DONE]`、也没有 error 事件**。`forwardAnthropicViaOpenAI` / `translateOpenAIStreamToAnthropic`（要翻译协议的那条）则能补一个 `event: error` + `message_stop`，因为它在逐帧解析、知道"还差个收尾"。这不是 bug 而是取舍：透传路径的价值就在于不碰字节（thinking 签名、私有字段、上游新加的帧都能原样过去），一旦为了补收尾去解析它，就等于退化成翻译路径。判断依据：日志里搜 `stream-broken`，透传是 `upstream stream error: terminated`，翻译路径会多一条 `流翻译读取失败`。**遇到半截答复时，先看这条日志确定走的是哪条路径**，再判断是不是上游的锅。 |
| **符号链接目标未验证** | 开发机上没有管理员权限，`fs.symlinkSync` 返回 EPERM，未能测试"目标是指向别处的符号链接"时的行为。 |
| **只在 Windows x64 上验证过** | 代码里的路径处理做了跨平台考量，但 macOS / Linux 未测试。 |
| **一个模型坏掉不该拖垮整家** | 这是设计目标，也已用测试钉死（地区受限 403 只算"这家不提供该模型"，不熔断、不冷却账户）。但上游若返回**措辞不同**的拒绝，可能仍被当成整家故障 —— 遇到请在「日志」页搜 `breaker OPEN`，把上游原文附在 Issue 里。 |
| **WorkBuddy 渠道校验是猫鼠游戏** | 这道门判的是**提示词文本**，不是协议、不是 TLS 指纹。改写能过，是因为它按字符串匹配；上游换一次指纹就得跟着改一次。而且它是**抽样拦截**（社区实测约 0.05%）—— 单次成功不能说明"已经稳了"。真要长期稳定只有两条路：用官方客户端，或换一家不依赖腾讯网关的供应商。另可在 DSH 侧设 `system-prompt` 配置 `includeHarnessIdentity: false`，从**源头**不生成那句身份句（少一层对抗）。 |
| **循环守卫会误切极少数"本来就重复"的正文** | 判据是「最近 256 个片段里 ≤24 种不同内容」。正常答复远远达不到（代码、表格、说明文都有上百种片段），但**逐字重复同一行的输出**（例如生成固定格式的长表格、把同一段模板抄 300 遍）理论上会命中。命中时客户端会收到明确的 `loop_detected` 错误而不是半截正文 —— 你能一眼看出是被拦了。真需要这种输出就关掉：配置里 `loopGuard: false`（或 env `DSH_GATEWAY_LOOP_GUARD=0`）。 |
| **工具死循环拦截只在"完全相同"时才拦** | 8 轮调用的**名字、参数、结果**在归一后全等才拦。agent 只要换了个路径、加了个 `offset`、或结果里有一处不同，就**不会**被拦。这是刻意的：宁可漏拦也不能误拦正常的多轮探索。它省的是「同一件事白做 N 次」的钱，不是"所有低效循环"。 |
| **防护计数只回答"这个进程做了什么"** | `/health` 里的 `guards`（循环守卫 / 工具死循环拦截 / 上下文窗口过滤各生效过几次）**只在本进程内累计，重启归零，也不落盘**。要查历史去「日志」页搜 `[loop]` 与 `装不下的候选排到最后`。字段刻意只放整数：`/health` 免鉴权，不能出现任何可能与具体会话关联的信息。 |
| **上下文窗口过滤依赖窗口值，而多数上游不给** | 只对**知道**窗口的模型生效；不知道的一律不参与排序调整（当作"装得下"）。窗口有两个来源：① 你在模型条目里填的 `contextWindow`（最权威，同名多条映射任一填了都算）② 可选地打开 `roomyLearn: true`（或 env `DSH_GATEWAY_ROOMY_LEARN=1`）让网关去上游 `/models` 学 `context_length` —— 但实测 15 家启用家里只有 commandcode / commandcode-haiku / sensenova / amd 四家给这个字段，所以**默认关闭**：对多数家是白跑一趟真实请求。本工程刻意**不猜**窗口值（猜大了会把请求发给装不下的家，猜小了会把好模型永久排到最后，两种都比不做更糟）。 |

---

## 排错

| 现象 | 先看什么 |
|---|---|
| **双击 exe 没反应、无窗口、无报错** | 环境变量 `ELECTRON_RUN_AS_NODE` 被设成了 `1`。它会让 Electron 程序**当成纯 Node 运行、不创建窗口**，然后立刻退出（退出码 0）—— 界面上看就是"什么都没发生"。见下方专节 |
| 客户端报 401 | 「概览」里的统一 Key 是否与客户端里填的一致；改过 Key 就要重跑一次「客户端接入」 |
| 请求 404 / 模型不存在 | 「模型」页里有没有这个逻辑名——网关**只认**配置里声明过的名字 |
| 某家一直不被使用 | 「供应商」页点「测试」，看连通性；再看「日志」页的 `[route]` 行（每次请求都会记选路判定） |
| 为什么走了那家 | 「日志」页搜 `[route]`；熔断/冷却会让候选被跳过，日志里有 `skip <id> (breaker open)` |
| Claude Code 报模型不存在 | 它默认要 `opus`/`sonnet`/`haiku` 这些别名；勾选「同时改写模型别名」重写一次 |
| Codex 连不上 | 网关支持 `/v1/responses`，但**上游**也要支持；至少保留一家支持的供应商 |
| 界面白屏 | 看 `<数据目录>\logs\app.log`——渲染层的报错会写进去 |
| **WorkBuddy 一直回 400 / `11128`（unapproved channel）** | 上游判的是**提示词文本**，不是凭据、不是出口 IP、不是工具体量（这三项早逐条排除过）。排查顺序：① 日志里有没有 `渠道身份改写` —— **没有**说明请求里不含身份句，那是上游换了新指纹，开 `DSH_GATEWAY_DUMP_WB11128=1` 转储比对；**有却仍 11128** 则看第 ② 步。② 日志里有没有 `渠道**句式**改写`（2026-10-30 实测的真触发面是「两句连写」的 Claude-Code 句式，见上文特性表）—— 检查是否 `"identityScrub": false` / `DSH_GATEWAY_WB_IDENTITY=0` 把改写整个关掉了。③ 若两道改写都在跑仍被拒，本版还有最后一级：日志 `把 system 换成中性说明`（换中性 `system` 原地重发一次）。三级都试过还失败 → 多半是上游又换了新指纹，转储比对后按新句式加进 `WB_PROMPT_FINGERPRINTS`。想一刀切全角色改写：`identityScrub: "all"`（或 `DSH_GATEWAY_WB_IDENTITY=all`），代价是会改到用户原话（**对句式指纹无效**，2026-10-30 实测 scope=all 仍 11128）。 |
| **WorkBuddy 报「凭据文件是静态加密格式，解封失败」** | 日志会列出**试过哪些 exe**。5.12+ 的主程序在 `C:\Program Files\WorkBuddy\versions\<版本>\WorkBuddy-app.exe`（同目录带 `resources\app.asar`），安装根的 `WorkBuddy.exe` 只是启动器、`share-target\WorkBuddyShareTarget.exe` 只是辅助程序。装在非默认目录时设 `WORKBUDDY_ELECTRON_BIN` 指向 `WorkBuddy-app.exe`；若日志里唯一的候选是 `WorkBuddyShareTarget.exe`，说明跑的还是旧引擎（本版已会展开 `versions/*`）。不想折腾桌面凭据就在该账户配置里直接填 `apiKey`。 |

### 「双击没反应」到底怎么回事

这是 Electron 程序的一个通用陷阱，**不是本程序的 bug**，但几乎无法从现象猜到原因。

`ELECTRON_RUN_AS_NODE=1` 会让 Electron 的 exe 退化成一个纯 Node 解释器：不加载界面、不创建窗口、
没有脚本参数时直接退出（退出码 0）。于是双击之后**什么都不发生**——没有窗口、没有报错，
任务管理器里也看不到残留进程。

先确认（注意也要看**当前会话**的值，因为程序会继承）：

```powershell
[Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE', 'User')
[Environment]::GetEnvironmentVariable('ELECTRON_RUN_AS_NODE', 'Machine')
$env:ELECTRON_RUN_AS_NODE
```

任一输出 `1` 就清掉：

```powershell
[Environment]::SetEnvironmentVariable('ELECTRON_RUN_AS_NODE', $null, 'User')
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
```

**改完必须重启资源管理器**（运行中的 explorer 还揣着旧环境，不重启不生效）：

```powershell
taskkill /f /im explorer.exe
Start-Process explorer.exe
```

> ⚠ **一个很容易自己踩到的坑**：如果你在**带着该变量的终端里**执行 `Start-Process explorer.exe`
> 手动重启资源管理器，**新 explorer 会继承这个变量**，之后从资源管理器启动的一切程序都带着它。
> 本项目的开发过程中就真实发生过一次——清 Windows 图标缓存时重启 explorer 导致的，
> 表现是"刚构建好、刚才还能跑的 exe 突然双击不动了"。
> **所以重启 explorer 之前，先确认当前会话里它是空的。**
