# LLM Gateway Rust 1.1.14 —— 免安装版说明

Rust 重写的桌面外壳（Tauri 2）+ Rust 网关引擎。**引擎已内嵌进主程序，单个 exe 即可运行。**

本目录就是「当前可直接日常使用」的那一份：

| 文件 | 说明 |
|---|---|
| `LLM-Gateway-Rust.exe` | 免安装主程序（7,233,320 B，数字签名 Valid） |
| `LLMGateway-Setup-1.1.14-rust-x64.exe` | NSIS 安装包（当前用户安装，无需管理员，签名 Valid） |
| `data\` | 运行数据（配置、日志、用量、账号池），首次启动自动生成 |

## 1.1.14 的变化（相对 1.1.13）

**只改引擎的 token 估算与路由判断，配置字段、账号池格式不需要任何改动，直接覆盖即可。**

- 修复图片请求被严重高估、所有声明了上下文窗口的候选被 roomy 判成「装不下」排到队尾的问题。
- 根因：`rough_tokens` 把请求 JSON 里的所有字符串（包括图片 base64）都按「字符数 / 4」当 token 累加。
  一张约 176 KB 的截图 base64 后会被算成约 5.9 万 token，40 多张就能把 1M 窗口算成 230 万～266 万，
  而同一请求上游实际 `usage` 仅约 14 万～15.7 万输入 token（高估约 17 倍）。
- 修法：图片块（`image` / `image_url` / `input_image`）与 `data:image/...` 按每张 2048 token 预算估算，
  不再展开 base64；普通文本改用 `translate::estimate_tokens`（ASCII 4 字符≈1 token、CJK 按字计）。
  该估算只用于 roomy 窗口比较与 `[req]` 日志，计费仍以上游返回的 usage 为准。
- 之前截图里 `amd 502`、`opencode 连接失败` 等是上游瞬时错误；估算修复解决的是候选排序错乱
  （例如先把请求送给未声明窗口、实际返回 401 的 freebuff）和 token 日志/判断虚高。

详细见 `deliver\1.1.14-rust\README.md`。

## 验证

- 引擎单测 **125 passed / 0 failed**；外壳单测 **96 passed / 0 failed**。
- 本目录这份 release 构建实测：`/health` → `version=1.1.14-rust engine=rust providers=16`；
  `/v1/messages` 真实上游 `deepseek-v4.1-flash` 返回「收到」（in=9 / out=2）。
- 回归测试覆盖：4M+ 字符的 Anthropic / OpenAI / Responses 图片 base64 不再被当成文本 token；
  超长纯文本仍正常触发 roomy 重排。

## 日志

网关日志在本目录 `data\logs\gateway.log`；外壳日志在同目录 `data\logs\app.log`。
排查「取不到密钥」时搜索 `密钥探测`。

## 回滚

用 `deliver\1.1.13-rust\` 覆盖回来即可，配置格式未变，双向兼容。
