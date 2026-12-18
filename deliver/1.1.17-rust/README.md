# LLM Gateway Rust 1.1.17 —— 交付说明

日期：2026-12-18　｜　上一版：1.1.16-rust（留在 `deliver\1.1.16-rust\` 作回滚）

## 本版内容

按 1.1.16 结尾点名的后续项，落地 P2 三项：**结构化 `[req.done]` 落账日志**、**`lastChunk` 统一用量时间口径**、**prompt 长度感知的显式成本权重**。均为**引擎**改动；外壳只同步版本号。
配置向后兼容，新字段可选，不改用户 `out\LLM-Gateway\data\gateway.config.json` 也能直接运行。

### P2-1 结构化 `[req.done]` 日志

- `usage::record()` 是流式/非流式、`/v1/messages` 与 `/v1/chat/completions` 共同的落账汇合点；在这里统一输出一行 `[req.done]`（机器可读 `key=value`）：
  `req=… model=… provider=… endpoint=… status=… stream=… durMs=… ttfbMs=… lastChunkMs=… genMs=… in=… prompt=… out=… cacheRead=… cacheWrite=… chunks=… tps=… costW=…`
- `prompt` 为总输入 token（`in + cacheRead + cacheWrite`）；`costW` 为该次首字阈值成本权重系数。原 `[usage]` 行保留。
- 行内开关由 `usage::done_line()` 拼装；JSONL 用量新增 `lastChunkMs`。

### P2-2 `lastChunk` 统一 TTFB / genMs / tps 口径

- `Record` 新增 `last_chunk_ms`：最后一个非空响应块的到达时刻 − 请求开始；非流式无块流，落账时置为 `durMs`。
- `genMs = lastChunkMs − ttfbMs`；`tps = out×1000/genMs`，仅当 `genMs ≥ 500ms` 且 `out > 0` 时计算，否则 `0.0`（防 1ms 生成产生几十万的假速度）。`ttfbMs` 仍为首字节/首块；空块不算首字。

### P2-3 prompt 长度感知的显式成本权重 `promptCostWeight`

- 配置顶层新增可选 `"promptCostWeight"`（缺省 **0.5**；单位：每 100k prompt token 对首字慢阈值 25s 的放宽倍数；`0` = 关闭长度感知；上限 5）。
- `costFactor = 1 + prompt/100k × promptCostWeight`；首字慢阈值 `= 25s × costFactor`（100k→37.5s、400k→75s、封顶 125s）。**只放宽首字阈值，不改生成速度阈值**（仍为 ≥100 tok、≥8s、<30 tok/s）。降级原因带 `成本权重 x.xx`。`/health` 增加 `promptCostWeight`。

## 涉及文件（相对 1.1.16）

- `src/usage.rs`：`Record.last_chunk_ms` 与 `prompt_tokens()` / `last_chunk_effective_ms()` / `gen_ms()` / `output_tps()` / `done_line()`；`record()` 内输出 `[req.done]`；JSONL 加 `lastChunkMs`；`MeteredStream` 维护最后非空块时刻；新增单测。
- `src/state.rs`：`PROMPT_COST_UNIT_TOK` / `DEFAULT_PROMPT_COST_WEIGHT` / `MAX_PROMPT_COST_WEIGHT`、`set_prompt_cost_weight()` / `prompt_cost_weight()` / `prompt_cost_factor()` / `slow_ttfb_limit_ms()`；`slow_sample_reason()` 首字阈值改用 costFactor；`slow_record()` 增加 `stall` 与 `cost_factor` 参数；新增单测。
- `src/config.rs`：顶层 `promptCostWeight: Option<f64>` 与 `Config::prompt_cost_weight()`（缺省 0.5、非法回退、上限 5）；新增单测。
- `src/server.rs`：`slow_observer`、`seed_slow_state` 计算并传入 costFactor；非流式三处记录落账前置 `last_chunk_ms = dur_ms`；`/health` 增加 `promptCostWeight`；新增单测（长 prompt 放宽首字阈值、`promptCostWeight=0` 回固定阈值、慢生成不放宽、health 字段）。
- `src/main.rs`：启动时 `set_prompt_cost_weight(cfg.prompt_cost_weight())` 并打印 P2 启动行。
- 版本号：`Cargo.toml`/`Cargo.lock` `1.1.17-rust`、`shell/Cargo.toml`/`shell/Cargo.lock` `1.1.17`、`shell/tauri.conf.json` `1.1.17`、`shell/src/ipc.rs` `1.1.17-rust`。

## 验证

- 引擎 `cargo test --release` → **141 passed / 0 failed**。
- 外壳 `cargo test --release` → **97 passed / 0 failed**。
- 1.1.17 真实部署（`out\LLM-Gateway\`）：`/health` → `version=1.1.17-rust engine=rust providers=18 promptCostWeight=0.5 slowDemote=true slow=0`。
- `/v1/messages` 真实上游 `deepseek-v4.1-flash`（`deepseek-v4.1-flash`，max_tokens=24）两次 200：
  - 非流式 r000001：durMs=9467 ttfbMs=9466 lastChunkMs=9467 genMs=1 in=35 prompt=35 out=3 tps=0.0 costW=1.00；日志 `[req.done] req=r000001 model=deepseek-v4.1-flash provider=opencode endpoint=/messages status=ok stream=0 durMs=9467 ttfbMs=9466 lastChunkMs=9467 genMs=1 in=35 prompt=35 out=3 cacheRead=0 cacheWrite=0 chunks=0 tps=0.0 costW=1.00`。
  - 流式 r000002：durMs=2394 ttfbMs=2157 lastChunkMs=2394 genMs=237 in=35 prompt=35 out=17 chunks=7 tps=0.0 costW=1.00；日志 `[req.done] req=r000002 model=deepseek-v4.1-flash provider=opencode endpoint=/messages status=ok stream=1 durMs=2394 ttfbMs=2157 lastChunkMs=2394 genMs=237 in=35 prompt=35 out=17 cacheRead=0 cacheWrite=0 chunks=7 tps=0.0 costW=1.00`。
- 产物（均 `Valid`）：
  - 外壳主程序 `shell\target\release\LLM-Gateway-Rust.exe` 7,286,568 B，sha256 `ECD8B9F2E27E27906C19EF5D44ACB0A185682CB0DD6C06758584627F37834998`。
  - NSIS 安装包 `shell\target\release\bundle\nsis\LLM Gateway Rust_1.1.17_x64-setup.exe` 2,443,344 B，sha256 `7D6B7B17D001F7B1991C4D98BBA78D85C9185978FB6C2E1108C35CC11B3132BE`。
  - 内嵌引擎 `target\release\llm-gateway-rust.exe` 2,402,304 B，sha256 `5AF116E34D8CAAE851AA9E17E9DA2F0807B156075DDAB4C169C2AA62006D72F0`；`out\LLM-Gateway\data\engine\llm-gateway-rust.exe` 提取后哈希一致。
- 部署：旧 out 三个文件备份到 `.tmp\backup-out-1.1.16\`；停旧 shell 2080 / engine 9980，替换 out 并启动新外壳（shell pid **19868** / engine pid **26184**）。

## 已知限制

- `tps` 仅在 `genMs ≥ 500ms` 且 `out > 0` 时给出，短回答为 `0.0` 是有意为之。
- 非流式请求没有 chunk 流，`lastChunkMs` 直接等于 `durMs`，`genMs` 只覆盖响应体读取首字后的极短区间（该值用于统一口径，不代表真实生成耗时）。
- `promptCostWeight` 只影响慢降级判断里的首字阈值，不改超时预算（`ttfbTimeoutMs`/`idleTimeoutMs`/`requestBudgetMs`），也不改路由优先级。
- `[req.done]` 的 `stream=` 为 1/0（沿用 `[call]` 写法），`stream=0` 的请求 `chunks=0`。
- 慢降级与成本权重相关状态纯内存，重启清零。
