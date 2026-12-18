# LLM Gateway Rust 1.1.17 —— 免安装版说明

Rust 重写的桌面外壳（Tauri 2）+ Rust 网关引擎。**引擎已内嵌进主程序，单个 exe 即可运行。**

本目录就是「当前可直接日常使用」的那一份：

| 文件 | 说明 |
|---|---|
| `LLM-Gateway-Rust.exe` | 免安装主程序（7,286,568 B，数字签名 Valid） |
| `LLMGateway-Setup-1.1.17-rust-x64.exe` | NSIS 安装包（当前用户安装，无需管理员，签名 Valid） |
| `data\` | 运行数据（配置、日志、用量、账号池），首次启动自动生成 |

## 1.1.17 的变化（相对 1.1.16）

**收尾 P2 三项：结构化 `[req.done]` 落账日志、统一用量时间口径（lastChunk / ttfb / genMs / tps）、prompt 长度感知的显式成本权重 `promptCostWeight`。只动引擎，外壳仅同步版本号（1.1.17-rust）。旧配置直接可用，新字段可选。**

### 1. 结构化 `[req.done]` 落账日志

- 在 `usage::record()` 这个唯一的落账汇合点输出一行机器可读的 `[req.done]`，流式/非流式、成功/失败都有（`key=value`，空格分隔）：
  `req= model= provider= endpoint= status= stream= durMs= ttfbMs= lastChunkMs= genMs= in= prompt= out= cacheRead= cacheWrite= chunks= tps= costW=`
- `prompt` 是总输入 token（= `in + cacheRead + cacheWrite`，抵消 OpenAI / Anthropic 两种 usage 口径差异）；`costW` 是该次请求的首字阈值成本权重系数。原 `[usage]` 行保留不变，兼容旧排查习惯/脚本。
- `in` 仍按 provider 原始 usage 记账（非流式 OpenAI 的 `prompt_tokens` 已含缓存）。

### 2. `lastChunk` 统一 TTFB / genMs / tps 口径

- 新增 `lastChunkMs`：最后一个非空响应 chunk 到达的时刻 − 请求开始；非流式没有 chunk 流，直接等于 `durMs`。
- `genMs = lastChunkMs − ttfbMs`（首字前不算生成）；流撞空闲超时等情况下 `lastChunkMs` 取当前时刻。`ttfbMs` 语义不变（仍为首字节/首块）。
- `tps = out × 1000 / genMs`，仅当 `genMs ≥ 500ms` 且 `out > 0` 时计算，否则记 `0.0`（避免 1ms 生成算出几十万这类假速度）。`[req.done]` 与 JSONL 用量（新增 `lastChunkMs` 字段）同一口径。

### 3. prompt 长度感知的显式成本权重 `promptCostWeight`

- 慢降级里首字阈值原为固定 25s；大 prompt 首字天然更慢。现改为 `首字阈值 = 25s × costFactor`，`costFactor = 1 + prompt/100k × promptCostWeight`。
- 配置顶层可选 `"promptCostWeight"`，缺省 **0.5**（每 100k prompt token 放宽 0.5 倍：100k → 1.5 倍 = 37.5s；400k → 3 倍 = 75s；上限 5 倍 = 125s）；写 `0` 关闭长度感知（回到固定 25s）。只放宽首字阈值，**不**放宽生成速度阈值（≥100 tok、≥8s、<30 tok/s 仍判慢）；降级日志原因里带 `成本权重 x.xx`。`/health` 新增 `promptCostWeight` 数值字段。

## 验证

- 引擎单测 **141 passed / 0 failed**；外壳单测 **97 passed / 0 failed**。
- 本目录这份 release 构建实测：`/health` → `version=1.1.17-rust engine=rust providers=18 promptCostWeight=0.5 slowDemote=true slow=0`。
- `/v1/messages` 真实上游 `deepseek-v4.1-flash` 两次调用均 200 并输出 `[req.done]`：非流式 9.5s（in=35 out=3 ttfbMs=9466 lastChunkMs=9467 genMs=1，tps=0.0）；流式 2.4s（in=35 out=17 chunks=7 ttfbMs=2157 lastChunkMs=2394 genMs=237，tps=0.0）。

## 日志

网关日志在本目录 `data\logs\gateway.log`；外壳日志在同目录 `data\logs\app.log`。
排查每次请求直接搜 `[req.done]`（机器可读）；排查慢样本/降级搜 `[slow]`、`慢降级`、`首字超时`；排查「取不到密钥」搜 `密钥探测`。

## 回滚

用 `deliver\1.1.16-rust\` 覆盖回来即可，配置格式完全兼容（新字段均可选）。
