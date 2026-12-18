# LLM Gateway Rust 1.1.16 —— 交付说明

日期：2026-12-18　｜　上一版：1.1.15-rust（留在 `deliver\1.1.15-rust\` 作回滚）

## 本版内容

按 1.1.16 优化方案先落地的两项（P1-1、P1-2），均为**引擎**改动；外壳只同步版本号。
配置向后兼容，不改用户 `out\LLM-Gateway\data\gateway.config.json` 也能直接运行。

### P1-1 超时拆三段：首字 / 流空闲 / 非流式总预算

- 旧行为：`timeoutMs` 只包住 `send_resilient`（等到响应头）；响应体阶段没有超时——流式没有空闲检测，非流式 `resp.text()` 无限等。此前用量里出现过 `dur` 十几分钟、`status=aborted` 的记录，正是这种卡流/慢流。
- 新行为（`src/config.rs` + `src/server.rs` + `src/usage.rs`）：
  - `ttfbTimeoutMs`：显式优先；否则 `timeoutMs` 取 `min(timeoutMs, 30000)`；缺省 30s。
  - `idleTimeoutMs`：流式空闲看门狗，缺省 60s（`0` = 关闭）。
  - `requestBudgetMs`：非流式整包预算，顶层 > `provider.timeoutMs` > 180s。
  - 首字/总预算超时 → 记慢样本（stall）并自动切换下一候选；流空闲超时 → 结束该流（客户端收到流错误，用量记 `fail`）并记慢样本（stall）。
  - 新增 `idle_timeout_stream()`（`usage.rs` 里的 `MeteredStream` 外层包这个适配器），单测覆盖正常结束与无数据超时。

### P1-2 慢供应商自适应降级（`slowDemote`，默认开）

- 按 `provider#model` 记录最近 5 次结果的慢/快样本：
  - 慢：TTFB ≥ 25s；或输出 ≥100 tok、生成时长 ≥8s 且速度 <30 tok/s；或超时/流中断/读失败（stall）。
  - 最近 5 次里 ≥3 次慢且样本数 ≥3 → 降级 15 分钟（900s）；冷却到期后的第一次是探测：快 → 立即恢复，慢 → 翻倍（1800s → 3600s 封顶）。
- 候选顺序处理：`apply_slow_demotion()` 只在**同优先级组内**把慢候选后移到组尾（不删除）；不跨优先级，避免把 priority 1 的慢家压到 priority 2 的供应商后面去。`/v1/messages` 与 `/v1/chat/completions` 两条路径都会应用（在会话亲和（sticky）之后、breaker 循环之前）。
- 纯内存状态，重启清零；`/reset-cooldowns` 一并清空；`/health` 增加 `slow` 与 `slowDemote`。
- 关闭：配置顶层 `"slowDemote": false`。
- 历史用量回放播种默认关闭：只有设置环境变量 `DSH_GATEWAY_SLOW_SEED=1` 才把最近两日的成功记录喂进检测器。原因：历史数据可能过期/混入探测样本，启动即降级会把主力供应商直接改道。

## 涉及文件（相对 1.1.15）

- `src/config.rs`：新配置字段 `ttfbTimeoutMs` / `idleTimeoutMs` / `requestBudgetMs`（顶层）/ `slowDemote`（顶层）及 `effective_ttfb_ms()` / `effective_idle_ms()` / `effective_budget_ms()` / `slow_demote_enabled()`；新增单测。
- `src/state.rs`：`SlowEntry` 慢降级状态机、`slow_record()` / `slow_record_stall()` / `slow_is_demoted()` / `slow_snapshot()` / `slow_reset()`；`reset_all` 联动；新增单测。
- `src/usage.rs`：`idle_timeout_stream()` 适配器、`Record` 的 `with_observer()`、`MeteredStream` 的 TTFB 记录与 observer 回调；新增单测。
- `src/server.rs`：三处上游转发（Anthropic via OpenAI / Anthropic passthrough / OpenAI chat）接入新超时、慢样本记录、慢降级候选重排、非流式读体预算；新增单测 `slow_records_demote_candidate_to_tail_and_keep_all`、`idle_timeout_stream_times_out_when_no_data_arrives`、`health_reports_port_and_accounts` 扩展断言。
- 版本号：`Cargo.toml`/`Cargo.lock` `1.1.16-rust`、`shell/Cargo.toml`/`shell/Cargo.lock` `1.1.16`、`shell/tauri.conf.json` `1.1.16`、`shell/src/ipc.rs` `1.1.16-rust`。

## 验证

- 引擎 `cargo test --release` → **133 passed / 0 failed**。
- 外壳 `cargo test --release` → **97 passed / 0 failed**。
- 本地 mock 上游端到端（`.tmp\e2e_slow.py`，慢上游 ttfb 1.5s，`ttfbTimeoutMs=500`）：
  - 第 1~3 次：每个请求先路由 `slow`，约 0.51s 首字超时后切 `fast` 返回 200；第 3 次触发 `[slow] slow / m 进入慢降级…冷却 900s`。
  - 第 4 次：日志 `[route] r000004 m: 慢降级 → slow 排到同优先级队尾（其余候选先行，不删除）`，直接路由 `fast` 并 0.01s 返回。
  - `/health` → `slowDemote: true`，`slow: []`（降级前）。
- 1.1.16 真实部署（`out\LLM-Gateway\`）：`/health` → `version=1.1.16-rust engine=rust providers=18 accounts=28 slowDemote=true slow=0`；`/v1/messages` 真实上游 `deepseek-v4.1-flash` 返回「收到」（in=35 / out=13，4.9s，opencode key1）。
- 产物：
  - 外壳主程序 `shell\target\release\LLM-Gateway-Rust.exe` 7,281,960 B，签名 Valid，sha256 `F093655768AD109B465E3F32EE6E55EE4841FD90A77C974A235CA2AB564A1E0E`。
  - NSIS 安装包 `shell\target\release\bundle\nsis\LLM Gateway Rust_1.1.16_x64-setup.exe` 2,442,416 B，签名 Valid，sha256 `2B3281A5E8E5B274E5963D4840C6B99A646645C1DE08E673ADF39DFEEC3C2861`。
  - 内嵌引擎 `target\release\llm-gateway-rust.exe` 2,397,696 B，sha256 `FE5FE01F2B6199ABC491A347633953463C434BCFD4B10C125DC04A36901C74D7`；`out\LLM-Gateway\data\engine\llm-gateway-rust.exe` 提取后哈希一致。

## 已知限制 / 后续

- 首字与生成速度以**非流式/流式最终使用量**为准；慢降级是进程内状态，重启后从零开始重新观察。
- 历史播种默认不启用；模拟最近两日用量显示 opencode、amd 在该模型上会被立刻判慢，部署即改道风险过高。
- `[slow]` 日志里「首字超时」「慢降级」等新文案关键字可用于排查慢故障；`/reset-cooldowns` 可手动清空降级。
