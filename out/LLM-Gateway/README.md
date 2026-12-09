# LLM Gateway Rust 1.1.9 —— 交付说明

Rust 重写的桌面外壳（Tauri 2）+ Rust 网关引擎。渲染层沿用原有界面（未重写样式），
外壳从 Electron 换成 Tauri + Rust。

上一版是 `deliver\1.1.8-rust\`。1.1.9 只修 **WorkBuddy / CodeBuddy 上游的渠道指纹拦截**，
没有新增界面或配置项，**可以直接覆盖安装，配置无需改动**。

## 1.1.9 的变化

### 现象

用 WorkBuddy 国际版/国内版或 CodeBuddy 作为供应商时，请求会突然返回：

```
HTTP 400
{"code":11128,"msg":"Illegal API invocation from an unapproved channel"}
```

这条错误与**你的 API Key 完全无关**，但旧版会把它当成鉴权失败，于是：

1. 把当前账户打进 1 小时冷却（额度用完的那一档），
2. 多把 Key 的账号池被逐个"烧穿"，最后一家都不可用，
3. 界面上表现为「Key 明明有效，却整家变红」。

实际上，上游拦的是**请求体的形状**：它认得出这些请求是 DeepSeek Harness 这个宿主
发出的，而不是它认可的官方客户端。触发条件是 system 提示词里的固定句式，**不是凭据**。

### 现在的处理（三层）

| 层 | 做什么 | 触发条件 |
|---|---|---|
| ① 指纹改写 | 把宿主身份句（`You are an AI agent powered by DeepSeek Harness`）与两句 `@` 路径说明（**两句连写才是指纹**，单发任一句上游都放行）换成中性措辞 | 每个 WorkBuddy 请求都过 |
| ② 记忆兜底 | 这家一旦被 11128 拦过，**1 小时内**后续请求直接把整段 system 换成中性文本 | 该供应商在 `wb_blocked` 表里 |
| ③ 原地重试 | 第一次撞上 11128 → 换中性 system → **同一请求原地重试一次**（不换号、不冷却、不计熔断） | 首次被拦 |

> 第 ③ 层每家每进程只兜一次：重试成功之后不再重复改写，避免把用户真正想说的身份信息一直吞掉。

**关键点：11128 不再冷却账户、不再记供应商熔断。** 它被判为「请求体指纹问题」，与凭据无关。

### 三个转发路径都覆盖

`/v1/chat/completions`（OpenAI 格式）与 `/v1/messages`（Anthropic 格式）的两条分支
（`forward_anthropic_via_openai` / `forward_anthropic_passthrough`）全部接入了上述三层，
不会有"换了个协议就绕过"的漏网。

### 其它

- WorkBuddy 请求补了 B3 / W3C 链路头（`x-b3-traceid`、`traceparent` 等），与桌面端一致；
  极少数中转会把未知 trace 头当异常输入，可用环境变量 `DSH_GATEWAY_WB_TRACE=0` 关掉。
- 品牌词抹除**跳过路径语境**：DSH 的 runtime context 里写着
  `…\Programs\DeepSeek Harness\resources\app.asar\dsh\`，安装目录本身就叫这个名字，
  在路径里改品牌词等于交给模型一个不存在的目录、工具调用直接失败。只有不在 `\` 或 `/`
  紧邻位置的品牌词才会被换成中性词。

## 验证

- 引擎单测 **112 passed**，外壳单测 **96 passed**。
- **真机实测**（WorkBuddy 真实上游，非 mock）：`POST /v1/messages` → **200**，正文正常；
  日志出现 `workbuddy 渠道身份改写：3 处宿主身份句/句式指纹已替换`
  （3 处 = 身份句 + 两句 `@` 句式），证明改写表在真实请求上生效。
- **mock 端到端**：假上游第 1 次回 `400 code 11-128`、第 2 次回 200；
  OpenAI 路径与 Anthropic passthrough 路径均拿到 `200 MOCK-OK after 2 hits`；
  同进程第二个请求一次成功，证明「每家只兜一次」。
- 免安装版启动：`/health.version = 1.1.9-rust`、引擎 `rust`、账号快照 **26**、`/v1/models` **26**。

## 文件

| 文件 | 大小 | 说明 |
|---|---|---|
| `LLM-Gateway-Rust.exe` | 7,226,664 B | 免安装主程序（引擎已内嵌，单文件可跑） |
| `LLMGateway-Setup-1.1.9-rust-x64.exe` | 2,425,888 B | NSIS 安装包 |

两个文件均为 `Valid` 数字签名。

## 安装

直接运行安装包覆盖安装即可，**配置与账号池都在 `%APPDATA%` 下，不受影响**。
免安装版解压到任意目录运行 `LLM-Gateway-Rust.exe`，首次启动会在同目录生成 `data\`。

## 回滚

直接用上一版 `deliver\1.1.8-rust\` 覆盖安装。配置格式未变，双向兼容。
