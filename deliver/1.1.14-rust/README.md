# LLM Gateway Rust 1.1.14 —— 交付说明

Rust 重写的桌面外壳（Tauri 2）+ Rust 网关引擎。

上一版 `deliver\1.1.13-rust\`。本版修复 engine 的 token 估算 / roomy 路由判断，
**配置字段、账号池格式、协议均未改**，升级不需要修改配置。

---

## 根因：图片 base64 被当作文本 token 计算

用户截图里所有声明了上下文窗口的候选都被列成「装不下的候选排到最后」，请求日志显示
`~2363ktok`～`~2662ktok`，但同一批请求上游实际 `usage` 仅约 14 万～15.7 万输入 token（高估约 17 倍）。

- `src/guards.rs` 旧 `rough_tokens()` 递归整个请求 JSON，把所有字符串按 `字符数 / 4` 累加；
  Anthropic `image.source.data`、OpenAI `image_url.url` 里的 base64 也被当正文计入。
- 对相关 DSH 会话的量化：92 张图片、平均 176,123.94 B；base64 后约 23.5 万字符/张，
  旧算法 ≈ 58,708 token/张。40～45 张即可解释 2.36M～2.66M 的估算。
- `roomy_order()` 用该估算与各 provider 声明的 `contextWindow` 比较，于是把 AMD / opencode /
  llm.pm / sensenova / workbuddy 等 1M 级候选全部排后；未声明窗口的 freebuff 反而先被调用并返回 401。
- 截图中的 `amd 502 {"detail":"Model gateway is unavailable"}`、`opencode 连接失败：error sending request`
  是上游/网络瞬时错误，并非估算 bug 直接造成；修复后不再因虚高估算错排候选。

## 修法

- `src/guards.rs`：新增 `IMAGE_TOKEN_ESTIMATE = 2048`；`rough_tokens()` 对
  `type` 为 `image` / `image_url` / `input_image` 的块及 `data:image/...` 字符串按每张图片固定预算计数，
  不深入 base64；普通字符串改走 `translate::estimate_tokens`（ASCII 4 字符≈1 token，CJK 按字≈1 token）。
- 估算只用于 roomy 窗口比较与 `[req]` 日志，不参与计费；计费/用量仍以上游 `usage` 为准。
- `src/server.rs`：新增 roomy 回归测试 `roomy_keeps_fitting_candidates_with_large_image_base64`；
  `src/guards.rs` 新增 `rough_tokens_does_not_count_image_base64_as_text`、
  `rough_tokens_weights_cjk_and_ascii_like_estimate_tokens`。

## 验证

| 项 | 结果 |
|---|---|
| 引擎单测 | `cargo test --release` → **125 passed / 0 failed** |
| 外壳单测 | `cd shell && cargo test` → **96 passed / 0 failed** |
| 重启后 release 实测 | `/health` → `version=1.1.14-rust engine=rust providers=16` |
| 真实上游请求 | `/v1/messages` `deepseek-v4.1-flash` 返回「收到」（in=9 / out=2） |
| 签名 | 主程序 7,233,320 B `Valid`；安装包 2,432,616 B `Valid`（SHA256 见交付记录） |

## 升级方法

- 已装旧版：直接运行新的 `LLMGateway-Setup-1.1.14-rust-x64.exe` 覆盖安装（当前用户安装，不需要管理员）。
- 免安装：关闭旧的 LLM-Gateway 后，把 `LLM-Gateway-Rust.exe` 覆盖到原目录再启动，`data\` 不受影响。
- **配置无需改动**；`data\engine\` 下的引擎会在新外壳启动时按内嵌 hash 自动更新。
