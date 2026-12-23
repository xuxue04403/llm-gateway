# llm-gateway-rust 交接状态

> 目标：基于 llm-gateway v1.1.1，在完全隔离的目录用 Rust 重构**引擎 + 桌面外壳**（方案 A：Tauri 2），
> 产出可运行的 **1.1.19-rust**。
> 硬约束：**原始 `D:\IDE\dsh\llm-gateway` 一个字节都不改**（用户 2026-12-05 明确要求），所有改动只在本目录。
> 最后更新：2026-12-23 17:00

## ✅ 1.1.19 交付（2026-12-23）

**用户诉求**（m02102，附 GitHub 截图）：① `rust` 默认分支缺 README；② 缺最新 Release 程序（Releases 页仍是 Node 版 `v1.1.1`，`v1.1.18-rust` 只有 tag）；③ 修改许可协议：不允许 Anthropic 公司旗下所有产品检索使用，也不允许用于 Anthropic 公司旗下模型训练。

### 改动

- 新增根 `README.md`（默认分支 `rust` 的仓库首页：项目简介、下载、功能、源码构建、测试、许可）。
- 新增根 `LICENSE`：**LLM Gateway Rust License (with Anthropic Restrictions) v1.0**（中英双语），不再是 MIT。授权使用/复制/修改/合并/发布/分发/再许可/销售/商业使用（须保留版权声明与协议、衍生作品沿用本协议）；禁止 Anthropic 实体（含关联方、雇员、承包商、代表其行事的个人或实体）旗下任何产品直接或间接访问、读取、检索、搜索、索引、抓取、缓存、嵌入、导入本软件；禁止将本软件用于训练、微调、蒸馏、对齐、评测或以其他方式开发任何 Anthropic 模型；禁止代理/自动化等规避；违约自动终止。免责声明与责任限制保留。
- `Cargo.toml`：`license = "MIT"` → `license-file = "LICENSE"`；`shell/Cargo.toml` 增加 `license-file = "../LICENSE"`。
- `shell/renderer/index.html`：关于页许可行改写新协议要点；LICENSE 链接改到 `rust` 分支；版权行改“含 Anthropic 使用限制的自定义源码许可”；修正过时的“引擎 1.1.1-rust，外壳仍沿用 Electron”为“引擎与桌面外壳均为 Rust 实现（Tauri 2）”。
- `shell/tauri.conf.json`：`bundle.resources` 由 `[]` 改为 `{"../LICENSE": "LICENSE"}`，安装包随附协议。
- 版本 6 处升到 **1.1.19-rust** / 1.1.19（`Cargo.toml`、`Cargo.lock`、`shell/Cargo.toml`、`shell/Cargo.lock`、`shell/tauri.conf.json`、`shell/src/ipc.rs` VERSION）。
- `out\LLM-Gateway\README.md`、`deliver\1.1.19-rust\README.md` 更新为 1.1.19 交付说明。

### 验证与交付

- `cargo test --release` 引擎 **146 passed**；`shell` 外壳 **97 passed**；`node .tmp\test-settings-slowdemote.cjs` → `slowDemote UI regression OK: 25 render/roundtrip cases + bind wiring`；`scripts\check-version.ps1` 四处一致 v1.1.19。
- 引擎 release 构建 SHA256 `FA69C709136FC8C023080BF63F0938D47E3D9E945346EDA5C479D59386937BB3`（2,404,864 B）；`npx --yes @tauri-apps/cli@2 build` 后 `shell\scripts\bundle-signed.ps1` 补签：主程序 7,290,152 B、SHA256 `A06B08FEF96BF7C61B7FE09253006ECDE6ADA97806ACF59300F0A2224246DD95`，安装包 2,448,920 B、SHA256 `D60CDDAE21B3FDE41D77FFEEB12D460825265FCB94126463A51090ADDB8BED1D`，二者 Authenticode `Valid`（本地自签）。
- 部署：旧 out 三文件（主程序、1.1.18 安装包、README）移入 `.tmp\backup-out-1.1.18\`；out 新放主程序、`LLMGateway-Setup-1.1.19-rust-x64.exe`、`README.md`、`LICENSE`；旧进程 19216/26560 停止后启动新外壳 pid **20784** / engine pid **29572**；`/health` → `ok=true version=1.1.19-rust engine=rust port=3091 providers=18 slowDemote=true`；释放到 `data\engine` 的引擎哈希与源码产物一致。用户 `data\gateway.config.json` 未改。安装包未直接运行测试。
- 交付目录 `deliver\1.1.19-rust\`：主程序、安装包、README、LICENSE；`deliver\1.1.18-rust\` 与 `deliver\1.1.17-rust\` 暂保留作回滚。
- 待办：提交并推送 `rust` 分支、打标签 `v1.1.19-rust`、创建 GitHub Release 并上传主程序与安装包。

## ✅ 1.1.18 交付（2026-12-23）

**用户诉求**（m01551）：「按照你的建议方案，逐步推进」—— 落地 12-23 缓存命中率排查的三项路由建议（缓存亲和保护主供应商、临时兜底可自动回切、设置页可关闭慢降级）。引擎 + 外壳 + 设置页均改；版本 1.1.18。

### 根因回顾

- 实测 2026-12-23 当日 ok=556，加权缓存命中 91.03%（61,922,144 总输入中 56,366,099 命中）；剔除 18 条 `cacheRead=0` 冷请求后 93.89%。低于官方 95%+ 的缺口主要是**换供应商后上游缓存为空**：13:44:37.711 amd 因最近 5 次中 3 次慢触发慢降级；旧顺序「先亲和旋转 → 再慢降级把慢候选移到队尾」把已绑定且热缓存的 amd 移到队尾 → `r000035` 92,075 prompt 改走 opencode 命中 0%，成功即覆盖绑定，此后 amd 冷却到期再也没被调用。之后 opencode 502 → `r000188` 改 llm.pm 零缓存；llm.pm 520→unorouter 503→sandbase → `r000217` 98,043 prompt 零缓存。记账/usage 口径无 bug。

### 改动

- `src/affinity.rs`：`Entry` 增加 `fallback: Option<String>`，新增 `AffinityHint { primary, fallback }`、`record_success`、`note_failure`、`lookup_hint`。首次成功成为主；原主成功刷新并清空临时兜底；别家成功只记为临时兜底不覆盖主；主失败保留主绑定（`note_failure` 不动主）；兜底失败只清兜底；`unbind` 主不在候选时删整条，对兜底只清兜底；`bind`/`lookup`/`len` 保留兼容。新增 3 个单测。
- `src/server.rs`：新增 `apply_slow_demotion_ex(..., protected: Option<&str>)`（旧 `apply_slow_demotion` 保留给既有单测）与 `reorder_candidates_with_affinity`；`/v1/messages`、`/v1/chat/completions` 路由改为「先慢降级、后亲和」，已绑定热主供应商豁免慢降级且排第一、临时兜底紧随其后、主恢复成功自动回切、主不在候选自动解绑；成功统一 `record_success`，失败统一 `note_failure`；新增 2 个单测。日志：`会话亲和 → X（本次优先，热缓存主通道豁免慢降级）`、`临时兜底 Y 排在主通道 X 之后（主通道恢复成功后自动回切）`。
- `shell/renderer/index.html`：设置页新增「慢供应商降级」开关 `#stSlowDemote`。
- `shell/renderer/js/settings.js`：新增 `slowDemoteIsOn(v)`（与引擎 `guards::cfg_bool` 同口径）；`renderSettings` 渲染；`readSettingsInto` 关掉写 `false`、重开时若原值为明确关闭值就删键回缺省；`stSlowDemote` 加入 change→markDirty 监听。
- 版本 6 处：`Cargo.toml`/`Cargo.lock` → `1.1.18-rust`；`shell/Cargo.toml`/`shell/Cargo.lock` → `1.1.18`；`shell/tauri.conf.json` → `1.1.18`；`shell/src/ipc.rs` `VERSION` → `"1.1.18-rust"`。
- `out\LLM-Gateway\README.md` 重写为 1.1.18 说明；`deliver\1.1.18-rust\` 交付；`deliver\1.1.16-rust\` 按约定删除，保留 `1.1.17-rust\` 作回滚。

### 验证与交付

- 引擎 `cargo test --release` → **146 passed / 0 failed**；外壳 `cargo test --release` → **97 passed / 0 failed**；`node --check shell/renderer/js/settings.js` 通过；`.tmp/test-settings-slowdemote.cjs` → `slowDemote UI regression OK: 25 render/roundtrip cases + bind wiring`。
- `cargo build --release`（引擎）成功；`npx @tauri-apps/cli@2 build` 成功；因 Tauri 重写主程序丢签名，按流程 `shell\scripts\bundle-signed.ps1` 补签主程序、重新 makensis、签安装包：最终主程序 7,289,640 B、SHA256 `8F20A02628623DB9165091960C5885C4A404F3E863F6121DD8A014F0AC648E74`，安装包 2,443,592 B、SHA256 `F34B5D27D87420BDADB2D3B8CCBF9B5728F5499FC5D560E070219EC8E4A31AA0`，二者 Authenticode 均 `Valid`；引擎 `target\release\llm-gateway-rust.exe` 2,404,864 B、SHA256 `E1793AC8F5E1FB873CB9669B5A91B2987820B1474CA206688E4AFA6A56024B78`。
- 部署：旧 out 三个文件移入 `.tmp\backup-out-1.1.17\`；新主程序 + 新安装包覆盖 `out\LLM-Gateway\`；`deliver\1.1.18-rust\` 三个文件（exe/setup/README）与原产物哈希一致；已删除 `deliver\1.1.16-rust\`。启动新外壳（shell pid **19216** / engine pid **26560**）后 `/health` → `ok=true version=1.1.18-rust engine=rust port=3091 providers=18 slowDemote=true promptCostWeight=0.5 slow=[]`；`.engine.json` 的 sha256/size 与新引擎一致（`e1793ac8…` / 2,404,864 B）。用户配置 `out\LLM-Gateway\data\gateway.config.json` 未改（sha256 `1A7FDA2BC521DFD35671D479C198889AF987BDF6C90378F4C86537A97D9EEE7B`）。
- 已知限制：主供应商被熔断期间每个请求仍会先看主候选（breaker open 直接跳过、不花网络等待），再走临时兜底；兜底只保留最近一个成功通道；已有会话在部署新版本后首次请求重新建立主绑定。
- 推送：提交 `2ed0092`（14 files changed），已推送至 GitHub `xuxue04403/llm-gateway` 的 **`rust` 分支**并建标签 `v1.1.18-rust`（指向 `2ed0092`；与现存的 Node 版 `main` 无共同历史，故未覆盖 `main`；随后补推送文档提交 `5ac1dba`，且按要求将仓库默认分支设为 `rust`，`main` 保留原样）。`docs/AUDIT-1.1.17.md` 为未跟踪的本地审计稿，未纳入本次提交。

## 📦 目录与发布约定

| 目录 | 用途 |
|---|---|
| `out\LLM-Gateway\` | **打包前验证位**：最新免安装程序 + 真实数据；验完才发 `deliver\` |
| `deliver\<版本>\` | 发布位，**只留当前版本**；发新版时删掉上一版目录 |
| `deliver\1.1.17-rust\` | 当前交付：`LLM-Gateway-Rust.exe` + `LLMGateway-Setup-1.1.17-rust-x64.exe` + `README.md`；`1.1.16-rust\` 留作回滚 |

发布流程：`cargo build --release`（引擎）→ `cd shell; cargo build --release` → `npx --yes @tauri-apps/cli@2 build`
→ 主程序若被 tauri 重写导致丢签名，用 `shell\scripts\sign-one.ps1 -File <exe>` 补签 → 覆盖 `out\LLM-Gateway\`
→ 启动验证 → 复制到 `deliver\<版本>\`。
验证只用 `out\LLM-Gateway\` 的免安装版，**禁止直接跑安装包测试**（用户 2026-12-08 明确要求）。

## ✅ 1.1.17 交付（2026-12-18 16:31）

**用户诉求**（m02217）：「继续完成剩余的P2项」—— 落地 1.1.16 结尾点名的三项引擎后续项：结构化 `[req.done]` 落账日志、`lastChunk` 统一 TTFB/genMs/tps 口径、prompt 长度感知的显式成本权重（`promptCostWeight`）。均为引擎改动，外壳仅同步版本号；配置向后兼容，未改用户 `out\LLM-Gateway\data\gateway.config.json`。

### 改动

- `src/usage.rs`：`Record` 新增 `last_chunk_ms` 与 `prompt_tokens()`（总输入 = in + cacheRead + cacheWrite，抵消 OpenAI/Anthropic 两种 usage 口径差异）/ `last_chunk_effective_ms()`（非流式取 `dur_ms`）/ `gen_ms()`（lastChunk − ttfb，下限 0）/ `output_tps()`（仅 genMs≥500ms 且 out>0，否则 0）/ `done_line()`（机器可读 `[req.done]` 行）；`record()` 在唯一落账汇合点输出 `[req.done]`（流式/非流式、成功/失败都有，`[usage]` 行保留）；JSONL 用量新增 `lastChunkMs`；`MeteredStream` 维护最后非空块到达时刻（`ttfb_ms` 仍为首块/首字节）。新增 4 个单测。
- `src/state.rs`：`PROMPT_COST_UNIT_TOK=100_000.0`、`DEFAULT_PROMPT_COST_WEIGHT=0.5`、`MAX_PROMPT_COST_WEIGHT=5.0`、`static PROMPT_COST_WEIGHT_BITS: AtomicU64`；`set_prompt_cost_weight()` / `prompt_cost_weight()` / `prompt_cost_factor(prompt_tokens, weight_per_unit) = 1 + prompt/100k × w` / `slow_ttfb_limit_ms(cost_factor) = 25s × costFactor`；`slow_sample_reason()` 首字阈值改用 costFactor 并在原因里带 `成本权重 x.xx`；`slow_record()` 增加 `stall` 与 `cost_factor` 入参（`slow_record_stall` 传 1.0）；**只放宽首字阈值，不放宽生成速度阈值**（≥100 tok、≥8s、<30 tok/s 仍判慢）。新增单测。
- `src/config.rs`：顶层可选 `"promptCostWeight": Option<f64>` 与 `Config::prompt_cost_weight()`（缺省 0.5；非法/负数回退缺省；上限 5；`0` = 关闭长度感知）。新增单测。
- `src/server.rs`：`slow_observer` 与 `seed_slow_state` 按 `prompt_tokens()` 计算 costFactor 并传入 `slow_record`；三处非流式落账前置 `rec.last_chunk_ms = rec.dur_ms`；`/health` 增加 `promptCostWeight` 数值字段；新增单测（长 prompt 放宽首字阈值 100k+0.5 → 30s×4 不降级 / 40s×3 降级；`promptCostWeight=0` 时 30s×3 降级；慢生成 100tok/12s 仍降级；health 含 `promptCostWeight==0.5`）。
- `src/main.rs`：启动时 `set_prompt_cost_weight(cfg.prompt_cost_weight())` 并打印 P2 启动行。
- 版本四处齐改：`Cargo.toml`/`Cargo.lock` `1.1.17-rust`、`shell/Cargo.toml`/`shell/Cargo.lock` `1.1.17`、`shell/tauri.conf.json` `1.1.17`、`shell/src/ipc.rs` `1.1.17-rust`。

### 验证与交付

- 引擎 `cargo test --release` → **141 passed / 0 failed**；外壳 `cargo test --release` → **97 passed / 0 failed**。
- 产物（均 `Valid`）：主程序 `shell\target\release\LLM-Gateway-Rust.exe` **7,286,568 B**，sha256 `ECD8B9F2E27E27906C19EF5D44ACB0A185682CB0DD6C06758584627F37834998`；安装包 `shell\target\release\bundle\nsis\LLM Gateway Rust_1.1.17_x64-setup.exe` **2,443,344 B**，sha256 `7D6B7B17D001F7B1991C4D98BBA78D85C9185978FB6C2E1108C35CC11B3132BE`；引擎 `target\release\llm-gateway-rust.exe` **2,402,304 B**，sha256 `5AF116E34D8CAAE851AA9E17E9DA2F0807B156075DDAB4C169C2AA62006D72F0`。
- 部署：旧 out 三个文件备份到 `.tmp\backup-out-1.1.16\`；停旧 shell 2080 / engine 9980；替换 `out\LLM-Gateway\LLM-Gateway-Rust.exe`、安装包改名 `out\LLM-Gateway\LLMGateway-Setup-1.1.17-rust-x64.exe`、删旧 1.1.16 安装包；启动新外壳（shell pid **19868** / engine pid **26184**）。`/health` → `version=1.1.17-rust engine=rust providers=18 slowDemote=true slow=0 promptCostWeight=0.5`；提取的 `data\engine\llm-gateway-rust.exe` 哈希与 `target\release` 一致（`.engine.json` releasedAt `2026-12-18T16:29:33.683698+08:00`）。
- 真实 `/v1/messages` `deepseek-v4.1-flash`（max_tokens=24）两次 200：非流式 r000001 `durMs=9467 ttfbMs=9466 lastChunkMs=9467 genMs=1 in=35 prompt=35 out=3 tps=0.0 costW=1.00`；流式 r000002 `durMs=2394 ttfbMs=2157 lastChunkMs=2394 genMs=237 in=35 prompt=35 out=17 chunks=7 tps=0.0 costW=1.00`；`gateway.log` 均出现 `[req.done]` 行。
- 交付：`out\LLM-Gateway\README.md`、`deliver\1.1.17-rust\`（exe + setup + README）、`deliver\README.md`、本文件已同步；按约定删除 `deliver\1.1.15-rust\`，保留 `1.1.16-rust\` 作回滚。
- 已知限制：`tps` 在 `genMs<500ms` 或 `out=0` 时为 `0.0`；非流式 `lastChunkMs=durMs`、`genMs` 近似 0 属统一口径定义；`promptCostWeight` 只影响慢降级首字阈值，不改超时预算与路由优先级；相关状态纯内存、重启清零。

## ✅ 1.1.16 交付（2026-12-18 16:12）

**用户诉求**（m01398）：「按照建议方案，逐步推进」—— 按 1.1.16 优化方案先落地 P1-1（超时拆三段）与 P1-2（慢供应商自适应降级）；均为引擎改动，外壳仅同步版本号。配置向后兼容，未改用户 `out\LLM-Gateway\data\gateway.config.json`。

### 根因与思路（承接 12-17/12-18 的慢排查）

- 老 `timeoutMs` 只包住 `send_resilient`（发送请求→响应头）；响应头回来后流式没有空闲检测、非流式 `resp.text()` 无超时，慢流/卡流会长时间占着请求（用量里出现过 dur 十几分钟、status=aborted 的记录）。
- 当时日志下 `/v1/chat/completions` 首选 opencode，>110k prompt 时 TTFB 中位 10s+；大 prompt（70 万 tok）TTFB 80s+，而生成本身很快。旧配置/代码没有首字预算、流空闲、非流式总预算，也没有慢供应商降级。
- 方案还会做的后续项（未在本版落地）：结构化请求日志 `[req.done]`、用 `last_chunk` 统一 TTFB 口径、prompt 长度感知的显式成本权重（P2）；本版先落地 P1-1/P1-2。

### 改动

- `src/config.rs`：顶层新字段 `requestBudgetMs: Option<u64>`、`slowDemote: bool`（默认 true）；Provider 新字段 `ttfbTimeoutMs` / `idleTimeoutMs` / `requestBudgetMs: Option<u64>`；方法 `effective_ttfb_ms()`（显式 `ttfbTimeoutMs>0` 优先，否则 `min(timeoutMs, 30000)`，缺省 30s）、`effective_idle_ms()`（缺省 60s，显式 0 = 关闭）、`effective_budget_ms(cfg)`（顶层 `requestBudgetMs>0` > provider `timeoutMs>0` > 180s）、`slow_demote_enabled()`；新单测。
- `src/state.rs`：慢降级状态 `SlowEntry`/`slow`；`SLOW_WINDOW=5`、`SLOW_TTFB_MS=25_000`、`SLOW_SPEED_TPS=30.0`、`SLOW_SPEED_MIN_GEN_MS=8_000`、`SLOW_SPEED_MIN_OUT_TOK=100`、`SLOW_HITS_TO_DEMOTE=3`、`SLOW_MIN_SAMPLES=3`、`SLOW_BASE_COOLDOWN=900s`、`SLOW_MAX_COOLDOWN=3600s`；`slow_record()` / `slow_record_stall()` / `slow_is_demoted()` / `slow_snapshot()` / `slow_reset()`；冷却到期后首个结果是探测（快→清零恢复；慢→strikes+1、冷却翻倍至最多 3600s）。`reset_all()` 联动清空。
- `src/usage.rs`：`MeteredStream` 的 `ttfb_ms` 记录（首字节到达时刻 - 请求开始）与 `Record::with_observer()` 回调；`idle_timeout_stream()` 适配器（两次数据间隔超过 `idleTimeoutMs` 则结束该流）；单测覆盖正常结束与无数据超时。
- `src/server.rs`：`forward_anthropic_via_openai`、`forward_anthropic_passthrough`、`forward_openai`（含 `/v1/messages`、`/v1/chat/completions`、`/v1/responses`）接入三段超时：TTFB 用 `effective_ttfb_ms()`；流式用 `idle_timeout_stream(..., effective_idle_ms())`；非流式读体用 `effective_budget_ms()` 的总预算（tokio::time::timeout 包住 `resp.text()`）。超时/中断记 `slow_record_stall()` 并（首字超时/总预算超时）记 `base_record_failure` + `record_failure` 后自动切下一候选；流空闲超时结束该流（客户端收到流错误，用量记 `fail`）并记慢样本（stall）。`apply_slow_demotion()` 在 candidates 分段（priority 升序）中**只在同优先级组内**把慢候选稳定后移（保留全部、不跨优先级），`/v1/messages` 与 chat 路径都调用（在会话亲和之后、breaker 循环之前），并打印 `[route] {req_id} {model}: 慢降级 → {names} 排到同优先级队尾（其余候选先行，不删除）`；`slow_record` 在成功返回后调用（stall 时记）；`/health` 增加 `slow` 与 `slowDemote`；`/reset-cooldowns` 联动 `slow_reset()`；环境变量 `DSH_GATEWAY_SLOW_SEED=1` 才在启动时用历史成功记录播种（默认关闭）。
- 版本四处齐改：`Cargo.toml`/`Cargo.lock` `1.1.16-rust`、`shell/Cargo.toml`/`shell/Cargo.lock` `1.1.16`、`shell/tauri.conf.json` `1.1.16`、`shell/src/ipc.rs` `1.1.16-rust`。

### 验证与交付

- 引擎 `cargo test --release` → **133 passed / 0 failed**；外壳 `cargo test --release` → **97 passed / 0 failed**。新增单测：`config` 超时预算计算、`state` 慢降级（3 慢样本降级/半开探测翻倍/stall/同组重排）、`server::tests::slow_records_demote_candidate_to_tail_and_keep_all`（含不同 priority 不跨组）、`idle_timeout_stream` 超时、`health` 含 port/accounts/slowDemote。
- 本地 mock 端到端（`.tmp\e2e_slow.py`，慢上游 ttfb 1.5s，`ttfbTimeoutMs=500`）：req1-3 先路由 `slow`，约 0.51s 首字超时切 `fast` 返回 200；第 3 次日志 `[slow] slow / m 进入慢降级…冷却 900s`；req4 日志 `[route] r000004 m: 慢降级 → slow 排到同优先级队尾（其余候选先行，不删除）` 后直接 `fast` 返回 200（0.02s）。踩坑：用 `target\release\llm-gateway-rust.exe` 直接起临时实例无法写日志（os error 5），复制到 `out\...\data\engine\` 后可写；测试产物已清理。
- 产物（均 `Valid`）：主程序 `shell\target\release\LLM-Gateway-Rust.exe` **7,281,960 B**，sha256 `F093655768AD109B465E3F32EE6E55EE4841FD90A77C974A235CA2AB564A1E0E`；安装包 `shell\target\release\bundle\nsis\LLM Gateway Rust_1.1.16_x64-setup.exe` **2,442,416 B**，sha256 `2B3281A5E8E5B274E5963D4840C6B99A646645C1DE08E673ADF39DFEEC3C2861`；引擎 `target\release\llm-gateway-rust.exe` **2,397,696 B**，sha256 `FE5FE01F2B6199ABC491A347633953463C434BCFD4B10C125DC04A36901C74D7`。
- 部署：旧 out 备份到 `.tmp\backup-out-1.1.15\`；停旧 shell 11076/engine 22048；替换 `out\LLM-Gateway\LLM-Gateway-Rust.exe`（哈希与产物一致）、安装包改名为 `LLMGateway-Setup-1.1.16-rust-x64.exe`、删旧 1.1.15 安装包；启动新外壳（shell pid **2080** / engine pid **9980**）。`/health` → `version=1.1.16-rust engine=rust providers=18 accounts=28 slowDemote=true slow=0`；提取的 `data\engine\llm-gateway-rust.exe` 2,397,696 B 哈希与 `target\release` 一致（`.engine.json` releasedAt `2026-12-18T16:09:49.508415100+08:00`）。真实 `/v1/messages` `deepseek-v4.1-flash` 返回「收到」（in=35 / out=13，4.9s，opencode key1；日志 `ttfb=4812ms dur=4869ms`）。
- 交付：`out\LLM-Gateway\README.md`、`deliver\1.1.16-rust\`（exe + setup + README）、`deliver\README.md`、本文件已同步；按约定删除 `deliver\1.1.14-rust\`，保留 `1.1.15-rust\` 作回滚。
- 已知限制：慢降级为进程内状态，重启清零；历史播种默认关闭（模拟显示最近两日 opencode/amd 在该模型会立刻判慢，部署即改道风险高）；流内无 usage 时若流正常结束可保留，空闲超时记为 `fail` 并计慢样本（stall）。

## ✅ 1.1.15 交付（2026-12-17 15:55）

**用户诉求**（m00631）：截图里「一键获取模型」把 orcarouter / unorouter 的模型自动映射成 `deepseek-v4.1-flash-1214-free`、`deepseek-v4.1-flash-1017:free`、`claude-haiku-5-5:free[1m]` 等带免费/日期/上下文后缀的名字，跟其它供应商的 `deepseek-v4.1-flash` 对不上，问这样怎么用其它供应商的相同模型。

### 根因与修复

- `shell/src/model_meta.rs`：`auto_map_name()` 旧规则只去厂商前缀、保留 `:free`/`-free`（旧注释误以为是语义后缀）；orcarouter 实际目录有 `deepseek/deepseek-v4.1-flash-1214-free`、`z-ai/glm-5.3-flash-free`，unorouter 有 `deepseek-v4.1-flash-1017:free`、`claude-haiku-5-5:free[1m]` 等。新规则循环剥掉尾部 `[...]`（与引擎 `clean_model_name` 同判定）、`:free`/`-free`、日期快照（`-YYYY-MM-DD`/`-YYYYMMDD`/4 位 `-MMDD`）；畸形 ID 仍退回原文，`-preview`/`-fast` 等身份修饰保留。新增 `strip_identity_decoration()`、`short_date_tail_matches()`、`short_name_base()` 与 2 个单测。
- `shell/renderer/js/providers.js`：模型选择器同名组默认只勾一条（免费通道优先；同档优先官方版/装饰最少）；「全选」「只留有参数的」自动去重 `pruneCheckedDuplicates()`；手工勾两条同名 → 计数栏 ⚠ + 「应用到模型表」拦截 toast、弹窗保留；编辑抽屉计数有同名共用时橙色 ⚠。表头/说明/tooltip 同步。
- 引擎逻辑未改（仅版本号 1.1.15-rust）。注意 `src/models.rs` `upstream_id_for()` 同供应商同名只取第一条匹配：非图片请求取配置里第一条，图片请求优先取声明了 vision 的第一条——所以同供应商不要堆多条同名记录。
- 版本四处齐改：`Cargo.toml`/`Cargo.lock` `1.1.15-rust`、`shell/Cargo.toml`/`shell/Cargo.lock` `1.1.15`、`shell/tauri.conf.json` `1.1.15`、`shell/src/ipc.rs` `1.1.15-rust`。
- 未改用户 `out\LLM-Gateway\data\gateway.config.json`（mtime 仍 2026-12-17 15:12:42）。发现 unorouter 配了 `deepseek-v4.1-flash:free`（as `deepseek-v4.1-flash`），上游实时 `/v1/models` 无此 ID（有 `-1017:free`）；它排在 `-1017:free` 之后引擎只会命中前者，不影响路由，用户下次重新「一键获取」应用即可清掉。

### 验证与交付

- 引擎 `cargo test --release` → **125 passed / 0 failed**；外壳 `cargo test --release` → **97 passed / 0 failed**。
- 真实 WebView2 页面 CDP 冒烟（`.tmp\cdp-picker-test.js`）：10 条 mock：默认选 6/10（`deepseek-v4.1-flash` ← 免费、`glm-5.3-flash` ← `-free`、`claude-haiku-5-5` ← `:free`…）；全选仍 6/10 无同名重复；「只留有参数的」去重；手工勾两条同名 → 计数栏警告、应用被拦、toast 列出冲突名且弹窗不关。
- tauri build 后主程序未签，按约定跑 `shell\scripts\bundle-signed.ps1`：主程序 7,234,856 B `Valid` sha256 `DDD0F42F4F64301CBA576BA432DC5ED4EA271AE801909B95DF19DC453781C416`；安装包 2,432,496 B `Valid` sha256 `BB22E6CDB3E247DCE1069CF592CB75DAE83900DA869A1BCBBA9232F7E52F93FE`。
- 旧 out 备份到 `.tmp\backup-out-1.1.14\`；替换 out 后启动：`/health` → `version=1.1.15-rust engine=rust providers=19`；`data\engine\llm-gateway-rust.exe` 2,351,104 B sha256 `091375724727AC7E4C61F0DE9A76CD003E219C6D21C140D4D54B40B40CFF5E0E` 与 `target\release` 一致；真实 `/v1/messages` `deepseek-v4.1-flash` 返回「收到」（in=35 / out=2，orcarouter key1）。
- 已同步 `out\LLM-Gateway\README.md`、`deliver\1.1.15-rust\`（exe + setup + README）、`deliver\README.md`；按约定删除 `deliver\1.1.13-rust\`，保留 `1.1.14-rust\` 作回滚。

## ✅ 1.1.14 交付（2026-12-15 18:07）

**用户诉求**（m00359）：「llm-gateway-rust已退出，请重新构建新版本并替换重启」—— 修复用户截图里 token 估算虚高导致所有 1M 窗口候选被 roomy 排到队尾的问题。

### 根因与证据

- 旧 `rough_tokens()` 递归请求 JSON 全部字符串，按「字符数 / 4」累加，**把图片 base64 当文本 token**。
- 相关 DSH 会话 92 张图片、平均 176,123.94 B，base64 后 ≈58,708 token/张；40～45 张即可解释日志里的 `~2363ktok`～`~2662ktok`，而同请求上游真实 usage 仅约 14 万～15.7 万输入 token（高估约 17 倍）。
- `roomy_order()` 用该值对比 provider 声明的 `contextWindow`，导致 amd / opencode / llm.pm / sensenova / workbuddy 等候选全被排后，未声明窗口的 freebuff 反被优先尝试并 401。截图中的 amd 502 `Model gateway is unavailable`、opencode `连接失败：error sending request` 是上游/网络瞬时错误，不是本 bug 直接产生。

### 修复

- `src/guards.rs`：新增 `IMAGE_TOKEN_ESTIMATE: usize = 2048`；`rough_tokens()` 对 `type` 为 `image` / `image_url` / `input_image` 的块与 `data:image/...` 字符串按每张图固定预算计，不深入 base64；其余字符串改走 `translate::estimate_tokens`（ASCII 4 字符≈1、CJK 按字≈1）。仅用于 roomy 比较与 `[req]` 日志，不影响计费。
- `src/server.rs`：新增回归 `roomy_keeps_fitting_candidates_with_large_image_base64`（大图片 base64 不再把 1M 候选排后；超长纯文本仍正常重排）。
- `src/guards.rs`：新增 `rough_tokens_does_not_count_image_base64_as_text`（覆盖 Anthropic / OpenAI chat / Responses 三种图块形状）与 `rough_tokens_weights_cjk_and_ascii_like_estimate_tokens`。
- 版本号四处齐改：`Cargo.toml` `1.1.14-rust`、`shell\Cargo.toml` `1.1.14`、`shell\tauri.conf.json` `1.1.14`、`shell\src\ipc.rs` `1.1.14-rust`。

### 验证与交付

- 引擎 `cargo test --release` → **125 passed / 0 failed**；外壳 `cargo test` → **96 passed / 0 failed**。
- `npx @tauri-apps/cli@2 build` 出包后主程序被覆盖为未签名，已用 `shell\scripts\bundle-signed.ps1` 补签；主程序 7,233,320 B `Valid`、安装包 2,432,616 B `Valid`。
- 已备份旧 `out` 到 `.tmp\backup-out-1.1.13\`，替换 `out\LLM-Gateway\LLM-Gateway-Rust.exe` 与安装包，启动新外壳：`/health` → `version=1.1.14-rust engine=rust providers=16`；`data\engine\llm-gateway-rust.exe` 已自动更新为 2,351,104 B，sha256 `b2b728d4…` 与 `target\release` 一致。
- 真实上游 `/v1/messages` `deepseek-v4.1-flash` 返回「收到」（in=9 / out=2）；网关日志 `启动 llm-gateway-rust v1.1.14-rust`。
- 已同步 `out\LLM-Gateway\README.md`、`deliver\1.1.14-rust\`（README + exe + setup）、`deliver\README.md`；按约定删除 `deliver\1.1.12-rust\`，保留 `1.1.13-rust\` 作回滚。

## ✅ 1.1.13 交付（2026-12-15 13:35）

**用户诉求**（m07142）：「如图，原概览界面的"接入信息"应该保留。」—— 针对 1.1.12 把接入信息移到最后 + Key 打码 + 复制贴值的回退修正。

只改渲染层三处（`shell/renderer/index.html` / `js/dashboard.js` / `styles.css`）：

| 项 | 1.1.12 | 1.1.13 |
|---|---|---|
| 接入信息卡片位置 | 概览最后一块 | **KPI 下方第二块**（原位置） |
| 统一 API Key | 打码 `dsh-gateway-v1••••••••` | 明文显示 |
| 接入信息「复制」 | 贴值（20px） | 行尾右对齐（`margin-left:auto`） |

页内顺序：KPI 三卡 → 接入信息 → 防护计数（1.1.12 压成的一行 chip）→ 账户池与冷却。1.1.12 其余修复全部保留。

验证：引擎 122 passed / 外壳 96 passed；`/health` → `version=1.1.13-rust providers=16`；`/v1/models` 26 个；`/v1/messages` 与 `/v1/chat/completions` 各打一次真实上游 `deepseek-v4.1-flash` 均返回「收到」（in=9 / out=2）；窗口截图确认概览首屏为 接入信息（明文 Key + 行尾复制）；主程序 7,232,808 B `Valid`、安装包 2,431,856 B `Valid`。

交付：`out\LLM-Gateway\` 与 `deliver\1.1.13-rust\` 已同步；`deliver\1.1.11-rust\` 删除，`1.1.12-rust\` 留作回滚。

## ✅ 1.1.12 交付（2026-12-13 21:40）

**用户诉求**（m05868）：「用 DSH Design Studio 看看 LLM gateway rust 前端界面设计，给出优化建议」→
（m06958）「完成后续剩下的，然后进行全面测试，无误后发布版本 1.1.12」。

### 怎么评的

1. 用 debug 构建 + `DSH_GATEWAY_SMOKE_CDP` 起一个隔离实例（`LLM_GATEWAY_DATA_DIR=target\design\data`），
   通过 CDP 在 1440×900 下逐页截图（`target\design\shots\`），另拍 1920×1200 与 1280×800 对照。
2. 把渲染层的 HTML/JS 拷到 `target\design\static\` 做静态快照，喂给 `check_design`
   （6 屏 × 2 种尺寸），拿到 **90 条**可度量的问题：对比度、重叠、超出、点击区、字号。
3. 按「严重 → 重要 → 细节」分三档，逐条改源文件、重建、重新截图核对。

### P0（4 项，提交 `cbbcaf8`）

| 问题 | 修法 | 实测 |
|---|---|---|
| `--text-mute: #6d7a8d` 在全站 3.61–4.04:1，低于 4.5:1（供应商页顶部路由说明最严重） | 变量改 `#8593a9`，重调 `.hint` / `.brand-ver` / `.nav-badge` / `.usage-badge.bad` | 4.8:1 以上 |
| 客户端卡标题被 flex 挤成竖排「ds h (DS Hharn ess /DS H桌 面版)」 | `h3` 改 `flex-wrap: wrap`，标签独立成行 | 一行标题 + 一行标签 |
| **切「账号池」模式静默删除 `apiKey`/`apiKeys`**，池空时变成零凭据 | 切模式时自动把现有 Key 转成 `acct1..N` 并 toast 说明 | 不再丢配置 |
| 抽屉 `48vw`(=691px) 正好盖住该家的账号池行；toast 压在「应用」上 | 抽屉 48vw→70vw（上限 1080）；toast 改顶部居中 | 不再遮挡 |

### P1（6 项，提交 `1161c4d`）

| 问题 | 修法 | 实测 |
|---|---|---|
| 概览顺序主次颠倒：接入信息在第二块、账户池要滚动才看得见 | 顺序改「KPI → 防护计数 → 账户池 → 接入信息」；防护计数 3 张卡(200px) 压成 chip | chip 行 **33px**，首屏可见 **12 行账户** |
| 接入信息的值与「复制」相距 838px | 去掉 `.copy` 的 `margin-left:auto` | **20px** |
| 统一 API Key 明文常显 | 显示打码 `dsh-gateway-v1••••••••`，`data-copy` 保留原文 | 点行仍复制完整 Key |
| 模型映射表 8 列挤 691px：数字框 45px、表头竖排、`1048576`→`1048…` | 8 列→5 列，参数做成带标签的 4 格网格；抽屉 691→1008px；隐藏 number 微调箭头（吃掉 ~18px） | `rowH=63`、`th=[286,229,91,300,48]`、7 位数字完整 |
| `超时 180000ms` / 上下文 `1048K` 混排 | 新增 `fmtTimeout()`；`fmtNum()` 统一 1e6/1e3 两档 | `超时 3 分钟` / `1.0M`、`1M`、`200K` |
| 使用记录表头「命中率」与环形图「占比」同叫 `%` 无区分；设置页控件 110px vs 1100px | 列名改「缓存命中」+ 两处算式 title；输入上限 560px | 宽度集合 `[110,560,560,110,110,110,560,560,560]` |

### P2（点击区）

`copy-btn` 21×21→24×24、`idx-in` 26×19→28×24、`.chk` 最小高度 24px
（勾选框本身仍是 15px 视觉尺寸，点击目标是包住它的 `<label>`，高度 ≥24px）。

### 验证与交付

- 引擎 `cargo test --release` → **122 passed / 0 failed**；外壳 `cargo test` → **96 passed / 0 failed**。
- 8 页 smoke（debug + CDP）：8 个视图全 active、`errorCount=0`、`brandVer=v1.1.12-rust`。
- release 构建实测（`out\LLM-Gateway\`，真实上游）：`/health` → `version=1.1.12-rust providers=15`；
  `/v1/models` → 24 个；`/v1/messages` 与 `/v1/chat/completions` 各打一次 `deepseek-v4.1-flash` 均返回「收到」。
- 版本号四处齐改：`Cargo.toml` `1.1.12-rust`、`shell\Cargo.toml` `1.1.12`、`shell\tauri.conf.json` `1.1.12`、`shell\src\ipc.rs` `1.1.12-rust`。
- 打包踩坑记录：`npx @tauri-apps/cli@2 build` **必须先把 `%USERPROFILE%\.cargo\bin` 加进 PATH**，
  否则报 `failed to run 'cargo metadata' … program not found`（`bundle-signed.ps1` 里也是同样要求）。
- 产物：主程序 **7,233,320 B**、安装包 **2,431,568 B**，两者签名 `Valid`；
  `deliver\1.1.12-rust\` 新建、`1.1.10-rust\` 删除（只留当前 + 上一版）；
  `out\LLM-Gateway\` 覆盖为 1.1.12（旧 1.1.11 安装包已删），README 同步为 1.1.12 口径。

### 相邻待办（未做）

- `check_design` 的 6 条「被窗口按钮挡住」是**静态快照的假阳性**：快照按 macOS 红绿灯留白，本项目是 Windows 自绘标题栏，不适用。
- 模型表 `table-wrap` 仍是 `max-height: 340px`（4 行可见），6 条模型的家里要滚一下；要更宽松可调大。
- 「端点分布」只有一个 `/messages` 时环形图是 100% 单色环，信息量为零，可改成单行文本。



## ✅ 1.1.11 交付（2026-12-13 19:40）

**用户反馈**（m05888）：「本地 workbuddy 刚刚升级到了最新版本，请检查 llm-gateway-rust 对 workbuddy 的调用支持方式是否需要修改」。

### 排查过程与结论

| # | 检查项 | 结果 |
| --- | --- | --- |
| 1 | 安装版本 | `C:\Program Files\WorkBuddy\versions\5.13.1\`（5.12.3 已被替换），`WorkBuddy-app.exe` 204,592,408 B，`app.asar` 198,399,282 B @ 2026-12-13 12:12 |
| 2 | 凭据文件格式 | **未变**。`%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info` 仍是 `{auth:{accessToken:{$wbEncrypted:1,envelope},…},account,accounts,allAccounts}`；AES-256-GCM 信封字段（suite/keyId/nonce/authTag/ciphertext）与 AAD 构造全部不变 |
| 3 | `atRestSecretKey` 取法 | **未变**。`ELECTRON_RUN_AS_NODE=1 WorkBuddy-app.exe helper.js` 仍返回 JSON（773 B），`keyId` 推导出来仍是 `9127dea1b44020a7`，用它解 5.13.1 写的凭据**成功**（8 个加密字段全解，含 nickname/phoneNumber） |
| 4 | 接口地址 | **未变**，`https://copilot.tencent.com` 仍是主域；5.13 只是新增了 failover 列表 `www.workbuddy.cn` / `copilot.tencent.com` / `wb.tencentbuddy.com` 与 `resolveFailoverBackupHostname` |
| 5 | 请求头 | **未变**，照旧一套国内版身份头即可 |
| 6 | **非流式请求** | **变了 —— 这是唯一破坏性变更**：5.13.1 服务端对 `stream:false` 直接回 `400 {"code":11101,"msg":"Non-stream chat request is currently not supported"}`；`stream:true` 立刻 200。官方客户端本来就一直发流式 |

### 修法

- `src/server.rs` 新增 `fn must_stream(provider) = provider.has_quirk("force-stream") || is_workbuddy(provider)`，并把两处「客户端非流式时是否改按流式发车」的判断从「只认 quirk」改为 `must_stream()`：
  - Anthropic 入口 `forward_anthropic_via_openai`（原 `let force_stream = provider.has_quirk("force-stream")`）
  - OpenAI 入口 `forward_openai`（原 `if provider.has_quirk("force-stream") && !stream`）
- 非流式客户端仍然拿到**一条聚合后的完整 JSON**（原有 `aggregate_*_sse` 分支，无需改动）。
- 回归单测 `workbuddy_lane_is_forced_to_stream`：workbuddy 车道必为 true，普通车道 false，显式 quirk 仍有效。
- `src/workbuddy.rs` 顺手加固 `probe()`：候选目录从 2 个扩到 4 个（temp / `cwd\workbuddy-probe` / `%LOCALAPPDATA%\llm-gateway-rust\probe` / `<配置目录>\workbuddy-probe`），失败时把**每个目录的具体 errno** 写进日志；503 文案补「详见网关日志里的探测失败原因」。

### 验证

- 引擎 `cargo test --release` → **122 passed / 0 failed**（新增 1 条）。
- 真实上游：用 5.13.1 的 `atRestSecretKey` 解出桌面 token 后，带网关同款国内头直接打 `POST /v2/chat/completions` —— `stream:false` → `400 code:11101`；`stream:true`（含 `stream_options.include_usage`）→ `200` 且 SSE 正常返回「正常」。
- ⚠️ **本机实验环境限制（已确认，非产品缺陷）**：DSH 工具会话里的文件沙箱会拦 Rust 二进制的 `create_dir_all`（`os error 5`，temp/LocalAppData/配置目录全被拒，只有 `target\` 可写），所以无法在本会话里跑通「引擎 → probe → 上游」全链路；用 node 复刻解密 + 直连上游绕开了这一层，结论等价。真实外壳（用户双击启动）不受此限制。



### 交付落地（19:50 完成）

- `deliver\1.1.11-rust\`：`LLM-Gateway-Rust.exe` 7,229,736 B + `LLMGateway-Setup-1.1.11-rust-x64.exe` 2,428,944 B，两者签名 `Valid`；`deliver\` 只留 1.1.10 / 1.1.11（1.1.3 / 1.1.5 / 1.1.6 / 1.1.8 已删，`deliver\README.md` 改成「当前 + 上一版，上一版留作回滚」）。
- `out\LLM-Gateway\`：已覆盖为 1.1.11，旧的 1.1.10 安装包删除；启动实测 `http://127.0.0.1:3091/health` → `version=1.1.11-rust engine=rust providers=15`。
- `out\LLM-Gateway\README.md` 与 `deliver\README.md` 重写为**单 exe 口径**（原 README 还写着 `engine\` 三件套 + 1.1.9，构建步骤也缺 `cargo build --release` 这一步）。
- 提交 `2d07034 fix: WorkBuddy 5.13.1 兼容——workbuddy 车道自动流式，非流式客户端仍拿聚合 JSON（1.1.11）`。

### 相邻问题：DSH 统计页显示的缓存命中率偏低（结论：网关响应体口径，非记账错）

- 现象：DSH 统计页 40% 与 46%，而 `usage\*.jsonl` 按上游原始 usage 复算是 88%~93%。
- 根因：网关回给客户端的 **Anthropic 形状** usage 里 `input_tokens` 含缓存，同时又回 `cache_read_input_tokens`；DSH 的分母是 `uncachedInput + cacheRead + cacheWrite`，`prompt_tokens=158 / cached=128` 被算成 `158+128` 而不是 `158` → 命中率腰斩。复算 amd 46.8% / opencode 47.3% / workbuddy 44.1%，与界面逐项吻合。
- 修法（**1.1.10 已上，提交 `0ed95c3`**）：`src/translate.rs:397-415 anthropic_usage()` 与 `src/sse.rs:328-335` 改成 `input_tokens = prompt_tokens - cached_tokens`（`saturating_sub` 防下溢），三段相加仍等于上游 `prompt_tokens`。单测 `cached_tokens_surface_as_cache_read`（100/80 → 20+80+0=100）、`cached_tokens_larger_than_prompt_does_not_underflow`、`no_cache_details_keeps_prompt_tokens` 覆盖。
- **不要再去找 DSH「0.6.40」来升级**：本机是桌面版 `0.3.0-rc.1`（`resources\app.asar` 里 `dsh\package.json` 的 `@deepseek-ai/dsh-desktop-runtime` 版本，`dsh --version` 同值），GitHub 公开最新是 `v0.3.0-alpha.1`（2026-12-11），按语义化版本 **rc.1 比 alpha.1 新**，没有更高版本；更新 feed `download.deepseek.com/dsh-desk/feeds/win-x64/latest.yml` 也不返回任何元数据。DSH 自己的「缓存未命中」拆桶（-b/+c）属于它内部口径，网关影响不到。

## ✅ 1.1.10 交付（2026-12-12 23:30）

**用户实测反馈**（12-09 17:50 / 18:13）：
1. 「token速度tps也不准确」
2. 「补充：上下文长度统计百分比也不准确！」

### 根因（三条，均已量化验证）

| # | 现象 | 根因 | 修法 | 验证 |
| --- | --- | --- | --- | --- |
| 1 | 上下文百分比偏小 | `/v1/models` 一个容量字段都不吐，DSH 的 `modelInfo()` 拿到 `configured?.contextWindow ?? DEFAULT_CONTEXT_WINDOW(1e6)`，于是 262144 的模型也按 1M 当分母 | `src/server.rs` 的 `models()` 补 `contextWindow` / `context_length` / `max_input_tokens` / `maxTokens` / `max_output_tokens`；新增 `model_capacity()` 取**第一条有值**的声明（与 `roomy_order` 同口径） | 真机配置实测：glm-5.3-flash 262144/64000、deepseek-v4.1-flash 1048576/384000、glm-5.3 200000/64000、deepseek-v4-pro 1000000/128000；单测 `model_capacity_reads_first_declared` |
| 2 | tps 显示 0.0 | 上游整条流不报 `completion_tokens` 时网关把 out 报成 0，而 DSH 的 tps 分子就是 `outputTokens` | `src/sse.rs` 的 `AnthropicStream` 新增 `usage_seen` / `emitted_chars` / `emitted_cjk`；`finish()` 里上游没报就按字符估算（中文 1 字/token、ASCII 4:1） | 单测 `missing_stream_usage_is_estimated_from_output` / `missing_stream_usage_weights_cjk` / `report_usage_wins_over_estimate` |
| 3 | tps 偏高且抖动 | **上游 WorkBuddy 合批下发**：同一 prompt 连测三次分别给 7 / 119 / 119 个 delta，DSH 的 tps = `outputTokens /(结束 − 首个非空增量)`，批内的空等被排除，分母被压扁 → 205 / 294 / 256 三档跳。用 tiktoken(cl100k) 复核上游的 `completion_tokens` 是**准的**（偏差 +0/+1/+8/+0），所以数字本身没错，错的是"生成时长"的起止口径 | 按用户决定（m05722 回答）**不动口径**，只在 `src/usage.rs` 的 `[usage]` 行加 `chunks=N`（只数带非空正文/推理的 chunk），把"tps 抖动"和"上游合批"对上号 | 单测 `stream_chunks_counts_only_non_empty_deltas`；真机 `chunks=4` |

### tps 实测数据（真实 WorkBuddy 上游，deepseek-v4.1-flash，"数到 60"）

| 次 | 上游 delta 数 | 生成时长 | DSH 算出 tps |
| --- | --- | --- | --- |
| 1 | 7 | 0.586 s | 204.7 |
| 2 | 119 | 0.405 s | 294.1 |
| 3 | 119 | 0.466 s | 255.6 |

真实速度：170 字符 = 119 token（tiktoken 复核），约 **240–290 tok/s**；三档跳全来自上游批块粒度。
另测 amd 渠道 `ttfb=15051ms`（排队 15 s），说明"看起来慢/贵"还可能是上游排队，不是网关。

### 估算器口径修正

`translate::estimate_tokens()` 不再一律 4 字符/token：改为 ASCII 4:1 + 非 ASCII 1:1 加权
（实测中文 1.43 字符/token、英文 4.85 字符/token，旧口径会把中文低估 3 倍）。
单测 `estimate_tokens_weights_cjk_and_ascii`。

引擎单测 **121 passed**、外壳单测 **96 passed**；版本四处统一 1.1.10；
`npx @tauri-apps/cli@2 build` + 个别签名后 `out\LLM-Gateway\` 与 `deliver\1.1.10-rust\` 已更新
（主程序 7,228,712 B、安装包 2,427,768 B，均 `Valid`；引擎 sha256 `80380966e91a…`）；
运行验证 `/health.version = 1.1.10-rust`、`/v1/models` 24 个模型 12 个带容量、流式日志 `chunks=1`。
提交 `0ed95c3`。`deliver\1.1.7-rust\` 与 `deliver\1.1.9-rust\` 已按「只留当前版本」删除
（历史文件可从 git 提交 `414343a` 找回）。

## ✅ 1.1.9 交付（2026-12-09 11:42）

**用户实测反馈**（12-09 10 时许）：WorkBuddy 供应商报
`HTTP 400 {"code":11128,"msg":"Illegal API invocation from an unapproved channel"}`，
且该错误被当成鉴权失败，把账户一个个打进冷却，最后整家变红 —— 但 Key 本身是好的。

| 问题 | 根因 | 修法 | 验证 |
| --- | --- | --- | --- |
| 11128 被误判成 Key 失效 | 上游拦的是**请求体指纹**（system 里的宿主身份句 + 两句 `@` 路径说明），与凭据无关 | `src/quirks.rs` 加 `is_channel_block()`（仅 400 且匹配 11128 / `unapproved channel` / `please send it again`），命中后**不冷却账户、不记熔断** | 单测 `channel_block_detected` |
| 指纹句式没被识别 | 只抹了身份句 | `PROMPT_FINGERPRINTS` 两句：`Tokens prefixed with @ …` 与 `Relative paths resolve …`；实测**两句连写**才 400，单发任一句都 200 | 单测 `prompt_fingerprints_are_scrubbed`；真机日志「3 处已替换」 |
| 撞上后请求直接失败 | 没有原地重试 | `neutralize_system()` 整段换中性文本 + 同请求原地重试一次；`wb_blocked` 记 1 小时，后续请求直接走中性 system | 单测 `neutralize_keeps_conversation` / `neutralize_without_system_is_noop` / `wb_block_memory_expires`；mock 两路径均 `MOCK-OK after 2 hits` |
| 改品牌词改坏路径 | 盲目替换 `DeepSeek Harness` 会命中 `…\Programs\DeepSeek Harness\…` | `scrub_brand_outside_paths()` 跳过紧邻 `\` 或 `/` 的出现 | 单测 `brand_word_in_path_preserved` |
| Anthropic 路径漏网 | 只改了 OpenAI 那条 | `scrub_workbuddy_body()` 在 `forward_anthropic_via_openai` / `forward_anthropic_passthrough` / `forward_openai` 三处全调 | mock 3497（anthropic）+ 3498（openai）双双通过 |
| trace 头与桌面端不一致 | — | `src/workbuddy.rs` 补 B3/W3C（`x-b3-*`、`b3`、`x-trace-id`、`traceparent`），`DSH_GATEWAY_WB_TRACE=0` 可关 | 代码层 |

引擎单测 **112 passed**、外壳单测 **96 passed**；版本四处统一 1.1.9；`npx @tauri-apps/cli@2 build` +
`bundle-signed.ps1` 重打；`out\LLM-Gateway\` 与 `deliver\1.1.9-rust\` 已更新
（主程序 7,226,664 B、安装包 2,425,888 B，均 `Valid`）；
运行验证 `/health.version = 1.1.9-rust`、账号快照 26、`/v1/models` 26。

## ✅ 1.1.8 交付（2026-12-09 09:50）

**用户实测反馈**（12-09 09:20）：
1. 「软件启动的时候或者退出的时候，就是会频繁闪现命令窗口，很快消失那种」
2. 附了一张桌面端 5.12.3 抓到的登录链接，`https://www.workbuddy.cn/login/?platform=workbuddy&state=…&version=5.12.3&loginSessionId=…&traceparent=00-…-…-01&login_owner_id=…&ww_device_nonce=…`，
   指出「workbuddy 国内版」的扫码登录应当是这个形态，并说明「软件已经装在电脑了」＝可以直接读它的 asar 当依据。

| 问题 | 根因 | 修法 | 验证 |
| --- | --- | --- | --- |
| 启动/退出闪命令窗口 | 外壳的一次性控制台调用没设 `CREATE_NO_WINDOW`：启动时 `reg query` 读代理、`tasklist` 清理残留引擎，退出时 `taskkill` 收摊 | 新增 `shell\src\proc.rs` 的 `Quiet` 扩展（`creation_flags(0x0800_0000)`），`gateway.rs` 9 处 + `ipc.rs` 1 处全改 `.quiet()` | 单测 `quiet_still_runs_a_command`；全仓库只剩测试里一处裸 `cmd` |
| 国内版登录链接缺参数 | `start()` 原样使用服务端返回的 `authUrl`，桌面端那四个参数是**客户端自己补的** | `decorate_login_url()` 补 `version` / `loginSessionId` / `traceparent` / `login_owner_id` / `ww_device_nonce`，已存在则不覆盖；路径统一成 `/login/` | 实测五个参数齐全，`path=/login/` |
| 没有「国内版 WorkBuddy」档案 | 只有 intl(workbuddy.ai) 与 codebuddy(copilot.tencent.com) | 新增 `WORKBUDDY_CN`（endpoint `https://www.workbuddy.cn`、platform `workbuddy`、UA `WorkBuddy/5.12.3`），下拉加「WorkBuddy 国内版」 | 单测 `product_key_overrides_host` |
| 设备指纹每次变 | — | `data\wb-device-nonce` 落盘复用（32 hex） | 两次调用 nonce 相同 |

**依据是装了 5.12.3 的那份 app.asar 本身**（`C:\Program Files\WorkBuddy\versions\5.12.3\resources\app.asar`，
183 MB / 13249 个条目）：`web-app.js` 里 `redirectToLogin()` 自己往 `/login/` 上拼那四个参数，
`common2.js` 里 `fetchAuthState()`（POST `/v2{prefix}/auth/state?platform=`，带 `X-No-Authorization` 等头）、
`loopGetToken()`（GET `/v2{prefix}/auth/token?state=`，1 s 间隔、5 min 上限）。域名表：`workbuddy.cn` /
`copilot.tencent.com` / `wb.tencentbuddy.com`。实测 `POST https://www.workbuddy.cn/v2/plugin/auth/state?platform=workbuddy`
带 `{}` 体 → 200 `{state, authUrl}`，与源码一致。

外壳单测 **96 passed**；引擎重编（`1.1.8-rust`，sha256 `cd9f73ab…`）+ 外壳 + `bundle-signed.ps1`；
`out\LLM-Gateway\` 与 `deliver\1.1.8-rust\` 已更新（主程序 7,224,616 B、安装包 2,425,280 B，均 `Valid`）；
运行验证 `/health.version = 1.1.8-rust`、账号快照 26、`/v1/models` 26。

### 版本号是**四处**，不是两处（这轮踩的）

`shell\tauri.conf.json` 里也有一行写死的 `"version": "1.1.6"`，Tauri 打包读它 —— 所以第一轮构建出来的
安装包还叫 `…_1.1.6_x64-setup.exe`。现在四处统一：根 `Cargo.toml`、`shell\Cargo.toml`、
`shell\tauri.conf.json`、`shell\src\ipc.rs` 的 `VERSION`。**少改任何一处都会出现版本错位。**

## ✅ 1.1.7 交付（2026-12-09 09:05）

**用户实测反馈**（12-08 23:54）：「1. 原 workbuddy 供应商的配置保留，可另外新建一个 workbuddy 供应商做账户池配置
2. 账户池下，点击扫码登录会不停的不断打开命令窗口并很快关闭。另外弹出的浏览器登录地址是 codebuddy 的」

| 问题 | 根因 | 修法 | 验证 |
| --- | --- | --- | --- |
| 扫码登录闪命令窗口 | `tauri-plugin-opener` 在 Windows 走 `cmd /C start` | 改 `rundll32 url.dll,FileProtocolHandler` + `CREATE_NO_WINDOW`（`ipc.rs` `open_url`） | 代码层 |
| 连点开多个浏览器 | `startScanLogin` 无锁 | `wbLoginStarting` 兜底锁 + 申请期间按钮 disabled | 连点 3 次 `openUrl` 只 1 次 |
| 登录页固定是 CodeBuddy | 只按 baseURL 域名猜档案，`copilot.tencent.com` 恒为国内版 | 账号池工具栏加平台下拉（自动/WorkBuddy 国际版/CodeBuddy 国内版），三个函数都带 `product` | 国际版 → `www.workbuddy.ai`，国内版 → `copilot.tencent.com` |
| 平台标签恒为 codebuddy | `std::ptr::eq(p, &WORKBUDDY)` 比的是 `const` 的临时值，指针永不相等 | 改按 `p.platform == "workbuddy-ai"` 判 | 新增单测 `product_key_overrides_host` |
| 「本地文件」被截断 | 列宽不足 | `.acct-id` 130px、`.acct-src` 118px | 截图 |

外壳单测 **93 passed**；重编引擎 + 外壳 + `bundle-signed.ps1` 重打；`out\LLM-Gateway\` 与
`deliver\1.1.7-rust\` 已更新（主程序 7,216,936 B、安装包 2,422,384 B，均 `Valid`）；
运行验证 `version=1.1.7-rust`、账号快照 26、`/v1/models` 26。

## ✅ 1.1.6 交付（2026-12-08 22:40）

**用户要求**（22:04）：「首先所有这些功能我需要可视化配置，而不是写json！另外 workbuddy 账号登录支持扫码，
支持手机短信，就是不支持用户名密码登录」→ 账号池必须做成可视化界面，且要能扫码登录。

### 做了什么

| 项 | 位置 | 状态 |
| --- | --- | --- |
| 扫码登录协议（state → token 轮询 → account → 落盘） | `shell\src\wblogin.rs`（502 行，7 个单测） | ✅ 真机拿到二维码与登录链接 |
| 4 个 IPC（`wb_login_start/poll/account/finish`）+ `open_url` | `shell\src\ipc.rs`、`shell\src\main.rs` 注册 | ✅ |
| bridge 方法（`wbLoginStart/Poll/Account/Finish`、`openUrl`） | `shell\renderer\js\tauri-bridge.js` | ✅ |
| 凭据方式分段开关（Key / 账号池） | `shell\renderer\js\providers.js` | ✅ |
| 账号池卡片列表（启用/ID/来源/整行凭据值/状态/上移下移删除） | 同上，`renderAccountRows` | ✅ |
| 扫码登录弹窗（打开官方登录页 + 1s 轮询 → 自动落盘填行） | 同上，`startScanLogin` | ✅ 真机拿到二维码与登录链接 |
| 刷新状态（读引擎 `/health` 显示真实冷却） | 同上，`refreshAcctStatus` | ✅ |
| 修 `测速` 崩溃（`Instant - Duration` 在开机<1h 时 panic） | `shell\src\probe.rs:1229` | ✅ 有单测 |

引擎侧**零改动**：账号池能力（`accounts.rs` 的 `credential → accounts[]/apiKeys[]/apiKey` 三级回退、
5 类冷却、每请求换号上限 8、`/health` 快照）1.1.5 就有了，这版只是把它接上界面。

### 验证（全绿）

- 引擎 `cargo test --release` → **105 passed**；外壳 `cargo test` → **92 passed**
- 8 页 smoke（debug 外壳 + CDP）→ 8 个视图全 `active`，`errorCount = 0`
- 账号池界面实机截图 3 张（`.tmp\acct-shots\`）：1 行 → 手动添加第 2 行 → 来源下拉切换
- 扫码登录真机：`https://copilot.tencent.com/login?platform=ide&state=…`，官方登录页渲染正常
  （页面自带二维码与短信验证；**不伪造登录接口**，只等它登录成功后取 token）
- 免安装版：`1.1.6-rust` 启动 → 引擎就绪（sha256 `c7089450f6e4…`）→ 端口 3091 →
  `/v1/models` **26 个**、`/health.version = 1.1.6-rust`、账号快照 26 条

### 交付物

`deliver\1.1.6-rust\`：`LLMGateway-Setup-1.1.6-rust-x64.exe`（2,421,072 B）+ `LLM-Gateway-Rust.exe`
（7,214,888 B）+ `README.md`。两个文件 `Get-AuthenticodeSignature` 均 `Valid`。

### 打包流程踩到的坑（重要）

`npx @tauri-apps/cli@2 build` 会**自己重编主程序**（加 `custom-protocol` 特性）、把 bundle 类型写进
PE 资源、再 makensis 打包 —— 它产出的主程序**没签名**，安装包里嵌的也是这份未签名副本。
事后单独签 `LLM-Gateway-Rust.exe`，安装包里的副本不会变（这版第一轮就是这样，白签了两次）。
正确做法已经固化成 `shell\scripts\bundle-signed.ps1`：签主程序 → 用生成的 `installer.nsi`
重新 makensis → 签安装包 → 换成正式文件名。`out\LLM-Gateway\README.md` 第 5 步写的就是它。

### 版本号要改两处（这轮踩过）

`Cargo.toml`（引擎 `/health`）与 `shell\Cargo.toml` + `shell\src\ipc.rs:VERSION`（界面品牌位）。
只改后者会出现「界面 v1.1.6、引擎 /health 说 1.1.5」的错位。

## ⏸（历史）2026-12-08 18:00 下班暂停点 —— 已在本轮续完

**用户要求**：「18点下班，如果当前任务无法完成，请在18点将任务暂停并记录当前进度，以便后续接着开发」。

### 本轮做了什么（未提交，全在工作树里）

| 项 | 状态 |
| --- | --- |
| 供应商拖拽排序 | ✅ **代码写完 + 实机验证通过**（`drag-events` 到达 DOM，数组顺序 `[p-alpha,p-beta,p-gamma,p-delta]` → `[p-beta,p-gamma,p-alpha,p-delta]`，DOM 同步） |
| dsh-xdpool 优点梳理与集成建议 | ✅ `docs\xdpool-集成分析.md`（147 行） |
| WorkBuddy 扫码登录协议逆向 | ✅ **完全弄清**，可直接照抄（见下） |
| 账号池可视化编辑（禁裸 JSON） | ✅ **已完成并实机验证**（见上 1.1.6 段） |
| 引擎侧小改 | `accounts.rs` 加 `MAX_ACCOUNT_SWITCHES=8`；新增 `src\affinity.rs`（sticky 会话亲和 263 行）；`main.rs` 启动打 `HEALTH {json}` |
| 外壳侧小改 | `main.rs` 关 drag-drop handler + 升级前配置备份；`settings.rs` 持久化写锁；`paths.rs` 根判据修正；`ipc.rs` VERSION→1.1.5-rust；`core.js` 空表保护 |
| 删除 | 整个 `desktop\`（旧 Electron 外壳，42148 行）、`README-1.1.2.md`、`deliver\1.1.2-rust\README.md`、`shell\dist\index.html`、`docs\外壳Rust化评估.md` |

测试基线（本轮实测全绿）：引擎 **105 passed**、外壳 **85 passed**。

### 下一轮第一件事（已被 1.1.6 覆盖）

下文是暂停时的判断，实际执行时按「可视化配置 + 扫码登录」做的，方案文档见
`docs\账号池可视化与扫码登录-实现方案.md`。原先记在下面：

直接从 **账号池可视化编辑**（需求 2）开始 —— 拖拽（需求 1）已验收通过，扫码登录（需求 3）方案与真机证据都已备齐。

看 `docs\账号池可视化与扫码登录-实现方案.md` —— 里面写清了：
- **扫码登录的三步协议 + 全部请求头和常量**（`auth/state` → `auth/token` → `login/account`，
  轮询码 11217/12151，超时 5 分钟，间隔 1 秒），以及「用 CODEBUDDY 档案还是 WORKBUDDY 档案」的判据；
- 3 条 IPC 的函数签名与「为什么拆成单次轮询」（`ipc.rs` 全是同步 fn，不能 block 5 分钟）；
- 凭据落盘路径 `data\workbuddy-auth\<provider>-<acct>.json`（复用 `src\workbuddy.rs:372 own_path`）。

### 没有提交的原因

~~下一轮提交时拆成两个 commit~~ → **已于 17:57 提交完毕，工作树干净**：

| commit | 内容 |
| --- | --- |
| `680c4f9` | chore: 删除旧 Electron 外壳 desktop/（42148 行）与过期文档 |
| `e0b200d` | feat: 供应商拖拽排序 + 引擎/外壳健壮性加固 |

后续「账号池可视化 + 扫码登录」做完后单独一个 commit。

## 目录

| 路径 | 说明 |
| --- | --- |
| `D:\IDE\llm-gateway-rust\` | 工程根（独立 git 仓库） |
| `src\`、`Cargo.toml` | Rust 引擎（2.34 MB，v1.1.6-rust） |
| `shell\` | **Tauri 2 桌面外壳**（当前使用） |
| ~~`desktop\`~~ | **已于 2026-12-08 删除**（旧 Electron 外壳 42148 行，git 历史里仍可找回） |
| `runtest\` | mock 上游与测试配置（含真实 key 的配置已 gitignore） |
| `out\LLM-Gateway\` | **打包前验证目录**：最新免安装程序 + 真实数据；验完才发 `deliver\` |
| `deliver\1.1.6-rust\` | **交付目录（发布位，当前版）**：安装包 + 主程序 + README（二进制不入库） |

> 约定：**所有代码、测试与交付物都在 `D:\IDE\llm-gateway-rust\` 之内**。
> 不要再往 `D:\` 根、`D:\IDE\` 直属或 `%TEMP%` 下建测试目录 —— 2026-12-07 曾散落
> 23 个 `D:\IDE\lgw-*` 与 144 个 `%TEMP%\lgw-*`，清理时容易误删。
> 临时目录一律用 `target\` 下（该目录已 gitignore，且是本会话沙箱里唯一允许子进程写的区域）。
>
> **验证只用 `out\LLM-Gateway\` 下的免安装版，禁止直接运行安装包做测试**（用户 2026-12-08 明确要求）。
> 安装包只做「能装 / 能卸」的最终确认，且必须先问用户；2026-12-08 曾用 `/S` 静默安装到
> `D:\lgw-uninst-test` 做验证，属于违规 —— 已卸载并删除该目录，`%TEMP%\lgw-*` 72 个也一并清掉。

## 当前进度

| 阶段 | 状态 |
| --- | --- |
| Rust 引擎（config/models/router/headers/translate/sse/state/usage/log/quirks/accounts） | ✅ |
| freebuff / workbuddy 凭据适配 | ✅ |
| HTTP 服务（/health、/v1/models、/v1/messages、/v1/chat/completions、/reset-cooldowns） | ✅ |
| SSE 双向翻译 + 非流式聚合 | ✅ |
| 用量记账（与 GUI「使用记录」同格式同路径） | ✅ |
| 逐 host 代理失败切直连（规则 1） | ✅ |
| 三项防护（环守卫 / 工具死循环拦截 / 上下文窗口过滤） | ✅ 端到端验证，界面计数同步 |
| **同一供应商多接入点自动切换（`baseURLs`，新增功能）** | ✅ 引擎 + 校验 + 界面，mock 四条路径实测 |
| 引擎单元测试 | ✅ **97 passed / 0 failed** |
| **Tauri 2 外壳：24 个 IPC 动作全部移植** | ✅ |
| 外壳单元测试 | ✅ **85 passed / 0 failed** |
| 8 页逐页截图回归（0 JS 异常） | ✅ |
| 一键写入（dsh / claude-code / codex / opencode / envscript） | ✅ 五目标全部实跑，预览给整份文件 |
| 连通性测试 / 目录抓取 / 模型列表 / 测速 | ✅ 用本地 mock 验证 |
| 版本号与品牌区分（1.1.3-rust / Rust 橙 logo） | ✅ |
| 关闭窗口 → 隐藏到托盘 | ✅（默认开启） |
| NSIS 安装包（2.2 MB）+ 本地签名 | ✅ 已产出并实测 |
| 进程身份校验（不误杀 Electron 版引擎） | ✅ |
| **引擎嵌入主程序、首次运行释放（单文件分发）** | ✅ 实测：单 exe 起，引擎自动释放到 `<data>\engine\` |
| **端口被占自动让路（3091→3092…）** | ✅ 实测：日志 + 界面 + `/health` 均报实际端口 |
| **日志可分析（`[req]`/`[route]`/`[call]`/`[usage]` + 请求编号）** | ✅ 引擎 + 日志页分色，mock 实测 |
| **托盘图标随状态变色（运行原色 / 停止灰色）** | ✅ 实测：tooltip 与图标同步 |
| **`out\LLM-Gateway\` 打包前验证目录** | ✅ 已建立并跑通（见下节） |
| **「一键获取全部模型」+「仅拉取 ID」双按钮按原版契约分流** | ✅ 16 家真上游实测 14 家 ok，界面 36 行回填 |

## 本次（2026-12-08 10:46）：发布 1.1.3

用户要求（m13690）：「安装后也叫 LLM-Gateway-Rust.exe，保持一致！修复无误后发布 v1.1.3 版本」。

### 改了什么

| 项 | 改动 |
| --- | --- |
| 版本号 | `Cargo.toml` → `1.1.3-rust`；`shell\Cargo.toml` → `1.1.3`；`tauri.conf.json` → `1.1.3`；`shell\src\ipc.rs` 的 `VERSION` → `1.1.3-rust` |
| 可执行文件名 | `shell\Cargo.toml` 加 `[[bin]] name = "LLM-Gateway-Rust" path = "src/main.rs"`；`tauri.conf.json` 加 `"mainBinaryName": "LLM-Gateway-Rust"` |
| 交付 | 新建 `deliver\1.1.3-rust\`（主程序 + 新 Setup + README）；`deliver\1.1.2-rust\` 原样保留作上一版 |

`src\` 的引擎代码本轮**没有功能改动** —— 只改了版本号。改名的收益：安装目录、快捷方式、
窗口标题、发布目录四处统一，`installer.nsi` 里 `MAINBINARYNAME "LLM-Gateway-Rust"` 已核对。

### 验证（全部在免安装版上做，未用安装包）

- 引擎 `cargo test` → **97 passed**；外壳 `cargo test` → **85 passed**。
- 打包日志：`npx @tauri-apps/cli@2 build` → `LLM Gateway Rust_1.1.3_x64-setup.exe` 2,394,520 B（2.28 MiB），
  主 exe `shell\target\release\LLM-Gateway-Rust.exe` 6,959,616 B。
- 隔离实例（`shell\target\rel-113`，配置副本改端口 3097，`WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS=--remote-debugging-port=9363`）：
  - `/health` → `{"ok":true,"engine":"rust","version":"1.1.3-rust","port":3097,...}`；
  - 界面品牌位 `v1.1.3-rust`，`bodyHas113:true`；
  - 供应商页 → opencode → 一键获取全部模型 → **36 行**、`已选 36 / 36`，
    `deepseek-v4.1-flash` 回填 1,048,576 / 384,000 / 图片 ✔，`grok-4.7`、`muse-spark-1.2-contributor`
    等未知参数留空（不臆造数字）；截图 `shell\target\rel-113\shot-113-picker.png`；
  - 验证后 `data\gateway.config.json` 未被改写（未点「应用到模型表」）。
- 产物签名：`out\LLM-Gateway\LLM-Gateway-Rust.exe` 与 Setup 均 `Valid`
  （主程序仍是 Tauri 没签、手工 `sign-one.ps1` 补签）。

### 交付目录

`deliver\1.1.3-rust\`：`LLM-Gateway-Rust.exe` 6,967,592 B（Valid）、
`LLMGateway-Setup-1.1.3-rust-x64.exe` 2,394,520 B（Valid）、`README.md`（含 1.1.3 变更说明）。

## 本次（2026-12-08 10:20）：「一键获取全部模型」对所有供应商都失败

### 现象
用户报：供应商编辑器里点「⚡ 一键获取全部模型」，**每一家**都报错，toast 看不清。

### 根因（两个命令的返回体装反了）
Electron 原版两个 handler 的返回形状**刻意不同**，我们移植时对调了：

- `gw:fetch-catalog`（`desktop\src\main.js:954-982`）→ `models` 是**纯字符串 id 数组**，
  给「仅拉取 ID 列表」按钮用（`#edFetchCatalog` 直接 `modelRow({up:id})`）。
- `gw:fetch-models`（`main.js:991-1035`）→ `models` 是 `modelMeta.enrichAll(...)` 的**富化对象数组**
  （`{id,as,contextWindow,maxTokens,vision,_src,_matchedBy}` + `unknown` + `upstreamRich` +
  `internalFields`），给「一键获取全部模型」打开的 `openModelPicker()` 用。

而 `shell\renderer\js\providers.js:653` 的 `openModelPicker` 只收 `typeof m === 'object'`。
我们当时把富化对象给了 fetch-catalog、把字符串数组给了 fetch-models →
「一键获取」拿到字符串 → 过滤后 0 行 → `toast('上游目录里没有可用的模型条目')` → 表现为「全部失败」。

还有第二个真实缺陷叠加：`probe::Endpoint::resolve` 只按 id 去已保存配置里找供应商，
而渲染层传的是编辑器表单拼出的**临时对象**（id 可能是 `__probe__` 或刚改未保存的新 id），
配置里当然没有 → 直接 Err。原版根本不查配置，直接拿传入的 baseURL/apiKey 建请求。

### 修法
- `shell\src\probe.rs`：
  - `provider_ref` 找不到时**回退到传入的对象本身**（只要它带非空 `baseURL`）；
  - `Endpoint::resolve` 增加 http(s) 绝对地址校验（否则 `upstream_base("api.x.com")` 会拼成
    `api.x.com/models`，reqwest 报 `builder error`，用户只看到「HTTP 0」）；
  - 新增 `pub fn catalog_ids(&[Value]) -> Vec<String>`（去重 + 字典序），把 id 提取抽出来便于测。
- `shell\src\ipc.rs`：
  - `gw_fetch_catalog` → 返回 `{ok, models:[String], count, via, ms}`；
  - `gw_fetch_models` → 返回富化对象（`probe::catalog_entries` + `unknown` + `upstreamRich` +
    `internalFields`），`keepVendor` 从 `options.keepVendor` 取（**不是** `cfg.keepVendorPrefix`），
    并对 4MB 截断给明确报错。
- 新增两个回归测试：`catalog_ids_are_plain_strings_but_entries_are_objects`、
  `resolve_accepts_editor_temp_provider_not_in_config` / `resolve_prefers_saved_config_over_temp_copy` /
  `resolve_rejects_non_absolute_base_url`。

### 验证
- `cargo test`：引擎 **97 passed**、外壳 **85 passed**（+4）。
- 16 家有 `baseURL` 的供应商逐家真上游拉取：**14 家 ok**
  （opencode 36 / amd 16 / llm.pm 13 / sensenova 6 / h-e.top 12 / lizhiapi 9 / agentrouter 2 /
  x666 52 / windhub 11 / agnes 12 / aihubmix 628 / ling 13 / gemini 67 / nvidia 32，
  全部 `objRows == count`）。2 家失败属上游本身问题，不是回归：
  `workbuddy` = `HTTP 404`（`https://copilot.tencent.com/v2` 没有 `/models`）、
  `freebuff` = 「上游返回的不是 JSON」（`https://www.codebuff.com` 返回 HTML）。
- 界面端到端（debug 外壳 + CDP）：点「一键获取全部模型」→ 弹窗「从上游目录拿到 **36** 个模型」、
  `modalRows:36`；点「应用到模型表」→ toast「已写入 36 个模型（替换了原列表），别忘了点『应用』」，
  模型表 36 行，`contextWindow/maxTokens/vision` 正确回填（`withCtx:9`、`withVision:6`，
  其余 27 个上游没给参数的一律留空，**不编数字**）。
- 「仅拉取 ID」按钮同样正常：toast「从上游目录拉取到 36 个模型，新增 31 条」，`up` 是真实 id。
- 截图：`shell\target\e2e-models\shot-picker.png`（1770x1170，36 行表格、全选、参数列已填）。

### 交付
| 文件 | 大小 | 签名 |
| --- | --- | --- |
| `LLM-Gateway-Rust.exe` | 6,959,616 B | Valid |
| `LLMGateway-Setup-1.1.2-rust-x64.exe` | 2,394,128 B | Valid |

`npx @tauri-apps/cli@2 build` 的日志里虽然打了 `Signing …llm-gateway-shell.exe`，但产物实测是
`NotSigned`（Tauri 只对 bundle 输出与 NSIS 插件签名）。**交付目录里的主程序必须用
`shell\scripts\sign-one.ps1` 手工补签**，签完再 `Get-AuthenticodeSignature` 确认 `Valid`。

release 单文件实测（`%TEMP%\lgw-rel-check`，端口 3461）：`/health` 200 且 `engine=rust`；
首次启动释放 `data\engine\llm-gateway-rust.exe`（2,329,600 B，sha256 `6b1ae0ee957a…`）；
界面概览正常渲染（`15 / 24`、`运行中 · 端口 3461`）。

### 新增工具
- `shell\scripts\shot.mjs`：CDP `Page.captureScreenshot` 截图（`node shot.mjs <cdpPort> <out.png>`）。
  **窗口最小化/被遮挡时 `cap-window.ps1` 会截到 15x15 或别的窗口**，这时用 shot.mjs。
- `shell\scripts\print-window.ps1`：`PrintWindow(PW_RENDERFULLCONTENT)` 抓**窗口自身**内容，
  不受其它窗口遮挡 —— release 版没有 CDP 时用它。
  ⚠ `cap-window.ps1` 与它的参数都是 `-TargetPid`（不能叫 `-Pid`，`$PID` 是只读自动变量）。

## 上一轮（2026-12-07 20:00）：日志页只剩一行 + `/health` 端口为空

### 1. 日志页只显示最新一条（用户 m12294）

现象：网关日志页永远只有一行，新日志来了把旧的挤掉，看不到历史。

根因（两层，都在外壳）：
- `shell\src\ipc.rs` 每个 chunk 都按「最后 200 行」重算 `Send { text }` —— 这叫快照，不叫增量。
- `shell\renderer\js\logs.js` 的 `onLog` **整段替换** `logBox.textContent = payload.text` ——
  就算外壳发的是全量，页面上也只渲染外壳快照的最后一段。
- 另外 `app.js` 的 `applyState()` 每次状态心跳（约 1s）都 `await loadLogs()` 重拉快照，
  于是两秒内就被覆盖一次。

修法（三层都改，缺一层都会复发）：
- `shell\src\ipc.rs`：`Send` 加 `seq` / `epoch`；`LOG_SEQ` 单调 +1，`LOG_EPOCH` 在
  `gw_action` 的 start/restart 时 +1 并清空 `LOG_BUF`、截断 `logs\gateway.log`
  （否则重启后页面清空了，文件里却还是上一轮的旧内容，「打开日志文件」与页面不一致）。
  `snapshot()` 返回 `{lines, seq, epoch}` 而不是拼字符串。
- `shell\renderer\js\logs.js`：按 `seq` 去重后**追加**到 `logBox`；`epoch` 变了才清空重来；
  超过 `MAX_LINES=4000` 从头部裁；清屏只清页面并记 `clearedSeq`。
- `shell\renderer\js\app.js`：`applyState()` 不再重拉日志，只在首次进入日志页时
  `loadLogs()` 拉一次快照。
- 文件侧：`LOG_FILE_LIMIT` 由 2 MB 降到 1 MB（原来 2 MB 且每 chunk 都全量读回，
  频繁请求时 CPU 偏高）。

实测（`target\logfix`，引擎 3481 / mock 3482）：文件 10 行 ↔ 页面 DOM 10 行完全一致；
重启后页面清空、`epoch` 从 1 变 2，上一轮 2 行 + 新一轮 2 行 = 4 行且无重复；
再发请求 → 6 行；8 页 smoke `errorCount:0`。新增 2 个单测（epoch 变化才清、seq 去重），
外壳测试 **81 passed**。

### 2. `/health` 的 `port` 字段为空（用户 m12126）

根因：`src\server.rs` 的 `/health` 把 `"port"` 写成 `s.cfg.port`，但 `Settings` 里没有
`port` 字段（端口是外壳通过 `--port` 传的）。`serde_json::json!` 取不到字段 → 省略该键，
前端读 `undefined` → 显示空。

修法：`AppState` 增加 `listen_port: AtomicU16`，`serve()` 在 `TcpListener::bind` 成功后
`store(实际端口)`；`/health` 用 `s.listen_port.load(Relaxed)`。这样端口让路到 3092 时
`/health` 也报 3092，而不是配置里的 3091。新增单测 `health_reports_actual_listen_port`，
引擎测试 **97 passed**。

实测：`GET http://127.0.0.1:3481/health` → `{"ok":true,…,"port":3481,…}`；界面顶栏
「运行中 · 端口 3481」正常显示。

### 3. 交付更新

| 文件 | 大小 | 签名 |
| --- | --- | --- |
| `LLM-Gateway-Rust.exe` | 6,955,008 B | Valid |
| `LLMGateway-Setup-1.1.2-rust-x64.exe` | 2,393,128 B | Valid |

`npx @tauri-apps/cli@2 build` 只签安装包与 NSIS 插件 DLL，交付目录里的主程序必须用
`shell\scripts\sign-one.ps1` 手工补签（**用 `pwsh` 跑，Windows PowerShell 5.1 会把无 BOM 的
中文脚本按 ANSI 解码而解析失败**）。

## 上一轮（2026-12-07 晚）：日志可分析 + 托盘状态 + out 验证目录

### 1. 日志「内容过少」的根因与整改（用户 m10927 第 1 条）

用户贴的日志页只有一行 `[call] deepseek-v4.1-flash opencode status=ok stream=1 dur=1987ms cred=key1`。
根因不是日志页过滤掉了，而是**引擎本来就没记那么多**：`[call]` 只有 9 个输出点，
成功路径只写「模型名 + 状态 + 耗时 + 凭据」，没有 token 数、没有上游 URL、没有请求规模、
没有请求级串联 ID；而用量记录（`usage::Record`）里这些字段**全都有**，只是在另一个文件里。

- `src\log.rs`：新增 `next_req_id()` → `r000001` 形式的请求号（`AtomicU64`）。
  短号而非 UUID：日志要能人眼扫、能复制到命令行 grep。
- `src\usage.rs`：`Record` 加 `req_id`（流式请求在流结束才记账，那时已离开入口作用域，
  只能随 Record 带过去）；新增 `log_summary()`，在 `record()` 里 `log_to_dir` **之前**调用 ——
  `record()` 是六处记账点的唯一汇合点，在这里打日志天然覆盖全部路径且不会重复。
  输出：`[usage] r000001 model provider /path status=ok stream=1 in=51 out=12 ttfb=5ms dur=7ms`。
- `src\usage.rs` 新增 `MeteredStream::with_start(at)`：`new()` 从「拿到响应头」起计时，
  流式请求的 `dur` 恒为 0~几毫秒（看起来像没耗时，实际几秒花在排队/建连/上游思考上）；
  改用请求入口时刻，`dur` 才是用户真正等待的时长。
- `src\server.rs` 新增 `ReqShape`（`msgs` / `tools` / `~tok` / `max_tokens` / `image`）：
  入口打一行 `[req] r000001 POST /chat/completions mock-alpha stream=0 msgs=1 tools=1 ~11tok max_tokens=60`。
  **只统计不记录正文** —— 日志会被贴到 issue/群聊里，正文含用户代码与密钥。
- 所有 `[call]`/`[route]` 行加请求号；成功行补 `url=`；`forward_openai` 补 `[route]` 候选行。
- `forward_anthropic_passthrough`（Anthropic 原生协议透传）原来**完全没有日志、没有记账**：
  流式裸传 `resp.bytes_stream()`。现在补了 `[call] … passthrough stream=… url=…`，
  流式包 `MeteredStream`，非流式 `absorb_usage` 后 `usage::record`。
- 日志页 `shell\renderer\js\logs.js`：新增 `logLineHtml()`，把一行拆成
  `<span class="ts">[时间]</span>` + `<span class="tag t-{name}">[来源]</span>` + 正文，
  分色显示（`t-req` 紫 / `t-route` 蓝 / `t-call` 青 / `t-usage` 灰）。
  以前一行同色，三个 `[..]` 把真正要看的内容挤到 60 字符之后，几乎没法扫。
- 实测（mock，`out\LLM-Gateway` 版外壳 + 真实渲染层，`eval-cdp` 取 DOM）：
  ```
  [req]   r000001 POST /chat/completions mock-alpha stream=0 msgs=1 tools=1 ~11tok max_tokens=60
  [route] r000001 mock-alpha → mockprov / mock-alpha
  [call]  r000001 mock-alpha mockprov status=ok stream=0 dur=5ms url=http://127.0.0.1:3472 from=local
  [usage] r000001 mock-alpha mockprov /chat/completions status=ok stream=0 in=51 out=12 dur=5ms
  [req]   r000002 POST /messages mock-beta stream=1 msgs=1 tools=1 ~11tok max_tokens=64
  [call]  r000002 mock-beta mockprov status=ok stream=1 dur=4ms cred=key1
  [usage] r000002 mock-beta mockprov /messages status=ok stream=1 in=64 out=19 ttfb=5ms dur=5ms
  ```
  DOM 里 `#logBox .ln` 8 行，tag class 恰为 `t-req/t-route/t-call/t-usage`。

### 2. 托盘一直显示「已停止」（用户 m11624）

根因：`shell\src\main.rs` 的 `.tooltip(ipc::tray_tip(&state))` 只在 `TrayIconBuilder`
构建时设一次，之后从不更新。启动时网关还没起，于是 tooltip 永久停在「已停止」——
哪怕网关随后真的跑起来了（顶栏已经是绿色「运行中 · 端口 3091」）。

- 新增 `ipc::sync_tray(st, app)`：状态变化时同步 tooltip 与**图标**。
- 图标：运行时用 `app.default_window_icon()` 原色；停止时用 `desaturate()`
  按 Rec.601 亮度乘 0.78 转灰（`alpha==0` 的像素原样跳过，避免抗锯齿边缘出现灰边；
  返回新 Vec，不就地改输入 —— 托盘要在原色/灰之间来回切）。
- 挂点三处：`spawn_state_watch` 的 `sig != last` 分支、托盘菜单 `gw-start`/`gw-stop`、
  以及 `main.rs` 里 `tray.build()` 之后立刻同步一次（此时 autoStart 还没跑，图标应为灰）。
- 实测 app.log：
  ```
  托盘状态：LLM Gateway Rust · 已停止（图标灰色）
  网关已按设置自动启动
  托盘状态：LLM Gateway Rust · 运行中 :3091（图标原色）
  ```
- `shell\src\ipc.rs` 加 2 个单测：透明像素不被涂灰、不就地修改输入。外壳测试 **80 passed**。

### 3. `out\LLM-Gateway\`：打包前的固定验证位（用户 m10927 第 2 条）

用户要求：「新建 `D:\IDE\llm-gateway-rust\out\LLM-Gateway` 用于存放最新版的免安装程序和数据，
保持该目录下的交付程序版本最新，每个版本在正式打包前先在该目录下进行更新验证，
验证无误再在 deliver 下发布最新版本」。

```
out\LLM-Gateway\
  LLM-Gateway-Rust.exe              免安装主程序（引擎已嵌入）
  LLMGateway-Setup-1.1.2-rust-x64.exe
  data\                             真实数据目录（配置/日志/用量/引擎副本）
  README.md                         说明与发布流程
```

- 为什么这个目录必须存在：`deliver\` 是发布位，里面的东西**验证过才能换**；
  但验证本身需要「跑一次真实请求、看日志、看托盘」，会在数据目录里留下
  `data\logs\`、`data\engine\`。放在 `out\` 里跑，`deliver\` 才能保持干净。
- `.gitignore` 加 `/out/**/*.exe`、`/out/**/*.zip`、`/out/**/data/`：
  二进制与真实配置不入库，`out\LLM-Gateway\README.md` 入库。
- 发布流程（写进 `out\LLM-Gateway\README.md` 与本文档）：
  1. `cargo build --release`（引擎）→ `cargo build --release`（`shell\`，会 chk 引擎）
  2. `cd shell; npx @tauri-apps/cli@2 build` 出 NSIS
  3. 把新 exe/安装包**覆盖**到 `out\LLM-Gateway\`
  4. 在 `out\LLM-Gateway\` 启动、真实请求、看日志页与托盘
  5. 验证无误后，才复制到 `deliver\1.1.2-rust\` 并更新 `deliver` 的 README
- 本轮已按此流程跑通：out 版启动 → `引擎已就绪 …（2.2 MB，sha256 5fa023abc83e…）`
  → `托盘状态 … 运行中 :3091（图标原色）` → `网关已就绪`；8 页 smoke `errorCount:0`。

## 本次（2026-12-07 下午）：单文件分发 + 端口让路

### 1. 引擎嵌入主程序（用户选了「B」）

用户问「前端壳和引擎怎么是分开的两个 exe 呢？」，给出三方案后选了 **B：引擎嵌入主程序，
首次运行释放（单文件分发，两进程运行）**。

- 新增 `shell\src\engine_pack.rs`：release 构建用 `include_bytes!(env!("LLM_GATEWAY_ENGINE_PACK"))`
  把 `target\release\llm-gateway-rust.exe`（2,333,480 B）嵌进外壳；`ensure_engine()` 在启动时
  释放到 `<data>\engine\llm-gateway-rust.exe`，写 `.engine.json` 记 `{sha256,size,releasedAt}`，
  已是最新就不重写；先写 `.tmp` 再 `rename`（rename 失败先删再试）。
  debug 构建没有嵌入，`has_embedded_engine()` 返回 false，行为与从前一致。
- `shell\build.rs` 在 release 时注入 `LLM_GATEWAY_ENGINE_PACK`（引擎 exe）与
  `LLM_GATEWAY_EXAMPLE_PACK`（示例配置），并校验引擎 exe 存在，否则 panic 提示
  `先 cargo build --release`。
- `shell\src\paths.rs::engine_candidates()` 把 `released_engine()` 排在资源目录**之前** ——
  否则升级后旧的 `<install>\resources\engine\` 会先被选中。
- `shell\tauri.conf.json` 的 `bundle.resources` 置 `[]`：引擎不再作为外置资源。
- 结果：外壳 exe 从 4,582,400 B 变成 **6,961,960 B**（+2.3 MB = 引擎大小），
  交付目录从三个 exe 变成**两个**（主程序 + 安装包），安装后目录只有
  `llm-gateway-shell.exe` + `uninstall.exe`。

### 2. 端口被占 → 自动让路（**行为变更**）

原行为：3091 被占（本机常年被 Electron 版占着）→ 记日志后**拒绝启动**，用户看到的是
"网关起不来"。

现行为：自动改用 3092（候选 `3092/3093/3094/3095/3191/3192/4091/5091/8091/9091/13091/23091`，
全占则在配置端口之后扫 200 个），**改写的是本次运行的实际端口，配置里的 `port` 不动**。

- `shell\src\gateway.rs`：新增 `active_port()`（运行中=真实绑定端口，否则=配置端口）、
  `port_fallback()`、`find_free_port()`；`do_start()` 在 `reclaim_port()` 失败时让路而非报错；
  `get_state()` 新增 `configuredPort` 与 `portFallback:{from,to,reason}`。
- `shell\src\ipc.rs`：`state_snapshot()` 带出 `portFallback`；`gw_action` 的 start/restart
  返回 `notice` 说明让路；`/health` 探测、`reset-cooldowns`、写目标 `Ctx.port` 全部改用
  `active_port()`（**这很关键**：把 3091 写进客户端配置等于让用户连到另一版网关）。
- `shell\renderer\js\core.js`：状态栏显示 `运行中 · 端口 3092（3091 被占用）`，
  端点行 title 说明「配置端口 3091 被占用，本次实际使用 3092；配置本身没有被改动」。
- `shell\renderer\js\app.js`：端口变化且是让路时 toast 明确措辞；启动/重启成功 toast 带 `notice`。

实测（`target\hop-test`，3091 确实被 Electron 版 PID 8944 占着）：

```
[INFO] 端口 3091 已被其他程序占用（PID 8944 / ）——不会动它，改为换端口启动
[INFO] 端口 3091 被占用，本次改用 3092 启动（配置未改动；客户端请临时指向 3092）
[INFO] 网关已就绪：http://127.0.0.1:3092/v1
```

界面（CDP 取值）：`{"status":"运行中 · 端口 3092（3091 被占用）",
"endpointTitle":"配置端口 3091 被占用，本次实际使用 3092；配置本身没有被改动。",
"port":3092,"fallback":{"from":3091,"to":3092,...}}`；`GET /health` →
`ok=true engine=rust version=1.1.2-rust providers=15`。

### 3. 白屏：查到最后也没有复现

用户报「白板了」（截图 1773x1217，96.5% 纯白，只有标题栏有内容）。排查结论：

- 用 `EnumWindows` 抓当时活着的实例：窗口 `Class="Tauri Window" Title="LLM Gateway Rust"`
  **可见但 W=158 H=26 @ (-21333,-21333)、IsIconic=True** —— 窗口是最小化的；
  `WRY_WEBVIEW` / `Chrome_WidgetWin_1` / `Chrome_RenderWidgetHostHWND` 三个子窗口尺寸都是
  1180x780，说明 webview 本身正常。
- `ShowWindow(SW_RESTORE)` 后 `PrintWindow` 截图：深色主题像素占 84%，**界面渲染完整**。
- 另一次不设环境变量直接启动会 panic：
  `Failed to setup app: … WebView2 error: WindowsError(Error { code: HRESULT(0x800700AA), message: "请求的资源在使用中。" })`
  —— WebView2 user data folder 被并发实例争抢；设 `WEBVIEW2_USER_DATA_FOLDER` 后正常。
  正常双击启动（单实例）不触发。
- 复现不了，按用户指示（「白屏可能是偶发事件…可以先跳过，先完成其他开发工作」）**暂停**，
  已留工具：`shell\scripts\cap-window.ps1`（按 PID 精确截主窗口）、`read-topbar.js`（CDP 读界面状态）。

### 4. 交付目录更新

`deliver\1.1.2-rust\` 现在是：

| 文件 | 大小 | 签名 |
| --- | --- | --- |
| `LLM-Gateway-Rust.exe` | 6,961,960 B | Valid |
| `LLMGateway-Setup-1.1.2-rust-x64.exe` | 2,389,032 B | Valid |
| `README.md` | — | — |

外置的 `llm-gateway-rust-engine.exe` 已删除（引擎在主程序里）。
`deliver\**\data\` 已加进 `.gitignore`（那是运行时日志/配置，不该入库）。

实测（`target\final-verify`，单文件复制过去直接跑）：引擎释放 →
`运行中 · 端口 3092（3091 被占用）` → 8 页 smoke `errorCount:0` →
截图 `dashboard.png` 像素统计深色占 94.4%（界面正常）。

安装/卸载实测（**必须在工程树之外**）：

- 安装到 `D:\IDE\llm-gateway-rust\target\install-check` → 静默安装 exit=0，目录里只有
  `llm-gateway-shell.exe`（6,961,960 B）+ `uninstall.exe`（98,376 B）；启动后
  `engine\` 自动释放出引擎、`.engine.json`、示例配置；`/health` →
  `ok=true engine=rust version=1.1.2-rust providers=15`。
- 卸装器在 `target\` 下运行会弹 `NSIS Error: Error writing temporary file. Make sure your
  temp folder is valid.`（`%TEMP%` 正常、磁盘有 289 GB 空闲）—— 但**同一份安装包装到
  `D:\lgw-uninst-test` 后卸载完全正常**（目录与注册表项都清干净）。这是本机
  `D:\IDE\llm-gateway-rust` 这棵树的老问题（见「环境坑」），不是产物缺陷。
  验证安装/卸载一律用 `D:\` 下的独立目录。

## 本次（2026-12-07）：外壳从 Electron 换成 Tauri 2

### -1. 新增：同一供应商多接入点自动切换（`baseURLs`）

原版没有这个功能 —— 原版说的「出口轮换」是**代理节点池**（`proxy.outlets`，换的是出口 IP），
用户明确不要那套。这次做的是**同一家的多个 API 地址**的故障转移，配置写法：

```json
{ "id": "multi", "baseURL": "https://a.example.com/v1",
  "baseURLs": ["https://b.example.com/v1", "https://c.example.com/v1"] }
```

`baseURL` 仍是主地址（保持字符串，不接受数组 —— 两种写法并存会让"哪个是主"含糊）。

行为：
- 首选可用就用首选（单地址时零额外开销，不碰任何状态机）。
- 首选连续失败 2 次或遇到 429 → 冷却 120s / 60s，自动换下一个可用地址。
- **同一请求内最多试 3 个地址**（再多等于把一次请求拖成全网扫描）；4xx（401/403/404/400）
  不换 —— 上游明确拒绝，换镜像照样被拒。
- 429 时**不再直接冷静 Key**：先换地址重试，因为首选限流不代表 Key 坏了，
  先冷静 Key 会让后面那条好地址因"没有可用账户"被跳过。
- 供应商级熔断只在**最后一个**接入点也失败时才记一次 —— 否则一次请求挨个失败
  3 个地址会记 3 条，熔断阈值凭空快 3 倍触发。
- 全部地址都在冷却 → 仍尝试失败最少的那个（不当场判死）。
- `/health.baseURLs` 只列配了 ≥2 地址的家：`{provider, count, usable, active, details[]}`，
  `active` 报的是"下次请求真的会用"的那个；`/reset-cooldowns` 的 `cleared.egress`
  现在是真实清掉的地址冷却条数，界面提示也从「出口冷却」改成「接入点冷却」。

验证（本地 mock，端口 3430–3435）：首选死/备用活 → 200 且日志有换址记录；
429 → 200；全坏 → 502 且模型熔断只记 1 次；`/reset-cooldowns` 后回到首选。

### 0. 三项防护从「已关闭」变成真的在工作

`/health` 的 `guards` 之前是硬编码占位（三个 0 + 三个 false），界面「防护计数」如实显示
「已关闭」「—」。现在全部实现：

- 新增 `src\guards.rs`（约 1000 行）：环守卫（256 片段 / 24 种不同内容即判定重复）、
  工具死循环（最后 8 轮同一批调用且结果一致 → 本地作答）、`rough_tokens` 估算。
- `src\config.rs`：`loopGuard` / `toolLoop` / `roomy` / `roomyLearn` 四个配置项，缺省全开；
  配置优先，其次 `DSH_GATEWAY_LOOP_GUARD` 等环境变量。
- `src\state.rs`：三项计数用 `AtomicU64`，只在本进程累计（重启归零是有意的）。
- `src\server.rs`：非流式也跑环守卫（之前只有流式拦，同一个模型"有时灵有时不灵"）；
  `/v1/responses` 不再被当成 chat 转发（否则 `body.input` 被当 `messages` 解析，
  工具死循环在该协议下永远判不出）。

验证（本地 mock，不打真实供应商）：环守卫流式在 259 帧处切断并补 `loop_guard` 错误帧、
非流式回 502；工具死循环三协议各命中一次、反例（结果每轮不同）不误判；
上下文窗口过滤把 4K 窗口的候选排到 200K 窗口之后。界面三张卡片分别显示
「已生效 2 次 / 3 次 / 1 次」。

### 1. 24 个 IPC 动作全部移植

`shell\src\` 新增/重写：`main.rs`（组装）、`ipc.rs`（22 个 `#[tauri::command]` + 2 个事件订阅）、
`gateway.rs`（引擎生命周期）、`validate.rs`（配置校验）、`usage.rs`（使用记录聚合）、
`probe.rs`（连通性测试/目录/测速）、`model_meta.rs`（模型元数据）、`writers/`（一键写入）、
`settings.rs`、`logger.rs`、`datadir.rs`、`paths.rs`。

渲染层只改三处：新增 `renderer\js\tauri-bridge.js`（`window.lgw` 垫片）、`index.html` 里 CSP 放开
`connect-src 'self' ipc: http://ipc.localhost`、脚本列表最前面插入垫片。

### 2. 修复：断线的真正原因 —— 外壳杀掉了 Electron 版的引擎

`shell\src\gateway.rs` 的旧 `reclaim_port` 判据是「端口占用者的映像名是 `llm-gateway-rust` /
`model-gateway` / `node.exe` 就 taskkill」。两版配置的 `port` 都是 3091，于是 Tauri 版启动时
把 Electron 版正在服务的 node 引擎当"上一代残留"杀掉 —— 用户侧表现为无征兆断线
（`connect-refused 127.0.0.1:3091`）。

改为：只有占用者 PID 等于自己写入的 `<data>/engine.pid`、**且**命令行含本实例的 `--config` 路径，
才允许回收；否则记日志（会指出"这是 Electron 版"）并拒绝启动。

验证：两版同时运行时 Electron 的 5 个进程全部存活，Tauri 版在另一个端口独立工作。

### 3. 代理：端口通但链路坏时不再全量判死

`probe.rs` 的连通性测试与 `server.rs` 的请求路径都遵守「代理没开 → 直连照常发请求」，
不把"没配代理"当失败。用 `blackhole-proxy.cjs`（只 accept 不转发）验证：配置里指向它的
供应商仍返回 200。

### 4. 版本号

引擎 `Cargo.toml` 与外壳 `tauri.conf.json` 都改为 `1.1.2-rust`；`/health` 实测返回
`{"engine":"rust","version":"1.1.2-rust",...}`。

### 5. dsh 一端也进了一键写入（最后补齐的那一端）

原状：`writers\targets.rs` 的 `dsh` 分支只会返回「需要引擎的 `--write-dsh`，Rust 引擎未实现」。
Electron 版是靠 spawn 引擎子命令 `--write-dsh` 干这件事的，Rust 引擎没这条子命令。

改为**在写作者层直接用 Rust 实现**（`upsert_gateway_in_settings` / `upsert_gateway_in_patch` /
`upsert_key_in_yaml`），逐条对齐 `desktop\src\gateway\model-gateway.mjs:17286 upsertGatewayInSettings`
与 `:17438 upsertGatewayInPatch`：

- 写三份文件：`~\.dsh\settings.yaml`（`llm-pi-ai.providers.gateway` 段，逐层按缩进定位）、
  `~\.dsh\profiles\<profile>\cordis.patch.yml`（YAML **数组**项，`- id: llm-pi-ai` → `config:` →
  `providers:`(4) → `gateway:`(6)）、`~\.dsh\.credentials.yaml`（**只**改 `refs.DSH_GATEWAY_API_KEY`）。
- 协议：`clientProfile === 'claude'` → `anthropic-messages` + baseURL **不带 `/v1`**（SDK 自拼
  `/v1/messages`）；否则 `openai-completions` + 带 `/v1`。
- patch 里没有 `llm-pi-ai` 项时必须追加**完整数组项**——只写 providers 块会让整份文件从
  数组变 mapping，dsh 直接加载不了。
- 幂等：内容不变就不写盘；重复写不会写出第二个 `gateway:`。
- patch 写失败视为整体失败（settings/credentials 已写，但 dsh 0.1.7+ 看不到网关）。

同时修好预览：原来只把「那一个块」当 after 给界面，看不到它落在哪一层、也看不出别的供应商
还在不在。现在 `dsh_preview` 用**同一份 upsert 实现**算出写完后的**整份文件**，并对 `before`/
`after` 都过 `util::redact_text`（`logger::mask_secrets_full`）——预览里只有打码后的 Key。

新增 `Ctx.home_explicit`：显式给了 home（测试钩子 `LLM_GATEWAY_WRITE_HOME`）时，dsh 目标必须
**忽略** `DSH_HOME` / `DSH_SETTINGS` / `DSH_CREDENTIALS` / `DSH_PROFILE_DIR`。Electron 版没有这条
规矩，单测曾把夹具模型写进用户真实的 dsh profile。

验证（`LLM_GATEWAY_WRITE_HOME=D:\IDE\lgw-home-dsh`，预置 `theme: dark` / `kingrouter` / `other` /
`DEEPSEEK_KEY`）：预览 before=87 字符、after=8413 字符且 `kingrouter` 原样保留；写入 3 文件 3 备份，
settings.yaml 里 `gateway:` 正确落在 `llm-pi-ai.providers` 下、credentials 里 `DEEPSEEK_KEY` 未动、
patch 里 `other-plugin` 与 `- id: llm-pi-ai` 并存；恢复后三份文件逐字节回到原文。

> 注意：`cargo test` 只编译测试目标，**不会重新链接 `target\debug\llm-gateway-shell.exe`**。
> 改动 `shell\src` 后要验证行为必须先 `cargo build`，否则跑的是旧二进制（本轮踩了一次：
> 预览还是旧形态，排查了半天才发现 exe 时间戳没动）。

## 验证记录（2026-12-07）

- `cargo test`（引擎）→ **96 passed**；`cargo test`（shell）→ **72 passed**。
- 安装包静默安装到 `D:\IDE\lgw-install-test2` → 三个 exe 签名状态全部 `Valid`。
- 装好的程序用**真实 28 家供应商配置**启动（端口改 3092 避开 Electron 版）：
  `/health` → `engine=rust version=1.1.2-rust providers=15 accounts=22`。
- `smoke.mjs` → 8 页 `active:true` / `brandVer:"v1.1.2-rust"` / `bridge:"tauri"` / `errorCount:0`。
- `gwTestProviders`（mock）→ mock 家 `ok:true`、`可达，目录 4 个模型（HTTP 200）`；
  限流家 `ok:null` + `被限流（TPM/RPM）`（**不是**判死）。
- `gwFetchCatalog` → `_src` 逐字段标「上游」/「已知表」；无参数模型给 `note` 而不是编数字。
- 一键写入（`LLM_GATEWAY_WRITE_HOME` 沙箱）→ codex 保留原注释与 `[other]` 表、顶层键写在表头前；
  claude 7 个键字母序 + `keepMe` 保留；恢复能找回 `.bak-llmgateway`。
- 多接入点（`baseURLs`）：交付目录里的**免安装版**实测（端口 3441，`engine\llm-gateway-rust.exe`）——
  首选 3431 连不上 → 引擎日志 `multi：接入点 http://127.0.0.1:3431 连不上，换下一个地址重试`，
  请求 `HTTP 200` 且正文来自备用 3430；`/health.baseURLs[0]` 报 `count=2 usable=2 active=3431
  details=[3431 failures=1, 3430 failures=0]`。429 路径、全坏路径、`/reset-cooldowns` 清地址冷却
  均用 `target\release` 二进制验证过。
- 界面：供应商卡片显示 `＋1 个备用地址`，概览「代理」行尾显示 `1 家有备用地址`；
  配置校验三个分支（重复首选 / 非数组 / 非 http(s)）在 WebView2 里逐条点过。


## 本轮（2026-12-06 第四轮）：Anthropic 流式丢正文 + 出口状态谎报

### 1. `/v1/messages` 流式内容丢失（WorkBuddy 等带空 `finish_reason` 的上游）

现象：`POST /v1/messages` 要流式时，客户端只收到
`message_start → message_delta → message_stop`，**正文一个字都没有**，而且
`message_stop` 出现在 `content_block` 之前。非流式正常，`/v1/chat/completions`
流式也正常（那条路径是纯透传，不经过翻译器）。

根因：`src\sse.rs` 的 `push()` 用
`choice.get("finish_reason").and_then(Value::as_str)` 判结束。WorkBuddy 的**每一帧**
都带 `"finish_reason": ""`（空串表示"还没结束"），`Some("")` 命中了结束分支 →
**第一帧就发 `finish()`**，`finished = true`，后面的正文帧继续输出
`content_block_start/delta`，于是顺序错乱、看起来像"没有内容"。

修法：只有非空 `finish_reason` 才收尾。Node 版语义等价（`if (choice.finish_reason)`
是 truthy 判断，空串为假）。回归测试 `empty_finish_reason_keeps_stream_open`
逐帧断言：空串不收尾、正文能出 `text_delta`、真 `stop` 才补
`content_block_stop` + `message_stop`。

实测修复后序列：`message_start → content_block_start → content_block_delta("Hi! 👋 …")
→ content_block_stop → message_delta(usage 158/13, cache_read 128) → message_stop`。

排查手法（下次同类问题直接用）：临时环境变量 `DSH_GATEWAY_DEBUG_SSE=1` 会把翻译器
读到的每一行 SSE 打到引擎日志（`[sse] "data: {...}"`），一眼就能看出上游帧长什么样、
我们有没有解析到。默认不设，零开销。

### 2. `/health.egress` 在直连模式下谎报"已走代理"

启动时若代理探测失败，引擎会降级直连（`proxy_on = false`），但 `egress` 仍回配置里的
`proxy.url` → 面板显示「已走代理」，实际请求直连。改为只报**实际生效**的出口：
直连时 `{"count":0,"active":null,"cooling":[]}`。实测确认。

### 3. `/v1/messages` 非流式的用量把缓存重复计了一次

`input_tokens` 记成 158、`cache_read` 又记 128，总输入变成 286；上游 `prompt_tokens`
本来就是 158（含 128 缓存）。根因：记账从**翻译后**的 Anthropic usage 吸收，翻译后的
`input_tokens` 已含缓存，而 Anthropic 分支不再减 `cache_read`。

修法：优先用**上游原始** `usage`（`json_in.usage`）吸收，拿不到才回落翻译后的值。
实测 `in=30 cache=128`，与流式路径口径一致（30 + 128 = 158）。

## 本轮（2026-12-06 第三轮）：WorkBuddy 打通 + 用量记录字段修正

### 1. WorkBuddy 桌面凭据（新增 `src\workbuddy.rs`）

workbuddy 之前恒 503「凭据不可用」：它的凭据是桌面端**静态加密**的
`workbuddy-desktop.info`，Rust 从不解封。现已完整移植 Node 的实现：

- **取密钥**：WorkBuddy 自带 Electron 有个私有 binding
  `electron_browser_workbuddy_storage`.loggerGet()，把它塞进一个 helper 脚本，用
  `WorkBuddy-app.exe` + `ELECTRON_RUN_AS_NODE=1` 跑一次就能拿到 `atRestSecretKey`。
  候选顺序：`WORKBUDDY_ELECTRON_BIN` → `%ProgramFiles%`/`%ProgramFiles(x86)%`/`%LOCALAPPDATA%`
  下的 `WorkBuddy\versions\<最大版本>\WorkBuddy-app.exe`（**必须是 app.exe，根目录那个
  `WorkBuddy.exe` 只是启动器，跑了只打印 activation-log**）→ `share-target` → 启动器。
- **解封**：`key = SHA-256(secret)`，`keyId = hex(SHA-256(key))[..16]`，AES-256-GCM，
  AAD 与 Node 的 `buildAuthenticatedContextAad` 逐字节一致（`"WB-AAD\0"` + suite + keyId 的
  length-prefixed 串）。新增依赖 `aes-gcm`（纯 Rust，不需要 cl.exe）。
- **刷新**：`POST {base}/plugin/auth/token/refresh` + `X-Refresh-Token`，5 分钟余量触发；
  刷新结果写到**自己的副本** `<配置目录>\workbuddy-auth\<provider>-<acct>.json`，
  不污染 WorkBuddy 自己的文件（否则旧刷新会覆盖新凭据）。
- **请求头**：国内/国际两套，含 `authorization`、`x-product/x-domain/x-user-id/x-enterprise-id`、
  桌面身份 UA、`x-ide-type/name/version`、`x-product-code/x-env-id/x-product-version/x-model-id`、
  会话四头（32 位小写 hex）。头用 `merge_headers()` **大小写不敏感替换**——直接 `extend`
  会造出 `authorization` + `Authorization` 两条，`Bearer A, Bearer B` 是能直接触发 401 的坏值。

### 2. `force-stream` 这个 quirk 之前根本没实现

WorkBuddy 对非流式请求回 `400 code 11101 "Non-stream chat request is currently not supported"`。
Node 的 `force-stream` 语义是：**这家无论客户端要不要流式，都按流式发车，回来再聚合**。
`grep force-stream src\*.rs` 之前零命中，现已补齐（两条上游路径都覆盖）。

### 3. 用量记录：「方式」全是非流式、「状态」全是 aborted

- `Record.stream` 从未被置 true → 「方式」列永远显示非流式。两处流式分支已显式赋值。
- `MeteredStream` 的 `Drop` 在 `!done` 时把 `ok` 改成 `aborted`；而 Anthropic 翻译器读到
  `[DONE]` 就自己 `return None`，内层流永远 poll 不到 `None` → 每条都记 aborted。
  新增 `finish_ok()`，翻译器在 `[DONE]` 分支先调它。
- 顺带把 Anthropic 路径的 `endpoint` 记成 `/messages`（更像客户端视角），并补上非流式的 `durMs`。

### 4. 实测（workbuddy 真实上游）
`/v1/chat/completions` 与 `/v1/messages`，流式与非流式四种形状全部 **200**；
usage 记为 `status=ok`、`stream` 分别为 0/1、`endpoint` 为 `/messages`。

### 5. 测试
`cargo test` → **75 passed / 0 failed**（新增 `aad_layout_is_byte_exact`、
`open_field_roundtrip_and_rejects_wrong_key`、`parse_document_reads_nested_auth`、
`plaintext_document_passes_through`、`finish_ok_is_not_aborted_on_early_translator_exit`）。

### 6. 接真实配置才暴露的坑：WorkBuddy 不能沾 profile 头

用**简化配置**（`clientProfile` 为空）测 workbuddy 是 200；换上用户**真实配置**
（`clientProfile: "claude"`、`clientUA: "claude-cli/2.0.0"`）立刻变成
`401 {"message":"not_found"}` —— 因为它看到的 `user-agent` 是 claude-cli、
还带着 `anthropic-beta` / `x-stainless-*`，网关判定为第三方客户端。

修法：`is_workbuddy(provider)` 时**不生成** profile 头，只用 `workbuddy::request_headers`
那一套（三处发送点都改了）。改完真实配置下 `deepseek-v4.1-flash` → **200，1.7s**。

**教训**：测上游适配必须用用户真实配置（尤其 `clientProfile`/`clientUA`），
简化配置会把一类"头部被判成第三方客户端"的问题藏起来。

### 7. 剩下几家 502 的根因：我们声明了 zstd 却解不了

`src\headers.rs` 默认发 `accept-encoding: gzip, deflate, br, zstd`，但 `Cargo.toml`
里 reqwest **没开 `zstd` feature**（`zstd-sys` 要 C 编译器，本机 MSVC 是坏的）。
Cloudflare 那几家（lizhiapi、x666）真就回 zstd，我们拿到 `28 B5 2F FD` 开头的二进制，
再当 JSON 解析 → `502 上游返回非 JSON：(�/�…`。

修法：贴头前把 `accept-encoding` 里的 `zstd` **过滤掉**（配置项
`upstreamAcceptEncoding` / 环境变量 `DSH_GATEWAY_ENCODING` 也一并过滤）。

实测：`lizhiapi` 8780ms **200**、`x666` 2406ms **200**、`agentrouter` 5013ms **200**
（修复前全是 502）。`h-e.top` 仍慢（直连 curl 也要 24s，是上游本身慢，不是我们的问题）；
`agnes` / `gemini` 在用户配置里 `models[].id` 是空的，属于"没配模型"，不是链路问题。





用户实测「很多供应商都连接失败」。逐个定位后，**八成失败是同一个 bug**。

## 本轮（2026-12-06 第二轮）：多家上游 400/401 的根因（content-type 重复）

### 1. 根因：`content-type` 发了**两条**（最严重）

`.json()` 自己会设一次 `content-type: application/json`，而 `upstream_request_headers()`
返回的头里也有一次，转发时又手动贴上去 → 线上报文出现：

```
content-type: application/json
content-type: application/json
```

被抓包实测（本地 TLS 终结代理）确认。后果因上游实现而异：

| 上游 | 表现 |
| --- | --- |
| amd（APISIX） | `400 ZodError: model/messages Required`（body 被丢掉，5–6s 才回） |
| aihubmix（Go） | `400 mime: unexpected content after media subtype`（把两条值拼起来解析 MIME） |

排查过程里排除过的假设（都**不是**原因，不要重走）：TLS 后端（native-tls/Schannel 与
rustls 都复现）、TLS 1.2 上限、HTTP/2（`http1_only` 一直开着）、头的大小写、UA、`x-api-key`、
`accept-encoding`、代理路径。curl 用**完全相同**的头和 body 打同一个 URL 一直是 200 ——
差异只在「发了几个 content-type」。

**修法**（`src\server.rs`）：新增 `apply_upstream_headers(b, hdrs)`，贴头时**跳过
`content-type`**，交给 `.json()` 自己设；三处发送点（`forward_anthropic_via_openai`、
`forward_anthropic_passthrough`、`forward_openai`）全部改用它。回归测试
`upstream_headers_never_duplicate_content_type` 断言 `headers.get_all(CONTENT_TYPE).len() == 1`。

### 2. opencode：`400 MissingSessionID`

opencode 的网关要 `x-opencode-session` / `x-opencode-request` 才肯路由，我们只发了
`x-opencode-client`。新增 `headers::opencode_lane_headers(body)`：对前两条消息做 SHA-256
派生 session（同一段对话稳定），request 每次随机，另补 `x-opencode-project`；
三处发送点在该供应商 profile 为 `opencode` 时合并进去。

### 3. workbuddy：不再拿空 Key 撞上游

`acct1` 只有加密的 `authFile`（WorkBuddy 桌面端凭据），Rust 引擎无法解密 →
凭据 value 为空 → 之前会发一次空 Key，换回 401 并把账户打进认证冷却。
`usable_creds()` 现在过滤掉空 value：面板仍显示该账户，但请求路径直接跳过该家。

### 4. 实测（真实上游，小额度）
- `amd` `mimo-v2.6-flash` → **200**（修复前 400）
- `aihubmix.com` `mimo-v2.6-flash` → **200**（修复前 400）
- `llm.pm` `glm-5.3-flash` → **200**
- `opencode` `deepseek-v4.1-flash` → **200**（修复前 400 MissingSessionID）
- `workbuddy` → 跳过（不再 401）
- `cargo test` → **70 passed / 0 failed**

### 5. 抓包方法（以后再遇到"同样的字节上游就是不认"）
1. `runtest\sniffer.cjs <port> <log>` —— 把某家的 `baseURL` 指到它，看我们**发出**什么。
2. `runtest\mitm.cjs <port> <pfx> <pass> <log>` —— TLS 终结型代理，用本地自签证书冒充目标
   域名，需要引擎侧临时开 `DSH_TLS_INSECURE`（已随本轮实验移除，需要时再加
   `.danger_accept_invalid_certs(true)`）。
3. 关键教训：`req.headers` 这类**字典视图会吞掉重复头**（同名的后一个覆盖前一个），
   所以"日志里的头"没问题不代表线上没问题 —— 要看 `rawHeaders`。


## 2026-12-06 第一轮：账户池全空（已修）

### 1. 修复「概览」页账户池全空
**根因**（两处叠加）：
- `AppState::new` 调 `AccountPool::snapshot()` 时**没传配置**，而快照只遍历「冷却中」的账户 → 健康账户一条都不出现。
- `credentials_of()` 的优先级是 `accounts[] → 顶层 apiKey → apiKeys[]`，与 Node `providerAccounts()` 不一致（Node：有 `accounts[]` 就**只用** accounts；否则 `apiKeys[]` → `key1..N`；否则 `apiKey` → `key1`；workbuddy/freebuff 无凭据时造单个 `auto`）。混用造成 `amd#key1` 这类**重复行**。

**修法**（`src\accounts.rs`、`src\server.rs`）：
- `snapshot(Some(cfg))`：遍历启用的供应商逐条列账户（`key = provider#acct`，`state` = ok/auth/rate/credit，带 `remainMs`/`reason`/`singleKey`），过期冷却自动清理，配置已删但仍在冷却的账户也补列。
- `credentials_of()` 重写成与 Node `providerAccounts()` 等价（含 workbuddy/freebuff 的 `auto` 账户与「只写 `{id}`」豁免、`apiKeys` 去重）。
- `usable_creds()`：请求路径只拿不在冷却的凭据；两条转发路径都做**账户级轮换** —— 401/403→auth、429→rate、402→credit 只冷却该账户并换下一把 Key，**不记供应商熔断**（否则一把坏 Key 会把整家关进去）。
- 429 冷却 120s（`RATE_COOLDOWN_MS`），认证/额度才长冷却。

**验证**：同一份 28 家配置（15 启用），Rust 与 Node 的 `/health.accounts` **逐行一致**：
`22 条`，`singleKey` 同为 opencode / h-e.top / lizhiapi / x666 / windhub / agnes / aihubmix.com / gemini 这 8 家；`freebuff#auto`、`workbuddy#acct1` 都在。

### 2. 重新打包并交付
- `cargo test` → 65 passed；`cargo build --release`；`node desktop\scripts\stage-engine.mjs --profile release`。
- ⚠ **打包必须在工作区内跑 electron-builder**：`desktop\node_modules\app-builder-bin\win\x64\app-builder.exe` 在 workspace 之外被执行时，`EnsureEmptyDir` 一律 `mkdir ...: Access is denied`（TEMP、`D:\`、`D:\IDE` 都试过）。可用写法是在 `%TEMP%\lgapp`（源文件 + `node_modules` junction）里执行
  `node D:\IDE\dsh\llm-gateway\node_modules\electron-builder\cli.js --win nsis portable` —— 用**工作区内**的 electron-builder，产物落到 `%TEMP%\lgapp\dist` 就正常。
- 自签 + `sign-local.ps1` → Setup / Portable 均 `Valid`。
- 交付目录 `D:\LLM-Gateway-Rust-1.1.1\`：Setup、Portable、zip（163,554,746 B）、`使用说明.txt`。

### 3. 实测
- 便携版（`%TEMP%`，`LLM_GATEWAY_DATA_DIR` 指向干净目录）：`engine=rust version=1.1.1-rust providers=15 accounts=22`，窗口标题 `LLM Gateway Rust`。
- 解压版（`win-unpacked\LLM Gateway Rust.exe`）：同上。
- 网关日志：`启动 llm-gateway-rust v1.1.1-rust｜配置 …｜端口 3091｜供应商 15 个`。

## 本轮（2026-12-05）关键改动

### 1. 工程迁到 `D:\IDE\llm-gateway-rust`
- `desktop\node_modules` 是**真实副本**（6,443 文件 / 639.6 MB），不是 junction —— 已实测与 `D:\IDE\dsh\llm-gateway` 完全无关，删掉原仓库不影响本工程构建。
- `D:\IDE\dsh2`、各类 `probe-*`、`zz*` 临时目录已清理。

### 2. 版本号与 logo 区分
- `Cargo.toml` `version = "1.1.1-rust"`；`/health` 与启动日志里的 `version` 自动带出。
- `desktop\package.json`：`productName` / `version` / `appId`（`com.llmgateway.rust.desktop`）都改了，避免与 Node 版互相覆盖。
- 品牌色改为 Rust 官方橙 `#ce422b`（`desktop\src\icon.js` 的 `COLORS.brand`、`renderer\styles.css` 的 `--accent`、`renderer\index.html` 的品牌渐变的顶端）。
- 品牌名 "LLM Gateway Rust"，界面加 `Rust` 角标；`assets\llm-gateway.ico/.png` 已用 `desktop\scripts\make-icon.mjs` 重新生成。

### 3. 供应商配置继承（用户要求「把原版配置全部复制过来」）
- 全量源：`D:\IDE\dsh\llm-gateway\out\LLM-Gateway\data\gateway.config.json`（**28 个供应商 / 15 个启用**）。
- 已复制到：
  - `desktop\data\gateway.config.json`（源码直跑）
  - `%APPDATA%\llm-gateway\gateway.config.json`（旧文件已备份为 `.bak-20261205`）
- **并改了导入优先级**（`desktop\src\datadir.js importSources()`）：同一目录树里的 `llm-gateway\out\LLM-Gateway\data\gateway.config.json`、`llm-gateway\data\gateway.config.json` 现在**先于** `dsh-app` / `DSH App` 的候选，末尾再补一个 `%APPDATA%\llm-gateway`。
  理由：本产品自己的既有配置，比别的产品的配置更该被继承（原来会先抓 `DSH App` 那份只有 2 个供应商的旧配置）。

### 4. 便携版数据目录
- `desktop\src\datadir.js resolveDataDir()` 优先用 `process.env.PORTABLE_EXECUTABLE_DIR` 作为 base。
- 原因：electron-builder 的 portable 包会先把自己解压到 `%TEMP%` 再运行，`exeDir()` 指向临时目录 —— 不改的话数据（含配置和日志）每次退出都被删掉，用户看到「配置每次归零」。

### 5. 关闭窗口 → 隐藏到托盘
- `desktop\src\main.js`：`win.on('close')` 在 `minimizeToTray !== false` 时 `preventDefault` + `hide()`，首次隐藏弹一次托盘气泡说明「仍在后台运行」。
- 托盘没创建成功时不再硬隐藏（否则会留下没有入口的幽灵进程）：先补建一次，仍失败就真退出。
- `tray.on('click')` 也唤回窗口（原来只有双击）。
- `window-all-closed` 增加 `&& tray` 条件，与上面保持一致的判据。

## 验证记录（都应可复现）

```powershell
cd D:\IDE\llm-gateway-rust
$env:PATH="C:\Users\xuexu\.cargo\bin;$env:PATH"
cargo test            # 期望 57 passed / 0 failed
```

- `cargo build --release` → 引擎 exe ≈ 1.98 MB。
- 解包产物（复制到 `D:\IDE\lgw-verify` 实测）：
  - 首启日志 `网关配置已从既有安装导入：C:\Users\xuexu\AppData\Roaming\llm-gateway\gateway.config.json`
  - 落盘 `data\gateway.config.json` **28 个供应商 / 15 个启用**（opencode, workbuddy, amd, llm.pm, sensenova, h-e.top, lizhiapi, agentrouter, x666, windhub, agnes, aihubmix.com, ling, gemini, freebuff）
  - `网关：启动（端口 3091，引擎 Rust，运行时 rust）…` → `网关已就绪：http://127.0.0.1:3091/v1`
  - `GET /health` → `ok=true engine=rust version=1.1.1-rust`
- 关窗验证（`(Get-Process ...).CloseMainWindow()` 发 WM_CLOSE）：主进程 `HasExited=False`、`MainWindowHandle=0`、网关端口仍可访问 → **确认关窗只是隐藏到托盘**。
- 便携版 `LLMGateway-Portable-1.1.1-rust-x64.exe`（复制到 `D:\lgw-portable` 实测）：数据目录落在 exe 旁边、**28 个供应商**、引擎 Rust、端口 3091。
- 注意配置里的代理 `http://127.0.0.1:7890` 当前没起，引擎会记一条警告并自动改直连（这是既有行为，不是故障）。


## 2026-12-06 追加：三种分发形态、签名、内存对比

### 交付目录（最终产物在这里，**不要在工程树的 `desktop\dist` 下运行**）

`D:\LLM-Gateway-Rust-1.1.1\`

| 文件 | 大小 | 说明 |
| --- | --- | --- |
| `LLMGateway-Setup-1.1.1-rust-x64.exe` | 115,666,933 B | NSIS 安装包，已签名；静默装 `/S` |
| `LLMGateway-Portable-1.1.1-rust-x64.exe` | 115,450,224 B | 便携版（自解压到 `%TEMP%`），已签名 |
| `LLMGateway-1.1.1-rust-x64.zip` | 154,076,284 B | **最稳**：解压即用，完全绕开 NSIS 自解压 |

### 三种形态的取舍

- **zip（推荐分发）**：`electron-builder --win nsis zip` 的 zip 目标解出来是展开目录（顶层直接是 `LLM Gateway Rust.exe`），不经过 NSIS、不写 `%TEMP%`，实测最稳。
- **portable**：会先自解压到 `%TEMP%\nsXXXX.tmp` 再运行；本机在 `D:\IDE\llm-gateway-rust\desktop\` 下运行必报
  `NSIS Error: Error writing temporary file. Make sure your temp folder is valid.`
  —— 已排除产物损坏（`app-64.7z` 用 `7za t` 校验通过、`store` 压缩重建版同样失败）、路径长度（39 字符仍失败）、ACL 差异（`desktop` / 项目根 / 正常的 `pkg` 的 SDDL 完全相同）。**换到 `D:\` 下任意其他目录就正常**，属本机环境（火绒 HIPS 最可疑：`HipsDaemon` 在跑、Defender 服务 Stopped；`Rename-Item desktop` 也被拒）。
- **NSIS 安装包**：装到 `%LOCALAPPDATA%\Programs\LLM Gateway Rust`，HKCU 卸载项 `DisplayVersion=1.1.1-rust`；实测第一次 `/S` 曾 `-1073741819`（0xC0000005），重跑 `ExitCode=0` 并正常启动。

### 本地代码签名（`desktop\scripts\sign-local.ps1`）

```powershell
# 首次：生成自签代码签名证书 → 导入 当前用户\Root 与 \TrustedPublisher → 签名
& D:\IDE\llm-gateway-rust\desktop\scripts\sign-local.ps1 -Files @("D:\...\a.exe","D:\...\b.exe")
# 撤销信任
& ...\sign-local.ps1 -RemoveTrust
```

- 证书：`CN=LLM Gateway Rust (Local Build), O=LLM Gateway Rust, C=CN`，RSA-3072 / SHA-256 / 5 年，指纹 `9AAEEC2D1675A6D328DFB3F20A546F62A455FB31`。
- 私钥：`C:\Users\xuexu\AppData\Local\llm-gateway-rust-signing\local-code-signing.pfx`（口令在同目录 `.pass`）。
- 签名后 `Get-AuthenticodeSignature` → **Status=Valid**（链到本机已信任的根）。
- ⚠ **只在本机有效**。对外分发（别人机器）仍会被 SmartScreen 拦——那需要正规 OV/EV 代码签名证书。给用户的说明里要讲清这一点。

### 内存对比（空闲稳态，同一台机，同样 4 个外壳进程）

脚本：`scripts\measure-mem.ps1 -Label <名> -Exe <exe> -EngineHint <关键字> [int] -WarmupSeconds`（按 `ExecutablePath` 落在应用目录内归属进程）。

| 项 | Node 1.1.1 | Rust 1.1.1 |
| --- | --- | --- |
| 外壳 4 进程 WS / 私有 | 421.8 / 218.3 MB | 424.3 / 222.6 MB |
| **引擎 WS** | **94.2 MB** | **7.2 MB** |
| **引擎私有** | **26.3 MB** | **1.5 MB** |
| 引擎线程 / 句柄 | 12 / 250 | 8 / 112 |
| **总计 WS / 私有 / 线程** | **516 MB / 244.6 MB / 123** | **431.5 MB / 224.1 MB / 118** |

结论：外壳不变（本来就是同一个 Electron），**引擎侧常驻内存降到约 1/13，私有内存约 1/17.5**，整机 −84.5 MB（−16.4%）。

## 打包（重要：必须在干净目录里打包）

`electron-builder` 生成 NSIS 卸载器时会**运行**刚打出来的安装包；如果工程位于 `D:\IDE\dsh` 这棵树下，Electron 子进程会被系统拦掉（见下「环境坑」），打包直接失败 `Exit code: 2`。

做法（本机已验证）：

```powershell
$dst="$env:TEMP\lgw-build"
robocopy D:\IDE\llm-gateway-rust\desktop $dst /E /XD dist node_modules data
cmd /c mklink /J "$dst\node_modules" "D:\IDE\dsh\llm-gateway\node_modules"
Copy-Item D:\IDE\llm-gateway-rust\desktop\engine\llm-gateway-rust.exe "$dst\engine\" -Force
cd $dst
node node_modules\electron-builder\cli.js --win nsis portable zip
```

产物：`dist\LLMGateway-Setup-1.1.1-rust-x64.exe`（≈110 MB）、`dist\LLMGateway-Portable-1.1.1-rust-x64.exe`（≈110 MB）。
`desktop\package.json` 里已有 `engine:stage` / `dist:rust` 两个脚本，但**必须在干净目录执行**。

## 环境坑（务必先读）

- ⚠ **`D:\IDE\dsh` 这棵树下跑不了 Electron**：`LLM Gateway .exe` 启动即 `ExitCode=-2147483645`（0x80000003 STATUS_BREAKPOINT），stdout/stderr 全空、无事件日志；加 `--no-sandbox` 则正常退出 0 → 崩在 Chromium 沙箱初始化。
  - 同目录树外的任意位置（`%TEMP%`、`C:\Users\...`、`D:\`、`D:\IDE`）都正常。
  - `D:\IDE\dsh` 根上有一条 `Everyone: Deny DeleteSubdirectoriesAndFiles`（非继承），迁移时会被整棵树继承；`icacls /remove:d` 与 `icacls /reset /T` 都**没能**消除症状（能跑的目录 SDDL 是 `D:(...)`，崩的是 `D:AI(...)`，AI 标志与失败强相关但未证因果）。
  - 结论：**验证/打包一律在 `D:\IDE\dsh` 之外的新目录做**。原生 Rust 引擎 exe 不受影响（两种目录都能跑）。
- ⚠ `ELECTRON_RUN_AS_NODE=1` 会被会话继承，直接跑 electron/exe 会被当成 Node CLI → `bad option: --user-data-dir=...`。**启动前 `Remove-Item Env:ELECTRON_RUN_AS_NODE`**。
- ⚠ `cmd /c "... & echo RC=%ERRORLEVEL%"` 的 `%ERRORLEVEL%` 在解析期展开，会误报 `RC=0`；判断退出码用 `Start-Process -PassThru` 读 `$p.ExitCode`。
- ⚠ **不能用 rustls / ring / aws-lc**：本机 MSVC `cl.exe` 损坏（`cl: 命令行 error D8050 : 无法执行 c1.dll`），必须 `native-tls`（Windows Schannel）。
- ⚠ **freebuff 账号 strike 3/5**，5 次即封号。任何真实上游 chat 验证前必须确认额度；优先 `runtest\freebuff_mock.cjs`。
- ⚠ WorkBuddy 凭据是静态加密格式，Node 靠 Electron `WorkBuddyShareTarget.exe` 解封；Rust 版不内嵌 Electron，只能 apiKey 直填或明文 keyfile。
- ⚠ 重建前 `Get-Process -Name "llm-gateway-rust" | Stop-Process -Force`，否则 `failed to remove file ... (os error 5)`。
- ⚠ 起后台进程必须 `Start-Process ... -RedirectStandardOutput/-RedirectStandardError`。
- ⚠ **不要在 `D:\IDE\llm-gateway-rust\desktop\` 之下运行任何 Electron / NSIS 产物**（含 `dist`、`dist2` 和新建的子目录 `a`）：
  - Electron 直接跑 → `ExitCode=-2147483645`（0x80000003 STATUS_BREAKPOINT）
  - 便携版 → `NSIS Error: Error writing temporary file. Make sure your temp folder is valid.`
  - 同一份文件复制到 `D:\IDE\llm-gateway-rust\pkg`、`D:\IDE\zz-*`、`D:\IDE\lgw-*`、`%TEMP%\*` 立刻正常（已反复对照）。产物本身无问题（`7za t` 校验 `app-64.7z` 通过）。
  - 因此：**验证、打包、交付一律放到 `D:\IDE\llm-gateway-rust` 之外**；最终交付目录 `D:\LLM-Gateway-Rust-1.1.1\`。
- ⚠ 清理 `desktop\node_modules` 这个 junction 要用 `cmd /c rmdir "<path>"`，别用 `Remove-Item -Recurse`（会删到 `D:\IDE\dsh\llm-gateway\node_modules` 的真实内容）。
- ⚠ `desktop\dist` 里那份 `LLMGateway-*.exe` 是**高压缩**手动重建版（113 MB）；`build` 块里没有 `compression` 配置，正常 `--win nsis portable zip` 出的是默认压缩版（115 MB，解压快得多）。
- ⚠ `desktop\dist\win-unpacked` 是**整目录**产物：只拷 `*.exe` 到 `dist\` 并不会更新里面的 `resources\app.asar`。验证新代码必须
  `robocopy <构建目录>\dist\win-unpacked <工程>\dist\win-unpacked /MIR`。曾因此拿旧 asar 测了半天、误判「修复无效」。
- ⚠ 在构建目录里跑 `asar.js extract-file src/datadir.js` 会把解出来的**旧文件**写回 `src\`，覆盖你刚同步过去的源码副本；要解包请解到独立目录。
- ⚠ 端口：Node 现役 3091；测试用 3199 / 3200；mock 3299；打包后默认 3090（取自导入的配置）。

## 2026-12-06 08:40 修：引擎无视外壳的代理降级决策（★ 导致「模型完全无法使用」）

### 现场
- 用户日志：外壳判定 `⚠ 配置的代理 http://127.0.0.1:7890 连不上 … → 直连`，但引擎紧跟着打 `代理已启用：http://127.0.0.1:7890`，随后所有供应商 `502/503`、freebuff 报 `tcp connect error 127.0.0.1:7890`。
- 根因：外壳把最终决策放在**环境变量**里（`HTTP_PROXY`/`HTTPS_PROXY` 有值=走代理；判定直连时**主动删掉**这两个变量，并塞 `NO_PROXY`），Node 引擎走 `NODE_USE_ENV_PROXY` 所以一致；Rust 引擎只读 `config.proxy`，完全没看环境变量，于是继续把请求发给一个没人监听的端口。
- 为什么难发现：`/health` 自检走回环、不经代理，永远绿；日志里也只有「代理已启用」，看起来一切正常。

### 修法（`src/server.rs::build`）
代理选择顺序改为：
1. `HTTP_PROXY`/`http_proxy`/`HTTPS_PROXY`/`https_proxy` 环境变量 —— **外壳已经探测过**，直接采用；
2. 没有环境变量 → 回落 `config.proxy`，但先做 **TCP 800ms 探测**（`proxy_reachable()`），探不通就直连，并打两条与外壳同措辞的警告；
3. `NO_PROXY`/`no_proxy` 环境变量与 `config.proxy.noProxy` 合并后交给 `reqwest::NoProxy`。

### 验证
- `cargo test` → **66 passed / 0 failed**（新增 `server::tests::proxy_reachability_probe`：监听端口可达、无 scheme / 带账号密码 / 带尾斜杠都能解析、关闭端口不可达、`:::` 不 panic）。
- 死代理实测（`runtest\fb-deadproxy.config.json`：`proxy.url=http://127.0.0.1:7899`、`noProxy=[]`、mock 上游 3299）：
  - 日志 `⚠ 配置的代理 http://127.0.0.1:7899 连不上 … → **不再使用它**。` + `没有可用的代理 → **直连**`
  - `POST /v1/chat/completions` → **200**，`content:"MOCK-OK"`（修复前这种配置必然 502）。
- 活代理实测（同配置把 7899 起一个 TCP 监听）→ 日志 `代理已启用：http://127.0.0.1:7899`。
- 产物：重新 `cargo build --release`（2.01 MB）→ `stage-engine` → 在 `%TEMP%\lgapp` 重建 nsis/portable/zip → 自签 → 覆盖 `D:\LLM-Gateway-Rust-1.1.1\`（Setup 110.30 MB、Portable 110.10 MB、zip 147.00 MB）。
- 打包形态冒烟：`dist\win-unpacked\LLM Gateway Rust.exe` + 干净数据目录 → `/health` 返回 `engine=rust version=1.1.1-rust providers=15 accounts=22`。

### 已补齐：逐 host 的运行期直连切换（规则 1）
Node 的「单家供应商走代理失败但**直连可达** → 把该 host 临时切直连并原地重试」已对齐（`src/server.rs`）：

- **触发判据**：走代理的请求返回连接/超时错误，**且**对该上游做 2.5s TCP 探测证明直连可达。两个条件必须同时成立 —— 只凭"代理请求失败"就切，会把被墙的供应商误判成代理故障，切完永远连不上。
- **失败原因分两类**：`proxy-unreachable`（代理端口本身连不上）、`proxy-path-failed`（端口通、到该上游的链路坏）。
- **恢复策略**：`proxy-unreachable` 只要代理端口恢复就立刻切回；`proxy-path-failed` 首次等 30 分钟给一次机会，回切后仍失败则退避翻倍（上限 2 小时）。每 60s 最多探测一轮。
- **请求侧**：`send_resilient()` 在切换成功后用独立的 `http_direct` 客户端**原地重发一次**（不带代理），失败则照常进入账户轮换/供应商熔断。
- 排障可见性：`/health` 的 `proxy` 现在报的是**引擎实际采用**的代理（不是配置里写的那条），并新增 `runtimeDirect` 列出当前被切成直连的 host。

验证：`cargo test` → **69 passed / 0 failed**（新增 `rule1_switches_only_when_directly_reachable`、`rule1_does_nothing_without_proxy`、`rule1_restore_policy`）。

### 已知差异（未做，按需再补）
- Node 的出口轮换（多 outlet rotateOutlet）与 `guards`（loopGuard/toolLoop/roomy）在 Rust 版仍是恒 0 的占位字段。

## 下一步（可选）

1. 用 `runtest\freebuff_mock.cjs` 再跑一遍流式，确认 Rust 引擎在**打包形态**下的用量记账落盘（`<data>\logs\usage\*.jsonl`）正常。
2. 若要让安装版也直接带上 28 家供应商：安装后把 `desktop\data\gateway.config.json` 拷到 `<安装目录>\data\`，或设 `LLM_GATEWAY_IMPORT_CONFIG` 指向它。
3. 提交本轮改动（`desktop/` 为新目录；`engine/`、`dist/`、`data/`、`testdata*/` 均在 gitignore）。

---

## 外壳 Rust 化评估（2026-12-06 晚，仅评估未动工）

结论：**推荐 Tauri 2 复用现有渲染层**，分两步 —— 先把 writers/probe/usage 等纯逻辑沉进引擎（2–3 周），
再替换窗口层（3–4 周）。不建议为一个 24 动作的管理面板推倒重写原生 GUI。

- 完整评估：`docs/外壳Rust化评估.md`（含实测体积/内存、四方案对比、工期与风险清单、验收标准）
- 关键数据：外壳运行时 JS 11,845 行（不含已 Rust 化的 Node 引擎 17,241 行）；渲染层 4,459 行、
  **纯原生 JS 无框架**、桥仅 24 个动作、`window.lgw.*` 36 处调用 → Tauri 迁移只需一个 ~50 行垫片；
  Electron 绑定面只有 1 个窗口 / 1 个托盘 / 96 处 API 调用。
- 当前基线：安装包 110.4 MB、安装后 363 MB、外壳工作集 424 MB（私有 220 MB）、引擎 13.2 MB。
  预期 Tauri 后可到 ~15–25 MB / ~30–45 MB / ~120–200 MB。
