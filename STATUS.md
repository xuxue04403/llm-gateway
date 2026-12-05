# llm-gateway-rust 交接状态

> 目标：基于 llm-gateway v1.1.1，在完全隔离的新目录用 Rust 重构引擎（方案 B：GUI 保持 Electron），产出可运行的 1.1.1-rust。
> 最后更新：2026-12-04 17:15（用户下班暂停）

## 当前进度

| 阶段 | 状态 |
| --- | --- |
| Rust 引擎骨架（config/models/router/headers/translate/sse/state/usage/log/quirks/accounts） | ✅ 完成 |
| freebuff 完整适配（凭据/设备签名/会话/admission/metadata 注入） | ✅ 完成 |
| HTTP 服务（/health、/v1/models、/v1/messages、/v1/chat/completions、/reset-cooldowns） | ✅ 完成 |
| SSE 双向翻译 + 非流式聚合 | ✅ 完成 |
| 单元测试 | ✅ **48 passed / 0 failed** |
| 与 mock 上游端到端（流式 + 非流式，OpenAI 与 Anthropic 两条路径） | ✅ 全部 200 |
| 与 Node 版 parity（/v1/models 数量、模型名） | ✅ 22 vs 24（差值仅 workbuddy，符合预期） |
| Electron 接入（gateway-manager.js 优先 spawn rust） | ⬜ 未开始 |
| 打包 1.1.1-rust 安装包 | ⬜ 未开始 |

## 本轮（2026-12-04 16:40–17:15）新增

1. `src/translate.rs` 新增两个聚合器 + 12 个测试：
   - `aggregate_openai_sse(&str) -> Result<Value, String>` —— 对齐 Node `aggregateOpenAIStream`。
     关键：`[DONE]` 必须**逐行精确比对**（`payload == "[DONE]"`），不能在整块文本里 `contains`；
     `finish_reason` 与 `[DONE]` 都没收到时返回 `Err`，由调用方回 502，**绝不**把半截内容包装成 `finish_reason:"stop"`。
   - `aggregate_anthropic_sse(&str) -> Result<Value, String>` —— Anthropic 事件流收成一条 message，
     处理 `text_delta` / `thinking_delta` / `input_json_delta`（partial_json 累积后二次解析）/ `signature_delta`。
   - 辅助：`reasoning_text_of` 扩展支持 `reasoning.text|content` 与 `reasoning_details[].text`；
     `tool_call_slot` 实现"缺 index 时按新 id 分流、缺 id 时续写上一个槽位"。
2. `src/server.rs` 两处接线：
   - `forward_openai`（约 :974）：客户端要非流式、上游回 `text/event-stream` 或正文以 `data:` 开头 → 聚合；
     非 JSON 且非 SSE → 502 而不是 `null`。
   - `forward_anthropic_via_openai`（约 :668）：同样先判断 ctype/正文前缀，SSE 先聚合再翻译成 Anthropic 形状。

## 验证命令（下次继续时先跑这个）

```powershell
cd D:\IDE\dsh\llm-gateway-rust
$env:PATH="C:\Users\xuexu\.cargo\bin;$env:PATH"
cargo test          # 期望 48 passed

# 起 mock 上游（3299）
Start-Process -FilePath "node" -ArgumentList 'runtest\freebuff_mock.cjs' -RedirectStandardOutput 'runtest\mock.out.log' -RedirectStandardError 'runtest\mock.err.log' -WindowStyle Hidden
# 起 freebuff-only 网关（3200）
Start-Process -FilePath "D:\IDE\dsh\llm-gateway-rust\target\debug\llm-gateway-rust.exe" -ArgumentList '--config','runtest\fb.config.json','--port','3200','--log','runtest\fb.log' -RedirectStandardOutput 'runtest\fb.out.log' -RedirectStandardError 'runtest\fb.err.log' -WindowStyle Hidden
```

已验证的两条基线（应原样复现）：
- `POST /v1/chat/completions`（stream:false）→ `200 {"id":"c1","object":"chat.completion",...,"content":"MOCK-OK"}`
- `POST /v1/messages`（stream:false）→ `200 {"type":"message",...,"content":[{"type":"text","text":"MOCK-OK"}],"stop_reason":"end_turn","usage":{"input_tokens":11,"output_tokens":3}}`

## 下一步（按顺序）

1. **Electron 接入** —— `D:\IDE\dsh\llm-gateway\src\gateway-manager.js`：
   - `:571 resolveNode()` 之后新增 `resolveEngine()`：优先返回 rust exe，不存在则回落 `{ exe: process.execPath, env: { ELECTRON_RUN_AS_NODE: '1' } }`。
   - `:1060` spawn 处按 engine 类型切换参数（rust 用 `--config/--log/--port`，node 用 `mjs` 路径）。
   - `:165` 的进程清理判据目前只认命令行含 `model-gateway.mjs` / `--write-dsh` —— **必须加 `llm-gateway-rust`**，否则残留 rust 引擎杀不掉。
   - `D:\IDE\dsh\llm-gateway\package.json` 的 `build` 块加 `extraResources`，把 `llm-gateway-rust.exe` 放到 `resources/` 下。
2. **补 `/health` 的 `egress` 字段**（Node 有、Rust 缺），renderer 的 dashboard 会读。
3. **打包** `dist\LLMGateway-Setup-1.1.1-rust-x64.exe` 并实测安装后能拉起 rust 引擎。

## 已知限制（不要踩）

- ⚠ **不能用 rustls / ring / aws-lc**：本机 MSVC `cl.exe` 损坏（`cl: 命令行 error D8050 : 无法执行 c1.dll`），必须 `native-tls`（Windows Schannel）。
- ⚠ **freebuff 账号 strike 3/5**，5 次即封号。任何真实上游 chat 验证前必须确认额度；优先用 `runtest\freebuff_mock.cjs` 验证形状。
- ⚠ WorkBuddy 凭据是静态加密格式，Node 靠 Electron `WorkBuddyShareTarget.exe` 解封；Rust 版不内嵌 Electron，只能走 apiKey 直填或明文 keyfile。
- ⚠ 重建前必须 `Get-Process -Name "llm-gateway-rust" | Stop-Process -Force`，否则 `failed to remove file ... (os error 5)`。
- ⚠ 起后台进程必须 `Start-Process ... -RedirectStandardOutput/-RedirectStandardError`，否则 PowerShell 挂住。
- ⚠ 端口：Node 现役 3091；Rust 测试用 3199（完整配置）/ 3200（freebuff-only）；mock 用 3299。
