# dsh-xdpool 优点梳理与集成建议

> 分析对象：https://github.com/XDTrees/dsh-xdpool （DSH Cordis 插件，账号池+渠道聚合）
> 分析基准：本仓库 llm-gateway-rust v1.1.3-rust（独立 Rust 网关 + Tauri 外壳）
> 日期：2026-12-08

## 一、dsh-xdpool 是干什么的

一个 Cordis 插件（`name='llm-xdpool'`，`inject=['llm','settings']`，src/index.ts:391-393），
把 WorkBuddy 账号池和十几个第三方渠道聚合成若干 pi-ai provider，全部指向本机 loopback
shim（OpenAI 兼容网关），shim 按 model id 前缀分流到不同 lane。另有 13 渠道扫码登录的
channel-pack、积分自动化 scheduler、更新备份/回退机制。约 161 个测试文件。

分层：宿主选择器 → pi-ai adapter → loopback shim → lane 分流 → 上游。
持久化：全部落在 `~/.dsh/.xdpool/`（accounts.json / aggregate.json / backups/ 等）。

## 二、优点梳理（可直接借鉴的 10 条）

### A. 池化与调度（我们已覆盖大部分）

1. **账号分层 + 分级冷却**：acquire() 先把账号分 ready / limited / resting 三层，
   只有 ready 进策略（accounts.ts:2027-2052）。冷却按类型给时长（429 限流短冷却、
   401 认证长冷却）——本仓库已对齐：src\accounts.rs:8-12 ACCOUNT_COOLDOWN=3600s、
   RATE_COOLDOWN=120s，状态取值与渲染层 COOL_KIND 对齐。
2. **五种选择策略**：priority / round-robin / balanced / sticky / expiry
   （accounts.ts:2109-2115）。本仓库有 priority+round-robin（src\config.rs:18
   routing 字段、src\state.rs:296-308 next_rr），**缺 sticky（会话亲和）与
   balanced（按负载/余量）**。
3. **sticky 会话亲和**：用 conversationKey 绑定账号（sticky-affinity.json），
   多轮对话不走马灯。我们目前每请求独立路由，长会话里同一次对话可能换供应商
   ——对"同一模型不同家质量不一"的场景是隐患。
4. **pinned 优先但仍过 gate**：固定账号优先但不过热就跳过——对应我们的
   「优先级=数组顺序」但缺少"跳过过热账号"的显式概念（我们有账户冷却，效果相近）。
5. **每请求换号上限**：最多换 8 次号（shim.ts:459）——防无限重试。我们可加
   `MAX_ACCOUNT_SWITCHES` 常量。
6. **让位机制**（#201）：mount 时主池有账号就写环境变量
   `DSH_XDPOOL_OWNS_POOL_LANES='buddy,workbuddy'`，pack 见到该变量跳过注册，
   避免选择器里同一供应商出现两份。**这是一个很好的幂等注册模式**，
   多插件/多源共存的场景都适用。

### B. 可靠性工程（部分已有，值得补齐的用 ★ 标）

7. **原子写 + 锁双保险**（★）：tmp+rename 保证文件一致（gateway.rs:740-752 已实现），
   另有 withStoreLock（store-lock.ts:26-55）每路径一条 promise 链防
   read-modify-write 交错。**我们缺"每路径写锁"这一层**——settings.json
   （shell\src\settings.rs:144-145）与 usage 记录（src\usage.rs:184）如果两个
   IPC 同时写，tmp+rename 只能保证文件不坏，不保证后写不覆盖先写。
8. **路由三段隔离**（★）：webCtx 里 doubao / channel-usage / status 家族各自
   try/catch，一段失败只写日志，后面的照常注册——否则"模型能用但按钮全 404"
   （index.ts:1748-1802）。**教训可迁移**：Rust 侧若有可选功能/端点初始化失败，
   应降级而不是整服务失败。
9. **installFailLoud 防护**：DSH 把未处理 rejection 变成 exit(1)，所有
   `void promise.then()` 都挂 rejection handler。对应 Rust 侧：tokio spawn 的
   任务必须妥善处理错误，别让 panic 悄悄丢失。
10. **pi-ai 代际守卫**：两份 pi-ai 混用会在 adapter 缝抛 `reading 'length'`，
    只告警不阻断。对应我们：升级引擎 exe 时做版本兼容检查（已有 engine_pack.rs
    的 marker 校验雏形）。
11. **空表保护**（★）：无账号的区域 buildModels() 返回 []（adapter.ts:373），
    `enabledModelIds: []` 不清空 catalog（#122），channel lane 从 rows 里排除
    pool-owned。**可迁移**：我们的「模型总览」页若配置被清空/误删，应有
    "空表不覆盖" 语义，避免一次误操作清掉整个模型清单。
12. **选择器缓存失效的正确姿势**：invalidate() 必须新建 provider 对象 +
    `handle.replace()` 才能清掉宿主缓存。对应我们的「供应商列表变更 → 前端
    /providers 全量刷新」已无此问题，但提醒：**改配置后要确认前端拿到的
    是新对象而非旧缓存**。
13. **脱敏日志**：safeMessage() 把 JWT/token 打码，启动日志不写凭据。我们已有
    src\quirks.rs mask_secret_tokens（[sha256:40]、[token:40] 等）+ shell\src\
    logger.rs 脱敏 app.log，**已对齐，甚至更强**（配置导出也有 redact）。

### C. 可观测性（★ 是相对我们最大的缺口）

14. **启动诊断日志 + 故障矩阵**（★）：startup.log 每个健康信号一行
    （"routes: doubao ok"、"pi-ai generation: aligned"），docs/OPERATIONS.md
    配了完整故障矩阵（现象 → 先查 → 处理）。**我们有 app.log + gateway.log +
    界面日志页，但缺"健康信号清单 + 对应排障手册"**。建议给 Rust 网关输出
    一组稳定的启动健康信号（每层模块 init 一行 ok/fail），并写一份
    docs/故障矩阵.md。
15. **更新前全量备份 + 失败即中止**（★）：pre-update/ 保留 5 份含 restore.json +
    回退说明；任何一步失败 package.json 不动。**我们的安装包是 NSIS 覆盖安装，
    没有"更新前自动备份用户配置"**——当前靠 .bak-llmgateway（客户端写入时备份），
    但网关自身升级不备份 gateway.config.json。**强烈建议**：安装/首次启动时
    把旧配置快照到 backups/。
16. **版本同步断言**：POOL_VERSION 必须等于 package.json version
    （tests/card-shell.test.ts:30-36）。我们 v1.1.3-rust 散落在多处（界面页脚、
    引擎日志、安装包名），建议加一条构建期检查防漂移。

### D. 业务功能（我们刻意没做/不必做的）

17. 积分自动化 scheduler（checkin/report/tasks/streak，时区固定 Asia/Shanghai）——
    **不建议集成**：这是 dsh-xdpool 的护城河业务，且依赖各渠道风控，收益/风险比差。
18. 13 渠道扫码登录 channel-pack——**不建议**：vendored 2.9MB pack.js + wasm，
    维护成本极高；本网关的免费通道（freebuff/workbuddy）已够用。
19. 浏览器端加密备份（backups/）——可选；我们配置里 API key 目前明文
    gateway.config.json，可参考做"导出加密"选项，但优先级低。
20. relay 共享白名单（`combo:` 链路）——**可借鉴**：把"多供应商串成一条链"
    映射到我们的「逻辑模型 = 多提供方」上，做成"模型级链路"配置。

## 三、集成方案

先说明定位差异，再给三档方案。dsh-xdpool 是插件（寄生在 DSH 宿主内），
llm-gateway-rust 是独立网关+桌面壳（协议层，宿主无关）——**不是竞争关系，
是上下游关系**：xdpool 的 shim 理论上可以指向我们的网关当上游，我们的网关
也可以把 xdpool 的渠道当供应商。直接代码合并不现实（Cordis/TS vs 独立 Rust）。

### 方案 A（推荐）：借鉴优点，补齐本仓库短板 —— 工作量 2~4 天

1. **更新前配置备份**：NSIS 安装脚本 / 引擎首次启动时，把 gateway.config.json
   快照到 `data\backups\<版本>-<时间>\`，保留 5 份（对齐 xdpool pre-update）。
2. **启动健康信号 + 故障矩阵文档**：引擎启动日志输出分组 ok/fail（配置→凭据→
   上游探测→端口），界面日志页顶部显示健康摘要；补 docs/故障矩阵.md。
3. **每路径写锁**：给 settings.json、usage 记录、gateway.config.json 保存
   加进程内 mutex 串行化（对齐 withStoreLock）。
4. **空表保护**：供应商/模型页的"保存"若结果为空集，弹确认"将清空模型清单"。
5. **sticky 会话亲和（可选）**：usage.rs Record 已有 model+provider，加
   conversationKey → 上次成功供应商 映射即可，2 小时内复用。
6. **版本同步断言**：构建脚本 grep 检查 v1.1.3-rust 在各处一致（对齐
   card-shell.test.ts）。

### 方案 B（可选增强）：与 dsh-xdpool 互联

- 把 xdpool 的 loopback shim 作为我们网关的一个"供应商"（baseURL 填
  http://127.0.0.1:<shim端口>/v1，apiKey 填 shim token）——零代码改动，
  用户自行配置即可，两套系统并行。
- 反向：我们的网关端口填入 DSH 客户端配置（已有「客户端接入」页），
  xdpool 用户可以用我们网关做协议翻译/用量统计层。

### 方案 C（不推荐）：合并两项目 / 大迁移

Rust 重写 xdpool 全部功能不现实（161 个测试的渠道矩阵 + 积分自动化）；
把我们的 Rust 引擎改写成 Cordis 插件等于推倒重来。放弃。

## 四、对照表（我们已有什么 vs 缺什么）

| xdpool 特性 | 本仓库现状 | 建议 |
|---|---|---|
| 账号分层 + 分级冷却 | 已对齐（accounts.rs 3600/120s） | 保持 |
| priority/round-robin | 已有 | 保持 |
| sticky 会话亲和 | 无 | 方案 A-5 |
| 每请求换号上限 | 无（循环完为止） | 加常量上限 |
| 让位机制（幂等注册） | 单实例插件已做 | 保持 |
| withStoreLock 写锁 | 仅 tmp+rename | 方案 A-3 |
| 路由三段隔离 | Rust 无此问题 | 迁移教训 A-2 |
| 启动健康信号 + 故障矩阵 | 无 | 方案 A-2（★最优先） |
| 更新前备份 | 无（NSIS 覆盖） | 方案 A-1（★最优先） |
| 版本同步断言 | 无 | 方案 A-6 |
| 空表保护 | 无 | 方案 A-4 |
| 积分自动化 / 扫码渠道 | 无 | 不集成 |
