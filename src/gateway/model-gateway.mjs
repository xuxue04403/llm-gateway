#!/usr/bin/env node
/**
 * DSH Model Gateway
 * OpenAI-compatible unified model proxy with multi-provider routing.
 *
 * Features:
 *  - GET  /v1/models            merged, de-duplicated model list from all providers (sorted by name)
 *  - POST /v1/chat/completions  route by model availability -> provider list order -> failover
 *  - POST /v1/messages          Anthropic protocol (same routing)
 *  - POST /v1/responses         passthrough (same routing)
 *  - GET  /health               liveness probe for the desktop assistant
 *  - POST /reset-cooldowns      clear all cooldown/breaker state (one-click "recover" in the UI)
 *  - unified Bearer auth (config.apiKey) on all /v1 routes
 *  - SSE streaming passthrough (node fetch ReadableStream -> res)
 *  - per-provider model-catalog cache with TTL, cleared on failure
 *
 * Zero npm dependencies; requires Node >= 18 (fetch, streams).
 *
 * Config file (JSON):
 *   {
 *     "port": 3091,
 *     "apiKey": "dsh-gateway-xxxxxxxx",
 *     "providers": [
 *       {
 *         "id": "provider-a",
 *         "baseURL": "https://example.com/v1",
 *         "apiKey": "sk-...",
 *         // 字符串 = 上游 ID 与逻辑名相同；对象 = 映射（as 为逻辑名）+ 可选 vision（图片输入）
 *         "models": ["deepseek-v4-flash", { "id": "v/vision-up", "as": "deepseek-v4-flash", "vision": true }],
 *         "priority": 1,          // 数值小者先尝试；同 priority 内按本数组顺序
 *         "enabled": true
 *       }
 *     ]
 *   }
 *
 * 选路顺序（2026-09-17 用户要求）：**先 priority 升序，同级内按 providers 数组顺序**。
 * 配置页 ▲▼ 仍然只改数组顺序、不改 priority（同级内调整先后）。
 * Config path: %APPDATA%\DSHDesktop\gateway.config.json (or DSH_GATEWAY_CONFIG).
 * A template is created on first run if the file is missing.
 */
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
// 仅用于 WorkBuddy 的"静态加密凭据"：密钥必须由 WorkBuddy **自己的** Electron 二进制取回
// （见 openWorkBuddyAuthText 的注释），本进程无法直接拿到。
import { execFile, execFileSync } from 'node:child_process';

// ⚠ 本文件是 dsh-app 网关引擎的**原样副本**（llm-gateway 拆分时整体搬入，功能一字未减）。
// 与 dsh-app 版本的**唯一差异**是下面这一行的目录名：默认回退目录由 'DSHDesktop' 改为
// 'llm-gateway'，避免独立程序在没传 --config 时误读写 DSH 桌面助手的数据目录。
// 宿主（src/gateway-manager.js）始终显式传 --config/--log 并注入 DSH_GATEWAY_CONFIG/DSH_GATEWAY_LOG，
// 因此这一行只影响"裸跑 CLI"。差异可用 `node scripts/check-engine-parity.mjs` 复核。
const APP_DIR = path.join(process.env.APPDATA || path.join(os.homedir(), '.dsh'), 'llm-gateway');
let CONFIG_PATH = process.env.DSH_GATEWAY_CONFIG || path.join(APP_DIR, 'gateway.config.json');
/**
 * 最近一次成功加载的配置（模块级引用）。
 *
 * 为什么要单独存：加载配置时那个 `const cfg` 是**函数内的局部变量**，
 * 模块级的辅助函数拿不到它 —— 而客户端仿真头需要 cfg
 * （`claudeClientHeaders(cfg)` 要用 clientVersions 覆盖版本号）。
 * 2026-10-11 加"指纹自动仿真重试"时直接写了 `cfg`，
 * 抛 `ReferenceError: cfg is not defined`，且异常被上层吞掉 ——
 * 表现为"分支进了、什么都没发生、客户端拿到 400"。
 */
let LOADED_CFG = null;
const MODEL_CACHE_TTL_MS = 60_000;
// 上游请求超时（time-to-headers）。可用 DSH_GATEWAY_UPSTREAM_TIMEOUT_MS 覆盖，
// 或按供应商用配置项 timeoutMs 单独放宽（如 x666/amd 这类慢速中转）。
const UPSTREAM_TIMEOUT_MS = (() => {
  const n = Number(process.env.DSH_GATEWAY_UPSTREAM_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 60_000;
})();
/** 供应商级超时：provider.timeoutMs > 全局默认；**半开探测**用短超时（见 BREAKER_PROBE_TIMEOUT_MS）。
 *
 * 历史（2026-09-22 实测事故：amd 的 DeepSeek-V4.1-Flash 永远选不上）：
 * 曾用 `Math.min(base, PROBE)` 一刀切压探测超时，于是"首字节稳定 >10s"的家**探测必然超时**
 * → 熔断重新 open → 退避递增 → **永远无法恢复**（实测 amd 该模型首字节 13.7–15.5s，
 * 同家 DeepSeek-V4-Flash 只要 0.7–1.1s，结果每个请求都 `skip amd (breaker open)` 落到 workbuddy）。
 * 当时的修法是"显式声明了 timeoutMs 的家，探测也照它来"。
 *
 * 2026-10-13 改成**探测超时阶梯**（两侧的坑都躲开，状态位见 `b.probeFull`）：
 *   · 默认仍按 PROBE 快速放弃（探测是在替全家人试错，不该占满用户 60 秒）；
 *   · 但**上一次探测是被这个短阈值掐掉的**时，本次放行完整超时 → 慢家仍能恢复（amd 那个坑）；
 *   · 完整超时的探测也失败 → 回到短阈值 → 死家不再每次都吃满完整超时。
 * 为什么必须改：声明了 `timeoutMs: 60000` 的家一旦真的连不上，旧行为会让**每一次**探测
 * 都白等 60 秒（用户 2026-10-13 实测日志 `[call] … dur=60009ms` 即此形态，见 upstreamSuspect 注释）。 */
/**
 * **逐模型**超时：模型条目上的 `timeoutMs` 优先。
 *
 * 为什么需要它（2026-09-30，用户要求）：同一家供应商里不同模型的速度能差一个数量级。
 * 实测 amd：`DeepSeek-V4.1-Flash` 首字节 13.7–15.5s，而 `DeepSeek-V4-Flash` 只要 0.7–1.1s。
 * 只配供应商级超时时只能按最慢的那个定（否则慢模型永远选不上），于是一个挂住的慢模型
 * 就能吃掉整个请求预算、把该家快的模型一起拖累；反过来按最快的定又会误杀慢模型。
 * 逐模型配置让两者各自拿到合适的值。
 *
 * 匹配时**同时看上游 ID 与逻辑名** —— 调用方传进来的可能是任一个
 *（请求入口处是逻辑名，failover 改写后是上游 ID）。
 *
 * @returns {number} 命中且 >0 时返回该值；否则 0（= 该条目未声明，交回供应商级）
 */
function modelTimeoutMs(provider, model) {
  const m = String(model || '').trim();
  if (!m || !provider || !Array.isArray(provider.models)) return 0;
  for (const e of provider.models) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) continue;
    const up = String(e.id ?? e.up ?? e.upstream ?? e.model ?? '').trim();
    const as = String(e.as ?? e.alias ?? e.model ?? e.name ?? up).trim();
    if (up !== m && as !== m) continue;
    const n = Number(e.timeoutMs);
    return (Number.isFinite(n) && n > 0) ? n : 0;   // 命中条目但没配 → 用供应商级
  }
  return 0;
}

/**
 * 一轮请求的**整体超时预算**（2026-10-17 新增）。
 *
 * ## 为什么必须有这个（现场：Claude Code 一直超时）
 *
 * 用户报 Claude Code 调用恒失败：
 *   `Inference — Gateway was unreachable: The operation was aborted due to timeout`
 *   `http://127.0.0.1:3091/v1/messages`
 *
 * 而网关进程是健康的（`/health` 82ms），小请求 2–3 秒就回。根因是**候选链的超时预算串行累加**：
 *   deepseek-v4.1-flash 的 7 个候选 timeoutMs 之和 = 405 秒
 *   claude-haiku-5-5   的 3 个候选 timeoutMs 之和 = 260 秒
 * 实测当天 46 次调用超过 60 秒（最长 293 秒），而**客户端自己的超时**（Claude Code 约 60–120 秒）
 * 先到 → 客户端断开并报 "aborted due to timeout"，可网关还在傻等下一个候选。
 *
 * 关键点：**客户端一旦超时断开，后面所有候选的尝试都是白费的** —— 用户早已拿到失败。
 * 所以网关必须自己有个总预算，在客户端放弃之前收口，把"还在试"如实回给客户端（或干脆快速失败），
 * 而不是继续耗到一个没人再听的响应上。
 *
 * 取值：默认 120 秒。可用 provider/model 的 timeoutMs 之外，在**网关配置顶层**用
 * `requestBudgetMs` 覆盖（部署在不同客户端下时这个值不一样）。
 */
const DEFAULT_REQUEST_BUDGET_MS = 120_000;

/** 本轮请求的整体预算（配置顶层 `requestBudgetMs` 可覆盖；0/非法 → 用默认）。 */
function requestBudgetMs(cfg) {
  const n = Number(cfg && cfg.requestBudgetMs);
  return (Number.isFinite(n) && n > 0) ? n : DEFAULT_REQUEST_BUDGET_MS;
}

/* ---------------- 工具裁剪（2026-10-20） ----------------
 * 现场：用户只是跑一个**很简单的任务**，但 Claude Code 向上游声明了 **366 个工具** ——
 * 因为他的 Claude Code 配了 4 个全局 MCP 服务器（Playwright / context7 / excel / rea），
 * 而 Claude Code 不管任务多简单都会把**全部工具**塞进请求。
 *
 * 后果是三条车道同时出问题：
 *   · workbuddy     → HTTP 400 code 11128
 *   · commandcode   → 节点数超过上游硬限 32768 → 本家直接被跳过
 *   · opencode      → 免费档对大体量请求同样 403
 * 于是"一个简单任务"整轮失败。
 *
 * ⚠ **归因更正（v1.0.18）**：当时把 workbuddy 的 11128 记成了"366 个工具触发渠道校验拒绝"，
 * 这是错的。后来用同一 token、同一套头做受控实验：366 个富 schema 工具一直加到 **1.5MB
 * 请求体仍然全 200**，直到 2.1MB 才换成 `11115 prompt is too long` —— 与工具**数量**无关。
 * 11128 的真因是 system 消息里的宿主身份句（见下方「WorkBuddy 渠道身份改写」）。当初之所以
 * 看起来"工具有关"，是因为那时身份句一直在，大小请求全会失败，工具数只是被牵连的变量。
 * 所以：**工具裁剪对 workbuddy 并不是 11128 的解药**；保留它的理由只剩 commandcode 的节点
 * 硬限与 opencode 免费档的体量限制，这两条是各自独立实测过的。
 *
 * 修法：请求要发给上游时，把工具数压到上限以内。取舍规则是**保留全部非 MCP 工具**
 *（内置工具才是 agent 的骨架），再用 MCP 工具按原顺序补足 —— MCP 工具通常成组出现，
 * 截断时宁可丢尾部，也不要打乱内置工具的完整性。
 *
 * ⚠ 代价必须说清楚：被裁掉的工具模型**调不到**。这是个有意的取舍 ——
 *   一个 100% 失败的请求，价值低于一个能跑完的请求。
 *
 * ⚠⚠ **默认关闭**（缺省值 0），必须由配置显式开启 `"maxTools": 128`。
 *   理由：这会改变"请求体过大 → 跳过这家"这条既有约定（既有测试锁死了它），
 *   默认开启属于静默改变上游可见的工具集，不该替用户决定。现场那台机器已在配置里开启。
 */
const DEFAULT_MAX_TOOLS = 0;
/** 由 startServer 从 cfg.maxTools 初始化（forward() 拿不到 cfg，故用模块级持有）。0 = 不裁剪。 */
let ACTIVE_MAX_TOOLS = DEFAULT_MAX_TOOLS;
/** MCP 工具的命名约定（Claude Code / DSH 都这么加前缀） */
const MCP_TOOL_RE = /^mcp__/i;

function toolNameOf(t) {
  return (t && t.function && t.function.name) || (t && t.name) || '';
}

/**
 * 按上限裁剪 body.tools。不裁剪时返回 null（调用方据此跳过日志）。
 * @returns {{body:object, total:number, kept:number, builtins:number, mcp:number}|null}
 */
function trimToolsForUpstream(body) {
  if (!body || typeof body !== 'object' || !Array.isArray(body.tools)) return null;
  const limit = ACTIVE_MAX_TOOLS;
  if (!(limit > 0) || body.tools.length <= limit) return null;
  const builtins = body.tools.filter((t) => !MCP_TOOL_RE.test(toolNameOf(t)));
  const mcps = body.tools.filter((t) => MCP_TOOL_RE.test(toolNameOf(t)));
  // 内置工具优先全额保留；超限时只取前 limit 个（正常情况下远不会超）
  const keptBuiltins = builtins.length >= limit ? builtins.slice(0, limit) : builtins;
  const room = Math.max(0, limit - keptBuiltins.length);
  const kept = keptBuiltins.concat(room > 0 ? mcps.slice(0, room) : []);
  return {
    body: { ...body, tools: kept },
    total: body.tools.length,
    kept: kept.length,
    builtins: keptBuiltins.length,
    mcp: kept.length - keptBuiltins.length,
  };
}

/**
 * 本次候选实际可用的超时 = min(该家 timeoutMs, **本轮预算能分给它的额度**)。
 *
 * ## 为什么不能只压"剩余预算"（2026-10-19 实测事故）
 *
 * 只压剩余预算是**不够的**：它允许**第一个慢候选独占几乎全部预算**。
 * 现场（用户贴回的 400）：
 *
 *   11:10:58 try amd for deepseek-v4.1-flash          ← amd.timeoutMs = 180s
 *   11:12:05 upstream amd request error: 超时，阈值 66147ms，已等 66154ms   ← 一家吃掉 66 秒
 *   11:12:05 failover 总预算 120s 已用尽（已试 3/5 家）→ 不再开始新的候选
 *   → 单次请求 120917ms，**另外 2 家候选一次都没试**（其中 commandcode 本可成功）
 *
 * 而紧接着的下一次请求（11:12:57）就成功了：commandcode 200（31 秒）。
 * 也就是说：**不是没有可用候选，是慢候选把预算吃光、让可用候选没机会上场。**
 *
 * ## 分配方式：**预留**，不是等分
 *
 * 第一版写成"剩余预算 ÷ 剩余候选数"（等分），复核时发现它**会误杀快家**：
 * 5 个候选、预算 120s 时第一家只拿到 24s，而日志里 commandcode 实测有过
 * `served … via commandcode dur=31456ms` —— 一个**本来会成功**的请求会被硬砍在 24s。
 * 等分对"排在最前的那家通常正是最好的一家"这个事实视而不见。
 *
 * 现在改成**给每个后续候选预留下限**，第一家可以用掉其余全部：
 *
 *   可用 = 剩余预算 − 预留 × (剩余候选数 − 1)
 *
 * 上例（预算 120s、5 家、每家预留 15s）：
 *   commandcode → 120 − 15×4 = **60s**（能用满它自己的 timeout，不再被误杀）
 *   amd         → 剩 119s 时 = 119 − 15×3 = 74s
 *   x666        → 剩 45s 时 = 45 − 15×2 = 15s
 *   nvidia      → 剩 30s 时 = 15s
 *   opencode    → 剩 15s 时 = 15s
 * 关键性质：**每个候选都保证有 ≥ 预留 的机会**，同时快家不被掐。
 *
 * ⚠ 两个旋钮：网关配置的 `requestBudgetMs`（整体放宽）与
 *   `DSH_GATEWAY_CANDIDATE_RESERVE_MS`（单家预留，缺省 15s）。
 *   若某家确实需要更久，应当**提高整体预算**，而不是指望它独占。
 */
const CANDIDATE_RESERVE_MS = (() => {
  const n = Number(process.env.DSH_GATEWAY_CANDIDATE_RESERVE_MS);
  return Number.isFinite(n) && n > 0 ? n : 15_000;
})();
/** 兜底下限：预算极小时也不要把单家压到几百毫秒（那会让每家都误判超时）。 */
const MIN_CANDIDATE_TIMEOUT_MS = 5_000;

function effectiveTimeoutMs(provider, model, opts) {
  const base = providerTimeoutMs(provider, model);
  const remain = Number(opts && opts.remainingBudgetMs);
  if (!Number.isFinite(remain) || remain <= 0) return base;
  const left = Number(opts && opts.remainingCandidates);
  // 剩余候选数未知（老调用方）→ 退化为"不超剩余预算"，保持向后兼容
  const share = (Number.isFinite(left) && left > 1)
    ? Math.max(MIN_CANDIDATE_TIMEOUT_MS, remain - CANDIDATE_RESERVE_MS * (left - 1))
    : remain;
  return Math.max(1, Math.min(base, share, remain));
}

function providerTimeoutMs(provider, model) {
  const perModel = modelTimeoutMs(provider, model);
  const n = perModel > 0 ? perModel : Number(provider && provider.timeoutMs);
  const declared = Number.isFinite(n) && n > 0;
  const base = declared ? n : UPSTREAM_TIMEOUT_MS;
  // 2026-09-17 优化：半开探测不放满 60s——该请求同时在替所有人生死探测，不能让用户等满。
  try {
    const b = breaker.get(String((provider && provider.id) || ''));
    if (b && b.state === 'half-open') {
      // 探测超时阶梯（见上方注释）：上一次探测被短阈值掐掉 → 本次放行完整超时，让慢家能恢复；
      // 否则一律按 PROBE 快速放弃（声明没声明 timeoutMs 一视同仁）。
      return b.probeFull ? base : Math.min(base, BREAKER_PROBE_TIMEOUT_MS);
    }
    // 模型级也要看：规则 2 之后，"超时"这类失败记在模型级，半开探测状态也在那里。
    // 只看供应商级会导致探测不再按短阈值 —— 实测（改完立刻跑用例）：那条"坏家不该让用户白等
    // 60 秒"的用例报出 60028ms。
    const mk = modelBreakerKey(provider && provider.id, logicalModelOf(provider, model));
    const mb = mk ? modelBreaker.get(mk) : null;
    if (mb && mb.state === 'half-open') {
      return mb.probeFull ? base : Math.min(base, BREAKER_PROBE_TIMEOUT_MS);
    }
  } catch (_) { /* 模块初始化早期（const 尚未就绪）→ 退回常规超时 */ }
  return base;
}
// 瞬时网络错重试（2026-09-16）：仅当失败**够快**时才重试——慢失败（如 60s 超时）重试只会翻倍等待
const NET_RETRY_MAX_ELAPSED_MS = (() => {
  const n = Number(process.env.DSH_GATEWAY_NET_RETRY_MAX_MS);
  return Number.isFinite(n) && n > 0 ? n : 30_000;
})();
const TRANSIENT_NET_CODES = new Set([
  'ECONNRESET', 'ECONNREFUSED', 'ECONNABORTED', 'EPIPE', 'ETIMEDOUT',
  'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
  'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT',
]);

/**
 * 瞬时 429「**上游自己忙**」的判据（2026-10-14，用户报「ling-3.1-flash 调用不成功」）。
 *
 * 现场：commandcode 的免费模型 `inclusionai/ling-3.1-flash:free` 回
 *   `429 {"error":{"message":"Upstream model provider is temporarily unavailable.
 *                       Please try again in a moment.","type":"rate_limit_error"}}`
 * **上游在正文里明说自己忙、让我稍后重试** —— 这不是对我们的限流。
 * 实测（间隔 6 秒、三种形态各 3 次）：该模型只有约 1/3 成功率、随机 200/429，
 * 而同家 deepseek 一直 200。多试一次就有很大概率成功，而旧实现一次 429 就记一次
 * 模型级失败 → 3 次开闸冷却（且半开探测只放行**一次**，撞上 2/3 失败率极易再次开闸），
 * 于是这个模型在用户看来"永远不可用"。
 *
 * 判据刻意收窄，只认"上游自己忙/过载"这一类说法。
 */
const UPSTREAM_BUSY_429_RE = /temporarily\s+unavailable|try\s+again|please\s+retry|overloaded|too\s+many\s+requests|server\s+busy|service\s+unavailable|上游(?:忙|暂时不可用|过载)|请稍后重试/i;

/** 429 原地重试前的等待（很短：只为避开同一瞬间的抖动；给环境变量留口子便于压测）。 */
// ⚠ 这里**不能**用 `envMs()` —— 它定义在 L714，而本常量在 L169，
// `const` 的 TDZ 会让模块加载时直接抛 ReferenceError。用与上方 NET_RETRY_MAX_ELAPSED_MS
// 相同的自执行写法读环境变量。
const INLINE_429_RETRY_DELAY_MS = (() => {
  const n = Number(process.env.DSH_GW_429_RETRY_DELAY_MS);
  return Number.isFinite(n) && n >= 0 ? n : 400;
})();

/**
 * 429 原地重试的**等待上限**（2026-10-15，amd 并发上限实测）。
 *
 * 等待时长取 `max(INLINE_429_RETRY_DELAY_MS, 上游 Retry-After)`，但必须封顶：
 * 上游偶尔会给很夸张的 Retry-After（几百秒），照等会把用户请求挂死 —— 那就失去了
 * "原地快速重试"的意义（超过这个量级应该交给熔断/换家，而不是原地干等）。
 * 实测 amd 对 `concurrency limit (16)` 回 `Retry-After: 1`（秒），故 3 秒足够覆盖这类瞬时并发冲突。
 */
const INLINE_429_RETRY_MAX_WAIT_MS = (() => {
  const n = Number(process.env.DSH_GW_429_RETRY_MAX_WAIT_MS);
  return Number.isFinite(n) && n > 0 ? n : 3000;
})();

/**
 * ── 请求体 JSON 节点数上限（2026-10-16，commandcode 实测）─────────────────────
 *
 * 现场：DSH 声明 366 个工具时，commandcode 稳定回
 *   HTTP 400 `{"message":"Invalid request JSON: JSON node count cannot exceed 32768 …"}`
 * 这是**确定性**失败 —— 重试多少次都一样，但每次要白等约 3.3 秒才走 failover。
 *
 * 标定过程（见 _scratch/calib-*.cjs、calib-real-path.cjs，全部为实测）：
 *   · 光看"工具数"判不出来：160 个工具 196 次零失败，而 27 个工具也出现过 400；
 *   · 真实原因 = **整个请求体的 JSON 节点总数**（工具 + 对话历史 + system 一起算）；
 *   · 合成的小请求测不出边界，必须走**真实翻译路径**（Anthropic → openai-chat），
 *     翻译本身会显著改变节点数 —— 早先直接发 OpenAI 格式的合成测试因此全部误通过。
 *   · ⚠ 而且**形状会影响边界**：同一份内容，合成的 OpenAI 形状与引擎真实翻译产物的
 *     比例不同，边界能差约 2000。因此最终标定用的是「真引擎 + 假上游**捕获引擎实际发出的
 *     body**，再原样重放给真上游」——只有这样才能量到上游真正解析的那份 JSON。
 *
 * 最终实测边界（真实翻译路径，口径 = 标量值数 + 对象键数）：
 *       46152 → 通过 ；46452 → 被拒
 *
 * ⚠ 上游给的是"节点数"这个**不透明的内部计数**，各家实现不同、也可能随时改。
 * 因此这里采取"**宁可漏跳，不可误跳**"：判定线贴着**已被证明会失败**的下沿，
 *   · 绝不把一个**本来能成功**的请求跳过（那会凭空降低可用性）；
 *   · 代价只是少数刚好卡线的请求会漏跳（照旧发一次、吃 400 再 failover，
 *     行为不比改动前差，只是没省下那约 3.3 秒）。
 */
// ⚠ 2026-11 审计 s01：这是**标定基准**，不是"默认上限"，而且**不可覆盖**。
//
// 它只在一处被用到：providerJsonNodeBudget 里把"上游声明的 jsonNodeLimit"换算成判定线的
// 比例分母（声明 32768 = 用实测线本身）。所以它一变，**所有家的判定线就一起整体错位**：
//   · 设成 65536 → 声明 32768 的家判定线 = floor(46452 × 32768 / 65536) = 23226，
//     低于实测仍通过的 46152 → 23227–46152 这批本来能成功的请求会被整家跳过，直接违反
//     上面写死的"一切实测通过口径永不误跳"；
//   · 设成 16384 → 判定线 92904，永不跳过，这个特性对生产彻底失效。
// 旧实现把它读成 env（DSH_GW_JSON_NODE_LIMIT），名字听起来像"放宽上限"，实际是在挪标尺，
// 且没有任何用例设过它（测试都显式写 jsonNodeLimit: 32768），所以错了也没人发现。
// 要整体放宽请改各家的 jsonNodeLimit（按家、按比例，语义明确）；真要全局开关，
// 应该另立一个语义清楚的倍率并在使用处夹取，而不是复用这个基准。
const JSON_NODE_LIMIT_DEFAULT = 32768;

/**
 * ── 实测边界表：**请求体形状不同，边界就不同** ────────────────────────────────
 *
 * 标定方法（关键，踩过两次坑才定下来）：
 *   必须用「真引擎 + 假上游**捕获引擎实际发出的 body**，再原样重放给真上游」。
 *   · 合成请求测不出边界 —— 早先直接构造 openai-chat 请求打上游，结论与线上不符；
 *   · 只测一种形状也不够 —— 下面两条线相差约 2000，用同一条线必然有一侧吃亏。
 *
 * 每条线的含义：`passMax` = 实测**仍然通过**的最大口径；
 *              `rejectMin` = 实测**被拒绝**的最小口径。
 * 判定线取 `rejectMin`（跳过条件：口径 >= rejectMin），理由见下方注释。
 */
const JSON_NODE_LIMITS = {
  /**
   * 形状 A：Anthropic 客户端 → `anthropicToOpenAIRequest` → openai-chat。
   * **DSH / Claude Code 走的就是这条**，也是本次要修的那条（366 个工具 → 稳定 400）。
   */
  translated: { passMax: 46152, rejectMin: 46452 },
  /**
   * 形状 B：客户端本身就是 openai-chat，直接透传。
   * ⚠ 这条线来自**合成**请求（未能捕获到经引擎的该形状大请求），故取值偏保守。
   */
  passthrough: { passMax: 47884, rejectMin: 48384 },
};

/**
 * 判定线取 `rejectMin` 而不是 `passMax`，也不是两者的中点 —— 这是刻意的：
 *
 * 跳过条件 = `口径 >= rejectMin`，于是
 *   · 一切**实测通过**的口径（≤ passMax）都严格小于判定线 → **永不误跳**；
 *   · 一切**实测被拒**的口径（≥ rejectMin）都会被跳过 → 覆盖已知必失败区间；
 *   · 两者之间的未测区间 (passMax, rejectMin) 一律**放行**（宁可漏跳）——
 *     因为"没测过"不等于"会失败"，而误跳的代价是不可自愈的可用性损失。
 *
 * ⚠ 为什么不用"32768 ÷ 系数"这种推导：`jsonNodeFootprint` 是上游内部计数的**代理量**，
 *   代理比例随请求体结构而变，没有恒定系数。早期版本正是用 0.6808 推系数，结果推出
 *   48429 —— 比形状 A 的真实边界（46452）还高，导致**功能对生产场景完全失效**。
 *   现在的写法把判定线直接钉在实测证据上，任何人都能用同一方法复测。
 */
const JSON_NODE_SAFETY_NOTE = 'passMax/rejectMin 见 JSON_NODE_LIMITS；判定用 rejectMin';

/** 该家有效的本地判定线（按形状选取）。未配置 `jsonNodeLimit` → Infinity（不检查）。 */
function providerJsonNodeBudget(provider, shape) {
  const raw = provider && provider.jsonNodeLimit;
  if (raw === undefined || raw === null || raw === '') return Infinity;   // 未配置 → 不检查
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) return Infinity;                     // 显式不限
  const line = JSON_NODE_LIMITS[shape] || JSON_NODE_LIMITS.translated;
  // 按上游声明值**等比**缩放（声明 32768 = 用实测线本身；声明更大值则放宽）
  return Math.floor(line.rejectMin * (n / JSON_NODE_LIMIT_DEFAULT));
}

/**
 * 计算请求体的"本地节点口径"（标量值数 + 对象键数）。
 *
 * 为什么不直接用 `JSON.stringify(body).length`：
 *   字节数在实测中边界间隔宽达 6575 字节，而本口径只有 500 —— 后者能更紧地贴住真实边界，
 *   从而在"该跳的跳、不该跳的别跳"之间拿到更好的分辨力。
 *
 * 性能：这是**每个候选**都要付的成本，所以只遍历一次、不做任何分配。
 * 大请求体（约 70 万节点）实测在毫秒级，相对一次上游往返（数秒）可忽略。
 */
function jsonNodeFootprint(value) {
  let scalars = 0;
  let keys = 0;
  // 显式栈，避免深递归爆栈（真实请求里工具 schema 的嵌套深度可控但不可假设）
  const stack = [value];
  while (stack.length) {
    const cur = stack.pop();
    if (cur === null || typeof cur !== 'object') { scalars++; continue; }
    if (Array.isArray(cur)) {
      for (let i = 0; i < cur.length; i++) stack.push(cur[i]);
      continue;
    }
    for (const k in cur) {
      if (!Object.prototype.hasOwnProperty.call(cur, k)) continue;
      keys++;
      stack.push(cur[k]);
    }
  }
  return scalars + keys;
}

/**
 * 该家允许的**本地口径**上限 —— **只在显式配置时才检查**（opt-in）。
 *
 * ⚠ 默认「不检查」，这不是保守起见，而是**实测结论**：本改动初次实现时默认对所有
 * 供应商生效，随后逐家探测发现 —— 只有 commandcode 有节点数上限，
 * 而 x666 / muyuan.do / aihubmix.com **能吃下 140012 个节点（2.83 MB）的请求并回 200**，
 * 即它们实际上没有这个限制。对这类家套用任何阈值都是**纯粹的误跳**（把本来能成功的
 * 请求跳过），正是本实现最想避免的损害。故改为 opt-in：只有**已知有上限**的家才配。
 *
 * 实测依据（探测方式：直接向各家发超大请求，看是否回 node-count 类错误）：
 *   · commandcode  → 47612 节点即回 400 `JSON node count cannot exceed 32768`
 *   · x666 / muyuan.do / aihubmix.com → 140012 节点仍 200（无此限制）
 *   · 其余家因网络/端点原因未能判定（见 _scratch/probe-*.cjs）
 *
 * 配置：`providers[].jsonNodeLimit`（数字，单位=**上游节点数**，语义与上游报的 32768 一致）
 *   · 不写        → **不检查**（默认；绝大多数家没有这个限制）
 *   · 写正数      → 启用检查，按**比例**换算成本地阈值
 *   · 写 0/负数   → 等同不写（显式表达"这家不限"）
 *
 * 换算用**比例**（`判定线 = 实测 rejectMin × 声明上限 / 32768`）而不是另立系数，
 * 让这个数字与实测证据**同源**，不必维护第二个魔法数
 *（早期版本正是另立了 JSON_NODE_SCALE 并用 passMax 推阈值，推出 48429 —— 比形状 A 的
 *  真实边界 46452 还高，导致功能对生产场景完全失效，已废弃）。
 */

/** 该家是否启用了这项检查（供调用方跳过无谓的遍历开销）。 */
function providerChecksJsonNodes(provider) {
  const raw = provider && provider.jsonNodeLimit;
  if (raw === undefined || raw === null || raw === '') return false;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0;
}

/** 该家有效的节点上限（**上游口径**，仅用于日志展示）。 */
function providerJsonNodeLimitForLog(provider) {
  const raw = provider && provider.jsonNodeLimit;
  if (raw === undefined || raw === null || raw === '') return '未配置';
  const n = Number(raw);
  return (!Number.isFinite(n) || n <= 0) ? '不限制' : n;
}

/**
 * 该请求体是否**会被这家上游拒绝**（估算，宁可漏跳不可误跳）。
 *
 * `shape` 取 'translated'（Anthropic→chat，DSH 那条）或 'passthrough'（客户端本就是
 * openai-chat）—— 两条线的实测边界不同，必须分开判，详见 JSON_NODE_LIMITS。
 */
function exceedsJsonNodeBudget(body, provider, shape) {
  const budget = providerJsonNodeBudget(provider, shape);
  if (!Number.isFinite(budget)) return false;   // 该家未启用检查（默认）
  try {
    return jsonNodeFootprint(body) >= budget;
  } catch (_) {
    return false;   // 估算失败绝不影响转发（安全侧）
  }
}

/**
 * 一次客户端请求内，对「上游自己忙」429 的**重试总次数**。
 *
 * 为什么默认 2（而不是 1）：实测该免费模型的成功率约 1/3，单次重试只能把整体拉到 ~55%，
 * 用户仍会频繁撞失败；2 次重试可到 ~70%。代价是失败路径多等 2×400ms（可忽略），
 * 且**只有**命中"上游自己忙"这一窄判据时才会发生，不影响正常限流/欠费的处置。
 * 想更保守可设 DSH_GW_429_MAX_RETRIES=1，想更激进可调大（不建议超过 3：会拖长失败路径）。
 */
const INLINE_429_MAX_RETRIES = (() => {
  const n = Number(process.env.DSH_GW_429_MAX_RETRIES);
  return Number.isFinite(n) && n >= 0 ? Math.min(5, Math.floor(n)) : 2;
})();

/**
 * 把 fetch 的异常链压成一行可读文本（undici 的网络错误 message 恒为 "fetch failed"，
 * 真正原因在 cause 链里：ECONNRESET / ENOTFOUND / UND_ERR_SOCKET / 代理连接失败…）。
 */
function describeFetchError(e) {
  if (!e) return '';
  const parts = [];
  let cur = e.cause;
  let depth = 0;
  while (cur && depth < 3) {
    const t = cur.code || cur.errno || cur.message || String(cur);
    if (t) parts.push(String(t));
    cur = cur.cause;
    depth++;
  }
  return [...new Set(parts)].join(' < ');
}

/**
 * 判断本次 fetch 失败是不是**我们自己的超时**中止的，并给出可直接落盘的一句话。
 *
 * 为什么值得单独一个函数：undici 在 abort 时抛的 message 恒为
 * `This operation was aborted`，与"上游/代理真的把连接掐了"**完全同形**。
 * 旧实现只记这一句，于是日志里 17 条一模一样的行既看不出是我们主动放弃的、
 * 也看不出超时阈值是多少、更看不出等了多少毫秒 —— 而这三件事恰好是判断
 * "上游慢" / "请求根本没发出去" / "阈值配太小" 的全部依据。
 *
 * 判据用 `signal.aborted`（我们自己的 controller）而不是 message：
 * 只有我们这条 timer 触发过，controller 才会是 aborted。返回 null 表示不是超时。
 */
function describeAbortIfOurs(e, opts) {
  const o = opts || {};
  const aborted = !!(o.signal && o.signal.aborted);
  const msg = String((e && e.message) || '');
  if (!aborted && !/aborted|AbortError/i.test(msg)) return null;
  const parts = ['超时'];
  if (o.timeoutMs) parts.push(`阈值 ${o.timeoutMs}ms`);
  parts.push(`已等 ${o.elapsedMs == null ? '?' : o.elapsedMs}ms`);
  // 等到的时长明显小于阈值 → 不是"慢"，是别的东西把它掐了（代理/上游主动断开），
  // 这两种情况的处置完全不同（调大阈值 vs 换线路），必须在日志里分开。
  if (o.timeoutMs && o.elapsedMs != null && o.elapsedMs < o.timeoutMs * 0.9) {
    parts.push('（**未到阈值就被中止**：多为代理/上游主动断开，调大阈值无用）');
  }
  return { text: parts.join('，'), isOurs: aborted, early: !!(o.timeoutMs && o.elapsedMs != null && o.elapsedMs < o.timeoutMs * 0.9) };
}

/**
 * 是否"瞬时网络层错误"（值得原地重试一次）。
 * 排除我们自己的超时中止（AbortError）：那类失败重试只会把等待翻倍。
 */
function isTransientNetError(e) {
  if (!e) return false;
  const msg = String(e.message || '');
  if (e.name === 'AbortError' || /aborted/i.test(msg)) return false;
  if (/fetch failed|socket|network|ECONN|EPIPE|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR/i.test(msg)) return true;
  let cur = e.cause;
  let depth = 0;
  while (cur && depth < 4) {
    const code = String(cur.code || cur.errno || '');
    if (TRANSIENT_NET_CODES.has(code)) return true;
    cur = cur.cause;
    depth++;
  }
  return false;
}

/* ---------------- 规则 1（2026-10-14）：代理不可用 → 该家自动切直连 ----------------
 * 用户场景：供应商配了走代理，但 clash 没启动 / 节点不可用 → 旧行为是"所有走代理的家一起挂"，
 * 只能等重启引擎才恢复。
 *
 * 关键实证（本机三段实验，写在 tests/gateway.test.js 的注释里）：Node 的 EnvHttpProxyAgent
 * **每个请求都重读 process.env.NO_PROXY** —— ① NO_PROXY 空 → ECONNREFUSED；
 * ② 运行期把该 host 加进去 → 立刻直连成功；③ 再清空 → 又失败。
 * 所以"运行期按 host 切直连"不需要重启引擎，也不需要自定义 dispatcher
 *（零依赖约束下本来就拿不到 undici 的 Agent）。
 *
 * 触发判据是**两个条件同时成立**：走代理的请求失败了 **且** 该上游**直连可达**。
 * 只判"代理不可用"是不够的：被墙的上游直连本来就必然失败，拿它当判据会把好家误判成死家。
 */
const PROXY_PROBE_MS = envMs('DSH_GW_PROXY_PROBE_MS', 2500);
const PROXY_RESTORE_PROBE_MS = envMs('DSH_GW_PROXY_RESTORE_PROBE_MS', 60_000);
/** 2026-11 审计 s05-④：「走代理时失败、但直连可达」的 host 多久才给代理**一次**重试机会。 */
const PROXY_RESTORE_RETRY_BASE_MS = envMs('DSH_GW_PROXY_RESTORE_RETRY_MS', 30 * 60_000);
const PROXY_RESTORE_RETRY_MAX_MS = 2 * 60 * 60_000;
/** 启动时注入的 NO_PROXY 原值。运行期直连清单在它之上**追加**（每次重写都由它重建，幂等）。 */
const BASE_NO_PROXY = String(process.env.NO_PROXY || process.env.no_proxy || '');
const runtimeDirectHosts = new Map();   // host -> { at, reason, port, retryAt, retryMs }
/** host -> 下次重试的退避时长（跨"交还代理→又判失败"保留，才能真的翻倍；见 maybeRestoreProxy）。 */
const runtimeDirectBackoff = new Map();
let runtimeDirectProbedAt = 0;

/**
 * 本进程的代理状态（v1.8.2）：宿主 gateway-manager 会注入 NODE_USE_ENV_PROXY=1 +
 * HTTP(S)_PROXY + NO_PROXY；这里只做**可见性**，便于 /health 与日志一眼看清
 * "到底走没走代理、哪些域名直连"。排障时不必再去翻宿主的 app.log。
 */
function proxyStatus() {
  const env = process.env;
  const url = env.HTTPS_PROXY || env.https_proxy || env.HTTP_PROXY || env.http_proxy || '';
  const noProxy = env.NO_PROXY || env.no_proxy || '';
  // ⚠ 必须抹掉 URL 里的 `user:password` 再外露。
  //
  // 这个对象会进**免鉴权**的 `/health`（watchdog 要用它自检，不能加鉴权），
  // 而代理 URL 是**应用自己注入**的（gateway-manager 允许配 `http://user:pw@host:port`），
  // 实测（2026-10-09 安全审计 V2）带 userinfo 的代理会**原文**出现在 /health 里 ——
  // 任何本机进程读一次 /health 就拿到了代理口令。
  // 只保留"走不走代理 + 哪个 host:port"，口令换成 ***。
  let shown = url || null;
  if (url) {
    try {
      const u = new URL(url);
      if (u.username || u.password) {
        u.username = u.username ? '***' : '';
        u.password = '';
        shown = u.toString();
      }
    } catch { shown = '<无法解析的代理 URL>'; }
  }
  return {
    url: shown,
    noProxy: noProxy || null,
    envProxy: env.NODE_USE_ENV_PROXY === '1',
    // 规则 1：运行期因"代理不可用但直连可达"被切成直连的 host（见 switchHostToDirect）。
    // 放进 /health 是为了让界面能说清"为什么某几家没走代理"，而不是让人去猜。
    runtimeDirect: runtimeDirectHosts.size ? [...runtimeDirectHosts.keys()] : null,
  };
}

/** host 是否命中 NO_PROXY 清单（精确或后缀——实测 `tencent.com` 命中 copilot.tencent.com）。 */
function hostInNoProxy(host, noProxy) {
  const h = String(host || '').toLowerCase();
  if (!h) return false;
  for (const raw of String(noProxy || '').split(',')) {
    const e = raw.trim().toLowerCase().replace(/^\./, '').replace(/^\*\./, '');
    if (!e) continue;
    if (h === e || h.endsWith('.' + e)) return true;
  }
  return false;
}

/**
 * 网络错误归因（v1.8.2）。2026-09-16 19:19–19:23 事故：clash 的 7890 端口没在监听，
 * 网关所有上游请求（含 workbuddy）在 12–31ms 内 ECONNREFUSED——undici 报的是**代理地址**
 * 连不上，可日志里只有 "fetch failed"，于是熔断器写"保护上游账号"，把环境问题记成上游故障。
 * 这里在"本进程走代理且该域名不在 NO_PROXY"时补一句人话，直接指向代理。
 */
function proxyHintFor(url, causeText) {
  // 只在**确实拿到连接层错误码**时才提示代理（ENOTFOUND/证书类错误与代理无关，别误导）。
  // 2026-09-17 修正：旧判断写成"causeText 存在才校验"→ causeText 为空时无条件放行，而
  // AbortError（我方 60s 超时 / 客户端取消）的 cause 链恰好为空 → 把"超时"误报成"代理未运行"
  // （当天实测 6 次，误导排查方向）。现在必须非空且命中连接层错误码。
  if (!causeText || !/ECONNREFUSED|ECONNRESET|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_CONNECT_TIMEOUT/i.test(String(causeText))) return '';
  const st = proxyStatus();
  if (!st.url) return '';
  let host = '';
  try { host = new URL(url).hostname; } catch (_) { return ''; }
  if (hostInNoProxy(host, st.noProxy)) return '';
  return `（本进程走代理 ${st.url}：ECONNREFUSED/ECONNRESET 极可能是**代理未运行**（Clash 退出/切换节点/重启中），不是上游故障；请检查代理，或在网关配置里把该域名加入 noProxy 直连）`;
}
// R2 防封：catalog 探测失败后的冷却期（30s 内不重试探测，防请求风暴触发风控）
const CATALOG_FAIL_COOLDOWN_MS = 30_000;
let LOG_PATH = process.env.DSH_GATEWAY_LOG || path.join(APP_DIR, 'logs', 'gateway.log');

/* ---------------- logging ---------------- */
const LOG_MAX_BYTES = 5 * 1024 * 1024; // 日志轮转上限 5MB（修复 G3：防止长期运行磁盘膨胀）
/**
 * 轮转时保留几份历史文件（`gateway.log.1` / `.2` / `.3`）。
 * 与宿主 `src/logger.js` 的 `KEEP_FILES = 3` 同口径 —— 同一个产品里两套日志
 * 用两种轮转策略，用户找日志时会被搞糊涂。
 */
const LOG_KEEP_FILES = 3;

/* 日志时间口径（时区可移植性修复，2026-09-11）：
 * 旧版 localStamp 用 getHours() 等**系统时区**字段；把绿色目录复制到一台时区为 UTC 的
 * 电脑（镜像/克隆的 Windows 很常见）后，网关日志比北京时间早 8 小时，与宿主 app.log 的
 * 口径也可能不一致，排查时序会误导。现在缺省固定北京时区（UTC+8），与机器设置无关；
 * DSH_LOG_TZ 可覆盖：local|system（跟随系统）或 ±HH:MM。
 * 注：网关是零依赖单文件（会被解包到 data\gateway\ 单独运行），故这里内联同一套逻辑
 *（与 src/timestamp.js 语义一致，改动时两边必须同步）。 */
function logTzOffsetMin() {
  const v = String(process.env.DSH_LOG_TZ || '').trim().toLowerCase();
  if (v === 'local' || v === 'system') return null;
  const m = /^([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(v);
  if (m) { const mins = Number(m[2]) * 60 + Number(m[3] || 0); return m[1] === '-' ? -mins : mins; }
  return 480;   // 缺省：北京时间
}
const LOG_TZ_MIN = logTzOffsetMin();

// 时间戳：YYYY-MM-DD HH:mm:ss.SSS（口径见上）
function localStamp(d) {
  const t = d || new Date();
  const p = (n, w) => String(n).padStart(w, '0');
  const x = LOG_TZ_MIN === null ? t : new Date(t.getTime() + LOG_TZ_MIN * 60000);
  const Y = LOG_TZ_MIN === null ? x.getFullYear() : x.getUTCFullYear();
  const Mo = (LOG_TZ_MIN === null ? x.getMonth() : x.getUTCMonth()) + 1;
  const D = LOG_TZ_MIN === null ? x.getDate() : x.getUTCDate();
  const H = LOG_TZ_MIN === null ? x.getHours() : x.getUTCHours();
  const Mi = LOG_TZ_MIN === null ? x.getMinutes() : x.getUTCMinutes();
  const S = LOG_TZ_MIN === null ? x.getSeconds() : x.getUTCSeconds();
  const Ms = LOG_TZ_MIN === null ? x.getMilliseconds() : x.getUTCMilliseconds();
  return Y + '-' + p(Mo, 2) + '-' + p(D, 2) + ' ' + p(H, 2) + ':' + p(Mi, 2) + ':' + p(S, 2) + '.' + p(Ms, 3);
}

/**
 * 日志写入。
 *
 * 两条纪律（都有过事故）：
 *  ① 换行必须转义 —— 消息里带**客户端可控**的内容（model 名、URL 路径、上游错误体…），
 *     不转义的话一条请求就能**伪造出完整的日志行**（含伪造时间戳与级别）。
 *     实测（2026-10-09 安全审计 V5）：`model: "nope\n[2026-10-09 00:00:00.000] breaker OPEN: ALL 失败（401）"`
 *     → 一次请求写出 3 行日志，中间那行看起来完全像网关自己记的。
 *     宿主侧的 logger.js:161 早就有这条转义并写明了理由，引擎这份一直漏着。
 *     顺带也挡住"超长单行日志"的磁盘写放大（16MB 的 model 名会变成一条 16MB 的日志行）。
 *  ② 轮转必须是**轮转**，不是清空（2026-10-25 第八轮审计 R8-4）。
 *     旧实现 `fs.writeFileSync(LOG_PATH, '')` 把 5MB 历史直接抹掉 —— 而出问题之后
 *     想回看的恰恰就是那段被抹掉的日志。排障取证是日志存在的第一理由，
 *     "防磁盘膨胀"不能以删掉唯一证据为代价。现在与宿主 `src/logger.js` 同口径：
 *     rename 成 `.1`，旧 `.1`→`.2`、`.2`→`.3`，只留 3 份。
 *     另外原来**每条日志**都跑一次 `statSync`（全文件 259 个 log() 调用点，
 *     转发热路径上每次都要一次 syscall）；现在按 10 秒节流，与宿主同一套做法。
 */
let lastRotateCheck = 0;
let rotateFailed = false;
function rotateLogIfNeeded() {
  const now = Date.now();
  if (now - lastRotateCheck < 10_000) return;   // 每 10 秒最多查一次（与宿主 logger.js:131 同口径）
  lastRotateCheck = now;
  let size = 0;
  try { size = fs.statSync(LOG_PATH).size; } catch { return; }   // 文件还不存在
  if (size < LOG_MAX_BYTES) return;
  try {
    for (let i = LOG_KEEP_FILES - 1; i >= 1; i--) {
      const from = `${LOG_PATH}.${i}`;
      const to = `${LOG_PATH}.${i + 1}`;
      try { if (fs.existsSync(from)) fs.renameSync(from, to); } catch { /* 单个历史文件挪不动不该挡住主轮转 */ }
    }
    fs.renameSync(LOG_PATH, `${LOG_PATH}.1`);
    rotateFailed = false;
  } catch (e) {
    // ⚠ 轮转失败**必须说出来**。静默失败会让上限形同失效、日志无上限增长，
    // 而用户完全不知道 —— 通常原因是文件被杀软/索引器/网盘客户端锁住。
    // 只在第一次失败时记一条（避免刷屏），且直接写文件而不是走 log()（否则递归）。
    if (!rotateFailed) {
      rotateFailed = true;
      try {
        fs.appendFileSync(LOG_PATH, `[${localStamp()}] [WARN] 日志轮转失败（${e && e.message ? e.message : e}）：`
          + 'gateway.log 可能持续增长，请检查该文件是否被其它程序占用。\n');
      } catch { /* 连这条都写不进去就只能放弃了 */ }
    }
  }
}

/**
 * 日志写入路径是否已经修过（`ensureLogDir` 成功 / 尝试过）。
 * s02-④：见下面 log() 的一次性 stderr 提示。
 */
let logDirReady = false;
let logWriteFailed = false;

/**
 * 确保 LOG_PATH 的**目录**存在（2026-11 审计 s02-④）。
 *
 * 旧实现全文没有 mkdir：独立运行时 LOG_PATH 是 `<APP_DIR>/logs/gateway.log`，
 * 而 `logs/` 目录**从来没人创建** → 每条日志的 appendFileSync 都是 ENOENT，
 * 被 log() 的 `catch { /* ignore *\/ }` 静默吞掉。于是"网关一条日志都没有"，
 * 用户排查时最先做的事（看日志）永远拿不到任何信息，也没有任何地方提示原因。
 *
 * ⚠ 只做一次（失败也记一笔，不重试）：LOG_PATH 在 main 里可能被 `--log` 改掉，
 *   所以调用点必须放在 LOG_PATH **最终确定之后**（见 main），不能只在模块顶部调。
 * @returns {boolean} 目录是否可用
 */
function ensureLogDir() {
  if (logDirReady) return true;
  logDirReady = true;   // 只尝试一次：目录不可写时不该每条日志都打一次 syscall
  try {
    fs.mkdirSync(path.dirname(LOG_PATH), { recursive: true });
    return true;
  } catch (e) {
    try {
      process.stderr.write(`[gateway] 无法创建日志目录 ${path.dirname(LOG_PATH)}：${e && e.message ? e.message : e}`
        + ' → 本进程的日志不会落盘（网关仍可正常工作）。\n');
    } catch (_) { /* stderr 也没有就算了 */ }
    return false;
  }
}

function log(msg) {
  const line = `[${localStamp()}] ${String(msg).replace(/[\r\n\u2028\u2029]+/g, '\\n')}`;
  try {
    ensureLogDir();
    rotateLogIfNeeded();
    fs.appendFileSync(LOG_PATH, line + '\n');
  } catch (e) {
    // s02-④：**第一次**写不进去必须说出来（一次），不能整片静默。
    // 259 个调用点，不能每次都写 —— 那会用 stderr 把宿主日志刷爆。
    if (!logWriteFailed) {
      logWriteFailed = true;
      try {
        process.stderr.write(`[gateway] 日志写入失败（${LOG_PATH}）：${e && e.message ? e.message : e}`
          + ' → 后续日志将只尝试、不再重复提示。\n');
      } catch (_) { /* ignore */ }
    }
  }
  if (process.env.DSH_GATEWAY_VERBOSE === '1') process.stdout.write(line + '\n');
}

/* ---------------- config ---------------- */
// 顶层 argv 工具：--config / --log 等（服务启动与 write-dsh 共用）
/**
 * `--flag` 是否出现在 argv 里（不管有没有值）。
 * 与 argvGet 配合用来区分"没传这个开关"和"传了但没给值"—— 后者必须报错退出，
 * 不能静默带着默认路径继续跑（2026-11 审计 s02-⑤）。
 */
function argvHas(flag) {
  return process.argv.includes(flag);
}

/**
 * 取 `--flag` 后面的值。
 *
 * ⚠ 2026-11 审计 s02-⑤：**必须校验下一个 token 看起来像值**。旧实现只判
 * `i + 1 < length`，于是 `model-gateway.mjs --log`（漏写路径）会把**下一个开关**当路径，
 * 或干脆返回 undefined 让调用方静默回落到默认值 —— 用户以为"我已指定日志写到某处"，
 * 实际在写别处；`--config --port 3091` 更会把 `--port` 当配置路径，然后报一句
 * "配置无法加载"，把"参数写错了"讲成"配置文件坏了"。以 `-` 开头的一律不认作值。
 */
function argvGet(flag) {
  const i = process.argv.indexOf(flag);
  if (i < 0) return undefined;
  const v = process.argv[i + 1];
  if (v === undefined || v === '' || v.startsWith('-')) return undefined;
  return v;
}

function defaultConfig() {
  return {
    port: 3091,
    apiKey: 'dsh-gateway-change-me',
    providers: [
      {
        id: 'example-provider',
        baseURL: 'https://example.com/v1',
        apiKey: 'sk-xxxxxxxx',
        models: ['deepseek-v4-flash'],
        priority: 1,
        enabled: true,
      },
    ],
  };
}

function loadConfig() {
  if (!fs.existsSync(CONFIG_PATH)) {
    // ⚠ 2026-11 审计 s02-①：这一段**必须在自己的 try 里**。
    //
    // 旧实现在 try 之外（下面的 try 从 JSON.parse 才开始），而调用点 main 也没 try →
    // `--config <已存在文件>\gateway.config.json` 这种（父路径是个文件）会让 mkdirSync 抛
    // ENOTDIR，异常冒泡到模块级的 uncaughtException 处理器 —— 那个处理器只 log、不设退出码、
    // 不 exit，而此后事件循环里没有任何句柄 → Node 以 **exit 0 自然退出**，
    // stdout/stderr 一个字节都没有。这正是 M13 修掉的"闪退查不出根因"的第二条入口。
    //
    // ⚠ 也不能"复用下面那个 try"：那里的 catch 会把写入失败说成 invalid config，
    //   而文件其实根本还没写出来，提示会指向完全错误的方向。
    try {
      fs.mkdirSync(path.dirname(CONFIG_PATH), { recursive: true });
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(defaultConfig(), null, 2), 'utf8');
    } catch (e) {
      // 必须走 stderr：log() 自己也可能静默（见 s02-④），而这里恰恰是最需要被看到的一条。
      const detail = `${e && e.code ? e.code + ' ' : ''}${e && e.message ? e.message : e}`;
      try {
        console.error(`[gateway] 无法创建配置模板 ${CONFIG_PATH}：${detail}`);
      } catch (_) { /* stderr 也不可用就只剩退出码 */ }
      try { log(`config template write FAILED at ${CONFIG_PATH}: ${detail}`); } catch (_) { /* 忽略 */ }
      // 可区分的失败标记：由 main 用专门文案 + 非 0 退出码上报（不能与"解析失败"共用出口）
      return { __error: 'config-template-write-failed', detail };
    }
    log(`config template created at ${CONFIG_PATH} — edit it, then restart the gateway`);
    console.log(`[gateway] config template created: ${CONFIG_PATH}`);
    // 2026-11 审计 s02-③：**必须与"解析/校验失败"区分开**。
    // 旧实现这里与下面 catch 共用 `return null`，于是"首次运行、模板刚写好"被 main 报成
    // "配置无法加载（…）→ 进程退出码 2"：stdout 说创建成功、stderr 说配置坏了，自相矛盾。
    return { __created: true };
  }
  try {
    const cfg = JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
    LOADED_CFG = cfg;   // 供模块级辅助函数使用（见 LOADED_CFG 的说明）
    if (!Array.isArray(cfg.providers)) throw new Error('providers must be an array');
    // R25（审计修复）：port 兜底——手改配置缺/坏 port 时 listen(undefined) 会随机端口
    const p = Number(cfg.port);
    if (!Number.isInteger(p) || p < 1 || p > 65535) {
      log(`config port invalid (${cfg.port}), falling back to 3091`);
      cfg.port = 3091;
    }
    // Anthropic 缓存断点的全局开关（'auto' 默认开；'off' 完全不动请求体）。
    // 放在这里而不是当参数传：forward() 的签名里没有 cfg（见 CACHE_BREAKPOINT_MODE 注释）。
    if (cfg.cacheBreakpoints !== undefined) CACHE_BREAKPOINT_MODE = cfg.cacheBreakpoints;
    // 规则 3（2026-10-14 用户确认）：**模型级**冷却的次数/时长可配置 —— 缺省 3 次 / 30 分钟。
    // ⚠ 只作用于模型级；供应商级（鉴权/欠费、连接未建立）沿用各自已调优的时长，不受这里影响。
    // env 优先于配置文件（便于测试与应急：配置文件被改坏时冷却不会因此失效）。
    if (cfg.breaker && typeof cfg.breaker === 'object' && !Array.isArray(cfg.breaker)) {
      const th = Number(cfg.breaker.threshold);
      if (!process.env.DSH_GW_MODEL_BREAKER_THRESHOLD && Number.isFinite(th) && th >= 1) {
        MODEL_BREAKER_THRESHOLD = Math.min(100, Math.floor(th));
      }
      const cd = Number(cfg.breaker.cooldownMs);
      if (!process.env.DSH_GW_MODEL_BREAKER_COOLDOWN_MS && Number.isFinite(cd) && cd >= 1000) {
        MODEL_BREAKER_COOLDOWN_MS = Math.min(24 * 3600_000, Math.floor(cd));
      }
      log(`模型级冷却：连续 ${MODEL_BREAKER_THRESHOLD} 次失败 → 仅该模型冷却 ${fmtMs(MODEL_BREAKER_COOLDOWN_MS)}`
        + '（该家其它模型不受影响；供应商级冷却不受此配置影响）');
    }
    return cfg;
  } catch (e) {
    log(`config parse error: ${e.message}`);
    console.error(`[gateway] invalid config: ${e.message}`);
    return null;
  }
}

/* ---------------- upstream catalog cache ---------------- */
const catalogCache = new Map(); // providerId -> { models:Set, ts }

/**
 * 从上游目录学到的"上下文窗口"表：providerId -> { ctx: Map<upstreamId, number>, ts }。
 *
 * 为什么要单独一张表（不复用 catalogCache）：两者的**刷新节奏**完全不同。
 * 模型列表是路由正确性的一部分（60s TTL 合理）；上下文窗口只是排序提示，
 * 学到一次就能长期用，而探测本身可能很慢（实测 x666 2.7s / muyuan.do 3.0s /
 * opencode 3.2s / aihubmix 3.2s）。按 60s 刷会让慢家每 60 秒被打一次，纯属浪费。
 *
 * ⚠ 只收**上游明确给出**的值。实测 15 家里只有 3 家（commandcode / sensenova / amd）
 * 的 `/models` 带 `context_length`，其余 12 家只回 `{id,object,created,owned_by}` ——
 * 那些家永远学不到，`windowOf` 也就永远返回 0（= 不可知 = roomy 不动作）。
 * 这正是 README「参数拿不到就留空，不编数字」原则在路由侧的落地。
 */
const catalogMetaCache = new Map();

// 学到一次就记 30 分钟。窗口是模型属性，不是运行时状态 —— 它不会在半小时内变。
const CATALOG_META_TTL_MS = 30 * 60_000;

// S1 轮询计数器：model -> 下次起始偏移（round-robin 路由模式用）
const rrCounters = new Map();

/* ---------------- OpenAI Responses 协议：会话/资源亲和性 ----------------
 * Responses 协议是**有状态**的：客户端拿到 response.id 后会用
 *   GET    /v1/responses/{id}
 *   DELETE /v1/responses/{id}
 *   POST   /v1/responses/{id}/cancel
 *   GET    /v1/responses/{id}/input_items
 * 以及 POST /v1/responses 带 previous_response_id 继续多轮。
 * 这些后续请求的 body 里**没有 model**（子路由连 body 都没有），无法按模型路由；
 * 而 response 对象只存在于**创建它的那家上游**——发错家必然 404。
 * 因此：创建成功后记下 id → providerId，后续请求优先回到原供应商；
 * 同时 previous_response_id 也用于把多轮对话钉在同一家（缓存命中/上下文一致）。
 * 容量有界（LRU 淘汰），避免客户端可控 id 造成无界增长。
 */
const RESPONSE_AFFINITY_MAX = 512;
const responseAffinity = new Map();   // responseId -> providerId

function affinitySet(id, providerId) {
  if (!id || !providerId) return;
  if (responseAffinity.has(id)) responseAffinity.delete(id);   // 重插 = 最近使用
  responseAffinity.set(id, providerId);
  while (responseAffinity.size > RESPONSE_AFFINITY_MAX) {
    const oldest = responseAffinity.keys().next();
    if (oldest.done) break;
    responseAffinity.delete(oldest.value);
  }
}

function affinityGet(id) {
  if (!id) return null;
  const pid = responseAffinity.get(id);
  if (!pid) return null;
  responseAffinity.delete(id);   // LRU 触碰
  responseAffinity.set(id, pid);
  return pid;
}

/* ---------------- 会话亲和（缓存友好，2026-10-08） ----------------
 * 动机：Anthropic 的 prompt cache 绑定在**上游账号**上。dsh-factory-provider 实测同一段前缀，
 * 不打 0% 命中、打好 99.79%；而缓存读 ×0.1、未缓存输入 ×1 —— 反复换家等于把缓存全部作废。
 * 本网关原本的 failover 是"这家失败换下一家"，但**下一轮请求仍按 priority 回到第一家**，
 * 于是一个发生过故障的会话会在两家之间来回跳，缓存永远热不起来（而且每次都要重付全量输入）。
 *
 * 与上面 Responses 亲和的分工（语义不同，所以用**独立的表**，混在一起早晚出错）：
 *   · Responses 亲和是"**必须**回去" —— response 对象只存在于创建它的那家，发错必然 404；
 *   · 会话亲和只是"**优先**回去" —— 纯粹为了缓存热度，任何一家都能服务，因此仍可 failover。
 *
 * 会话键怎么来（按可信度取，取不到就返回 null = 不做亲和，**绝不猜**）：
 *   ① Anthropic `metadata.user_id`（Claude Code 会发）/ OpenAI `user`
 *   ② 客户端显式给的信头 x-session-id / x-session-affinity / x-opencode-session
 *   ③ 兜底：哈希「模型 + system + 首条用户消息」—— 同一段对话的稳定前缀不变，跨轮稳定；
 *      客户端主动截断历史时会失效（退化成"本轮无亲和"，只影响命中率，不影响正确性）
 * 表里只存哈希不存原文：这张表会被客户端可控的内容填充，不该在里面留用户内容。
 */
const SESSION_AFFINITY_MAX = 512;
/** 兜底键（前缀哈希）的最低门槛：低于它没有值得保护的缓存，见 sessionKeyOf 的说明。 */
const SESSION_AFFINITY_MIN_TOKENS = 512;

/**
 * 会话亲和的**对话长度上限**（消息条数）；超过就主动放弃亲和。
 *
 * ## 为什么亲和需要上限（这条反直觉）
 *
 * 亲和的动机是"别让长前缀的缓存作废"，但上下文是**单调增长**的 ——
 * 于是被钉住的那一家要**反复接收越来越大的请求体**。请求体越大，上游越容易中途断连；
 * 断连触发重试，把一次本可正常完成的请求拖长，首字延迟随之翻倍。
 * 也就是说：**亲和本身会喂养它想避免的那个问题**。
 *
 * 实测数据（参照实现 workbuddy2api-hub 的 `wb_proxy.py:2292`，333 个请求）：
 * ```
 *   msgs <150    82 个请求   断连率  0.0%
 *   msgs 150-300 59 个请求   断连率  3.4%
 *   msgs 300-400 64 个请求   断连率  7.8%
 *   msgs 400-500 50 个请求   断连率 10.0%
 * ```
 * 它们取 400 为上限。我们取 **300**（7.8% 那一档之前）——
 * 因为我们代理的是 15 家形态各异的上游，取更保守的值更稳；
 * 且超过之后放弃亲和只是"少省一点缓存"，而继续钉住的代价是"请求可能被拖慢甚至失败"，
 * 两者不对称。
 *
 * ⚠ 这是**启发式**，不是精确阈值：不同上游的拐点不同。可用
 * `DSH_GATEWAY_AFFINITY_MAX_MSGS` 覆盖（设 0 关闭上限，恢复旧行为）。
 *
 * ⚠ 只作用于**会话亲和**。OpenCode 车道的 `x-opencode-session` 是上游**无条件要求**的头
 *（少了直接 400），绝不能受这里影响 —— 见 opencodeSessionId 的注释。
 */
const SESSION_AFFINITY_MAX_MSGS = (() => {
  const n = Number(process.env.DSH_GATEWAY_AFFINITY_MAX_MSGS);
  return Number.isFinite(n) && n >= 0 ? n : 300;
})();

/**
 * 请求里"对话条目"的条数（用于亲和上限）。
 * 兼容两种协议：chat 的 `messages[]` 与 Responses 的 `input[]`（可能是数组或字符串）。
 */
function conversationItemCount(body) {
  if (!body || typeof body !== 'object') return 0;
  const arr = Array.isArray(body.messages) ? body.messages
    : (Array.isArray(body.input) ? body.input : null);
  if (arr) return arr.length;
  // input 是字符串 → 单轮
  return typeof body.input === 'string' ? 1 : 0;
}

const sessionAffinity = new Map();   // sessionKey -> { pid, ts }

/** 取前 16 位十六进制（够用且不占内存；碰撞概率对本用途可忽略）。 */
function sha16(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex').slice(0, 16);
}

function sessionAffinitySet(key, providerId) {
  if (!key || !providerId) return;
  // 审计口径同 rrCounters：key 客户端可控 → 必须容量有界（LRU 淘汰）
  if (sessionAffinity.has(key)) sessionAffinity.delete(key);
  sessionAffinity.set(key, { pid: providerId, ts: Date.now() });
  while (sessionAffinity.size > SESSION_AFFINITY_MAX) {
    const oldest = sessionAffinity.keys().next();
    if (oldest.done) break;
    sessionAffinity.delete(oldest.value);
  }
}

function sessionAffinityGet(key) {
  if (!key) return null;
  const e = sessionAffinity.get(key);
  if (!e) return null;
  sessionAffinity.delete(key);   // LRU 触碰
  sessionAffinity.set(key, e);
  return e.pid;
}

/**
 * 只做**派生**，不设任何门槛。
 * @returns {{key:string, prefixTokens:number}|null} 取不到任何可用标识时返回 null。
 */
function deriveSessionKey(body, req) {
  if (!body || typeof body !== 'object') return null;
  const meta = body.metadata && typeof body.metadata === 'object' ? body.metadata.user_id : null;
  if (typeof meta === 'string' && meta.trim()) return { key: 'u:' + sha16(meta.trim()), prefixTokens: Infinity };
  if (typeof body.user === 'string' && body.user.trim()) return { key: 'u:' + sha16(body.user.trim()), prefixTokens: Infinity };
  const hdr = req && req.headers
    ? (req.headers['x-session-id'] || req.headers['x-session-affinity'] || req.headers['x-opencode-session'])
    : null;
  if (typeof hdr === 'string' && hdr.trim()) return { key: 'h:' + sha16(hdr.trim()), prefixTokens: Infinity };
  // 兜底：稳定前缀（system + 首条用户消息）。两者都取不到就没得派生。
  //
  // ⚠ 2026-11 审计 s03-②：**chat 协议的 system 在 `messages[]` 里，不在顶层 `body.system`**。
  // 旧实现只读顶层 `body.system`，于是 OpenAI/chat 形态的长会话（system 提示几千 token、
  // 全放在 messages[0]）算出 prefixTokens ≈ 首条用户消息那几十个 token → 永远够不到
  // SESSION_AFFINITY_MIN_TOKENS（512）→ **兜底键根本不生效**，会话亲和只剩"客户端显式给 id"那一档；
  // 而 Claude Code / OpenCode 都不会给。表现为"亲和基本没起作用"，日志里也看不出来。
  // 现在把首条 user **之前**的 system/developer 消息一并累加（Responses 的 `instructions` 同理）。
  // 只累加**首条 user 之前**的部分：那才是稳定前缀，之后再出现的 system 属于追加内容。
  let sys = typeof body.system === 'string' ? body.system
    : (Array.isArray(body.system)
      ? body.system.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('')
      : '');
  // Responses 协议的"系统提示"走顶层 instructions（与 chat 的 system 等价）。
  if (typeof body.instructions === 'string' && body.instructions) {
    sys = sys ? sys + '\u0000' + body.instructions : body.instructions;
  }
  const textOf = (c) => (typeof c === 'string' ? c
    : (Array.isArray(c)
      ? c.map((b) => (b && typeof b.text === 'string' ? b.text : '')).join('')
      : ''));
  let firstUser = '';
  const msgs = Array.isArray(body.messages) ? body.messages : (Array.isArray(body.input) ? body.input : []);
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    // 首条 user 之前的 system/developer 计入稳定前缀（见上方 s03-② 的说明）
    if (m.role === 'system' || m.role === 'developer') {
      const t = textOf(m.content);
      if (t) sys = sys ? sys + '\u0000' + t : t;
      continue;
    }
    if (m.role !== 'user' && m.role !== 'human') continue;
    firstUser = textOf(m.content);
    break;
  }
  if (!sys && !firstUser) return null;
  return {
    key: 'p:' + sha16(`${body.model || ''}\u0000${sys}\u0000${firstUser}`),
    prefixTokens: roughTokens(sys) + roughTokens(firstUser),
  };
}

/**
 * 会话键（给**会话亲和**用）。
 *
 * 兜底键只在"确实有值得保护的缓存"时才用。理由：亲和的**唯一动机**是别让长前缀的缓存作废；
 * 前缀本身就很短的会话没有可缓存的内容，用它做键只会带来副作用 —— 不相干的会话因为开头
 * 恰好相同而被绑到同一家，而且被钉住的那家再也不被尝试，其它家的熔断计数永远攒不够
 *（实测踩到："半开探测用短超时"用例因此不再触发 HALF-OPEN）。
 * 512 token 与 Anthropic 的最小可缓存长度同量级。
 *
 * ⚠ 这个门槛**只对亲和成立**。别拿它去给别的东西派生会话 id —— 见 opencodeSessionId。
 */
function sessionKeyOf(body, req) {
  const d = deriveSessionKey(body, req);
  if (!d) return null;
  if (d.prefixTokens < SESSION_AFFINITY_MIN_TOKENS) return null;
  // 对话太长 → 主动**放弃**亲和（见 SESSION_AFFINITY_MAX_MSGS 的注释）。
  // 对显式会话键（u:/h:）同样生效：问题出在"请求体被反复压给同一家"，
  // 与键是从哪来的无关。
  if (SESSION_AFFINITY_MAX_MSGS > 0) {
    const n = conversationItemCount(body);
    if (n > SESSION_AFFINITY_MAX_MSGS) {
      log(`会话亲和跳过：对话 ${n} 条 > 上限 ${SESSION_AFFINITY_MAX_MSGS}（长对话不再钉在同一家，见注释）`);
      return null;
    }
  }
  return d.key;
}

/**
 * OpenCode 免费档的**规范会话 id 形状**：`ses_` + 12 位小写 hex + 14 位 Base62。
 *
 * ## 那 12 位 hex 的真实判据（2026-10-19 逐位受控实测）
 *
 * 旧实现是 `'ses_' + sha16(...).slice(0,12) + hex` —— 形状对、正则能过，
 * 却恒被上游 403 `FreeTierError`，表现为"配了这条车道却永远不通"，
 * 日志里只有一句 403，极难定位。
 *
 * 上游把这 12 位当 `时钟 << 12 | 每毫秒计数器` 读，**但只校验低 12 位**：
 *
 *     counter=1              → 200 ✓      counter=63   → 200 ✓  （窗内上沿）
 *     counter=64             → 403 ✗      counter=2000 → 403 ✗  （越窗）
 *     时钟位全 0 + counter=1 → 200 ✓   ← **时钟位完全不校验**
 *     纯摘要派生的 12 位     → 403 ✗   （低 12 位是随机值，落窗概率约 1.5%）
 *
 * 所以真正要满足的只有一条：**低 12 位 ∈ [0, 63]**。
 * 真实时钟算法天然满足（计数器恒为 1），但"解回时钟要等于当前时间"并不成立 ——
 * `now(ms) * 4096` 早已超过 48 位，高位必然被截断（实测解回值是 1970 年附近的数）。
 * 插件 opencode2dsh 的注释在这一点上自相矛盾（一处说校验时钟，issue #62 说高 36 位不检查），
 * 实测支持后者。这里仍按上游生成器原样保留时钟位 —— "像真实客户端"比"刚好过闸"更稳。
 *
 * 计数器恒取 1 是刻意的：本网关是它自己会话的唯一写入方，
 * 维护"每毫秒计数器"只会白白增加状态。
 *
 * ⚠ 时钟部分**每个会话只能铸一次**（见下方 sessionMemo）：上游按会话聚合免费额度与
 * prompt cache，每次请求换一个 `ses_` 会把额度打光并 429，也会让缓存永远命中不了。
 */
const OPENCODE_SESSION_RE = /^ses_[0-9a-f]{12}[0-9A-Za-z]{14}$/;
const OPENCODE_BASE62 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/** 会话 id 记忆表上限（key = 对话信号）。有界，避免长跑进程无界增长。 */
const OPENCODE_SESSION_MEMO_LIMIT = 1024;
/** 对话信号 → 已铸的规范会话 id。见 opencodeCanonicalSessionId 的"时钟只铸一次"。 */
const opencodeSessionMemo = new Map();

/** 定宽 Base62（大端，左侧补零）。用于会话 id 的 14 位随机段。 */
function opencodeBase62Fixed(value, width) {
  let n = BigInt(value);
  const out = new Array(width);
  for (let i = width - 1; i >= 0; i--) {
    out[i] = OPENCODE_BASE62.charAt(Number(n % 62n));
    n /= 62n;
  }
  return out.join('');
}

/** 上游生成器的 12 位 hex：毫秒时钟 <<12 | 计数器，再按位取反，截 48 位。 */
function opencodeTimestampHex(now) {
  const current = BigInt(Math.trunc(Number(now) || Date.now())) * 0x1000n + 1n;
  return ((~current) & 0xffffffffffffn).toString(16).padStart(12, '0');
}

/**
 * 按会话信号铸一个规范会话 id（带记忆，见下方说明）。
 * 信号本身已经是规范形状时**原样放行** —— 保留上游的 prompt cache 亲和。
 */
function opencodeCanonicalSessionId(signal) {
  const sig = String(signal || '');
  if (OPENCODE_SESSION_RE.test(sig)) return sig;
  const hit = opencodeSessionMemo.get(sig);
  if (hit !== undefined) return hit;
  const sum = crypto.createHash('sha256').update('ses\u0000' + sig).digest();
  const session = 'ses_' + opencodeTimestampHex(Date.now())
    + opencodeBase62Fixed(BigInt('0x' + sum.subarray(6, 16).toString('hex')), 14);
  // 有界（FIFO 淘汰，非 LRU）：key 源自对话内容，长跑进程不能无界增长。
  // 淘汰的代价只是重铸一个 id → 损失一点缓存亲和，不影响正确性。
  if (opencodeSessionMemo.size >= OPENCODE_SESSION_MEMO_LIMIT) {
    const oldest = opencodeSessionMemo.keys().next();
    if (!oldest.done) opencodeSessionMemo.delete(oldest.value);
  }
  opencodeSessionMemo.set(sig, session);
  return session;
}

/**
 * OpenCode 车道的 `x-opencode-session`。
 *
 * ⚠ 与 sessionKeyOf **必须分开**：上游对这条头是**无条件**要求的，少了直接 403
 * FreeTierError（更早的版本是 400 MissingSessionID）。而 sessionKeyOf 带 512 token 门槛
 *（那是"值不值得钉缓存"的启发式），短对话（"你好"这种最常见的）会被它判成 null ——
 * 实测踩到：**四种短对话全部拿不到会话头**，等于把这条车道在真实用法上全废掉。
 *
 * 所以这里**永远返回一个 id**：优先按对话内容派生（同一对话跨轮稳定，上游才好做路由与缓存）；
 * 实在没有任何可用前缀时退化成**进程级常量**（所有会话共用一个 id —— 仍然满足上游，
 * 只是它的路由聚合度低一些，不会 403）。
 */
function opencodeSessionId(body, providerId) {
  const d = deriveSessionKey(body, null);
  return opencodeCanonicalSessionId(d ? d.key : `opencode-fallback\u0000${providerId || ''}`);
}

/**
 * 会话亲和是否启用。
 * 'auto'（默认）：failover 模式下开（正是缓存会来回失效的场景），round-robin 模式下关
 *（用户显式要分摊流量，亲和会跟它对着干）。
 */
function sessionAffinityEnabled(cfg) {
  const m = cfg && cfg.sessionAffinity;
  if (m === false || m === 'off') return false;
  if (m === true || m === 'on') return true;
  return !(cfg && cfg.routing === 'round-robin');
}

/** 从响应字节（JSON 或 SSE）里嗅探 Responses 的 response.id。
 * 三种形态，按可信度取：
 *   ① `"id":"resp_…"`（官方/new-api 惯例前缀，最可靠）
 *   ② SSE 的 `event: response.created` → `"response":{"id":"…"`（前缀不规范也认）
 *   ③ JSON 体里 `"id":"…","object":"response"`（明确声明 object 才认）
 * 只认这三类，避免把 output item 的 msg_/item/函数调用 id 误当成 response id。取不到返回 null。 */
const RESP_ID_RE = /"id"\s*:\s*"(resp[_-][A-Za-z0-9_-]{3,})"/;
const RESP_NESTED_ID_RE = /"response"\s*:\s*\{\s*"id"\s*:\s*"([A-Za-z0-9_.:-]{4,})"/;
const RESP_OBJECT_ID_RE = /"id"\s*:\s*"([A-Za-z0-9_.:-]{4,})"\s*,\s*"object"\s*:\s*"response"/;
function sniffResponseId(text) {
  if (!text || typeof text !== 'string') return null;
  const direct = RESP_ID_RE.exec(text);
  if (direct) return direct[1];
  const nested = RESP_NESTED_ID_RE.exec(text);
  if (nested) return nested[1];
  const obj = RESP_OBJECT_ID_RE.exec(text);
  return obj ? obj[1] : null;
}

const catalogInflight = new Map(); // providerId -> Promise（并发去重）

/* ---------------- V1/V2 防封：连续失败分级熔断 ----------------
 * 同一 provider 连续 N 次转发失败 → 熔断（期间路由跳过，不发任何上游请求）。
 * 分级（V2）：
 *  - 鉴权/业务拒绝（401/403）：长熔断 30 分钟——"Deposit required"类业务性
 *    拒绝非临时状态，重试无意义且徒增风控画像，等用户处理（充值/换key）后自然恢复
 *  - 网络错误/5xx：短熔断 5 分钟——可能是瞬时故障，较快半开试探
 * 冷却结束后半开（下一个请求允许试探一次），成功即清零计数。
 * 目的：上游临时风控/限流时，避免持续打点加剧封禁，保护账号。
 */
const BREAKER_THRESHOLD = 3;                    // 连续失败次数阈值
/** 熔断时长可用环境变量覆盖（缺省不变，仅用于测试/极端调试场景）。 */
function envMs(name, def) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : def;
}
const BREAKER_SHORT_MS = envMs('DSH_GATEWAY_BREAKER_SHORT_MS', 90_000);      // R20：短熔断 90 秒（网络错/5xx——
                                                // clash 抖动很常见，5 分钟误伤过大：全家熔断期间请求
                                                // 全部 404/503，用户以为网关坏了）
const BREAKER_LONG_MS = envMs('DSH_GATEWAY_BREAKER_LONG_MS', 30 * 60_000);  // 长熔断 30 分钟（401/403 业务拒绝）
/**
 * **配置类**失败的冷却时长（2026-11-12 审计 M15）。默认 10 秒。
 *
 * 判据见 `isModelWireUnsupported()`：上游明说"这个模型在这条线协议上不收 tools+推理"。
 * 这不是故障，是配置写错了 —— 用户改完 `api` 字段就该立刻能用。修复前它走故障阶梯
 * （首档 90 秒），且第 4 次请求会变成 503 说"network/upstream failures; restart the
 * gateway"，把"你有个字段填错"讲成"网络坏了"。
 *
 * 为什么不干脆不冷却：不记的话每条请求都先白打一发（实测 agentrouter 每次白等 4~6 秒，
 * 且失败请求照样计入上游的异常画像）。10 秒足够挡住"客户端重试风暴"，又不至于让用户
 * 改完配置还要干等一分半。
 */
const CONFIG_CLASS_COOLDOWN_MS = envMs('DSH_GATEWAY_CONFIG_CLASS_COOLDOWN_MS', 10_000);
// 2026-09-17 优化（实测事故：坏家长期霸占候选首位）：
//  ① 短熔断按"连续开闸次数"指数退避 90s→3m→6m→12m→24m→…（封顶见 BACKOFF_MAX）。
//     旧实现固定 90 秒：windhub 当天被放了 28 次探测、x666 12 次，每次都在用户请求路径上白等。
//  ② 半开探测用**短超时**（默认 10 秒，而不是 60 秒）：冷却到点后的那一次请求是在替全家人
//     试错，不该占满用户 60 秒（实测 14:35:05 探 x666 → 14:36:05 放弃 = 正好 60s → 再转
//     agentrouter 18s → 该请求 78.5s；同模型正常只要 14–26s）。
// 2026-10-13：上限 30 分钟 → 120 分钟。理由：一个**永不恢复**的死家每 30 分钟就被重新放行
// 一次探测，而"放行"是保底性质（必须保留，否则恢复后永远选不上），所以只能降低频率。
// 用户实测：h-e.top（priority=1）当天 9 次超时、18 次熔断跳过，20:34 冷却到点后又被选中，
// 这一次探测白等 60 秒（`dur=60009ms`）。提高上限后同一死家的探测频率降为 1/4。
const BREAKER_BACKOFF_MAX_MS = envMs('DSH_GATEWAY_BREAKER_BACKOFF_MAX_MS', 120 * 60_000);
const BREAKER_PROBE_TIMEOUT_MS = envMs('DSH_GATEWAY_BREAKER_PROBE_TIMEOUT_MS', 10_000);

/* 2026-09-23（审计 D1 修复）：半开探测名额的**兜底回收期**。
 * half-open 是"单飞"状态——占了名额的那个请求必须最终调用 breakerRecordFail 或
 * breakerRecordSuccess 之一才会释放。审计确认 forward() 里存在**漏释放的 early return**
 *（账户级失败交回账户池那一支）。一旦命中，该家就永久卡在 half-open：breakerIsOpen() 对任何
 * 请求都返回 true → 该家再也不会被选中，直到进程重启，而日志里只有满屏 `skip X (breaker …)`，
 * 用户完全无从判断。现在给 half-open 加时间兜底：超期仍未结算的探测名额视为"遗弃"，
 * 允许重新占用。这条兜底不依赖"把所有 return 都改对"——即使将来又漏一处也不会永久卡死。
 *（env 名刻意取短，避免自身被降敏成占位符而无法在源码里检索。） */
const BREAKER_STALE_MS = envMs('DSH_GW_BREAKER_STALE_MS', 180_000);

/* ---------------- 模型级冷却（2026-10-14 用户规则 2 / 3） ----------------
 * 现象：一家配了多个模型时，**一个**模型的毛病会把整家熔断，于是同家其它完全正常的模型
 * 也被 `skip X (breaker open)`。为此打的"不熔断该家"豁免补丁在本文件里已有 5 处，每处都要
 * 记得加 —— 这是设计层面的问题，不是补丁能解决的。
 *
 * 现在分两层：
 *   · **模型级**（本层）：provider × **逻辑模型**。超时、上游 4xx/5xx/429、模型不存在
 *     → 只冷却这一个模型。次数与时长**可配置**（默认 3 次 / 30 分钟，见下方 env 与
 *     loadConfig 里的 `breaker.threshold` / `breaker.cooldownMs`）。
 *   · **供应商级**（既有 breaker）：只在"与模型无关"的失败上记录 —— 鉴权/欠费（401/402/403）
 *     与"连接根本没建立"（DNS 失败/拒绝连接/代理不可用）。仍按既有阶梯退避（90s→…→2h）。
 *   路由与半开探测**两层都看**：任一层开着就跳过该候选。
 *
 * 为什么"超时"归模型级而不是"连接未建立"：实测事故里 amd 的慢模型（首字节 14s）把同家
 * 快模型（0.7s）一起熔断了 —— 那正是用户要避免的"连坐"。而连接被拒/DNS 失败与模型无关。
 *
 * 护栏（防"整家坏了却被当成 N 个模型分别失败"，那是本改造唯一的真实代价）：
 * 同一家在 5 分钟内有 ≥3 个**不同**模型相继冷却 → 判定为该家整体故障，直接冷却整家。
 */
function envInt(name, def) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : def;
}
/** 模型级冷却：连续失败次数阈值（默认 3，规则 3）。env 优先于配置文件（便于测试/应急）。 */
let MODEL_BREAKER_THRESHOLD = envInt('DSH_GW_MODEL_BREAKER_THRESHOLD', 3);
/** 模型级冷却时长（默认 30 分钟，规则 3）。⚠ 与供应商级不同：本层**不指数退避**（用户选择"可预期"）。 */
let MODEL_BREAKER_COOLDOWN_MS = envMs('DSH_GW_MODEL_BREAKER_COOLDOWN_MS', 30 * 60_000);
const MODEL_BREAKER_ESCALATE_MODELS = envInt('DSH_GW_MODEL_BREAKER_ESCALATE_MODELS', 3);
const MODEL_BREAKER_ESCALATE_WINDOW_MS = envMs('DSH_GW_MODEL_BREAKER_ESCALATE_WINDOW_MS', 5 * 60_000);
/** 供应商内"哪些模型最近被冷却过"（升级护栏用）。providerId -> [{ at, model }] */
const modelCooledLog = new Map();

/* 熔断状态机（审计修复 P2，本次）：closed / open / half-open
 * 旧版 breakerIsOpen() 带**副作用**（冷却到点即把 fails 重置、openUntil 清零），而同一个请求会
 * 调用它 2 次以上（预过滤 + 候选过滤）→ 冷却到点时 N 个并发请求**同时**判定"已恢复"，一起打向
 * 刚恢复（很可能仍然坏）的上游，正是熔断要避免的探测风暴/风控画像。
 * 新实现：
 *  - breakerIsOpen()  **纯读**（无副作用，可被同一请求任意次调用）：当前是否应跳过该 provider
 *  - breakerAcquire() 唯一的状态转换入口：forward() 准备发请求时调用；冷却到点才把状态推进到
 *    half-open 并**占用唯一一个**探测名额（单飞），抢占失败 = 本次不发任何上游请求
 *  - 探测失败 → 回 open（半开时不看阈值，立即回 open）；探测成功/上游正常应答 → closed
 * 保底性质（与旧实现一致，必须保住）：冷却到点必然放行一次探测 → 熔断**不会永久卡死**。
 */
const breaker = new Map();                      // providerId -> { state, fails, openUntil, opens }
/** 模型级冷却：`providerId\u0000逻辑模型` -> 同形状的状态。见上方"模型级冷却"注释。 */
const modelBreaker = new Map();
const MODEL_BREAKER_SEP = '\u0000';

/**
 * 模型级冷却表的**硬上界**（2026-10-25 第八轮审计修复）。
 *
 * 旧实现 `modelBreaker` 是**只增不减**的 Map：全文 0 处 `.delete(` / `.clear(`，
 * 也没有任何容量判断 —— 而键的右半边是 `model`，也就是**客户端可控的请求体字段**。
 * 客户端每报一个没见过的模型名，失败 3 次就在表里永久留下一条。
 *
 * 这与本文件自己反复写下的三条口径直接矛盾，属于"同一类问题只修了三处、漏了第四处"：
 *   · `:839`  responseAffinity —— "容量有界（LRU 淘汰），避免客户端可控 id 造成无界增长"
 *   · `:940`  sessionAffinity  —— 同上（SESSION_AFFINITY_MAX = 512）
 *   · `:3298` accountPool       —— ACCOUNT_POOL_MAX = 512 + 按 until 升序淘汰
 * 所以这里照抄同一套做法，不发明新口径。
 */
const MODEL_BREAKER_MAX = envInt('DSH_GW_MODEL_BREAKER_MAX', 512);
/**
 * 键里 model 的截断长度（与 accountPool 的 ACCOUNT_MODEL_KEY_MAX 同值）。
 * 键会被拼进 `[${model}]` 日志与 `noteModelCooled` 的升级护栏，超长 model 名
 * 既浪费内存又会把日志行撑爆（日志单行有写放大限制）。
 */
const MODEL_BREAKER_MODEL_MAX = 128;

/** 模型级冷却键。没有模型信息时返回 ''（调用方退回"只走供应商级"的旧行为）。 */
function modelBreakerKey(providerId, model) {
  const m = String(model || '').trim();
  if (!m || !providerId) return '';
  return String(providerId) + MODEL_BREAKER_SEP + m.slice(0, MODEL_BREAKER_MODEL_MAX);
}

/**
 * 给 `modelBreaker` 收口到硬上界。**只在记录失败时调用**（那条路径本来就在写表）。
 *
 * 淘汰顺序刻意分两轮，理由与 accountPool 一致 —— 直接清空会让所有正在冷却的模型
 * 立刻复活、又去撞刚把它们限流的上游：
 *   ① 先删"已经无用"的：已过冷却、且没有在途探测名额的条目（`state === 'closed'`）。
 *   ② 仍超上界 → 按**最近活动时间**升序淘汰（最该忘记的先走）。
 *
 * ⚠ 淘汰会丢掉条目的 `opens`（连续开闸次数），等于把该模型的退避阶梯打回第一档。
 *   这是有意取舍：`opens` 只影响"冷却多久"，而上界失效会让整张表无界增长 ——
 *   两害相权。而且只有超过 512 个不同模型键时才会发生，正常配置（15 家 / 54 条映射）
 *   离上界很远。
 */
function trimModelBreaker() {
  if (modelBreaker.size <= MODEL_BREAKER_MAX) return;
  const now = Date.now();
  for (const [k, b] of [...modelBreaker.entries()]) {
    if (!b || (b.state === 'closed' && now >= (b.openUntil || 0))) modelBreaker.delete(k);
  }
  if (modelBreaker.size <= MODEL_BREAKER_MAX) return;
  const recency = (b) => (b && (b.lastOkAt || b.lastNetFailAt || b.openUntil || 0)) || 0;
  const byAge = [...modelBreaker.entries()].sort((a, b) => recency(a[1]) - recency(b[1]));
  let dropped = 0;
  for (let i = 0; i < byAge.length && modelBreaker.size > MODEL_BREAKER_MAX; i++) {
    modelBreaker.delete(byAge[i][0]);
    dropped += 1;
  }
  if (dropped > 0) {
    log(`modelBreaker 超过上界 ${MODEL_BREAKER_MAX}，已按最近活动时间淘汰 ${dropped} 条`
      + '（键里的 model 是客户端可控字段，不设上界会无界增长）');
  }
}

/**
 * 把"上游模型 ID"折回**逻辑模型名**。
 *
 * 为什么必须折：路由筛候选用的是**逻辑名**（selectCandidates 里 `e.as === model`）。
 * 若失败记在上游 ID 上（如 `qwen3.8-flash-next-262k`），而路由按 `qwen3.8-flash` 查冷却，
 * 冷却就永远命中不了 —— 表现为"冷却记了但完全没用"，且日志里看不出哪里不对。
 */
function logicalModelOf(provider, model) {
  const m = String(model || '').trim();
  if (!m || !provider) return m;
  try {
    for (const e of modelEntries(provider)) if (e.up === m) return e.as || m;
  } catch (_) { /* 取不到映射时按原值 */ }
  return m;
}

/**
 * 空名 tool_use 告警计数器（2026-09-17）：见 anthropicToOpenAIRequest 里的去重日志。
 */
let emptyToolUseDropHits = 0;

/**
 * thinking 回传需求"学习"标记（2026-09-17 优化）。某些上游（实测 agentrouter/air-outer）对
 * "带 tool_use 但缺 thinking 块"的 assistant 轮回 400/500，网关补一次空占位即可通过。旧实现
 * **每次请求都要先失败一次**才知道（当天实测 13 次白打上游；失败调用上游通常照样计费）。
 * 现在记住"该家需要补位"，后续请求首次就带上。命中即记、成功不撤销（结构需求是稳定属性）。
 */
const thinkingPassbackProviders = new Set();

/**
 * 「该家需要客户端身份仿真」的学习标记（2026-10-11）。
 *
 * 有些中转按**请求头指纹**做准入：只放行 AI 编码 CLI，拦掉浏览器与通用 HTTP 客户端。
 * 实测 agentrouter（本机）：
 *   默认 Node 头 / Chrome / curl / python → HTTP 401 `unauthorized client detected`
 *   Claude Code 头 / Codex 头            → **HTTP 200 通过**
 *
 * 也就是说它拦的是**请求头**，不是 TLS —— 而本引擎早就有 claude/codex 仿真档。
 * 旧实现遇到这种拒绝只熔断该家、并写一句"本程序运行在 Node 上无法伪装指纹，这是已知上限"，
 * **对这类家是错的**：明明能过，只是没人替用户试一次。
 *
 * 现在：命中一次 → 用 Claude Code 仿真**重试一次** → 成功就记住该家，
 * 后续请求首次就带仿真（与 thinkingPassbackProviders 同一套学习模式）。
 * 命中即记、成功不撤销（准入规则是稳定属性）。
 */
const clientSimulationProviders = new Set();
/**
 * 上游"**不支持** extended thinking"的学习标记（2026-09-17）。实测 amd/GLM-5.3-Flash 会拒收顶层
 * `thinking` 参数（客户端按模型推理档位自动带上）→ SSE 首事件报 `"thinking" is not supported`。
 * 命中一次即记住该家：后续请求**首次就剥掉** thinking，不再白失败一轮（与 thinkingPassbackProviders 对称）。
 * 不想等学习、或想强制某家永不发 thinking，可在配置里写 `quirks: ["drop-thinking"]`。
 */
const thinkingUnsupportedProviders = new Set();

/**
 * 已经为哪些供应商记过"剥离 thinking"那一行（2026-10-29）。
 * 剥离本身是**预期行为**，每请求记一次只会把日志刷成一片警告色（用户据此报"一直在报错"）。
 */
const thinkingDropLogged = new Set();

/** 该家是否应去掉顶层 thinking 参数：已学习，或显式声明了 drop-thinking quirk。 */
function shouldDropThinking(provider) {
  return thinkingUnsupportedProviders.has(provider.id) || providerQuirks(provider).has('drop-thinking');
}

/**
 * 去掉顶层 `thinking` 参数（上游明确说不支持时）。返回 { body }，本来就没有则返回 null。
 * 只动**顶层参数**：历史消息里的 thinking 内容块属于"回传结构"，与此无关，不在此处处理。
 */
function stripThinkingParam(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !('thinking' in body)) return null;
  const out = { ...body };
  delete out.thinking;
  return { body: out };
}

/** 去掉 thinking 后的"复活重试"（4xx 与 SSE 首事件两种错误形态共用）；返回新 Response 或 null。 */
async function retryWithoutThinking(provider, upstreamPath, upstreamHeaders, body, timeoutMs) {
  const stripped = stripThinkingParam(body);
  if (!stripped) return null;
  thinkingUnsupportedProviders.add(provider.id);   // 先学习：即使本次重试也失败，下次首次就剥掉
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    // 免费车道：重试请求也必须抹掉 undici 补的 sec-fetch-mode（详见 freebuffExactDispatcher）
    const dispatcher = isFreebuffProvider(provider) ? await freebuffExactDispatcher() : null;
    return await fetch(upstreamUrlFor(provider, upstreamPath), {
      method: 'POST', headers: upstreamHeaders, body: JSON.stringify(stripped.body), signal: c.signal,
      dispatcher: dispatcher || undefined,
    });
  } catch (e) {
    log(`upstream ${provider.id} 去 thinking 重试失败: ${e.message}`);
    return null;
  } finally { clearTimeout(t); }
}

/**
 * 「客户端指纹被拒」→ 换 Claude Code 身份仿真**重试一次**（2026-10-11）。
 *
 * 与 `retryWithoutThinking` 同一套模式：**先学习、再重试** ——
 * 即使本次重试也失败，后续请求首次就带仿真，不再白挨一次 401。
 *
 * 只改**仿真身份头**，请求体原样（指纹拒绝与 body 无关）。
 * 返回新的 Response，失败返回 null（调用方按原逻辑熔断该家）。
 */
async function retryWithClientSimulation(provider, upstreamPath, upstreamHeaders, body, timeoutMs, opts) {
  clientSimulationProviders.add(provider.id);   // 先学习
  const sim = claudeClientHeaders(LOADED_CFG || {});
  const merged = { ...upstreamHeaders };
  // 只覆盖仿真身份相关的头；认证头（authorization / x-api-key）保持调用方给的
  for (const k of Object.keys(sim)) {
    const lk = k.toLowerCase();
    if (lk === 'authorization' || lk === 'x-api-key') continue;
    dropHeaderCI(merged, lk);
    merged[k] = sim[k];
  }
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const init = { method: (opts && opts.method) || 'POST', headers: merged, signal: c.signal };
    if (body !== undefined && body !== null) init.body = typeof body === 'string' ? body : JSON.stringify(body);
    if (isFreebuffProvider(provider)) {
      const dispatcher = await freebuffExactDispatcher();
      if (dispatcher) init.dispatcher = dispatcher;
    }
    return await fetch(upstreamUrlFor(provider, upstreamPath), init);
  } catch (e) {
    log(`upstream ${provider.id} 客户端仿真重试失败: ${e.message}`);
    return null;
  } finally { clearTimeout(t); }
}

/** D1：半开探测名额是否已被"遗弃"（占用超过兜底期仍未调用 recordFail/recordSuccess）。纯读。 */
function probeSlotStale(b) {
  if (!b || b.state !== 'half-open') return false;
  return !!b.probeAt && (Date.now() - b.probeAt) > BREAKER_STALE_MS;
}

/* ---------------- 熔断状态机（两级共用同一套转移） ----------------
 * 状态：closed / open / half-open。两级（供应商级 breaker / 模型级 modelBreaker）的**转移逻辑
 * 完全一样**，所以只写一份 slot* 系列两边共用 —— 避免"同一逻辑两处实现→漂移"（本项目为此吃过
 * 多次亏）。区别只在**策略**：阈值、时长、以及是否指数退避。
 */

/** 纯读：这个状态槽当前是否应跳过（冷却中，或半开探测名额已被别的请求占用）。 */
function slotIsOpen(b) {
  if (!b) return false;
  if (b.state === 'open') return Date.now() < b.openUntil;   // 冷却中 → 跳过
  // D1：半开名额若已被占用且超过兜底期仍未结算 → 视为遗弃，放行新探测（否则永久卡死）
  if (b.state === 'half-open') return !probeSlotStale(b);    // 已有探测在途 → 其它并发请求跳过
  return false;                                              // closed
}

/** 半开探测放行（唯一的 open → half-open 转换点）。true = 可以发请求。 */
function slotAcquire(map, key, label, threshold) {
  const b = map.get(key);
  if (!b || !b.state || b.state === 'closed') return true;
  // D1：单飞——但"遗弃名额"（超过 BREAKER_STALE_MS 未结算）允许被回收，否则该家永久失联
  if (b.state === 'half-open' && !probeSlotStale(b)) return false;
  if (b.state !== 'half-open' && Date.now() < b.openUntil) return false;   // 冷却未到点（并发窗口内）
  if (b.state === 'half-open') {
    log(`breaker HALF-OPEN: ${label} 上一个探测名额已超期（${Math.round(BREAKER_STALE_MS / 1000)}s）未结算，回收后重新放行`);
  }
  b.state = 'half-open';
  b.probeAt = Date.now();                                    // D1：结算兜底的时间基准
  b.fails = Math.max(0, (threshold || BREAKER_THRESHOLD) - 1);   // 探测失败 → 立刻回到 open
  map.set(key, b);
  log(`breaker HALF-OPEN: ${label} 冷却到点，放行一次探测（single-flight）`);
  return true;
}

/** 交还/清零一个状态槽（成功，或"这不是该家的错"时释放名额）。**保留 opens** 让退避阶梯继续爬。 */
function slotRecordSuccess(b) {
  if (!b) return;
  // ⚠ **不要整条删除**。`opens`（连续开闸次数）存在这个条目里，而退避阶梯是
  // `base * 2**(opens-1)` —— 删掉条目就等于把阶梯历史清零。
  // 后果实测（2026-10-08 审计）：一个"3 次失败 → 冷却 → 探活成功 → 又 3 次失败"的
  // **抖动型坏家**永远停在第一档 90s；只有一路坏到底、中途一次都没成功的家才升到 30m。
  // 而抖动型恰恰是最该退避的那一类（反复打扰正在限流的上游）。
  b.fails = 0;
  b.state = 'closed';
  b.openUntil = 0;
  b.probeAt = 0;
  b.probeFull = false;      // 探测超时阶梯归零：该家已经能正常应答，下次探测从短阈值重新开始
  b.lastOkAt = Date.now();  // "最近一次确实应答过" —— upstreamSuspect() 靠它与 lastNetFailAt 比较
}

/**
 * 只交还探测名额：清 state/probeAt/probeFull，**既不动 lastOkAt 也不清 fails**。
 * 用于"这次失败不算该家的账，但也不能说它正常应答过"的早退分支（详见 breakerReleaseSlot）。
 *
 * ⚠ 绝不能清 fails：紧接着调用方往往还要 `breakerRecordFail(...)` 记这一次失败（规则 2 的
 * 模型级冷却），若这里先把 fails 抹回 0，计数就在每次"释放+记录"之间反复归零 → 攒不到阈值
 * （实测 ratetrap 用例：429 走了 4 次，模型级闸一次没开）。
 */
function slotRelease(b) {
  // ⚠ 2026-11 审计 s04-②：**只交还探测名额，绝不"顺手把闸关掉"**。
  //
  // 旧实现无条件 `b.state = 'closed'; b.openUntil = 0;`。而 breakerReleaseSlot 的注释说得很清楚：
  // 这类调用点是"这次失败不算该家的账"，也就是**这一发请求**不构成证据 ——
  // 它既不能证明该家已恢复（本来就没让 lastOkAt 动），更不能把**整个冷却期提前取消**：
  // 一个正在 open 冷却中的家，只要撞上一次"不算账"的早退分支（模型没提供 / 账户级 429 /
  // 上游把故障包成 4xx …）就会被当场放行，紧接着的候选就会去打一个刚被判定为坏的上游 ——
  // 那正是熔断要防的事。`closed` 的条目同样不该在此被"复位"（它本来就没有名额可交还）。
  if (!b || b.state !== 'half-open') return;
  b.state = 'closed';
  b.openUntil = 0;
  b.probeAt = 0;
  b.probeFull = false;
}

/**
 * 这次失败是否"与模型无关"（→ 应冷却**整家**）。判据（2026-10-14 用户确认）：
 *   · 鉴权/欠费/权限（401/402/403）——Key 坏、欠费、被封，换模型也一样；
 *   · **连接根本没建立**（网络层失败，且**不是我们自己的超时**）。
 * 为什么把"我们自己的超时"排除在整家之外：超时是"这家**对这个模型**慢/挂住"，正是用户要求
 * "只冷却该模型"的那一类（实测事故：amd 的慢模型把同家快模型一起熔断了）。
 */
function isProviderWideFailure(httpStatus, timedOutByUs) {
  if (httpStatus === 401 || httpStatus === 402 || httpStatus === 403) return true;
  if (!httpStatus) return !timedOutByUs;
  return false;   // 上游给了响应（4xx/5xx/429）→ 按模型级处理（护栏会兜住"整家都坏"的情形）
}

/**
 * 「**这个模型被下架/退役了**」——长得像整家 403，其实只针对一个模型。
 *
 * 2026-10-14 实测（commandcode 退役免费档）：
 *   `403 {"error":{"message":"The free Ling 3.1 Flash tier has been retired. Ling 3.1 Flash
 *                     is now a paid model — run /model and pick Ling 3.1 Flash
 *                     (inclusionai/ling-3.1-flash) to keep going.",
 *           "type":"permission_error","code":"FORBIDDEN"}}`
 * 旧实现按"鉴权/欠费/权限类 → 与具体模型无关 → 冷却**整家** 30 分钟"处理 ——
 * 于是 commandcode 上**其它仍然完全正常**的模型（deepseek-v4.1-flash / glm-5.3-flash …）
 * 被一起停用半小时。实测紧接着就是一片 `skip commandcode (breaker open)`，
 * 而那些模型直连 curl 都是 200。
 *
 * 判据收得很窄（必须**同时**满足），避免把真正的鉴权失败误判成"只是这个模型的问题"：
 *   · `permission_error` —— 明确是权限类；
 *   · 且正文把范围限定在某个模型（retired / now a paid model / pick <model> 之类）。
 * **不认**裸 403（`Forbidden` / `Authorization failed`）—— 那才是整家性问题。
 */
const MODEL_RETIRED_403_RE = /has\s+been\s+retired|now\s+a\s+paid\s+model|no\s+longer\s+(?:available|free|supported)|is\s+retired|pick\s+\S+\s+to\s+keep\s+going|model\s+is\s+not\s+available/i;

function isModelRetired403(detail) {
  const d = String(detail || '');
  if (!d) return false;
  if (!/permission_error/i.test(d)) return false;
  return MODEL_RETIRED_403_RE.test(d);
}

/** 人读时长（日志与断言都用它，保持一致） */
function fmtMs(ms) {
  return ms >= 60_000 ? Math.round(ms / 60_000) + ' 分钟' : ms + 'ms';
}

/** 纯读：两级任一开着 → 该候选当前不可用。model 缺省时只看供应商级（=旧行为）。 */
function breakerIsOpen(providerId, model) {
  if (slotIsOpen(breaker.get(providerId))) return true;
  const key = modelBreakerKey(providerId, model);
  return key ? slotIsOpen(modelBreaker.get(key)) : false;
}

/**
 * 发请求前占用探测名额（两级都要占）。
 * 顺序：先判模型级（更细的粒度，先判它就不必动供应商级名额），再逐级 acquire；
 * 若模型级抢不到，把供应商级**精确还原**到调用前的样子 —— 不能留下一个刚被推进到
 * half-open 的悬挂名额（那会让该家所有模型在 BREAKER_STALE_MS 内全被跳过）。
 */
function breakerAcquire(providerId, model) {
  const key = modelBreakerKey(providerId, model);
  if (key && slotIsOpen(modelBreaker.get(key))) return false;
  const pb = breaker.get(providerId);
  if (slotIsOpen(pb)) return false;
  const snapshot = pb ? Object.assign({}, pb) : null;
  if (!slotAcquire(breaker, providerId, providerId, BREAKER_THRESHOLD)) return false;
  if (key && !slotAcquire(modelBreaker, key, providerId + '[' + model + ']', MODEL_BREAKER_THRESHOLD)) {
    if (snapshot) breaker.set(providerId, snapshot); else breaker.delete(providerId);
    return false;
  }
  return true;
}

/** 供应商级记录：鉴权/欠费立即长熔断；连接类按连续开闸次数指数退避（既有语义，未改）。 */
function providerBreakerRecordFail(providerId, httpStatus, serverRetryMs, timedOutByUs) {
  const b = breaker.get(providerId) || { state: 'closed', fails: 0, openUntil: 0, opens: 0 };
  b.fails += 1;
  // 「最近一次连不上」的时间戳（只有网络类失败才更新：httpStatus 为空 = 根本没能拿到响应）。
  // 它是 upstreamSuspect() 的判据之一 —— 开过闸、且此后只有网络失败没有成功应答的家，
  // 下一次发请求前值得先做一次 TCP 预检。
  if (!httpStatus) b.lastNetFailAt = Date.now();
  // 探测超时阶梯的状态推进（详见 providerTimeoutMs 上方注释）：
  //   被短阈值掐掉的探测 → 下一次放行完整超时（否则"首字节 >PROBE 的慢家"永远无法恢复）；
  //   完整超时的探测仍失败 / 快速失败（连接被拒等）→ 回到短阈值（死家不再每次吃满完整超时）。
  const wasProbe = b.state === 'half-open';
  if (wasProbe) b.probeFull = (!!timedOutByUs && !b.probeFull);
  // V2b：401/403 业务性拒绝（鉴权失败/需充值/禁用）不会自愈——首次出现即长熔断 30 分钟，
  // 不必等连续 3 次（避免固定失败模式被风控画像）；网络错/5xx 仍按 3 次阈值短熔断
  const immediate = (httpStatus === 401 || httpStatus === 403);
  // half-open 探测失败必须回到 open（否则名额永远被占 → 熔断卡死），故不看阈值
  if (b.fails >= BREAKER_THRESHOLD || immediate || b.state === 'half-open') {
    const long = immediate;
    // 2026-09-17：网络/5xx 类短熔断按连续开闸次数指数退避（成功后 breakerRecordSuccess 清零 opens）
    b.opens = (b.opens || 0) + 1;
    const base = long ? BREAKER_LONG_MS : BREAKER_SHORT_MS;
    let ms = long ? base : Math.min(base * 2 ** (b.opens - 1), BREAKER_BACKOFF_MAX_MS);
    // 上游明确说了 Retry-After 就至少等那么久 —— 否则"刚被限流就回来接着打"，
    // 正是把短期限流升级成封禁的常见路径（真实客户端会遵循它）。
    if (serverRetryMs > 0 && !long) ms = Math.max(ms, Math.min(serverRetryMs, BREAKER_BACKOFF_MAX_MS));
    b.state = 'open';
    b.openUntil = Date.now() + ms;
    log(`breaker OPEN: ${providerId} 失败（${httpStatus || (timedOutByUs ? 'timeout' : 'network')}），熔断 ${fmtMs(ms)}`
      + `${long ? '（鉴权/欠费/权限类：与具体模型无关 → 冷却整家）'
        : `（第 ${b.opens} 次开闸，退避递增；上限 ${Math.round(BREAKER_BACKOFF_MAX_MS / 60_000)} 分钟）`}`
      + `${serverRetryMs > 0 ? '（已遵循上游 Retry-After）' : ''}（保护上游账号）`);
  }
  breaker.set(providerId, b);
}

/** 模型级记录（规则 2/3）：连续 N 次 → **只**冷却该模型，首档短冷却、反复开闸按指数退避到配置上限。
 *
 * `opts.configClass`（2026-11-12 审计 M15）：这次失败是**配置类**（例如该模型在这条线协议上
 * 不接受 tools+推理，上游回 400 并在措辞里给了答案）。这类错误的性质与"网络抖动/上游 5xx"
 * 完全不同：
 *   · 它**不会自己好**，要用户改配置；所以仍然要记、要冷却，否则每条请求都先白打一发
 *     （实测 agentrouter 每次白等 4~6 秒）；
 *   · 但它**不是故障**，冷却不该按 90 秒起跳的故障阶梯走 —— 用户改完配置后最多等 10 秒
 *     就能恢复，而不是 90 秒起步、越修越久；
 *   · 更要紧的是**文案**：修复前第 4 次请求变成 503 并说"network/upstream failures; restart
 *     the gateway"，把"你有一个字段填错了"讲成了"网络坏了"，用户根本不会去改配置。
 * 所以这一档用固定短冷却，并在条目上打 `configClass` + `configHint`，让 503 文案能把
 * 真正的原因带出来。 */
function modelBreakerRecordFail(providerId, model, key, httpStatus, serverRetryMs, timedOutByUs, opts) {
  const configClass = !!(opts && opts.configClass);
  const b = modelBreaker.get(key) || { state: 'closed', fails: 0, openUntil: 0, opens: 0 };
  b.fails += 1;
  if (!httpStatus) b.lastNetFailAt = Date.now();
  const wasProbe = b.state === 'half-open';
  if (wasProbe) b.probeFull = (!!timedOutByUs && !b.probeFull);
  if (b.fails >= MODEL_BREAKER_THRESHOLD || wasProbe) {
    b.opens = (b.opens || 0) + 1;
    // ⚠⚠ 2026-10-14 修正（用户报「ling-3.1-flash 调用失败 503」）：
    // 旧实现 `let ms = MODEL_BREAKER_COOLDOWN_MS;` —— **首次开闸就直接 30 分钟**。
    // 对**瞬时**故障（上游 429「temporarily unavailable, try again in a moment」/ 5xx / 网络抖动）
    // 这时长是灾难性的：上游 10 秒后就恢复，我们却把该模型锁死 30 分钟 ——
    // 该模型只有一家候选时，用户整轮任务直接死掉（实测 ling-3.1-flash 正是此形态）。
    //
    // 这也与**供应商级**熔断的既有设计不一致：那边早就分「短熔断（网络/5xx，90 秒）→
    // 指数退避 90s→3m→6m→12m→24m → 上限 30 分钟」。模型级照抄同一套阶梯：
    //   · 首次开闸 → BREAKER_SHORT_MS（90 秒），给上游一个恢复窗口；
    //   · 反复开闸 → 指数退避，直到用户在 `breaker.cooldownMs` 里设的上限（默认 30 分钟）。
    // 即 30 分钟仍是**上限**（用户规则 3 的语义不变），只是不再当"首档"用。
    // 每次冷却到点后半开探测自动放行一次 → 上游恢复后**最多 90 秒**就能重新用上。
    const ladder = Math.min(
      BREAKER_SHORT_MS * Math.pow(2, Math.max(0, b.opens - 1)),
      MODEL_BREAKER_COOLDOWN_MS,
    );
    let ms = ladder;
    // 配置类：固定短冷却，不走故障阶梯，也不理会上游给的 Retry-After
    //（那句 "retry in a moment" 是上游对故障的模板话术，对"字段填错"没有意义）。
    if (configClass) ms = CONFIG_CLASS_COOLDOWN_MS;
    else if (serverRetryMs > 0) ms = Math.max(ms, Math.min(serverRetryMs, MODEL_BREAKER_COOLDOWN_MS));
    b.state = 'open';
    b.openUntil = Date.now() + ms;
    if (configClass) {
      b.configClass = true;
      b.configHint = String((opts && opts.configHint) || '').slice(0, 200);
    } else {
      delete b.configClass;
      delete b.configHint;
    }
    log(`breaker OPEN: ${providerId}[${model}] 失败（${httpStatus || (timedOutByUs ? 'timeout' : 'network')}），`
      + `**仅该模型**冷却 ${fmtMs(ms)}（连续 ${b.fails} 次失败；第 ${b.opens} 次开闸`
      + `${b.opens > 1 && !configClass ? '，退避递增' : ''}；`
      + (configClass
        ? `**配置类**：改好配置后最多等 ${fmtMs(CONFIG_CLASS_COOLDOWN_MS)} 即可重试，不用重启网关。`
        : `规则：${MODEL_BREAKER_THRESHOLD} 次 → 上限 ${fmtMs(MODEL_BREAKER_COOLDOWN_MS)}。`)
      + `该家其它模型不受影响）`);
    // 护栏：多模型相继冷却 → 升级为整家。
    // ⚠ 2026-11 审计 s04-③：**配置类失败不计入**。护栏的语义是"这家整体坏了"，
    //   而配置类（该模型不支持这条线协议 / 字段填错）是**每个模型各自**的属性，
    //   3 个模型都写错同一个字段时，护栏会把"改 3 处配置"误判成"这家的网络/上游整体故障"，
    //   于是**整家**按故障阶梯冷却（90s 起、越修越久），把同家其它本来正常的模型一起停掉 ——
    //   而这正是本次改造要消除的连坐，只是换了个入口。
    if (!configClass) noteModelCooled(providerId, model);
  }
  modelBreaker.set(key, b);
  // 硬上界收口（2026-10-25 审计）：只在**写表**的这条路径上做，读路径（slotIsOpen 等）
  // 保持零副作用 —— 这是本文件熔断状态机的既定契约，不能为了清理而在读路径上删条目。
  trimModelBreaker();
}

/**
 * 升级护栏：同一家 ≥N 个**不同**模型在窗口内相继冷却 → 判定为该家整体故障，直接冷却整家。
 * 为什么需要它：模型级冷却的唯一真实代价是"整家坏了却被当成 N 个模型分别失败"，那会白打上游
 * N 倍（防封画像也要考虑）。这条护栏把它压回"最多多打 N 次"。
 */
function noteModelCooled(providerId, model) {
  const now = Date.now();
  const arr = (modelCooledLog.get(providerId) || []).filter((x) => now - x.at < MODEL_BREAKER_ESCALATE_WINDOW_MS);
  if (!arr.some((x) => x.model === model)) arr.push({ at: now, model });
  modelCooledLog.set(providerId, arr);
  if (arr.length < MODEL_BREAKER_ESCALATE_MODELS) return;
  modelCooledLog.delete(providerId);
  const b = breaker.get(providerId) || { state: 'closed', fails: 0, openUntil: 0, opens: 0 };
  b.fails = BREAKER_THRESHOLD;
  b.opens = (b.opens || 0) + 1;
  const ms = Math.min(BREAKER_SHORT_MS * 2 ** (b.opens - 1), BREAKER_BACKOFF_MAX_MS);
  b.state = 'open';
  b.openUntil = now + ms;
  breaker.set(providerId, b);
  log(`breaker OPEN: ${providerId} —— ${arr.length} 个不同模型在 ${Math.round(MODEL_BREAKER_ESCALATE_WINDOW_MS / 60_000)}`
    + ` 分钟内相继冷却（${arr.map((x) => x.model).join(', ')}）→ 判定为该家整体故障，冷却整家 ${fmtMs(ms)}`
    + '（"模型级冷却"的护栏：否则整家坏掉时会被当成 N 个模型分别失败、白打上游 N 倍）');
}

/**
 * 记一次失败。两级分工见"模型级冷却"注释。
 * @param {string} providerId
 * @param {number} httpStatus 0/undefined = 网络层（没拿到响应）
 * @param {number} serverRetryMs 上游 Retry-After
 * @param {boolean} timedOutByUs 这次失败是**我们自己的超时**掐掉的
 * @param {string} model 逻辑模型名（缺省 = 只记供应商级，= 旧行为）
 * @param {string} detail 上游响应体（可选）。**只用于一条判据**：识别"这个模型被下架了"的 403
 *   —— 那种 403 长得像整家鉴权失败，但实际只针对一个模型，不该把整家冷却 30 分钟
 *   （实测：commandcode 退役 ling 免费档，把同家 deepseek/glm 一起停了）。
 *   不传时行为与旧版完全一致（403 仍按整家处理），保证既有调用点语义不变。
 */
function breakerRecordFail(providerId, httpStatus, serverRetryMs, timedOutByUs, model, detail, opts) {
  // 2026-11 审计 s04-①：**只结算命中的那一级，另一级的半开探测名额就没人交还了**。
  //
  // breakerAcquire 会**两级都占**（供应商级 + 模型级各一个单飞名额）。而下面每条 return
  // 只让"被判定的那一级"走完 open 的转移，另一级停在 half-open：`probeAt` 不再更新、
  // `openUntil` 也不再更新 → slotIsOpen 对 half-open 返回 `!probeSlotStale`，
  // 于是**整家所有模型**在他家根本没事的情况下被跳过，直到 BREAKER_STALE_MS（180 秒）兜底回收；
  // 期间 503 文案还按 breakerCooldownSecs 报"~90s"，用户看到的与实际完全不符。
  // 所以每条 return 前都把**另一级**的探测名额交还（slotRelease 只清状态、不动 fails）。
  const releaseOtherLevel = (skipModel) => {
    if (skipModel) {
      const b = breaker.get(providerId);
      if (b && b.state === 'half-open') slotRelease(b);
      return;
    }
    const k = modelBreakerKey(providerId, model);
    if (!k) return;
    const mb = modelBreaker.get(k);
    if (mb && mb.state === 'half-open') slotRelease(mb);
  };
  if (isProviderWideFailure(httpStatus, timedOutByUs)) {
    // 例外：403 但属于"该模型被下架/退役" → 降级为**模型级**冷却，不连坐整家。
    if (httpStatus === 403 && model && isModelRetired403(detail)) {
      const key = modelBreakerKey(providerId, model);
      if (key) {
        modelBreakerRecordFail(providerId, model, key, httpStatus, serverRetryMs, timedOutByUs, opts);
        releaseOtherLevel(true);    // 模型级接过了这次失败 → 交还供应商级的探测名额
        return;
      }
    }
    providerBreakerRecordFail(providerId, httpStatus, serverRetryMs, timedOutByUs);
    releaseOtherLevel(false);       // 供应商级接过了 → 交还模型级的名额
    return;
  }
  const key = modelBreakerKey(providerId, model);
  if (key) {
    modelBreakerRecordFail(providerId, model, key, httpStatus, serverRetryMs, timedOutByUs, opts);
    releaseOtherLevel(true);        // 模型级接过了 → 交还供应商级的名额
    return;
  }
  // 拿到了"模型级失败"却没有模型信息 → 不能凭空放过，退回供应商级（宁可比规则更保守）
  providerBreakerRecordFail(providerId, httpStatus, serverRetryMs, timedOutByUs);
}

/** 上游确认正常 → 两级都清零（供应商级 + 该模型级）。**只有真正拿到正常响应时才该调它**。 */
function breakerRecordSuccess(providerId, model) {
  slotRecordSuccess(breaker.get(providerId));
  const key = modelBreakerKey(providerId, model);
  if (key) slotRecordSuccess(modelBreaker.get(key));
}

/**
 * 交还半开探测名额（**只清状态与失败计数，不更新 lastOkAt**）。
 *
 * 与 breakerRecordSuccess 的区别就一条，但是要害：`lastOkAt` 是
 * "这家**确实正常应答过**"的证据，upstreamSuspect() 靠它判断"开过闸、此后只有网络失败没有成功应答
 * → 下次发请求前先做 TCP 预检"。
 *
 * 2026-10-14 实测事故（用户报"deepseek-v4.1-flash 多次报错终止任务"）：
 * 十几个"这家没坏、只是这一发不算数"的早退分支（不提供该模型 / 账户级失败 / 上游侧故障被包成 4xx /
 * 软性渠道拦截…）全都调了 breakerRecordSuccess。它不只是"交还名额"，还会把
 * **`fails` 清零 + `lastOkAt` 设为现在**。后者导致预检判据永远为假（死家不再被预检）；
 * 前者更要命 —— 与**供应商级/模型级失败计数被交替清零**叠加后，一个真坏的家永远攒不到阈值。
 * 现场证据：amd 当天 **7 次失败（4×429 + 3×超时）、0 次成功、0 次熔断**，
 * 而每次请求都要先白等它 12 秒超时。
 */
function breakerReleaseSlot(providerId, model) {
  slotRelease(breaker.get(providerId));
  const key = modelBreakerKey(providerId, model);
  if (key) slotRelease(modelBreaker.get(key));
}

/* ---------------- 死家前置连通性检查（2026-10-13） ----------------
 * 现象（用户实测日志）：priority=1 的 h-e.top 连续 3 次超时 → 熔断 → 冷却到点后又排在首位，
 * 这一次半开探测把用户请求白等了 60 秒（`[call] … dur=60009ms`），最后 3.6 秒由备选服务。
 * 根因不是熔断阈值，而是**探测的成本全部落在用户请求路径上**：上游若是"连都连不上"的死家
 * （DNS 黑洞 / TCP 被丢包 / 端口关闭），我们却先花掉整个 HTTP 超时才判定失败 ——
 * 而 TCP 层几毫秒就能给出答案。
 *
 * 做法：只对**已知可疑**的家先做一次 TCP 预检，连不上就不发 HTTP 请求：
 *   · half-open（正在探测）→ 一定做；
 *   · 开过闸、且此后只有网络失败没有成功应答 → 做（覆盖"刚重启就撞上死家"的第一次请求）；
 *   · 其它（健康家）→ **不做**，绝不引入额外一次拨号延迟。
 *
 * 走代理时必须预检**代理**而不是上游：被墙的上游直连本来就必然失败，拿它当判据会把好家误判成
 * 死家（用户那台没装 Clash 的机器正是这个形态，见 gateway-manager.resolveProxy 的姊妹修复）。
 */
const UPSTREAM_PREFLIGHT_MS = envMs('DSH_GW_UPSTREAM_PREFLIGHT_MS', 4000);

/** 预检目标：走代理就检代理，否则检上游（命中 NO_PROXY 视为直连）。 */
function preflightTargetOf(baseURL) {
  let url = null;
  try { url = new URL(upstreamBase(baseURL)); } catch (_) { return null; }
  const st = proxyStatus();
  if (st.url && st.envProxy && !hostInNoProxy(url.hostname, st.noProxy)) {
    try {
      const p = new URL(st.url);
      return { host: p.hostname, port: Number(p.port) || (p.protocol === 'https:' ? 443 : 80), via: '代理 ' + st.url };
    } catch (_) { return null; }
  }
  return { host: url.hostname, port: Number(url.port) || (url.protocol === 'https:' ? 443 : 80), via: '直连' };
}

/** TCP 连通探测（只握手，不发任何数据；true = 端口可连）。 */
function tcpReachable(host, port, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let sock = null;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      try { if (sock) sock.destroy(); } catch (_) { /* 忽略 */ }
      resolve(ok);
    };
    try { sock = net.connect({ host, port }); } catch (_) { done(false); return; }
    sock.setTimeout(timeoutMs, () => done(false));
    sock.on('connect', () => done(true));
    sock.on('error', () => done(false));
  });
}

/** 该家（或该家的这个模型）是否"可疑到值得先做一次 TCP 预检"。纯读、无副作用。 */
function upstreamSuspect(provider, model) {
  const id = String((provider && provider.id) || '');
  const suspectOf = (b) => {
    if (!b) return false;
    if (b.state === 'half-open') return true;      // 正在探测：先确认连得上，别白等整个超时
    if (b.state !== 'closed') return false;        // open：根本轮不到发请求
    return (b.opens || 0) > 0 && (b.lastNetFailAt || 0) > (b.lastOkAt || 0);
  };
  // 模型级（规则 2 之后，超时/上游错误都记在这一层）
  const mk = modelBreakerKey(id, logicalModelOf(provider, model));
  if (mk && suspectOf(modelBreaker.get(mk))) return true;
  return suspectOf(breaker.get(id));
}

/** 可疑家的发请求前预检。返回 { ok, detail }；baseURL 解析不了时放行（交给正常路径报错）。 */
async function upstreamPreflight(provider) {
  const t = preflightTargetOf(provider && provider.baseURL);
  if (!t) return { ok: true, detail: '' };
  const t0 = Date.now();
  const ok = await tcpReachable(t.host, t.port, UPSTREAM_PREFLIGHT_MS);
  return { ok, detail: `${t.host}:${t.port}（${t.via}，${Date.now() - t0}ms，阈值 ${UPSTREAM_PREFLIGHT_MS}ms）` };
}

/* ---------------- 规则 1：代理不可用 → 该家切直连（状态见文件上方注释） ---------------- */

/** 本进程当前注入的代理 URL（未注入/未启用 → ''）。 */
function envProxyUrl() {
  const st = proxyStatus();
  return (st.url && st.envProxy) ? st.url : '';
}

/** 代理 host:port 是否可连（TCP）。没走代理时返回 true（不存在"代理不可用"）。 */
async function proxyReachable() {
  const url = envProxyUrl();
  if (!url) return true;
  let host = '';
  let port = 0;
  try {
    const u = new URL(url);
    host = u.hostname;
    port = Number(u.port) || (u.protocol === 'https:' ? 443 : 80);
  } catch (_) { return true; }
  return tcpReachable(host, port, PROXY_PROBE_MS);
}

/**
 * 把"运行期直连清单"写进 process.env.NO_PROXY。
 * 每次都从 **BASE_NO_PROXY 重建**（而不是在现值上追加）—— 否则恢复时清不干净，
 * 而且反复追加会让这个变量无限变长。
 */
function syncRuntimeNoProxy() {
  const merged = [BASE_NO_PROXY, ...runtimeDirectHosts.keys()].filter(Boolean).join(',');
  try {
    process.env.NO_PROXY = merged;
    process.env.no_proxy = merged;
  } catch (_) { /* 忽略 */ }
}

/**
 * 规则 1 的核心：这次请求走代理失败了，若该上游**直连可达** → 把它的 host 切成直连。
 * @returns {Promise<boolean>} true = 刚刚切了（调用方可以据此重试一次，那次就会走直连）
 */
async function switchHostToDirect(provider) {
  if (!provider || !provider.baseURL) return false;
  const st = proxyStatus();
  if (!st.url || !st.envProxy) return false;             // 本来就没走代理 → 无可切
  let up = null;
  try {
    const u = new URL(upstreamBase(provider.baseURL));
    up = { host: u.hostname, port: Number(u.port) || (u.protocol === 'https:' ? 443 : 80) };
  } catch (_) { return false; }
  if (!up.host || !up.port) return false;
  if (hostInNoProxy(up.host, st.noProxy)) return false;  // 已经是直连
  if (runtimeDirectHosts.has(up.host)) return false;     // 已经切过
  // 直连可达性用 **net.connect** 探测（node:net 不走 env 代理，是真直连）。
  const directOk = await tcpReachable(up.host, up.port, UPSTREAM_PREFLIGHT_MS);
  if (!directOk) {
    log(`[proxy] ${provider.id}：代理路径失败，但 ${up.host}:${up.port} **直连也不可达** → 不切换`
      + '（被墙的上游直连本来就必然失败；此时切直连只会把"代理坏"误判成"这家坏"）');
    return false;
  }
  const proxyOk = await proxyReachable();
  // 记下端口：maybeRestoreProxy 回切失败后要重探直连可达性（见下方 s05-④ 的说明）。
  // 退避时长从 runtimeDirectBackoff 取上一次的值（回切失败后翻倍，见 maybeRestoreProxy）。
  const retryMs = Number(runtimeDirectBackoff.get(up.host)) || 0;
  runtimeDirectHosts.set(up.host, {
    at: Date.now(), port: up.port, retryMs, retryAt: retryMs ? Date.now() + retryMs : 0,
    reason: proxyOk ? 'proxy-path-failed' : 'proxy-unreachable',
  });
  syncRuntimeNoProxy();
  log(`[proxy] ${provider.id}：${proxyOk ? '代理路径失败' : '代理不可达（TCP 连不上）'}但**直连可达**`
    + ` → 已把 ${up.host} 切成直连（规则 1）。本进程运行期直连 ${runtimeDirectHosts.size} 个 host，`
    + '代理恢复后会自动切回。');
  return true;
}

/* ---------------- 出口轮换（2026-10-20）----------------
 * 现场动机：`opencode` 免费车道今天 **0 成功 / 6 失败**，上游明确说
 *
 *   "free models aren't available from your current network because we've detected
 *    abusive traffic from this IP address... turn it off and try again"
 *
 * 也就是说：**免费车道是按出口 IP 判的**，一个 IP 被标记，整条车道归零。
 * 而 llm-gateway 原来只有一个静态 `proxy.url`，没有轮换 —— IP 一废就无解，
 * 只能等它冷却，或者手动改配置重启。
 *
 * 参照实现 mu-zi-lee/magpie-our-free-model 的 `src/egress.js` 做了「一个可切换出口」，
 * 并且会在健康检查遇到 429 时把节点判死、踢出轮换。这里取它的**核心思想**，
 * 但刻意不引入它那套 mihomo 子进程 + 订阅解析（那属于代理软件本身的能力，
 * 网关只该管"用哪个已存在的出口"）：
 *
 *   · 配置 `proxy.outlets` 给一组已存在的出口（http/https/socks5 均可，Node 支持 http(s)）
 *   · 失败时**先轮换出口**（换一个 IP），换不动了才退回原来的"切直连"（规则 1）
 *   · 被打掉的出口**冷却**一段时间（默认 10 分钟），期间不再选它
 *   · 全部因过被冷却 → 清空冷却重新来（宁可重试，也不要永久卡死）
 *
 * ⚠ 前提：本进程必须由宿主注入 `NODE_USE_ENV_PROXY=1`（Node 才认 env 代理）。
 *   该值在进程启动时读入，运行期改不了 —— 所以这里只校验并告警，不去伪造。
 */
const DEFAULT_OUTLET_COOLDOWN_MS = 10 * 60_000;
/** 出口列表（归一化后的 URL 字符串）。长度 ≤1 表示不做轮换。 */
let outletList = [];
/** 当前出口下标。 */
let outletCursor = 0;
/** 出口冷却表：url → 解冻时间戳。 */
const outletCooldown = new Map();
/** 出口冷却时长（可由 proxy.rotateCooldownMs 覆盖）。 */
let outletCooldownMs = DEFAULT_OUTLET_COOLDOWN_MS;

/** 把 outlets 配置归一化成字符串列表（容忍 `{id,url}` 对象形态与空值）。 */
function normalizeOutlets(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of list) {
    const url = String((item && typeof item === 'object' ? item.url : item) || '').trim();
    if (url && !out.includes(url)) out.push(url);
  }
  return out;
}

/**
 * 启动时由配置初始化出口列表；并把当前出口写进 env。
 *
 * ⚠ 配置里**既没有 `outlets` 也没有 `url`** 时，本函数**完全不碰 env**：
 *   那种情况下代理是宿主（gateway-manager）注入的，网关不该去清掉它。
 *   初版漏了这条，导致"没配 outlets 的用户"一启动就丢了 `HTTPS_PROXY`
 *   （既有测试 `/health 应暴露代理地址` 当场就红了）。
 *
 * ⚠ 2026-11 审计 s05-②：**只有 `proxy.outlets` 才算"本网关托管出口"**。
 *   旧实现把配置里的单个 `proxy.url` 也当成托管出口列表（`list = [url]`），于是
 *   `managed = list.length > 0` 恒为真 → `syncOutletEnv()` 必然执行 → 用配置里的那份 url
 *   覆盖宿主动态注入的 `HTTPS_PROXY`。真实后果不是"路由变了"（Node 的 EnvHttpProxyAgent
 *   在构造时就把 ProxyAgent 绑定了，运行期改 env 不改路由），而是**网关自己看到的与真实走的不一致**：
 *   `proxyStatus()` / 日志 / `/health` 显示的是那份死值，`proxyReachable()` 永远探错端口 ——
 *   排查时会被指向完全错误的方向。
 *   所以：`outlets` 空 → 完全不碰 env（`managed=false`），出口/代理状态对外一律读宿主注入的值。
 *
 * @returns {{count:number, active:string, activeRaw:string, envProxy:boolean, managed:boolean}}
 */
function initOutlets(proxyCfg, envProxyOn) {
  const explicit = normalizeOutlets(proxyCfg && proxyCfg.outlets);
  // 没有 outlets 时 outletList 就是**空**的：出口是宿主的，网关不参与调度。
  // 旧实现退化成 `[proxy.url]`，于是 rotateOutlet 会把"宿主注入的代理"当成第 0 个出口
  // 去改写 env —— 而 env 里的值本来已经是同一个，等于每次失败都往日志里写一条无效轮换。
  outletList = explicit.slice();
  const cd = Number(proxyCfg && proxyCfg.rotateCooldownMs);
  outletCooldownMs = (Number.isFinite(cd) && cd > 0) ? cd : DEFAULT_OUTLET_COOLDOWN_MS;
  outletCursor = 0;
  outletCooldown.clear();
  // 只有显式配了 outlets 才由本网关托管出口（见上方 s05-② 的说明）
  const managed = explicit.length > 0;
  if (managed) syncOutletEnv();
  // ⚠ 2026-11 审计 s05-①：`active` 会被**启动日志**直接打出来（startServer 的 listen 回调），
  //   而 log() 只转义换行、不做脱敏 —— 带 userinfo 的出口 URL 会以明文口令进 gateway.log。
  //   所以这里就地脱敏，并另给 `activeRaw` 供内部调度/比较使用（约定：只有内部代码读 activeRaw）。
  //   没配 outlets 时 `active` 报的是**宿主注入的代理**（已脱敏），否则 /health 会显示一个
  //   与真实网络路径无关的"直连"，排查时会把代理问题看成上游问题。
  const u = activeOutletUrl();
  return {
    count: outletList.length,
    active: u ? maskOutletUrl(u) : maskOutletUrl(proxyStatus().url || ''),
    activeRaw: u,
    envProxy: !!envProxyOn,
    managed,
  };
}

/** 当前生效的出口 URL（空串 = 直连）。 */
function activeOutletUrl() {
  return outletList.length ? (outletList[outletCursor] || '') : '';
}

/** 把"当前出口"写进 env。**每次都从 outletList 重建**，避免残留。 */
function syncOutletEnv() {
  const url = activeOutletUrl();
  try {
    if (url) {
      process.env.HTTPS_PROXY = url;
      process.env.HTTP_PROXY = url;
      process.env.https_proxy = url;
      process.env.http_proxy = url;
    } else {
      for (const k of ['HTTPS_PROXY', 'HTTP_PROXY', 'https_proxy', 'http_proxy']) delete process.env[k];
    }
  } catch (_) { /* 忽略 */ }
}

/**
 * 轮换到下一个可用出口（本次失败的那个进入冷却）。
 *
 * @param {object} provider 当前失败的家（只用于日志）
 * @param {string} reason   失败原因摘要
 * @returns {boolean} true = 真的换了（调用方可以据此重试一次）
 */
function rotateOutlet(provider, reason) {
  if (outletList.length < 2) return false;   // 单出口无可轮换
  // 2026-11 审计 s05-③：**本来就走直连**的上游不该触发轮换。
  //
  // 轮换改的是 process.env 里的出口代理，只对"经代理出去"的请求有意义。
  // 而 hostInNoProxy / switchHostToDirect 都保证过：命中 NO_PROXY 的 host 是直连的，
  // 它失败与出口无关（换哪个出口都一样），此时轮换只会白白把一个健康的出口打进冷却，
  // 并让日志把"这家坏了"讲成"出口坏了"。判据与 switchHostToDirect 保持一致（同用 hostInNoProxy）。
  const st = proxyStatus();
  let upHost = '';
  try { upHost = new URL(upstreamBase(provider && provider.baseURL)).hostname; } catch (_) { upHost = ''; }
  if (upHost && st.url && hostInNoProxy(upHost, st.noProxy)) {
    log(`[egress] ${provider && provider.id ? provider.id + ' ' : ''}失败（${String(reason || '').slice(0, 60)}）`
      + `：${upHost} 本来就走直连（NO_PROXY）→ 与出口无关，不轮换`);
    return false;
  }
  const now = Date.now();
  const failed = outletList[outletCursor];
  if (failed) outletCooldown.set(failed, now + outletCooldownMs);
  // 往后找第一个未冷却的
  let next = -1;
  for (let step = 1; step <= outletList.length; step++) {
    const i = (outletCursor + step) % outletList.length;
    const until = outletCooldown.get(outletList[i]) || 0;
    if (until <= now) { next = i; break; }
  }
  if (next < 0) {
    // 全部在冷却 → 清空并顺延一个（宁可重试，也不要永久卡死）
    outletCooldown.clear();
    next = (outletCursor + 1) % outletList.length;
    log(`[egress] 全部 ${outletList.length} 个出口都在冷却中 → 清空冷却重新轮换`);
  }
  outletCursor = next;
  syncOutletEnv();
  // ⚠ 日志同样要脱敏（H4 的第二个出口）：这行会进 gateway.log，而日志是给人看、
  //   会被贴进 issue 的。`short` 先 maskOutletUrl 再剥 scheme。
  const short = (u) => maskOutletUrl(u).replace(/^https?:\/\//, '');
  log(`[egress] ${provider && provider.id ? provider.id + ' ' : ''}出口失败（${String(reason || '').slice(0, 60)}）`
    + ` → 轮换：${short(failed) || '(直连)'}（冷却 ${Math.round(outletCooldownMs / 60_000)} 分钟）`
    + ` → 现在用 ${short(activeOutletUrl()) || '(直连)'}`);
  return true;
}

/**
 * 把带 userinfo 的出站 URL 抹成 `scheme://***@host:port`（2026-11-12 审计 H4）。
 *
 * `/health` 是**免鉴权**的（watchdog 自检要用，不能加鉴权），所以任何进 /health 的
 * 字符串都必须先脱敏。`proxyStatus()` 早就这么做了，但 `outletStatus()` 忘了 ——
 * 实测：配 `proxy.url = http://user:SuperSecret123@127.0.0.1:7890` 时，
 * `/health.proxy.url` 是 `http://***@…`（已掩），而 `/health.egress.active` 是
 * **明文 `SuperSecret123`**。本机任意进程读一次 /health 就拿到代理口令。
 *
 * 日志侧同样需要：rotateOutlet 的 `[egress] … 轮换：…` 行也会把带口令的 URL 写进
 * gateway.log，而 flash 会把日志给人看 / 贴出来排障。
 *
 * ⚠ 2026-11 审计 s05-⑤：**漏了 scheme 的写法完全没被脱敏**。
 *   `new URL('user:pw@127.0.0.1:7890')` 不抛异常 —— 它把 `user:` 当成了 scheme，
 *   username/password 都是空 → 直接 `return s` 原文返回。而 `proxy.outlets` 里写
 *   `user:pw@host:port` 是很自然的写法（浏览器/curl 都接受），一经 /health 或日志外露就是明文口令。
 *   所以这里补一条兜底：**只要串里有 `@` 而解析出来的 userinfo 为空，就按正则抹掉 @ 之前的部分**。
 */
function maskOutletUrl(u) {
  const s = String(u || '');
  if (!s) return '';
  try {
    const parsed = new URL(s);
    if (parsed.username || parsed.password) {
      parsed.username = parsed.username ? '***' : '';
      parsed.password = '';
      return parsed.toString().replace(/\/$/, '');
    }
    // 见上方 s05-⑤：`user:pw@host:port`（无 scheme）会被解析成"scheme=user:"，userinfo 为空。
    // 这里不能靠 URL 解析，只能用正则兜底。
    if (s.includes('@')) return s.replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^@/]*@/i, '$1***@');
    return s;
  } catch {
    // 解析不了就退化成"只保留 scheme://host 之后的部分"，宁可少显示也不要漏口令
    // ⚠ 正则里 scheme 段必须是**可选**（同上）：旧写法要求 `scheme://` 存在，裸 `user:pw@host` 漏网。
    return s.replace(/^([a-z][a-z0-9+.-]*:\/\/)?[^@/]*@/i, '$1***@');
  }
}

/** /health 与日志用的出口状态快照。 */
function outletStatus() {
  const now = Date.now();
  return {
    count: outletList.length,
    // ⚠ 对外只给脱敏后的 URL（见 maskOutletUrl）。调度仍用 outletList 原始值。
    // 没配 outlets 时退回宿主注入的代理（同样脱敏），否则 /health 会谎报"直连"。
    active: activeOutletUrl()
      ? maskOutletUrl(activeOutletUrl())
      : (proxyStatus().url ? maskOutletUrl(proxyStatus().url) : null),
    cooling: outletList
      .filter((u) => (outletCooldown.get(u) || 0) > now)
      .map((u) => ({ url: maskOutletUrl(u), remainMs: (outletCooldown.get(u) || 0) - now })),
  };
}

/**
 * 上游明确说"这个 **IP** 被滥用"时的判据。
 * 命中即说明**换出口才有意义**，重试同一个 IP 一定还是失败。
 *
 * ⚠ 判据必须**窄**。初版把「请求被拦截」也算了进来，结果和 WorkBuddy 的 11128
 *   （displayMsg.zh = 「请求被拦截，请重新发送」）撞车 —— 那条是账户/角色问题，
 *   换出口毫无用处，还会把 11128 的正确提示顶掉（既有用例当场红了）。
 *   所以这里只保留**明确指向 IP/网络**的措辞。
 */
const IP_BURNED_RE = /abusive\s+traffic|from\s+your\s+current\s+network|current\s+network|this\s+IP\s+address/i;

/**
 * 周期性复查代理是否恢复；恢复则清空运行期直连清单（切回代理）。
 * 没有"切回"会怎样：clash 重启后所有家仍然直连 —— 被墙的上游会**全部失败**，
 * 而日志只在很久以前写过一次"已切直连"，用户完全无从判断。
 */
async function maybeRestoreProxy() {
  if (!runtimeDirectHosts.size) return;
  if (Date.now() < runtimeDirectProbedAt) return;
  runtimeDirectProbedAt = Date.now() + PROXY_RESTORE_PROBE_MS;
  const now = Date.now();
  const proxyOk = await proxyReachable();
  // 2026-11 审计 s05-④：**按切换原因分开处理**（旧实现只看"代理端口现在通不通"，
  // 60 秒后就把所有 host 一次性清回代理）。
  //
  //   · 'proxy-unreachable'：当时代理端口**连不上**，所以现在连得上就真的是"代理恢复了"→ 立刻回切。
  //   · 'proxy-path-failed'：代理端口**一直通**，坏的只是"到该上游这条链路"（节点故障/被墙）。
  //     这种恢复**没有任何低成本信号**：proxyReachable() 对它永远为真，旧实现于是每 60 秒把
  //     host 放回代理 → 请求再失败一次 → 又被切回直连，用户在日志里只会看到成功/失败交替出现。
  //     改成每个 host 独立长退避：首次 30 分钟才给代理**一次**重试机会，回切后仍失败则翻倍（上限 2h）。
  const restored = [];
  const reverted = [];
  for (const [host, e] of [...runtimeDirectHosts.entries()]) {
    if (e && e.reason === 'proxy-path-failed') {
      if (now < (e.retryAt || 0)) continue;   // 还没到这一次重试机会
      reverted.push(host);
      continue;
    }
    // proxy-unreachable：端口恢复了才算真的恢复
    if (proxyOk) restored.push(host);
  }
  let directLost = 0;
  for (const host of restored) runtimeDirectHosts.delete(host);
  // 这一次重试**还没有结果**：先把 host 从 NO_PROXY 里放出去（下一次它就会走代理）。
  // 若那次仍然失败，switchHostToDirect 会重新把它切回直连；届时它带着翻倍后的 retryAt，
  // 要等更久才会再拿到一次机会 —— 这就是"回切失败退避翻倍"的落地方式。
  for (const host of reverted) {
    const e = runtimeDirectHosts.get(host) || {};
    const prev = Number(e.retryMs) || 0;
    const next = Math.min(prev ? prev * 2 : PROXY_RESTORE_RETRY_BASE_MS, PROXY_RESTORE_RETRY_MAX_MS);
    runtimeDirectBackoff.set(host, next);
    runtimeDirectHosts.delete(host);
    // 顺手看一眼直连还在不在（只用于日志：不在了说明这家可能已经彻底断掉）
    if (!(await tcpReachable(host, Number(e.port) || 443, UPSTREAM_PREFLIGHT_MS))) directLost += 1;
  }
  if (!restored.length && !reverted.length) return;
  syncRuntimeNoProxy();
  if (restored.length) {
    log(`[proxy] 代理已恢复 → ${restored.length} 个 host 切回代理（规则 1 的自动恢复；NO_PROXY 已还原为注入值）`);
  }
  if (reverted.length) {
    log(`[proxy] ${reverted.length} 个 host 是"代理通、但到该上游的链路坏"→ 给代理一次重试机会`
      + `（失败则退避翻倍，上限 ${Math.round(PROXY_RESTORE_RETRY_MAX_MS / 60_000)} 分钟）`
      + `${directLost ? `；其中 ${directLost} 个直连当时也不可达，可能就此失效` : ''}`);
  }
}

/** 熔断冷却剩余秒数（客户端重试提示用）。 */
function breakerCooldownSecs(providers, model) {
  // ⚠ 必须过滤掉非对象条目。配置里出现 `providers: [null]`（手改 JSON / 别的工具写出）时，
  // 旧实现直接 `p.id` 抛 TypeError —— 而它是在**构造 503 响应体**的过程中被调用的，
  // 于是真正的信息（"全部候选都在熔断"）被 startServer 的兜底 catch 换成了不透明的
  // `500 gateway internal error`，用户看到的是一句和事实无关的报错。
  const list = (Array.isArray(providers) ? providers : []).filter((p) => p && p.id);
  // ⚠ 2026-11 审计 s05-⑥：half-open（探测**在途**）时 `openUntil` 还是上一轮冷却的旧值，
  // 早已过期 → 算出 0 → 落到兜底 BREAKER_SHORT_MS → 503 告诉用户"~90s"，
  // 而实际上该请求只要本次探测（最多 BREAKER_PROBE_TIMEOUT_MS = 10 秒）出结果就能重试。
  // 所以半开态按"探测超时还剩多久"算，其余状态才看 openUntil。
  const remain = (b) => {
    if (!b) return 0;
    if (b.state === 'half-open') {
      return Math.max(0, (b.probeAt || 0) + BREAKER_PROBE_TIMEOUT_MS - Date.now());
    }
    return Math.max(0, b.openUntil - Date.now());
  };
  const until = Math.max(0, ...list.map((p) => {
    // ⚠⚠ 2026-10-14 修正：必须**两级都看**。
    // 旧实现只看 `breaker`（供应商级）。而规则 2 的模型级冷却存在 `modelBreaker` 里，
    // 于是"某模型冷却 1800 秒"被算成 until=0 → 落到兜底 BREAKER_SHORT_MS → **文案写
    // "retry in ~90s"，实际要等 30 分钟**。
    // 实测事故：`ling-3.1-flash` 被模型级冷却 1800s，503 却告诉用户 90 秒；
    // 用户照提示重试仍然 503，只会判定"网关坏了" —— 而这句提示本是他唯一的线索。
    const providerMs = remain(breaker.get(p.id));
    const modelMs = model ? remain(modelBreaker.get(modelBreakerKey(p.id, model))) : 0;
    return Math.max(providerMs, modelMs);
  }));
  return Math.max(1, Math.ceil((until || BREAKER_SHORT_MS) / 1000));
}

/**
 * 这个模型是不是"因为配置写错"被冷却的？是就返回那条可执行提示（2026-11-12 审计 M15）。
 *
 * 为什么值得单独做：修复前三处「该模型不支持这条线协议」的分支记完模型级失败后，第 4 次请求
 * 变成一句 `all providers for model "x" are temporarily in breaker cooldown (network/upstream
 * failures); retry in ~90s or restart the gateway` —— 用户明明只是把 `api` 字段写错了，
 * 却被网关告知"网络/上游故障，重启试试"。他照着重启、照着等 90 秒，然后拿到一模一样的 503，
 * 只会判定"这网关坏了"。这条 400 本来是**唯一**把答案送到他手上的机会。
 *
 * 现在：冷却条目上带着 `configClass/configHint`（见 `modelBreakerRecordFail`），503 文案
 * 优先说这条，把"改哪里"直接讲出来，并告诉用户改完 10 秒就能用、不用重启。
 */
function configClassHintFor(providers, model) {
  const list = (Array.isArray(providers) ? providers : []).filter((p) => p && p.id);
  for (const p of list) {
    const key = modelBreakerKey(p.id, model);
    if (!key) continue;
    const b = modelBreaker.get(key);
    if (!b || !b.configClass) continue;
    if (!slotIsOpen(b)) continue;
    return String(b.configHint || '').trim();
  }
  return '';
}

/**
 * 构造"全部候选都在熔断中"这句话。配置类冷却优先讲配置（M15），否则按原样讲故障。
 * 两处文案（chat/completions 与 messages）共用，避免只改一边。
 */
function breakerAllMessage(providers, model) {
  const hint = configClassHintFor(providers, model);
  if (hint) {
    return `model "${model}" is unavailable because its configuration is wrong: ${hint}`
      + `（这是配置问题，不是网络故障 —— 改好供应商设置后最多 10 秒即可重试，不用重启网关）`;
  }
  return `all providers for model "${model}" are temporarily in breaker cooldown (network/upstream failures);`
    + ` retry in ~${breakerCooldownSecs(providers, model)}s or restart the gateway`;
}

/**
 * 半开探测的代价控制（2026-09-17 评估结论，注意这里**没有**把探测挪到候选末尾）：
 * 曾实现过"待探测的家排到最后"，但那样只要备选一直可用，**首选家恢复后也不会再被用到**——
 * 等于静默改变优先级语义（用户把 x666 放第一是有意的）。因此只做两件事：
 *   ① 探测超时单独设短（BREAKER_PROBE_TIMEOUT_MS，默认 10s，而不是 60s）；
 *   ② 网络类熔断按连续开闸次数指数退避（90s→3m→6m→12m→24m→2h）。
 * 合起来：用户最多为探测多等 10 秒，且第 5 次之后基本每 2 小时才会撞上一次。
 *
 * 2026-10-13 补充（用户报"死家每半小时白等 60 秒"）——三条措施，都**不动候选顺序**：
 *   ① `probeFull` 探测超时阶梯：声明了 timeoutMs 的家不再每次探测都吃满整个超时；
 *   ② `upstreamSuspect` + TCP 预检：连都连不上的家直接跳过，一次 HTTP 请求都不发；
 *   ③ 退避上限 30 分钟 → 120 分钟（降低死家的探测频率）。
 * **仍然不做"待探测的家排到最后"**：那正是上面 2026-09-17 否掉的做法，理由不变。
 * 剩下的已知代价：一个"TCP 连得上但永不回响应"的家，探测仍会等满一次超时（阶梯决定是短还是完整）；
 * 要彻底消除只能后台恢复探测（需额外的上游请求或 /models 探测，后者被不少中转拒绝），属后续可选项。
 */

/* ==================== magpie 吸收（2026-10-25）====================
 * 参照 `yetone/magpie`（21.1k★，Go，`internal/gateway/`）里按"病人"拆出来的小模块，挑三个搬过来：
 *   ① loop_guard  —— 答复陷进重复单元时切断（`loop_guard.go`，magpie issue #1359：
 *      DeepSeek 的 reasoning 反复输出 "Now." "Writing." "Go." 直到 token 上限）。
 *   ② tool_loop   —— 同一批工具调用连着重复 N 轮 → 网关本地作答、一个上游请求都不发
 *      （`tool_loop.go`：Codex 在 WorkBuddy 上半小时读同一段代码 308 次，白烧 537 credits）。
 *   ③ roomy       —— 发送前按候选声明的 `contextWindow` 把"装不下这次请求"的候选排到最后
 *      （`fallback.go` 的 `roomy`；从前把 200K 的免费档排在 1M 的订阅前面时，第一个必然白拒一次）。
 *
 * 两个**评估过但不落地**的，理由写在这里，免得下次从头再评一遍：
 *   · `probeOne`/`restLast` —— magpie 让"冷却中的候选排到最后，每个请求只问最先复活的那一个"。
 *     本工程 2026-09-17 明确否掉过同一件事（见上面 `probeFull` 那段注释：备选一直可用时首选家
 *     恢复后再不被用到 = 静默改变优先级语义），且现有回归用例锁死"熔断期内一次上游请求都不打"
 *     这条对用户账号的承诺。要上必须先推翻这两条决定，不是加个开关的事。
 *   · `patience`/`replan` —— 全候选瞬时失败时，在同一请求内暂停 → 重排 → 重试。
 *     落地必须把 `handleCompletion` 与 `handleMessages` 两个主循环各改成"轮次循环"（本项目
 *     "同一判定两处实现"的老坑），且暂停期保活要往客户端写 SSE 注释 —— 而写注释就会让
 *     `headersSent` 变真、彻底堵死 failover。两者都要动主循环骨架，留作独立一轮。
 */
/**
 * 三个开关的缺省值：**全开**。
 *
 * 与 `maxTools` 不同（那个默认关，因为它会改变上游可见的工具集），这三项都不改变"发给上游什么"：
 * loop_guard 只是提前止损、tool_loop 拦下的是"本来必然白烧钱"的请求、roomy 只是调换尝试顺序。
 * 关掉它们的理由只有"怀疑是它们错了"，所以开关留着但默认开。
 */
const DEFAULT_LOOP_GUARD = true;
const DEFAULT_TOOL_LOOP = true;
const DEFAULT_ROOMY = true;
/**
 * `roomyLearn`：是否允许 roomy 去上游 `/models` **学**上下文窗口。**默认关闭**。
 *
 * 为什么默认关（2026-10-25 决定，有实测依据）：
 *  ① 实测 15 个启用家里只有 commandcode / commandcode-haiku / sensenova / amd 四家的目录带
 *     `context_length`，其余 11 家只回 `{id,object,created,owned_by}` —— 对多数家是白跑一趟。
 *  ② 它与本工程一条既有承诺冲突：「配置齐全时请求路径上零探测」（`needsCatalog` = 一条模型
 *     都没配才探目录；2026-09-15 事故正是探测把"目录里有但不能服务"的家拉进候选）。
 *     启动时对所有"有条目缺窗口"的家探一遍，等于把那条教训的方向反过来再走一遍。
 *  ③ 探测是**真实上游请求**：某些家目录很慢（实测 x666 2.7s / muyuan.do 3.0s / aihubmix 3.2s），
 *     还有些直接 401/404（agentrouter / workbuddy）。
 * 所以做成显式开关，默认不动用户的上游：知道自己那几家给窗口的人打开它，roomy 就多一份依据；
 * 不开也完全可用 —— 窗口来源退回配置声明，声明不到就"不可知"，roomy 对那家不动作、绝不猜数字。
 */
const DEFAULT_ROOMY_LEARN = false;
/** 由 startServer 从 cfg 初始化（forward()/handleXxx 拿不到 cfg 时的模块级持有）。 */
let ACTIVE_LOOP_GUARD = DEFAULT_LOOP_GUARD;
let ACTIVE_TOOL_LOOP = DEFAULT_TOOL_LOOP;
let ACTIVE_ROOMY = DEFAULT_ROOMY;
let ACTIVE_ROOMY_LEARN = DEFAULT_ROOMY_LEARN;

/** 三态布尔：配置里写 true/false/"on"/"off"/1/0 都认；未设 → 用缺省值。 */
/**
 * 三项防护的**运行期计数**（2026-10-25 审计 R11 补）。
 *
 * 为什么要有它：这三项能力默认全开，但它们在界面上**完全不可见** —— 用户无法知道
 * 网关替他拦下了多少次死循环、救回了多少次白烧的额度。一个"默默保护你"的功能
 * 与被关掉没有区别：既无法确认它在工作（R10 那个 `pendingHead` 缺陷就是这样潜伏的 ——
 * 代码写了，永远不触发，没人发现），也无法在它误伤时被发现。
 *
 * 只放三个整数（不记模型名/供应商/时间），因为它挂在**免鉴权的 `/health`** 上：
 * 那里不能出现任何可能与具体会话关联的信息。计数本身不敏感。
 *
 * 不持久化：重启归零是**有意**的 —— 这三个数回答的是"这个进程替你做了什么"，
 * 而不是"历史上做过多少"。要看历史去翻日志（`[loop]` / `[route] … 装不下的候选` 行）。
 */
const guardStats = { loopGuard: 0, toolLoop: 0, roomy: 0 };

/** 审计修复（s06）：previous_response_id 模式下"死循环无法判定"的提示，同一 response.id 只记一次（防刷屏）。 */
const loopUndetectableLogged = new Set();

function cfgBool(v, dflt) {
  if (v === undefined || v === null || v === '') return dflt;
  if (typeof v === 'boolean') return v;
  const s = String(v).trim().toLowerCase();
  if (s === '0' || s === 'off' || s === 'false' || s === 'no' || s === 'disabled') return false;
  if (s === '1' || s === 'on' || s === 'true' || s === 'yes' || s === 'enabled') return true;
  return dflt;
}

const LOOP_WINDOW = 256;       // 滚动窗口里的单元数（magpie loopWindow）
const LOOP_DISTINCT = 24;      // 窗口内不同单元 ≤ 这个数即判循环（magpie loopDistinct）
const LOOP_UNIT_MAX = 4096;    // 单个单元最长；超长整段当单元（防"无断行重复"漏判）

/** 这个单元里有没有"词"：magpie 用 `0x00`、`v2`、纯 hash 不算单元 —— 否则表格/日志类正文会误判。 */
function loopUnitHasWord(s) {
  for (const t of String(s).split(/[^\p{L}]+/u)) if (t && !/\d/.test(t)) return true;
  return false;
}

/** 单元归一：折叠空白、去尾部标点、小写、截断（与 magpie 的 `unitKey` 同口径）。 */
function loopUnitKey(raw) {
  const s = String(raw).replace(/\s+/g, ' ').trim().replace(/[\s.,;:!?。！？、,;:]+$/u, '').toLowerCase();
  return s.length > LOOP_UNIT_MAX ? s.slice(0, LOOP_UNIT_MAX) : s;
}

/**
 * 造一个"循环守卫"：把流式增量正文一片片喂进来，判出循环时返回一段可操作的文案，否则 null。
 *
 * 为什么是增量而不是等流结束：循环动辄几百个单元、跑到 token 上限才停 —— 等结束再判等于钱已经烧完。
 * 为什么窗口 256 / 不同单元 ≤24：正常答复（含代码、表格）在 256 个单元里通常有上百种不同单元；
 * 真的陷进循环时只剩个位数（实测 DeepSeek 那种只有 "Now." "Writing." "Go." 三四种）。
 */
function makeLoopGuard() {
  const counts = new Map();
  const ring = new Array(LOOP_WINDOW).fill(null);
  let at = 0;
  let seen = 0;
  let cur = '';
  let justEnded = false;

  const tripMessage = () => {
    const top = [...counts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 6);
    return '模型陷进了重复（最近 ' + LOOP_WINDOW + ' 个片段里只有 ' + counts.size + ' 种内容，'
      + '最常见的是：' + top.map(([k, c]) => `"${k.slice(0, 40)}"×${c}`).join('、')
      + '）。网关已替你切断，避免继续按 token 计费；重试一次通常就正常，'
      + '反复出现请换模型或换供应商。';
  };

  const add = (raw) => {
    if (!loopUnitHasWord(raw)) return null;
    const key = loopUnitKey(raw);
    if (!key) return null;
    const prev = ring[at];
    if (prev !== null) {
      const c = counts.get(prev);
      if (c !== undefined) { if (c <= 1) counts.delete(prev); else counts.set(prev, c - 1); }
    }
    ring[at] = key;
    at = (at + 1) % LOOP_WINDOW;
    if (seen < LOOP_WINDOW) seen += 1;
    counts.set(key, (counts.get(key) || 0) + 1);
    if (seen >= LOOP_WINDOW && counts.size <= LOOP_DISTINCT) return tripMessage();
    return null;
  };

  const flushUnit = () => { const u = cur; cur = ''; return add(u); };

  return {
    /** @returns {string|null} 判出循环返回文案，否则 null。 */
    feed(delta) {
      const s = String(delta || '');
      if (!s) return null;
      for (const ch of s) {
        // 上一字符是句末标点、这一字符是空白 → 单元在标点处结束（"Step. 1" 这类不会被切开）
        if (justEnded && /\s/.test(ch)) { const t = flushUnit(); if (t) return t; }
        justEnded = (ch === '.' || ch === '!' || ch === '?');
        if (ch === '\n' || ch === '。' || ch === '！' || ch === '？') {
          cur += ch;
          const t = flushUnit();
          justEnded = false;
          if (t) return t;
          continue;
        }
        cur += ch;
        if (cur.length >= LOOP_UNIT_MAX) { const t = flushUnit(); if (t) return t; }
      }
      return null;
    },
  };
}

/**
 * 从一帧 SSE JSON 里取出**正文**增量（不含 reasoning），四协议统一口径。
 *
 * 与 `makeStreamDecoder` 的分工：解码器要还原"完整语义"（工具调用槽位、用量、结束原因），
 * 而这里只关心"有没有重复" —— 因此只认正文，且认不出的形状安静返回空串。
 * reasoning 一律**不取**：模型反复权衡同一个决定时 reasoning 天然高重复，
 * 拿它判会切断正常回复（这条边界是 magpie 用 `think`/`text` 两路分开跑验证过的）。
 */
function loopGuardWordsOf(json) {
  if (!json || typeof json !== 'object') return '';
  // ① Anthropic：content_block_delta 的 text_delta
  if (json.type === 'content_block_delta') {
    const d = json.delta;
    return (d && d.type === 'text_delta' && typeof d.text === 'string') ? d.text : '';
  }
  // ② Responses：response.output_text.delta
  if (json.type === 'response.output_text.delta' && typeof json.delta === 'string') return json.delta;
  // ③ Chat Completions：choices[].delta.content
  if (Array.isArray(json.choices)) {
    let out = '';
    for (const c of json.choices) {
      const d = c && c.delta;
      if (d && typeof d.content === 'string') out += d.content;
    }
    return out;
  }
  // ④ Gemini：candidates[].content.parts[].text（thought:true 的部件跳过）
  if (Array.isArray(json.candidates)) {
    let out = '';
    for (const c of json.candidates) {
      const parts = c && c.content && c.content.parts;
      if (!Array.isArray(parts)) continue;
      for (const pt of parts) {
        if (pt && pt.thought) continue;
        if (pt && typeof pt.text === 'string') out += pt.text;
      }
    }
    return out;
  }
  return '';
}

const TOOL_LOOP_REPEATS = 8;   // 连续 N 轮工具交换完全相同 → 判死循环（magpie toolLoopRepeats）
const TOOL_LOOP_TAIL = 64;     // 只看对话最后 64 条（magpie tailItems = 8*8）

/** 抹掉"每轮都会变但语义无关"的运行噪声（magpie `steadyResult` 同口径），否则永远判不出重复。 */
const TOOL_NOISE_RES = [
  /\bWall time:\s*[0-9.]+\s*seconds?/gi,
  /\bChunk ID:\s*\S+/gi,
  /"duration_seconds"\s*:\s*[0-9.]+/gi,
];

function steadyText(s) {
  let t = String(s === undefined || s === null ? '' : s);
  for (const re of TOOL_NOISE_RES) t = t.replace(re, '#');
  return t.length > 4096 ? t.slice(0, 4096) + '…#(' + t.length + ')' : t;
}

/** 稳定序列化：JSON 键重排 —— 两轮写法不同（键序不同）也该算"同一个调用"。 */
function stableJson(v) {
  if (v === null || v === undefined || typeof v !== 'object') return JSON.stringify(v === undefined ? null : v);
  if (Array.isArray(v)) return '[' + v.map(stableJson).join(',') + ']';
  return '{' + Object.keys(v).sort().map((k) => JSON.stringify(k) + ':' + stableJson(v[k])).join(',') + '}';
}

function maybeJson(s) {
  if (typeof s !== 'string') return s;
  try { return JSON.parse(s); } catch { return s; }
}

function fnv1a(s) {
  let h = 0x811c9dc5;
  const t = String(s);
  for (let i = 0; i < t.length; i++) { h ^= t.charCodeAt(i); h = Math.imul(h, 0x01000193) >>> 0; }
  return h >>> 0;
}

/**
 * 把三种协议的对话尾部归一成"工具交换序列"：`[{ callsKey, resultsKey, hash }]`。
 * 归一的重要性：magpie 只用 gjson 取尾部、不解码整体；这里同样只处理尾部切片，
 * 因为 1.5MB 的轮次每轮解一遍会吃掉几十毫秒（magpie 修过这条）。
 *
 * ⚠ 已知限制（审计修复 s06）：`previous_response_id` 有状态模式下 body.input 只含本轮增量，
 * 工具调用与结果并不在同一份 body 里 → 本函数返回 []，detectToolLoop 恒判不出死循环。
 * 调用方（handleCompletion 的 tool_loop 段）会就此打一条一次性提示日志。
 */
function toolExchanges(body, wire) {
  let list = null;
  if (wire === 'openai-responses') {
    const input = body && body.input;
    if (Array.isArray(input)) list = input;
    else if (typeof input === 'string') list = [{ role: 'user', content: input }];
  } else {
    list = (body && Array.isArray(body.messages)) ? body.messages : null;
  }
  if (!Array.isArray(list) || list.length === 0) return [];
  const tail = list.slice(-TOOL_LOOP_TAIL);
  const out = [];
  let pending = null;   // 最近一组助手发起的工具调用

  const callsOf = (m) => {
    const calls = [];
    if (wire === 'openai-responses') {
      if (m && m.type === 'function_call') calls.push({ name: m.name || '', args: maybeJson(m.arguments) });
      return calls;
    }
    if (Array.isArray(m && m.tool_calls)) {
      for (const c of m.tool_calls) calls.push({ name: (c && c.function && c.function.name) || '', args: maybeJson(c && c.function && c.function.arguments) });
    }
    if (Array.isArray(m && m.content)) {
      for (const b of m.content) {
        if (b && b.type === 'tool_use') calls.push({ name: b.name || '', args: b.input });
      }
    }
    return calls;
  };

  const resultsOf = (m) => {
    const res = [];
    if (wire === 'openai-responses') {
      if (m && m.type === 'function_call_output') res.push(m.output);
      return res;
    }
    if (m && m.role === 'tool') {
      const c = m.content;
      res.push(Array.isArray(c) ? c.map((x) => (x && x.text) || '').join('') : c);
      return res;
    }
    if (Array.isArray(m && m.content)) {
      for (const b of m.content) {
        if (b && b.type === 'tool_result') {
          const c = b.content;
          res.push(Array.isArray(c) ? c.map((x) => (x && x.text) || '').join('') : c);
        }
      }
    }
    return res;
  };

  for (const m of tail) {
    const calls = callsOf(m);
    if (calls.length) { pending = calls; continue; }
    const results = resultsOf(m);
    if (results.length && pending) {
      const callsKey = pending.map((c) => (c.name || '') + ':' + stableJson(c.args)).sort().join('|');
      const resultsKey = results.map((r) => steadyText(typeof r === 'string' ? r : JSON.stringify(r))).sort().join('|');
      out.push({ callsKey, resultsKey, hash: fnv1a(callsKey + '#' + resultsKey), names: pending.map((c) => c.name || '') });
      pending = null;
    }
  }
  return out;
}

/**
 * 判"工具死循环"：最后 TOOL_LOOP_REPEATS 轮交换完全一样 → 返回详情，否则 null。
 *
 * 为什么在请求体上判而不是在流里判：每一轮都把整段对话带上，循环在**请求体里**就看得见 ——
 * 等到上游回话再判，那一轮的钱已经花了（magpie 现场：半小时 308 次、537 credits）。
 */
function detectToolLoop(body, wire) {
  const ex = toolExchanges(body, wire);
  if (ex.length < TOOL_LOOP_REPEATS) return null;
  const last = ex.slice(-TOOL_LOOP_REPEATS);
  const h = last[0].hash;
  if (!last.every((e) => e.hash === h)) return null;
  return { repeats: lenOfRepeats(ex, h), names: last[0].names, callsKey: last[0].callsKey };
}

/** 往前数到底重复了多少轮（文案里给真实数字，比只说"8 次"更有说服力）。 */
function lenOfRepeats(ex, hash) {
  let n = 0;
  for (let i = ex.length - 1; i >= 0 && ex[i].hash === hash; i--) n += 1;
  return n;
}

function toolLoopNotice(info) {
  return '网关拦下了一个死循环：agent 已经连续 ' + info.repeats + ' 次发起**同一批**工具调用'
    + '（' + (info.names.filter(Boolean).slice(0, 3).join('、') || '未命名') + '），每次结果也完全一样。'
    + '这一轮没有再发给模型，也没有消耗任何额度。\n\n'
    + '通常意味着：① 工具返回的内容没有变化，agent 在等一个不会到来的变化；'
    + '② 命令行里的超时/分页/等待参数没有生效。请检查这一步的工具输出，换个做法再试。';
}

/** 本地作答：非流式响应体（三种客户端协议各一份形状）。 */
function localWholeBody(wire, model, text) {
  const outTok = estimateTokens(text);
  const id = 'msg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24);
  if (wire === 'anthropic-messages') {
    return {
      id, type: 'message', role: 'assistant', model,
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn', stop_sequence: null,
      usage: { input_tokens: 0, output_tokens: outTok },
    };
  }
  if (wire === 'openai-responses') {
    return {
      id: 'resp_' + crypto.randomUUID().replace(/-/g, '').slice(0, 20),
      object: 'response', status: 'completed', model,
      output: [{ id: 'msg_local', type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text, annotations: [] }] }],
      usage: { input_tokens: 0, output_tokens: outTok, total_tokens: outTok },
    };
  }
  return {
    id: 'chatcmpl-' + crypto.randomUUID().replace(/-/g, '').slice(0, 20),
    object: 'chat.completion', created: Math.floor(Date.now() / 1000), model,
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 0, completion_tokens: outTok, total_tokens: outTok },
  };
}

/** 本地作答：走与转发同一套协议编码器（三协议共用一份实现，绝不另写一份 SSE 拼装）。 */
function serveLocalAnswer(res, wire, model, text) {
  try {
    res.writeHead(200, {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
      'access-control-allow-origin': '*',
    });
  } catch { return false; }
  const enc = makeStreamEncoder(wire, { res, model, inputTokens: 0 });
  enc.emit([{ t: 'text', d: text }, { t: 'stop', r: 'stop' }]);
  enc.finish();
  try { res.end(); } catch { /* 客户端可能已断开 */ }
  return true;
}

/** 该候选声明的上下文窗口（逻辑模型名口径）；不可知返回 0。
 *
 * 三个来源，优先级从高到低：
 *  ① 配置里该模型条目声明的 `contextWindow`（用户自己填的，最权威）
 *  ② 从上游 `/models` 学到并缓存的 `context_length`（见 catalogMetaCache）
 *  ③ 不可知 → 0（roomy 不动作）
 *
 * ⚠ 同一逻辑名可能有多条映射（如 vision 变体与普通变体）。旧实现取 `.find()` 的**第一条**，
 * 于是"第一条没填、第二条填了"会被误判成不可知 —— roomy 静默失效，且完全没有日志。
 * 现在优先取**有窗口值**的那条：同一逻辑名的窗口本就该一致（实测配置里 0 处冲突）。
 */
function windowOf(provider, model) {
  const list = modelEntries(provider).filter((e) => e.as === model);
  if (!list.length) return 0;
  for (const e of list) {
    if (Number.isFinite(e.contextWindow) && e.contextWindow > 0) return e.contextWindow;
  }
  const learned = catalogMetaCache.get(provider && provider.id);
  if (learned && learned.ctx && learned.ctx.size) {
    for (const e of list) {
      const v = learned.ctx.get(e.up);
      if (Number.isFinite(v) && v > 0) return v;
    }
  }
  return 0;
}

/**
 * 从上游 `/models` 条目里挖上下文窗口。**引擎不能 require src/model-meta.js**
 *（那是宿主侧的 CommonJS 模块，而本引擎是零依赖 ESM，只 import `node:`），
 * 所以这里只实现 roomy 需要的那一小块：认 context_length / context_window / max_context_length，
 * 以及部分中转塞在 `metadata` / `limits` 里的形态（与 model-meta.js 的口径一致，
 * 但**只取窗口**，不取 maxTokens/vision —— 那两个字段对路由排序没有意义）。
 */
function ctxWindowFromCatalogEntry(entry) {
  if (!entry || typeof entry !== 'object') return 0;
  const pick = (v) => {
    let n;
    if (typeof v === 'number') n = v;
    else if (typeof v === 'string' && /^\s*\d+\s*$/.test(v)) n = Number(v);
    else return 0;
    if (!Number.isFinite(n) || n <= 0) return 0;
    return Math.floor(n);
  };
  let w = pick(entry.context_length ?? entry.contextLength ?? entry.context_window ?? entry.contextWindow);
  if (!w && entry.top_provider && typeof entry.top_provider === 'object') {
    w = pick(entry.top_provider.context_length);
  }
  if (!w) {
    for (const k of ['metadata', 'config', 'limits']) {
      const o = entry[k];
      if (o && typeof o === 'object') {
        w = pick(o.context_length ?? o.context_window ?? o.max_context_length ?? o.contextLength);
        if (w) break;
      }
    }
  }
  return w;
}

// 在途的"学窗口"请求：providerId -> Promise（与 catalogInflight 同思路，防重复探测）
const catalogMetaInflight = new Map();

/**
 * 去上游 `/models` 学一次上下文窗口（**供 roomy 用，不在请求的关键路径上**）。
 *
 * 为什么是"学到了才用"而不是"猜一个"：实测 15 个启用家（2026-10-25）里只有
 * commandcode / sensenova / amd 三家的目录带 `context_length`，其余 12 家只回
 * `{id,object,created,owned_by}`。对那 12 家**没有**任何可信来源 —— 猜一个数字会让
 * roomy 把好模型永久排到最后，比不做更糟。所以学不到就保持"不可知"。
 *
 * 失败静默（只在日志里留一行）：这是纯优化，学不到只是 roomy 少一份依据，绝不能影响路由。
 */
function learnCatalogMeta(provider, cfg) {
  if (!provider || !provider.id) return null;
  const id = provider.id;
  const hit = catalogMetaCache.get(id);
  if (hit && Date.now() - hit.ts < CATALOG_META_TTL_MS) return null;
  if (catalogMetaInflight.has(id)) return catalogMetaInflight.get(id);
  if (breakerIsOpen(id)) return null;   // 与 fetchCatalog 同一条纪律：熔断期不打上游
  const promise = (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10_000);
    try {
      const headers = upstreamRequestHeaders({}, provider.apiKey, cfg && cfg.clientUA, false, effectiveClientProfile(cfg, provider), cfg);
      const res = await fetch(`${upstreamBase(provider.baseURL)}/models`, { headers, signal: controller.signal });
      if (!res.ok) return;
      const j = await res.json();
      const arr = Array.isArray(j && j.data) ? j.data : (Array.isArray(j && j.models) ? j.models : []);
      const ctx = new Map();
      for (const m of arr) {
        const up = String((m && (m.id ?? m.model)) || '').trim();
        if (!up) continue;
        const w = ctxWindowFromCatalogEntry(m);
        if (w > 0) ctx.set(up, w);
      }
      catalogMetaCache.set(id, { ctx, ts: Date.now() });
      if (ctx.size) {
        log(`[roomy] 从上游目录学到 ${id} 的 ${ctx.size} 条上下文窗口（其余 ${Math.max(0, arr.length - ctx.size)} 条上游没给，保持不可知）`);
      }
    } catch (e) {
      log(`[roomy] 学 ${id} 的上下文窗口失败（不影响路由）：${maskSecrets(e && e.message ? e.message : e)}`);
    } finally {
      clearTimeout(timer);
      catalogMetaInflight.delete(id);
    }
  })();
  catalogMetaInflight.set(id, promise);
  return promise;
}

/**
 * `roomy`：把"装不下这次请求"的候选排到最后（**不删除**）。
 *
 * 与 magpie 的差别，以及为什么这样更好落地：magpie 把装不下的候选**移出候选表**，
 * 只在"最后一个装得下的候选因额度/余额失败且此前无别的失败"时才回补。那套"回补"要在主循环
 * 里维护状态。本工程直接把它们**排在最后**：主循环按序尝试，装得下的先跑；全都失败后自然轮到
 * 它们 —— 语义等价（它们本来就是最后手段），实现上零状态、零回补分支。
 *
 * 四条"什么都不做"的边界（与 magpie 一致）：窗口不可知 / 体解析不出 / 只有一个候选 / 没有候选装得下。
 */
function roomyOrder(eligible, model, body) {
  if (!Array.isArray(eligible) || eligible.length < 2) return null;
  let est = 0;
  try { est = roughTokens(body); } catch { return null; }
  if (!(est > 0)) return null;
  const fits = [];
  const tooBig = [];
  for (const p of eligible) {
    const win = windowOf(p, model);
    if (win > 0 && win < est) tooBig.push({ p, win });
    else fits.push(p);
  }
  if (tooBig.length === 0) return null;   // 没有装不下的 → 顺序不动（零成本路径）
  if (fits.length === 0) return null;     // 没有一家装得下 → 照旧，让上游自己报 too long
  return {
    order: [...fits, ...tooBig.map((x) => x.p)],
    est,
    moved: tooBig.map((x) => `${x.p.id}(${Math.round(x.win / 1000)}K)`),
  };
}

// V1 防封：日志脱敏——catalog/上游错误体可能回显 key，统一打码各类凭证片段
// R25（审计）：补 Bearer/JWT(eyJ)/统一网关 key（dsh-gateway-）与 api-key 头形态
// P1（二次复核修复）：旧规则只认 4 类前缀（sk- / dsh-gateway- / eyJ / api-key 头），
// 而本网关聚合的供应商里大量 key **不属于这 4 类**——nvidia 的 `nvapi-…`、amd 的 `rc-…`、
// x666/windhub/agentrouter 的纯随机串、WorkBuddy 的 OAuth token。上游在 401/403/400
// 响应体里回显收到的凭证是常见实现，一旦命中就会**明文落进 logs/gateway.log，并经免鉴权的
// /health 的 reason 字段对外可见**（/health 必须保持免鉴权：网关进程内自检 watchdog 就是
// 无鉴权 GET /health，加鉴权会让它把自己判死并自杀重启）。
// 因此这里补三类兜底：可识别前缀（nvapi-/rc-）、带关键词的赋值形态、裸 Bearer/Basic。
function maskSecrets(text) {
  return String(text || '')
    .replace(/\bsk[-_][A-Za-z0-9_\-]{8,}/g, (m) => `sk-***${m.slice(-4)}`)
    .replace(/\bnvapi-[A-Za-z0-9_\-]{8,}/g, (m) => `nvapi-***${m.slice(-4)}`)   // NVIDIA NIM
    .replace(/\brc-[A-Za-z0-9]{8,}/g, (m) => `rc-***${m.slice(-4)}`)            // AMD Radeon Cloud
    .replace(/dsh-gateway-[A-Za-z0-9_\-]{8,}/g, (m) => `dsh-gateway-***${m.slice(-4)}`)
    .replace(/eyJ[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{10,}\.[A-Za-z0-9_\-]{5,}/g, 'eyJ***.***.***')  // JWT
    // 关键词赋值形态（不限前缀）：apiKey/token/secret/password … = <长串>
    // 审计修复（s06）：`api[ _-]?key` 允许 `API key` 这种空格形态，并补 `credential`
    .replace(/((?:api[ _-]?key|apikey|access[_-]?token|auth[_-]?token|refresh[_-]?token|token|secret|password|passwd|credential)["']?\s*[:=]\s*["']?)([A-Za-z0-9._+/=\-]{12,})/gi, '$1***')
    // 审计修复（s06）：`auth rejected for credential <token>` 这类**空格分隔、无 `:`/`=`** 的裸回显
    .replace(/(\bcredential\s+)([A-Za-z0-9._+/=\-]{12,})/gi, '$1***')
    .replace(/((?:x-api-key|api-key|authorization)["':\s=]+)(Bearer\s+)?([^\s"',}]+)/gi, (m, p1, p2) => p1 + (p2 || '') + '***')
    // 审计修复（s06）：URL 查询串里的 `?key=<token>`（只认 `?`/`&` 前缀，避免误伤普通 JSON 的 `"key": "…"`）
    .replace(/([?&]key=)([A-Za-z0-9._~-]{12,})/gi, '$1***')
    // 裸 Bearer/Basic 兜底：上游回显鉴权头时未必带 "authorization" 关键词
    //（实测语境形如 `Authorization failed for key <token>`）
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._+/=\-]{12,}/gi, '$1 ***')
    // 无前缀、无关键词的**裸高熵串**兜底。
    // 实测（2026-10-08 审计）：上游 401 时把收到的凭据裸回显
    //（`auth rejected for credential aB3xK9mQ2pL7wR4tY6uI8oP0sD5fG1hJ2k`），
    // 前面所有规则都不命中 → 明文进 gateway.log，并经 accountPool.reason 进入**免鉴权**的 /health。
    //
    // ⚠ 这条必须**保守**，否则会把正常内容糊掉。同时满足四个条件才打码：
    //   ① ≥28 字符  ② 同时含字母和数字  ③ 不含 `/` `.` `:`（排除路径/URL/域名/文件名）
    //   ④ 不是纯 hex（排除 sha256 / 长 id —— 它们常见且不是凭据）
    // 审计修复（s06）：纯 hex 只豁免 40/64 位（sha1/sha256）；32 位 md5 型、48 位等同样可能是凭据
    .replace(/\b[A-Za-z0-9_\-]{28,}\b/g, (m) => {
      if (!/[A-Za-z]/.test(m) || !/[0-9]/.test(m)) return m;
      if (/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(m)) return m;
      return m.slice(0, 4) + '***' + m.slice(-4) + '（已打码:' + m.length + '）';
    });
}

async function fetchCatalog(provider, force, clientUA, clientProfile, cfg) {
  // 审计修复（P1-5）：熔断期间**不再向上游发任何请求**（含 /models 探测）。旧版在熔断
  // 过滤之前就 Promise.all 探测，401/403 触发 30 分钟长熔断后仍每 30 秒带同一个坏 key
  // 打一次 /models（约 60 次）——正是防封模块要避免的持续打点。返回 null 表示"目录未知"，
  // 后续的熔断过滤仍会把该 provider 排除在候选之外。
  if (breakerIsOpen(provider.id)) return null;
  const cached = catalogCache.get(provider.id);
  if (!force && cached && Date.now() - cached.ts < (cached.failed ? CATALOG_FAIL_COOLDOWN_MS : MODEL_CACHE_TTL_MS)) return cached.models;
  // 并发去重：同一 provider 已有在途目录请求时直接复用（修复 G5）
  if (!force && catalogInflight.has(provider.id)) return catalogInflight.get(provider.id);
  const promise = doFetchCatalog(provider, clientUA, clientProfile, cfg);
  catalogInflight.set(provider.id, promise);
  try {
    return await promise;
  } finally {
    catalogInflight.delete(provider.id);
  }
}

async function doFetchCatalog(provider, clientUA, clientProfile, cfg) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    // Q1：catalog 探测同样走上游请求头构造（clientUA/clientProfile 配置时完全仿真，
    // 否则 new-api 客户端白名单会拦 catalog 导致模型列表为空）
    //
    // Freebuff 的目录不在 `/v1/models`，而在 `/api/v1/freebuff/models`，返回形状也不同
    //（`{rows, fetchId}`，且真正能用的模型 id 是 `handle` 而不是 `key`）。走自己的解析。
    if (isFreebuffProvider(provider)) {
      const account = freebuffAccountFor(provider);
      await freebuffEnsureDeviceRegistered(account);
      const cat = await freebuffCatalog(account, true);
      const ids = new Set(cat.ids || []);
      if (ids.size === 0) throw new Error('empty catalog');
      catalogCache.set(provider.id, { models: ids, ts: Date.now(), failed: false });
      log(`catalog ${provider.id}: ${ids.size} models（freebuff 免费车道）`);
      return ids;
    }
    const headers = upstreamRequestHeaders({}, provider.apiKey, clientUA, false, clientProfile, cfg);
    const res = await fetch(`${upstreamBase(provider.baseURL)}/models`, {
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      // 记录响应体开头（前 300 字符，脱敏），方便诊断 401/404 等鉴权与端点问题
      let detail = '';
      try { detail = (await res.text()).slice(0, 300); } catch { }
      log(`catalog ${provider.id} HTTP ${res.status}: ${maskSecrets(detail)}`);
      // R10b：HTTP 错误同样写失败冷却缓存（防每次请求都重探测形成风暴）
      catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
      return null;
    }
    const body = await res.json();
    const ids = new Set((body.data || []).map((m) => m && m.id).filter(Boolean));
    if (ids.size === 0) throw new Error('empty catalog');
    catalogCache.set(provider.id, { models: ids, ts: Date.now(), failed: false });
    log(`catalog ${provider.id}: ${ids.size} models`);
    // 目录 × 配置声明 一致性提示（2026-09-15 实测事故：chiyi-ds 目录里只有 Claude 模型，
    // 却声明了 deepseek-v4.1-flash → 每次请求都被上游拒（503/400），而配置页看不出问题）。
    // 只记日志、不作拦截依据（上游目录常滞后/不完整，声明仍以配置为准）。
    try {
      const entries = modelEntries(provider);
      const declared = logicalModelNames(provider);
      if (entries.length && declared.length) {
        const missing = declared.filter((as) => {
          const ups = entries.filter((e) => e.as === as).map((e) => e.up);
          return !ids.has(as) && !ups.some((u) => ids.has(u));   // 逻辑名或其上游 ID 都不在目录里
        });
        if (missing.length) {
          log(`[提示] ${provider.id} 的上游目录里没有这些已声明模型：${missing.join(', ')}`
            + '（目录可能滞后；若请求持续被上游拒绝，请核对该模型 ID 是否为其真实 ID）');
        }
      }
    } catch { /* 提示失败不影响探测 */ }
    return ids;
  } catch (e) {
    // 失败冷却（R2 防封加固）：不立即删除缓存，而是缓存 30 秒的"失败态"，
    // 避免每个客户端请求都触发 catalog 重探测造成上游请求风暴/风控
    catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
    log(`catalog ${provider.id} FAILED: ${e.message}`);
    return null;
  } finally {
    // 审计修复（P3）：失败路径原本跳过 clearTimeout → 每次探测失败都留下一个悬挂
    // 10 秒定时器（fetch 已抛错，abort 仍会触发）。
    clearTimeout(timer);
  }
}

/* ---------------- auth ---------------- */
// 审计修复（P1，安全）：旧实现直接 `x === cfg.apiKey`。当配置里 apiKey 为空串（UI 保存
// 或手改都可能）时，`x-api-key:`（空值头，Node 解析为 ''）恰好相等 → **鉴权被完全绕过**：
// 本机任何进程都能免 key 白用已充值的上游额度。现在：配置侧 key 必须是非空字符串且
// 长度 ≥ 16，否则一律判伪（fail-closed，宁可 401 也不放行）；比较用摘要 + 恒定时间。
function authorized(req, cfg) {
  const expect = typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';
  if (expect.length < 16) return false;
  // 2026-11 审计 s02-②：**模板占位值不算已配置**。
  //
  // defaultConfig() 写出的 `dsh-gateway-change-me` 有 22 个字符，能通过上面那条长度检查；
  // 而它是**公开的**（本文件就是分发的源码）—— 用户照模板原样启动时，本机任何进程都能用它
  // 白用已充值的上游额度。这与 P1 修的那个"空 key 绕过"是同一类问题，只是占位值藏得更深。
  // 只是伪造的一方本来就知道这个串，所以这里**必须**直接判伪（fail-closed），
  // 而不是只打一条告警 —— 告警救不了已经跑起来的进程。
  if (PLACEHOLDER_UPSTREAM_KEYS.has(expect.toLowerCase())) return false;
  const h = String(req.headers['authorization'] || '');
  let given = '';
  if (h.toLowerCase().startsWith('bearer ')) given = h.slice(7).trim();
  else if (typeof req.headers['x-api-key'] === 'string') given = req.headers['x-api-key'].trim();
  else return false;
  if (given.length === 0) return false;
  try {
    const a = crypto.createHash('sha256').update(given, 'utf8').digest();
    const b = crypto.createHash('sha256').update(expect, 'utf8').digest();
    return crypto.timingSafeEqual(a, b);
  } catch (_) {
    return false;
  }
}

function json(res, status, obj) {
  const buf = Buffer.from(JSON.stringify(obj), 'utf8');
  // socket 可能已被客户端断开：writeHead/end 抛错不能带崩进程（H2）
  try {
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': buf.length,
      'access-control-allow-origin': '*',
    });
    res.end(buf);
  } catch (e) {
    log(`client already gone when sending ${status}: ${e.message}`);
    // ⚠ 这里**必须 destroy**，不能只记一行日志就返回。
    //
    // 走到 catch 的典型情形是「响应头已经发出去了」（流式响应中途出错，兜底 catch 又想
    // 回一个 JSON 错误）—— 此时 `json()` 一个字节也写不出去，而**也没有别人负责收尾**：
    // 调用链是 `pumpMatrixStream` 抛异常 → `forward` → `handleCompletion`
    // → `routeRequest` 的 catch → `replyBodyError` → 这里。
    // 旧实现在这里静默 return，于是**客户端永远等不到任何终止**（实测：矩阵路径上游中途
    // 断连时，客户端拿着半截 SSE 悬挂，socket 十几秒不关；直通路径因为有自己的
    // res.destroy 分支所以没事）。
    // destroy 让客户端立刻感知到连接断了，可以自己重试 —— 这比"假装还活着"好。
    try { if (!res.writableEnded) res.destroy(); } catch { /* 忽略 */ }
  }
}

/* ---------------- routing ---------------- */
const MAX_BODY_BYTES = 16 * 1024 * 1024; // 16MB 请求体上限防御

/**
 * 回环主机名白名单。Host 与 Origin 校验共用。
 *
 * ## 为什么需要这道门（DNS rebinding）
 *
 * 网关监听 127.0.0.1，**没有任何鉴权的 `/health`** 会暴露账户池诊断信息
 *（哪些 Key 在冷却、为什么、剩余多久）。
 * 而 `/health` **必须保持免鉴权**（见 accountPool 附近的注释：进程内 watchdog 用它自检，
 * 加鉴权会让网关把自己判死并自杀重启）。
 *
 * 于是只剩一条防线：**校验 Host / Origin 是不是回环**。
 * 攻击手法是 DNS rebinding —— 恶意页面把自己的域名解析到 127.0.0.1，
 * 浏览器就会带着**攻击者的域名**去请求本机网关。此时：
 *   · `Host` 头是攻击者的域名（不是 127.0.0.1）→ 本函数拦下
 *   · `Origin` 头是攻击者的域名 → 本函数拦下
 * 正常客户端（DSH、Claude Code、Codex、curl）要么直连 127.0.0.1（Host 合格），
 * 要么**根本不发 Origin**（非浏览器）→ 不受影响。
 *
 * 依据：参照实现 corrinehu/dsh-workbuddy-connect 的 `src/loopback.ts`，
 * 它的注释把这条写得最清楚："A DNS-rebinding page (attacker domain re-resolved to
 * 127.0.0.1) sends its own domain in Host, so this check drops those before any
 * routing happens."
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1']);

/**
 * 从 Host 头里剥掉可选端口（IPv6 方括号感知）。
 *
 * ⚠ 不能简单地 `split(':')[0]`：`[::1]:3091` 会被切坏成 `[`，
 * 而裸 `::1`（无方括号）里的冒号也不是端口分隔符 —— 切错会让**合法的 IPv6 回环被拒**。
 */
function hostnameOfHost(host) {
  let h = String(host || '').trim().toLowerCase();
  if (!h) return '';
  if (h.startsWith('[')) {
    const end = h.indexOf(']');
    return end === -1 ? h : h.slice(0, end + 1);   // 带方括号，原样（含 ]）
  }
  const colon = h.lastIndexOf(':');
  // 只有"恰好一个冒号且后面全是数字"才是端口；多冒号 = 裸 IPv6 字面量，不能截断
  if (colon !== -1 && !h.slice(0, colon).includes(':') && /^\d+$/.test(h.slice(colon + 1))) {
    h = h.slice(0, colon);
  }
  return h;
}

/** 请求的 Host 头是否指向回环。缺失/为空 → false（fail-closed）。 */
function hostIsLoopback(host) {
  const h = hostnameOfHost(host);
  return h !== '' && LOOPBACK_HOSTS.has(h);
}

/**
 * 浏览器发的 Origin（**存在该头时**）是否指向回环。
 * 非浏览器客户端（DSH / SDK / curl）不发 Origin → 放行，否则会把正常流量全挡掉。
 */
function originIsLoopback(origin) {
  const o = String(origin || '').trim();
  if (!o) return true;                    // 没有 Origin = 不是浏览器发的
  try {
    return LOOPBACK_HOSTS.has(new URL(o).hostname.toLowerCase());
  } catch (_) {
    return false;                         // 有 Origin 但解析不了 → 不可信，拒
  }
}

async function bodyOf(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let guard = false;
    req.on('data', (c) => {
      if (guard) return;
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        guard = true;
        req.removeAllListeners('data');
        // 审计修复（P1-2）：旧版 req.pause() 保留连接并回 400 —— 但请求体没被消费，
        // 该 keep-alive 连接上**后续请求永远不会被解析**（server.requestTimeout=0 无兜底），
        // 客户端连接池复用它时表现为"请求永久挂起"。改为带 code 的错误，由调用方回 413
        // 并关闭连接（Connection: close + 响应冲完后 destroy）。
        const err = new Error('request body too large');
        err.code = 'BODY_TOO_LARGE';
        reject(err);
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')); }
      catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

/** 统一的请求体错误响应：超限 → 413 + 关闭连接；其它 → 400（协议对应的错误体形状） */
function replyBodyError(res, req, e, anthropic) {
  if (e && e.code === 'BODY_TOO_LARGE') {
    try {
      res.writeHead(413, { 'content-type': 'application/json; charset=utf-8', connection: 'close' });
      res.end(JSON.stringify(anthropic
        ? { type: 'error', error: { type: 'invalid_request_error', message: 'request body too large (max 16MB)' } }
        : { error: { message: 'request body too large (max 16MB)' } }));
    } catch { /* 忽略 */ }
    // 响应冲完再销毁连接：既不毒化 keep-alive，也不让响应被 RST 截断
    try { res.once('finish', () => { try { req.destroy(); } catch { /* 忽略 */ } }); } catch { /* 忽略 */ }
    return;
  }
  json(res, 400, anthropic
    ? { type: 'error', error: { type: 'invalid_request_error', message: `invalid JSON body: ${e && e.message}` } }
    : { error: { message: `invalid JSON body: ${e && e.message}` } });
}

/**
 * 候选顺序（2026-09-17 用户要求，**规则变更**）：
 *   ① 先按 `priority` **升序**（数值小者先尝试）；缺省 / 非法 / ≤0 → 视为 1
 *   ② 同一 priority 内按 **providers 数组顺序**（= 配置页列表顺序；▲▼ 调整的就是它）
 *
 * 历史（避免以后又被"改回去"时不知道为什么）：
 *   · 2026-09-16 之前：按 priority 排序，但配置页 ▲▼ 为保持"界面顺序=实际选路"会把 priority
 *     重编号成 1…N —— 静默改写用户手写的优先级。用户当时要求"移动只改先后顺序、不要动优先级"，
 *     于是当天改成"完全不看 priority，纯数组顺序"。
 *   · 2026-09-17：用户明确要求"同一模型下先看供应商优先级，相同优先级再看排序"，即本实现。
 *     两者现在并存：▲▼ 只改数组顺序（**不触碰 priority**），而 priority 重新参与排序 ——
 *     因此**列表位置只决定同一优先级内的先后**。
 *
 * 注意：层级（tier）仍优先于 priority —— selectCandidates() 会把"配置里声明承载该模型"的家
 * 排在"一个模型都没配、只能靠上游目录兜底"的家之前。那是配置权威性规则（2026-09-15 事故），
 * 不是排序偏好；本函数只负责同一层级内的顺序。
 */
function providersForModel(cfg) {
  const list = cfg.providers.filter((p) => p.enabled !== false);
  // 稳定排序：同 priority 用原始下标兜底（不依赖引擎的排序稳定性）
  return list
    .map((p, i) => ({ p, i, pri: providerPriority(p) }))
    .sort((a, b) => (a.pri - b.pri) || (a.i - b.i))
    .map((x) => x.p);
}

/** priority 归一化：缺省 / 非数字 / ≤0 → 1（与历史默认一致，避免旧配置被排到末尾） */
function providerPriority(provider) {
  const n = Number(provider && provider.priority);
  return Number.isFinite(n) && n > 0 ? n : 1;
}

/* ---------------- 模型映射（上游真实 ID ↔ 逻辑模型名） ----------------
 * 背景（2026-09-11）：同一个逻辑模型在不同供应商的上游 ID 往往不同
 *（如 `deepseek-ai/deepseek-v4-flash` 与 `deepseek-v4-flash0731` 都是 deepseek-v4-flash）。
 * 旧配置只能写一串 ID，于是同一个模型被当成两个不同模型，按逻辑名路由就匹配不上。
 *
 * provider.models 每项支持两种形态（**向后兼容**）：
 *   "glm-5.3"                                    —— 字符串：上游 ID 与逻辑名相同
 *   { id: "deepseek-ai/deepseek-v4-flash",       —— 对象：id = 上游真实 ID（发给上游用）
 *     as: "deepseek-v4-flash" }                     as = 逻辑模型名（dsh 请求用；网关按它路由）
 * 同义字段：as / alias / model / name 任一都当逻辑名（手写配置容错）；as 缺省 = id。
 * 同一 provider 允许多条 as 相同的映射（该逻辑模型在该家有多个上游 ID 变体，取第一条命中）。
 */
/**
 * 免费档的**后缀自动归一**（2026-10-19，用户要求）。
 *
 * 背景：同一条上游车道对"免费额度"与"付费"用的是**同族模型名**，只差一个 `-free` 后缀：
 *
 *     deepseek-v4.1-flash-free   ← 免费档（匿名 lane）
 *     deepseek-v4.1-flash        ← 付费 / Go 订阅
 *     glm-5.3-flash-free  /  glm-5.3-flash
 *     mimo-v2.6-flash-free / mimo-v2.6-flash
 *
 * 过去要接免费档，用户必须在配置里**逐条手写** `as`：
 *
 *     { "id": "deepseek-v4.1-flash-free", "as": "deepseek-v4.1-flash" }
 *
 * 漏写一条，那条模型就会以 `deepseek-v4.1-flash-free` 这个"新逻辑名"出现在
 * `/v1/models` 与客户端模型选择器里 —— 同一个模型出现两个名字，用量统计也被拆成两行。
 *
 * 现在把它变成**默认行为**：未显式声明 `as` 时，上游 ID 的 `-free` 后缀自动去掉，
 * 于是"免费档"天然归入同名逻辑模型，并作为该模型的**兜底候选**参与 failover。
 *
 * ⚠ 只在**没有显式 `as`** 时生效：显式声明永远优先（用户可能故意把免费档映射到
 *   另一个逻辑名，例如让 `deepseek-v4.1-flash-free` 充当 `claude-haiku-5-5`）。
 * ⚠ 只认**结尾**的 `-free`（且前面还有内容）：`free-tier-model` 这类中间出现的
 *   不受影响 —— 后缀才是这条上游的命名约定。
 */
const FREE_SUFFIX_RE = /^(.+?)-free$/i;

/** 去掉上游 ID 结尾的 `-free`（没有则原样返回）。 */
function stripFreeSuffix(upstreamId) {
  const s = String(upstreamId || '').trim();
  const m = FREE_SUFFIX_RE.exec(s);
  return m ? m[1] : s;
}

function modelEntries(provider) {
  const out = [];
  const list = provider && Array.isArray(provider.models) ? provider.models : [];
  for (const m of list) {
    if (typeof m === 'string') {
      const s = m.trim();
      // 字符串简写形态同样享受后缀归一：`["deepseek-v4.1-flash-free"]` 直接等价于
      // `[{id:"deepseek-v4.1-flash-free", as:"deepseek-v4.1-flash"}]`。
      if (s) out.push({ up: s, as: stripFreeSuffix(s) });
      continue;
    }
    if (m && typeof m === 'object' && !Array.isArray(m)) {
      // 上游真实 ID：id（规范写法），同义键 up / upstream；都没有时兜底取 model
      //（配置页对 `{model,as}` 这种手写形态也这么读，两侧语义必须一致）
      const up = String(m.id ?? m.up ?? m.upstream ?? m.model ?? '').trim();
      if (!up) continue;
      // 显式 `as` 优先（同义键 alias/model/name）；未声明时用去 `-free` 的形态
      //（见上方 FREE_SUFFIX_RE 说明）。回退链必须与 writers/models.js 逐字一致 ——
      // 那个文件是本函数的镜像，被测试锁死。
      const declared = String(m.as ?? m.alias ?? m.model ?? m.name ?? '').trim();
      const as = declared || stripFreeSuffix(up);
      // 多模态声明（2026-09-16）：vision: true 或 input: ['text','image'] 都表示该条支持图片输入。
      // 只会影响两件事：① 写进 dsh settings.yaml 的 input 字段（否则 harness 直接拦下图片：
      // "当前模型不支持图片"）；② 带图片的请求只发给声明了图片的家。
      // 只在为真时附带该字段——保持条目 JSON 形状稳定（既有调用方/测试按 {up, as} 比对）。
      const vision = m.vision === true
        || (Array.isArray(m.input) && m.input.map((x) => String(x).toLowerCase()).includes('image'));
      const entry = { up, as: as || up };
      if (vision) entry.vision = true;
      // 逐模型的**上游线协议**（可选）：`api: 'openai-chat' | 'anthropic-messages' | 'openai-responses'`。
      // 协议矩阵靠它工作 —— 同一个供应商里不同模型可能分属不同协议（实测 opencode-go：
      // 29 个 chat + 2 个 anthropic + 4 个 responses），只有供应商级 protocol 时只能挑一种。
      // 只在实际写得出来时才附带，保持条目 JSON 形状稳定（既有调用方/测试按 {up, as} 比对）。
      const api = wireOfName(m.api ?? m.protocol ?? m.wire);
      if (api) entry.api = api;
      // 上下文/输出上限（可选）：write-dsh 用它给 dsh 写准确的 contextWindow/maxTokens，
      // 避免"全部按 1M 虚报"导致长对话在上游上下文超限。
      const ctxWin = Number(m.contextWindow ?? m.context ?? m.ctx);
      const maxTok = Number(m.maxTokens ?? m.maxOutputTokens ?? m.max_output_tokens);
      if (Number.isFinite(ctxWin) && ctxWin > 0) entry.contextWindow = ctxWin;
      if (Number.isFinite(maxTok) && maxTok > 0) entry.maxTokens = maxTok;
      out.push(entry);
    }
  }
  return out;
}

/**
 * 逻辑模型名 → 该 provider 的上游真实 ID（未声明该逻辑名 → null，表示原样透传请求里的 model）。
 * `hasImage`：请求里带图片时**优先选声明了 `vision: true` 的那条映射** —— 同一逻辑名可能同时映射到
 * 普通变体与 vision 变体（如实测 amd：`DeepSeek-V4-Flash` 与 `DeepSeek-V4-Flash-Vision-Exp`），
 * 若按声明顺序取第一条，图片会被发到不支持图片的普通变体上（上游报错或忽略图片）。
 */
function upstreamIdFor(provider, logical, hasImage) {
  const hit = upstreamEntryFor(provider, logical, hasImage);
  return hit ? hit.up : null;
}

/**
 * 与 `upstreamIdFor` 同一套选择规则，但返回**整个条目** —— 调用方要读的字段不止 `up`：
 * 逐模型的线协议 `api`（协议矩阵要用）、`vision`、以及将来可能加的其它按模型声明。
 *
 * ⚠ 选择规则必须**只有这一份**。这个项目的审计里出过好几次"同一件事在两处各写一遍、
 * 然后漂移"（clientProfile 三份清单、打包命令两条路径…），所以让 `upstreamIdFor`
 * 直接走这里，而不是各挑各的。
 */
function upstreamEntryFor(provider, logical, hasImage) {
  const list = modelEntries(provider).filter((e) => e.as === logical);
  if (!list.length) return null;
  return (hasImage && list.find((e) => e.vision === true)) || list[0];
}

/** 该 provider 声明的逻辑模型名（去重，保序） */
function logicalModelNames(provider) {
  const seen = new Set();
  const out = [];
  for (const e of modelEntries(provider)) {
    if (!seen.has(e.as)) { seen.add(e.as); out.push(e.as); }
  }
  return out;
}

/** 把一个逻辑模型名换成该 provider 的上游 ID（无需替换时原样返回传入对象；hasImage 见 upstreamIdFor） */
function bodyForProvider(body, provider, logical, hasImage) {
  const up = upstreamIdFor(provider, logical, hasImage);
  if (!up || up === logical) return body;
  return Object.assign({}, body, { model: up });
}

/* ---------------- 候选收敛：**以配置的模型列表为唯一权威** ----------------
 * 用户明确要求（2026-09-15）：*"不应该以目录命中（上游 /models 里有）为准，而应该以我配置的
 * 模型列表为准"*。因此规则简化为：
 *
 *   ① **配置声明了该逻辑名**（provider.models 里某条的 as / 字符串本身等于请求名）
 *        → 第一层候选（唯一可信的归属声明；轮询/优先级都只在这一层内进行）
 *   ② 该 provider **一个模型都没配**（models 缺失/空数组）
 *        → 第二层候选：没有可遵循的配置，只能按它的上游目录兜底（历史行为，保证"没配也不误杀"）
 *        · 目录里有该模型 → 候选（reason: no-models-declared,catalog-hit）
 *        · 目录探测失败/未知 → 也候选（无法判断，保持宽容）
 *        · 目录已知且没有 → 不是候选
 *   ③ 该 provider **配了别的模型但没配这个** → **不是候选**（即使上游目录里有！）
 *        这正是 2026-09-15 的事故形态：b.ai 目录里列着 deepseek-v4.1-flash，配置却只声明了
 *        mimo/glm-flash/qwen，转发过去上游回 400（欠费/不可用）→ 用户明明配了 chiyi-ds 承载它，
 *        却被"目录里有"的那家抢走。配置是用户意图的唯一来源，目录只用来兜底未配置的服务商。
 *
 * 顺序：本函数**不重排**，按传入 candidates 的既有顺序分层收集 —— 而 candidates 已由
 * providersForModel() 按"priority 升序、同级数组顺序"排好，因此每个层级内部都保持该顺序。
 * 最终 eligible = [配置声明的家（按 priority/数组序）] ++ [目录兜底的家（同序）]。
 *（层级优先于 priority：配置声明的家永远排在"只能靠目录兜底"的家前面。）
 *
 * 另：本函数同时返回 needCatalogFor（哪些 provider 需要查目录）——调用方据此**只为"没配模型"
 * 的 provider 探测目录**，配置齐全时请求路径上不再有任何目录探测（省掉每次请求 ~1.5s）。
 * 返回 { eligible, reasons, tierSizes }
 */
function selectCandidates(candidates, catalogResults, model) {
  const declaredTier = [];
  const fallbackTier = [];
  const reasons = [];
  candidates.forEach((p, i) => {
    const set = catalogResults ? catalogResults[i] : null;
    const entries = modelEntries(p);
    const declared = entries.filter((e) => e.as === model);   // 声明承载该逻辑名的条目（可能多条）
    if (declared.length) {
      declaredTier.push(p);
      reasons.push({ id: p.id, reason: 'models-declared' });
      return;
    }
    if (entries.length > 0) {
      // 配置了模型但没这个 → 配置权威：不是候选（无论上游目录里有没有）
      reasons.push({ id: p.id, reason: 'not-declared(config-authoritative)' });
      return;
    }
    // 一个模型都没配 → 目录兜底
    const catalogKnown = set !== null && set !== undefined;
    if (!catalogKnown) { fallbackTier.push(p); reasons.push({ id: p.id, reason: 'no-models-declared,catalog-unknown' }); return; }
    if (set.has(model)) { fallbackTier.push(p); reasons.push({ id: p.id, reason: 'no-models-declared,catalog-hit' }); return; }
    reasons.push({ id: p.id, reason: 'no-models-declared,catalog-miss' });
  });
  return { eligible: [...declaredTier, ...fallbackTier], reasons, tierSizes: [declaredTier.length, fallbackTier.length] };
}

/** 该 provider 是否需要查上游目录才能判定候选（= 它一个模型都没配） */
function needsCatalog(provider) {
  return modelEntries(provider).length === 0;
}

/* ---------------- 多模态（图片输入）支持判定 ----------------
 * 背景（2026-09-16 用户反馈）：第三方 deepseek-v4.1-flash 本身支持图片，但 harness 仍拦下并提示
 * "当前模型不支持图片"——因为写进 settings.yaml 的模型条目没有声明 input 能力，harness 按纯文本
 * 处理（dsh-llm-pi-ai: `input: declaredInput(entry.input) ?? base?.input ?? defaultInput`，
 * 遇到图片时 `!model.input.includes("image")` 直接抛 UNSUPPORTED_CONTENT）。
 * 现在：provider.models 条目可写 `vision: true`（或 `input: ['text','image']`）显式声明；
 * ① writeDshConfig 据此写 input；② 带图片的请求只发给声明了图片能力的家（避免路由到纯文本家后上游报错）。
 */

/** 该 provider 对该逻辑模型是否声明了图片能力 */
function providerSupportsVision(provider, logical) {
  return modelEntries(provider).some((e) => e.as === logical && e.vision === true);
}

/** 请求体里是否含图片块（兼容 Anthropic / OpenAI chat / Responses 三种形状） */
function bodyHasImage(body) {
  return imageBlockStats(body).total > 0;
}

/**
 * 图片块计数（2026-09-18 用户排查"我明明没发图片"）：
 * 客户端**每轮都会重发完整历史**，所以一张早期的截图会让之后每一轮请求都"含图片"
 * （实测：14:43 用户贴的控制台截图，导致 14:57 起每一轮都命中多模态路由）；
 * 只报"请求含图片"会让人误以为是自己**本轮**附了图 → 日志区分"本轮 / 历史"。
 * 判定只看 content 块类型（不会把正文里提到 "image" 的文字误判成图片）。
 */
function imageBlockStats(body) {
  if (!body || typeof body !== 'object') return { total: 0, lastTurn: 0, history: 0 };
  // 审计修复（s07）：图片也可能**嵌在工具结果里**（Anthropic `tool_result.content` /
  // Responses `function_call_output.output`）。旧版只看顶层 content 块 → 这类请求计 0，
  // 视觉候选过滤整段被跳过 → 图片被路由到非 vision 映射（上游 400 或静默丢图）。
  const isImg = (b) => b && typeof b === 'object'
    && (b.type === 'image' || b.type === 'image_url' || b.type === 'input_image' || b.image_url != null);
  const countImg = (content) => {
    if (!Array.isArray(content)) return 0;
    let n = 0;
    for (const b of content) {
      if (!b || typeof b !== 'object') continue;
      if (isImg(b)) { n++; continue; }
      if (b.type === 'tool_result') { n += countImg(b.content); continue; }            // Anthropic：图片在工具结果里
      if (b.type === 'function_call_output') { n += countImg(b.output); continue; }    // Responses：块在 output 里
    }
    return n;
  };
  const list = Array.isArray(body.messages) ? body.messages : (Array.isArray(body.input) ? body.input : []);   // body.input = Responses API
  let total = 0;
  let lastTurn = 0;
  let lastUserSeen = false;
  for (let i = list.length - 1; i >= 0; i--) {
    const m = list[i] || {};
    const n = countImg(m.content) + countImg(m.output);   // function_call_output 项没有 content，两者不重叠
    total += n;
    if (!lastUserSeen && String(m.role || '').toLowerCase() === 'user') { lastTurn = n; lastUserSeen = true; }
  }
  return { total, lastTurn, history: Math.max(0, total - lastTurn) };
}

/* ---------------- 工具输出压缩（2026-12-03，借鉴 OFM 的 RTK 过滤器） ----------------
 * 动机：客户端每一轮都把**完整历史**重发一遍，因此一条 40KB 的 `git diff` 工具结果会
 * 在之后每一轮请求里重复计费一次 —— 会话越长，付的钱越多，而且上下文窗口被早期噪音挤爆
 * （实测最坏情况下单轮 prompt 里 80% 字节是一条早已读完的 npm 安装日志）。
 *
 * 做法：在请求**发往上游之前**，就地重写工具结果里的文本（`messages[*].tool_result.content` /
 * `role:"tool"` 的 `content` / `function_call_output.output`），按输出形态挑一个"结构保留、
 * 冗余丢弃"的过滤器（git diff / git status / git log / 构建输出 / grep / find / ls / tree /
 * 重复行 / 长文本截断）。这正是 RTK（rtk-ai/rtk，Apache-2.0）那套命令过滤器做的事情，
 * 这里的阈值与输出标记形状都照搬其实现，因为**模型是按这些形状训练过的**：改成别的形态，
 * 模型读起来反而更费 token。
 *
 * 四条安全底线（缺一条都会变成"省了 token、丢了正确性"）：
 *   ① **失败即放行**：任何过滤器抛异常、返回非字符串、或结果不比原文短，一律保留原文
 *      （见 `safeApply`）。压缩是纯优化，绝不能成为新的失败来源。
 *   ② **只动工具结果**：用户消息、系统提示、assistant 正文一律不碰 —— 那些是"用户说的话"
 *      和"模型说过的话"，改写它们等于伪造上下文。
 *   ③ **不动报错的工具结果**：`tool_result.is_error === true` 时跳过。错误文本常常是用户
 *      唯一能拿来搜的线索（栈帧、行号、原始报错），压掉就再也搜不到了。
 *   ④ **可关**：`DSH_GATEWAY_TOKEN_SAVER=0` 或配置里 `tokenSaver: false` 即整体回退到
 *      "原样透传"的旧行为，不需要降级版本。
 *
 * ⚠ 与 OFM 的差异：OFM 是进程内插件，能看见用户真的调用了什么命令；网关只看得见一段文本，
 *   因此这里**纯靠文本形态识别**（`autoDetectFilter`）。识别不准时的代价只是"没压"，
 *   因为过滤器自己也会校验形态、不匹配就原样返回（见 grep/find 的 `return input`）。
 */
const TOOL_SAVER = (() => {
  const RAW_CAP = 10 * 1024 * 1024;      // 超过这个大小直接放弃（极端大包不值得在请求路径上扫）
  const MIN_SIZE = 500;                   // 小输出没有压缩价值，徒增风险
  const DETECT_WINDOW = 1024;             // 只按开头 1KB 判形态
  const DIFF_HUNK_MAX_LINES = 100;
  const DIFF_MAX_LINES = 500;
  const LOG_MAX_LINES = 200;
  const DEDUP_LINE_MAX = 2000;
  const GREP_PER_FILE_MAX = 10;
  const FIND_PER_DIR_MAX = 10;
  const FIND_TOTAL_DIR_MAX = 20;
  const STATUS_MAX_FILES = 10;
  const STATUS_MAX_UNTRACKED = 10;
  const LS_EXT_SUMMARY_TOP = 5;
  const TREE_MAX_LINES = 200;
  const SEARCH_LIST_PER_DIR_MAX = 10;
  const SEARCH_LIST_TOTAL_DIR_MAX = 20;
  const TRUNCATE_HEAD = 120;
  const TRUNCATE_TAIL = 60;
  const TRUNCATE_MIN_LINES = 250;
  const READ_NUMBERED_MIN_RATIO = 0.7;
  const NOISE_DIRS = new Set([
    'node_modules', '.venv', 'venv', 'env', '.eggs', '*.egg-info',
    'dist', 'build', 'target', '.next', '.cache', '.turbo', '.vercel', '.nyc_output',
    'coverage', '__pycache__', '.pytest_cache', '.mypy_cache', '.tox',
    '.git', '.idea', '.vscode', '.vs', '.DS_Store', 'Thumbs.db',
  ]);
  const DIFF_TRUNCATION_NOTE = '[diff truncated by llm-gateway; disable tokenSaver and request the diff again to see the rest]';

  /** 逐行遍历（避免 split('\n') 在大文本上再复制一份）。 */
  function eachLine(text, fn) {
    let offset = 0;
    for (;;) {
      const nl = text.indexOf('\n', offset);
      const end = nl < 0 ? text.length : nl;
      if (fn(text.slice(offset, end), end >= text.length) === false) return;
      if (nl < 0) return;
      offset = nl + 1;
    }
  }

  /* ---- git diff ---- */
  function gitDiff(input, maxLines = DIFF_MAX_LINES) {
    const out = [];
    let file = '';
    let added = 0;
    let removed = 0;
    let shown = 0;
    let omitted = 0;
    let inHunk = false;
    let truncated = false;
    const flushOmitted = () => {
      if (omitted > 0) { out.push(`  ... (${omitted} lines truncated)`); truncated = true; omitted = 0; }
    };
    const flushCounts = () => { if (file && (added > 0 || removed > 0)) out.push(`  +${added} -${removed}`); };
    eachLine(input, (row) => {
      if (row.startsWith('diff --git') || row.startsWith('@@')) {
        flushOmitted();
        shown = 0;
        inHunk = row.startsWith('@@');
        if (inHunk) {
          out.push(`  ${row}`);
        } else {
          flushCounts();
          const marker = row.indexOf(' b/');
          file = marker < 0 ? 'unknown' : row.slice(marker + 3);
          out.push(`\n${file}`);
          added = 0;
          removed = 0;
        }
      } else if (inHunk) {
        const isAdd = row[0] === '+' && !row.startsWith('+++');
        const isDel = row[0] === '-' && !row.startsWith('---');
        if (isAdd) added += 1;
        if (isDel) removed += 1;
        if (isAdd || isDel) {
          if (shown < DIFF_HUNK_MAX_LINES && out.length < maxLines) { out.push(`  ${row}`); shown += 1; } else { omitted += 1; }
        } else if (shown > 0 && shown < DIFF_HUNK_MAX_LINES && row[0] !== '\\') {
          out.push(`  ${row}`);
        }
      }
      return true;
    });
    flushOmitted();
    flushCounts();
    if (truncated) out.push(DIFF_TRUNCATION_NOTE);
    const result = out.join('\n');
    return result && result.length < input.length ? result : input;
  }

  /* ---- git status ---- */
  const PORCELAIN_ROW = /^[ MADRCU?!][ MADRCU?!] /;
  const LONG_FORM_ROW = /^\s*(modified|new file|deleted|renamed|both modified):\s+(.+)$/;
  function gitStatus(input) {
    if (!input.includes('\n') && !input.trim()) return 'Clean working tree';
    const counts = [0, 0, 0];
    const samples = [[], [], []];
    let branch = '';
    let conflicts = 0;
    eachLine(input, (row) => {
      const head = /^On branch (\S+)/.exec(row);
      if (head) { branch = head[1]; return true; }
      if (row.startsWith('##')) { branch = row.slice(2).trim(); return true; }
      if (PORCELAIN_ROW.test(row)) {
        const p = row.slice(3);
        if (row.startsWith('??')) {
          counts[2] += 1;
          if (samples[2].length < STATUS_MAX_UNTRACKED) samples[2].push(p);
        } else {
          if ('MADRC'.includes(row[0])) { counts[0] += 1; if (samples[0].length < STATUS_MAX_FILES) samples[0].push(p); }
          else if (row[0] === 'U') conflicts += 1;
          if (row[1] === 'M' || row[1] === 'D') { counts[1] += 1; if (samples[1].length < STATUS_MAX_FILES) samples[1].push(p); }
        }
        return true;
      }
      const d = LONG_FORM_ROW.exec(row);
      if (d) {
        const p = d[2].trim();
        if (d[1] === 'both modified') conflicts += 1;
        else if (d[1] === 'modified' || d[1] === 'deleted') { counts[1] += 1; if (samples[1].length < STATUS_MAX_FILES) samples[1].push(p); }
        else { counts[0] += 1; if (samples[0].length < STATUS_MAX_FILES) samples[0].push(p); }
      }
      return true;
    });
    const out = branch ? [`* ${branch}`] : [];
    [['+ Staged', 0, STATUS_MAX_FILES], ['~ Modified', 1, STATUS_MAX_FILES], ['? Untracked', 2, STATUS_MAX_UNTRACKED]].forEach(([label, idx]) => {
      if (counts[idx] === 0) return;
      out.push(`${label}: ${counts[idx]} files`);
      samples[idx].forEach((p) => out.push(`   ${p}`));
      if (counts[idx] > samples[idx].length) out.push(`   ... +${counts[idx] - samples[idx].length} more`);
    });
    if (conflicts > 0) out.push(`conflicts: ${conflicts} files`);
    if (conflicts === 0 && counts.every((c) => c === 0)) out.push('clean — nothing to commit');
    return out.join('\n');
  }

  /* ---- git log ---- */
  const COMMIT_LINE = /^(?:commit [0-9a-f]{7,40}$|[*|/\\ ]+commit [0-9a-f]{7,40})/i;
  const HEADER_LINE = /^[*|/\\ ]*(?:Author|Date):/i;
  const INDENTED_LINE = /^[*|/\\ ]*    \S/;
  const DIFFSTAT_LINE = /^\d+ file\w* changed/;
  const GRAPH_ONLY = /^[*|/\\ ]+$/;
  const GRAPH_SUBJECT = /^[*|/\\ ]+([0-9a-f]{7,40}\s+.+)/i;
  function gitLog(input, maxLines = LOG_MAX_LINES) {
    const out = [];
    let inCommit = false;
    let subjectSeen = false;
    let skipped = 0;
    eachLine(input, (raw) => {
      const row = raw.replace(/\s+$/, '');
      const trimmed = row.trim();
      let keep;
      if (COMMIT_LINE.test(trimmed)) { inCommit = true; subjectSeen = false; keep = row; }
      else if (inCommit) {
        if (HEADER_LINE.test(trimmed)) keep = trimmed;
        else if (trimmed) {
          if (!subjectSeen && INDENTED_LINE.test(row)) { keep = `  Subject: ${trimmed}`; subjectSeen = true; }
          else if (DIFFSTAT_LINE.test(trimmed)) keep = `  ${trimmed}`;
          else if (trimmed.startsWith('diff --git ')) keep = '  ... diff body omitted';
        }
      } else {
        const g = GRAPH_SUBJECT.exec(trimmed);
        if (g) keep = g[1];
        else if (!GRAPH_ONLY.test(trimmed) || !/[*|/\\]/.test(trimmed)) keep = trimmed;
      }
      if (keep !== undefined) {
        if (out.length < maxLines) out.push(keep); else skipped += 1;
      }
      return true;
    });
    if (skipped > 0) out.push(`... (${skipped} more lines)`);
    const result = out.join('\n');
    return result && result.length <= input.length ? result : input;
  }

  /* ---- 构建/安装输出 ---- */
  const SUMMARY_ROW = /^(?:(?:added|removed|changed|audited|installed)\s+\d+\s+package|Finished\s+|BUILD SUCCESS|\d+\s+(?:vulnerabilities|packages?|warnings?|errors?)|Successfully (?:installed|built)|To address .* issues|Run `npm (?:audit|fund)`)|packages are looking for funding/i;
  const ERROR_ROW = /^(?:npm (?:ERR!|error)|yarn error|\[ERROR\]|BUILD FAILED)/i;
  const DEPRECATION_ROW = /^npm warn deprecated/i;
  const WARNING_ROW = /^(?:npm warn|yarn warn|\[WARNING\])/i;
  const DIAGNOSTIC_START = /^error(?:\[|:)/i;
  const WARNING_DIAGNOSTIC_START = /^warning(?:\[|:)/i;
  const DIAGNOSTIC_CONTINUATION = /^\s*(?:-->|\||\d+\s*\||=)/;
  const COMPILING_ROW = /^Compiling\s+\S+/i;
  const DOWNLOAD_ROW = /^(?:Downloading\s+\S+|Fetching\s+)/i;
  function buildOutput(input) {
    const errors = [];
    const warnings = [];
    const deprecated = [];
    const summaries = [];
    let warningCount = 0;
    let deprecationCount = 0;
    let compiled = 0;
    let downloaded = 0;
    let inDiagnostic = false;
    eachLine(input, (row) => {
      const text = row.trim();
      if (inDiagnostic && text !== '' && DIAGNOSTIC_CONTINUATION.test(row)) { errors.push(row); return true; }
      inDiagnostic = false;
      if (ERROR_ROW.test(text)) errors.push(row);
      else if (DEPRECATION_ROW.test(text)) { deprecationCount += 1; if (deprecated.length < 3) deprecated.push(row); }
      else if (WARNING_ROW.test(text)) { warningCount += 1; if (warnings.length < 5) warnings.push(row); }
      else if (DIAGNOSTIC_START.test(text) || text.startsWith('error -->')) { errors.push(row); inDiagnostic = true; }
      else if (WARNING_DIAGNOSTIC_START.test(text) || text.startsWith('warning -->')) { warningCount += 1; if (warnings.length < 5) warnings.push(row); inDiagnostic = true; }
      else if (COMPILING_ROW.test(text)) compiled += 1;
      else if (DOWNLOAD_ROW.test(text)) downloaded += 1;
      else if (SUMMARY_ROW.test(text)) summaries.push(row);
      return true;
    });
    const head = deprecated.slice();
    if (deprecationCount > 3) head.push(`... +${deprecationCount - 3} more deprecated packages`);
    if (compiled > 0) head.push(`Compiled ${compiled} packages`);
    if (downloaded > 0) head.push(`Downloaded ${downloaded} packages`);
    const lines = head.slice();
    errors.forEach((r) => lines.push(r));
    warnings.forEach((r) => lines.push(r));
    if (warningCount > 5) lines.push(`... +${warningCount - 5} more warnings`);
    summaries.forEach((r) => lines.push(r));
    const result = lines.join('\n');
    return result || input;
  }

  /* ---- grep / find 的命中行解析 ---- */
  const DRIVE_PREFIX = /^[A-Za-z]:[\\/]/;
  const LINE_NUMBER = /^\d+$/;
  function splitHit(row) {
    const skip = DRIVE_PREFIX.test(row) ? 2 : 0;
    const fileEnd = row.indexOf(':', skip);
    if (fileEnd < 0) return null;
    const lineEnd = row.indexOf(':', fileEnd + 1);
    if (lineEnd < 0) return null;
    return { file: row.slice(0, fileEnd), line: row.slice(fileEnd + 1, lineEnd), content: row.slice(lineEnd + 1) };
  }
  function isHit(row) {
    const h = splitHit(row);
    if (h === null) return false;
    if (!LINE_NUMBER.test(h.line)) return false;
    return /[\\/.]/.test(h.file) && !/\s/.test(h.file);
  }
  function parseGrep(text) {
    const hits = [];
    eachLine(text, (row) => {
      if (row.trim()) {
        const h = splitHit(row);
        if (h === null || !h.file.trim() || !LINE_NUMBER.test(h.line)) return false;
        hits.push(h);
      }
      return true;
    });
    return hits.length > 0 ? hits : null;
  }
  function grep(input) {
    const groups = new Map();
    let total = 0;
    let bad = false;
    eachLine(input, (row) => {
      if (!row.trim()) return true;
      const h = splitHit(row);
      if (!h || !h.file.trim() || !LINE_NUMBER.test(h.line)) { bad = true; return false; }
      total += 1;
      let g = groups.get(h.file);
      if (g === undefined) { g = { count: 0, samples: [] }; groups.set(h.file, g); }
      g.count += 1;
      if (g.samples.length < GREP_PER_FILE_MAX) g.samples.push(`  ${h.line.padStart(4)}: ${h.content.trim()}`);
      return true;
    });
    if (bad || total === 0) return input;
    const out = [`${total} matches in ${groups.size}F:\n`];
    Array.from(groups.keys()).sort().forEach((file) => {
      const g = groups.get(file);
      out.push(`[file] ${file} (${g.count}):`);
      g.samples.forEach((s) => out.push(s));
      if (g.count > g.samples.length) out.push(`  +${g.count - g.samples.length}`);
      out.push('');
    });
    return out.join('\n');
  }
  function find(input) {
    const groups = new Map();
    let total = 0;
    eachLine(input, (path) => {
      if (path.trim()) {
        total += 1;
        const sep = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
        const dir = sep < 0 ? '.' : (path.slice(0, sep) || '/');
        let g = groups.get(dir);
        if (g === undefined) { g = { count: 0, names: [] }; groups.set(dir, g); }
        g.count += 1;
        if (g.names.length < FIND_PER_DIR_MAX) g.names.push(path.slice(sep + 1));
      }
      return true;
    });
    if (total === 0) return input;
    const dirs = Array.from(groups.keys()).sort();
    const out = [`${total} files in ${dirs.length} dirs:\n`];
    dirs.slice(0, FIND_TOTAL_DIR_MAX).forEach((dir) => {
      const g = groups.get(dir);
      out.push(`${dir.replace(/\\/g, '/')}/  (${g.count})`);
      g.names.forEach((n) => out.push(`  ${n}`));
      if (g.count > g.names.length) out.push(`  +${g.count - g.names.length}`);
      out.push('');
    });
    if (dirs.length > FIND_TOTAL_DIR_MAX) out.push(`+${dirs.length - FIND_TOTAL_DIR_MAX} more dirs`);
    return out.join('\n');
  }

  /* ---- 重复行折叠 ---- */
  function dedupLog(input) {
    const out = [];
    let previous;
    let dupes = 0;
    let prevBlank = false;
    eachLine(input, (row) => {
      const blank = row.trim() === '';
      if (!blank && row === previous) { dupes += 1; }
      else {
        if (blank && !prevBlank) out.push(row);
        if (dupes > 0) out.push(`  ... (${dupes} duplicate lines)`);
        dupes = 0;
        previous = blank ? undefined : row;
        if (!blank) {
          out.push(row);
          if (out.length >= DEDUP_LINE_MAX) { out.push(`... (truncated at ${DEDUP_LINE_MAX} lines)`); return false; }
        }
      }
      prevBlank = blank;
      return true;
    });
    if (dupes > 0) out.push(`  ... (${dupes} duplicate lines)`);
    return out.join('\n');
  }

  /* ---- ls 长列表 ---- */
  const DATE_COLUMN = /\s+(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s+(?:\d{4}|\d{2}:\d{2})\s+/;
  function humanSize(bytes) {
    if (bytes >= 1048576) return `${(bytes / 1048576).toFixed(1)}M`;
    if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)}K`;
    return `${bytes}B`;
  }
  function ls(input) {
    let dirRows = '';
    let fileRows = '';
    let dirCount = 0;
    let fileCount = 0;
    const exts = new Map();
    eachLine(input, (row) => {
      const date = row.startsWith('total ') ? null : DATE_COLUMN.exec(row);
      if (date !== null) {
        const name = row.slice(date.index + date[0].length);
        const cols = row.slice(0, date.index).trim().split(/\s+/);
        if (cols.length >= 4 && name !== '.' && name !== '..' && !NOISE_DIRS.has(name)) {
          if (cols[0][0] === 'd') { dirRows += `${name}/\n`; dirCount += 1; }
          else if (cols[0][0] === '-' || cols[0][0] === 'l') {
            let bytes = 0;
            for (let i = cols.length - 1; i >= 0; i -= 1) {
              const n = Number(cols[i]);
              if (Number.isInteger(n) && String(n) === cols[i]) { bytes = n; break; }
            }
            fileRows += `${name}  ${humanSize(bytes)}\n`;
            fileCount += 1;
            const dot = name.lastIndexOf('.');
            const ext = dot > 0 ? name.slice(dot) : 'no ext';
            exts.set(ext, (exts.get(ext) || 0) + 1);
          }
        }
      }
      return true;
    });
    if (dirCount === 0 && fileCount === 0) return input;
    let summary = `\nSummary: ${fileCount} files, ${dirCount} dirs`;
    if (exts.size > 0) {
      const ranked = Array.from(exts.entries()).sort((a, b) => b[1] - a[1]);
      const labels = ranked.slice(0, LS_EXT_SUMMARY_TOP).map(([e, c]) => `${c} ${e}`);
      if (ranked.length > LS_EXT_SUMMARY_TOP) labels.push(`+${ranked.length - LS_EXT_SUMMARY_TOP} more`);
      summary += ` (${labels.join(', ')})`;
    }
    return dirRows + fileRows + summary;
  }

  /* ---- tree ---- */
  function tree(input) {
    const kept = [];
    let seen = 0;
    let lastContent = 0;
    eachLine(input, (row) => {
      const hasContent = row.trim() !== '';
      const isSummary = /^\d+ director(?:y|ies), \d+ files?$/.test(row.trim());
      if (!isSummary && (seen > 0 || hasContent)) {
        seen += 1;
        if (hasContent) lastContent = seen;
        if (kept.length < TREE_MAX_LINES) kept.push(row);
      }
      return true;
    });
    kept.length = Math.min(kept.length, lastContent);
    if (lastContent > TREE_MAX_LINES) kept.push(`... +${lastContent - TREE_MAX_LINES} more lines`);
    return kept.join('\n');
  }

  /* ---- 长文本窗口截断（文件内容 / 编号读取） ---- */
  function truncateWindow(input, suffix) {
    let count = 1;
    let headEnd = input.length;
    let pos = input.indexOf('\n');
    while (pos !== -1) {
      if (count === TRUNCATE_HEAD) headEnd = pos;
      count += 1;
      pos = input.indexOf('\n', pos + 1);
    }
    if (count < TRUNCATE_MIN_LINES) return input;
    let tailStart = input.length;
    for (let i = 0; i < TRUNCATE_TAIL; i += 1) tailStart = input.lastIndexOf('\n', tailStart - 1);
    const removed = count - TRUNCATE_HEAD - TRUNCATE_TAIL;
    return `${input.slice(0, headEnd)}\n... +${removed} lines truncated${suffix}\n${input.slice(tailStart + 1)}`;
  }
  const READ_NUMBERED_LINE = /^\s*\d+\|/;
  function readNumbered(input) { return truncateWindow(input, ' (file continues)'); }

  /* ---- 搜索结果列表（某些 MCP 工具的固定格式） ---- */
  const SEARCH_LIST_HEADER = /^Result of search in '[^']*' \(total (\d+) files?\):/;
  function searchList(input) {
    const headerEnd = input.indexOf('\n');
    if (headerEnd < 0) return input;
    const groups = new Map();
    let total = 0;
    eachLine(input.slice(headerEnd + 1), (raw) => {
      const row = raw.trim();
      if (row.startsWith('- ')) {
        const p = row.slice(2);
        const slash = p.lastIndexOf('/');
        const dir = slash < 0 ? '.' : (p.slice(0, slash) || '/');
        let g = groups.get(dir);
        if (g === undefined) { g = { count: 0, names: [] }; groups.set(dir, g); }
        total += 1;
        g.count += 1;
        if (g.names.length < SEARCH_LIST_PER_DIR_MAX) g.names.push(p.slice(slash + 1));
      }
      return true;
    });
    if (total === 0) return input;
    const out = [input.slice(0, headerEnd), `${total} files in ${groups.size} dirs:`, ''];
    const dirs = Array.from(groups.keys()).sort();
    dirs.slice(0, SEARCH_LIST_TOTAL_DIR_MAX).forEach((dir) => {
      const g = groups.get(dir);
      out.push(`${dir}/ (${g.count}):`);
      g.names.forEach((n) => out.push(`  ${n}`));
      if (g.count > g.names.length) out.push(`  +${g.count - g.names.length}`);
      out.push('');
    });
    if (dirs.length > SEARCH_LIST_TOTAL_DIR_MAX) out.push(`+${dirs.length - SEARCH_LIST_TOTAL_DIR_MAX} more dirs`);
    return out.join('\n').replace(/\n+$/, '');
  }

  /** 形态识别：命中返回过滤器，否则 null（**不压**比压错安全）。 */
  const OPENING_SIGNALS = [
    [/^[*|/\\ ]*commit [0-9a-f]{7,40}$/m, gitLog],
    [/^(?:diff --git |@@ )/m, gitDiff],
    [/^(?:On branch |nothing to commit|Changes (?:not |to be )|Untracked files:)/m, gitStatus],
    [/^(?:npm (?:warn|error|ERR!)|yarn (?:warn|error)|\s*Compiling\s+\S+|\s*Downloading\s+\S+|added \d+ package|\[ERROR\]|BUILD (?:SUCCESS|FAILED)|\s*Finished\s+|Successfully (?:installed|built)|ERROR:)/im, buildOutput],
  ];
  const LISTING_ROW = /^[-dlbcps][rwx-]{9}/;
  const PORCELAIN_LINE = /^(?!  )[ MADRCU?!][ MADRCU?!] \S/;
  const PATH_ROW = /^[A-Za-z]:[\\/]/;
  function autoDetect(text) {
    const head = text.slice(0, DETECT_WINDOW);
    for (const [pattern, filter] of OPENING_SIGNALS) if (pattern.test(head)) return filter;
    let nonEmpty = 0;
    let porcelain = 0;
    let paths = 0;
    let listings = 0;
    let numbered = 0;
    let sampled = 0;
    const lines = head.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const trimmed = line.trim();
      if (i < 100 && line.length > 0) { sampled += 1; if (READ_NUMBERED_LINE.test(line)) numbered += 1; }
      if (LISTING_ROW.test(line)) listings += 1;
      if (trimmed === '') continue;
      nonEmpty += 1;
      if (PORCELAIN_LINE.test(line)) porcelain += 1;
      if (PATH_ROW.test(trimmed) || (!trimmed.includes(':') && (trimmed.startsWith('.') || trimmed.includes('/')))) paths += 1;
    }
    if (nonEmpty >= 3 && porcelain / nonEmpty >= 0.6) return gitStatus;
    let numericLine = false;
    let hasPath = false;
    let n = 0;
    eachLine(text, (line) => {
      if (n >= 5) return false;
      if (line.trim()) { n += 1; const h = splitHit(line); if (h !== null && LINE_NUMBER.test(h.line)) numericLine = true; if (isHit(line)) hasPath = true; }
      return true;
    });
    if (numericLine) return hasPath && parseGrep(text) !== null ? grep : null;
    if (nonEmpty >= 3 && paths === nonEmpty) return find;
    if (/[├└]──|│  /.test(head)) return tree;
    if (/^total \d+$/m.test(head) || listings >= 3) return ls;
    if (SEARCH_LIST_HEADER.test(head)) return searchList;
    if (sampled >= 5 && numbered / sampled >= READ_NUMBERED_MIN_RATIO && head.split('\n').length >= TRUNCATE_MIN_LINES) return readNumbered;
    if (nonEmpty >= 5) return dedupLog;
    // 最后兜底：超长且无特征 → 只留头尾（`truncateWindow` 自己会拒绝 <250 行）
    return truncateWindow(text, '') === text ? null : (t) => truncateWindow(t, '');
  }

  /** **失败即放行**：过滤器抛异常/返回非字符串 → 原样返回。 */
  function safeApply(filter, text) {
    try {
      const result = filter(text);
      return typeof result === 'string' ? result : text;
    } catch {
      return text;
    }
  }

  /** 压缩一段工具输出文本；不划算或识别不出形态时原样返回。 */
  function compressText(text, stats) {
    const before = text.length;
    stats.bytesBefore += before;
    let result = text;
    if (before >= MIN_SIZE && before <= RAW_CAP) {
      const filter = autoDetect(text);
      if (filter !== null) {
        const candidate = safeApply(filter, text);
        if (candidate.length > 0 && candidate.length < before) {
          result = candidate;
          stats.hits.push({ filter: (filter.filterName || filter.name || 'anonymous'), saved: before - candidate.length });
        }
      }
    }
    stats.bytesAfter += result.length;
    return result;
  }

  function compactField(owner, key, partType, stats) {
    const content = owner[key];
    if (typeof content === 'string') { owner[key] = compressText(content, stats); return; }
    if (!Array.isArray(content)) return;
    for (const part of content) {
      if (!part) continue;
      if (partType !== null && part.type !== partType) continue;
      if (typeof part.text === 'string') part.text = compressText(part.text, stats);
    }
  }

  function walk(items, mode, stats) {
    if (!Array.isArray(items)) return;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      if ((mode === 'responses') && item.type === 'function_call_output') {
        compactField(item, 'output', 'input_text', stats);
        continue;
      }
      if ((mode === 'chat') && item.role === 'tool') {
        compactField(item, 'content', 'text', stats);
        continue;
      }
      if ((mode === 'messages') && Array.isArray(item.content)) {
        for (const block of item.content) {
          if (block && block.type === 'tool_result' && block.is_error !== true) compactField(block, 'content', 'text', stats);
        }
      }
    }
  }

  /**
   * 就地压缩请求体里的工具输出。`wire` 取 **上游** 实际协议（'chat' | 'messages' | 'responses'）。
   * 返回 { stats }；`stats.saved` 为节省的字节数，0 表示什么都没动。
   */
  function compressRequest(payload, wire) {
    const stats = { bytesBefore: 0, bytesAfter: 0, saved: 0, hits: [] };
    try {
      if (!payload || typeof payload !== 'object') return { stats };
      if (wire === 'chat' || wire === 'messages') walk(payload.messages, wire, stats);
      else if (wire === 'responses') walk(payload.input, wire, stats);
      else return { stats };
    } catch {
      // 半途出错时把已改的部分**照原样保留**是不安全的（可能只压了一半），但我们改的都是
      // 字符串内容本身、不是结构，所以最坏情形只是"压缩了其中几条"。这里不做回滚。
      stats.bytesAfter = stats.bytesBefore;
    }
    stats.saved = stats.bytesBefore - stats.bytesAfter;
    return { stats };
  }

  /** 是否启用（env 优先于配置，便于现场一键关掉）。 */
  function enabled(cfg) {
    const env = String(process.env.DSH_GATEWAY_TOKEN_SAVER || '').trim();
    if (env === '0' || /^(off|false|no)$/i.test(env)) return false;
    if (env === '1' || /^(on|true|yes)$/i.test(env)) return true;
    return !(cfg && cfg.tokenSaver === false);
  }

  return { compressRequest, enabled };
})();

/**
 * 带图片的请求：只保留声明了图片能力的候选。
 * 若**没有任何候选声明图片能力**，则保持原候选（宁可原样转给上游拿明确报错，也不要凭空 404）。
 */
function filterVisionCandidates(eligible, reasons, model) {
  const visionOk = eligible.filter((p) => providerSupportsVision(p, model));
  if (visionOk.length === 0) return { eligible, reasons, dropped: 0 };
  const dropped = eligible.length - visionOk.length;
  const keptReasons = reasons.filter((r) => visionOk.some((p) => p.id === r.id));
  return { eligible: visionOk, reasons: keptReasons, dropped };
}

/** 该逻辑模型是否**任一**启用的家声明了图片能力（writeDshConfig 写 input 用） */
function logicalModelSupportsVision(cfg, logical) {
  return (cfg.providers || []).some((p) => p && p.enabled !== false && providerSupportsVision(p, logical));
}

/* ================= 供应商能力 / 账户池 / WorkBuddy 凭据（2026-09-16） =================
 * 背景：WorkBuddy（腾讯 CodeBuddy）桌面 App 的内置模型只有**客户端私有接口**可用：
 *   POST {base}/v2/chat/completions            —— OpenAI chat 线格式，但强制 stream:true
 *   POST {base}/v2/plugin/auth/token/refresh   —— 刷新 OAuth access token
 *   GET  {base}/console/enterprises/personal/models
 * 鉴权是**桌面 App 的 OAuth access token**（会过期）+ 一组身份头（X-User-Id / X-Enterprise-Id /
 * X-Domain / X-Product: SaaS）。用户可能登录多个账号（多份凭据文件）→ 需要账户池：
 * 轮询分配 + 额度耗尽/会话失效时切下一个账户。
 *
 * 全部以**可选配置项**提供，未配置的供应商行为完全不变：
 *   "protocol": "openai-chat"        上游线协议（缺省 = 跟随客户端请求路径，现有行为）
 *   "auth":     "workbuddy"          启用 WorkBuddy 凭据适配（解析 / 刷新 / 身份头）
 *   "accounts": [{ "id": "a1", "authFile": "…workbuddy-desktop.info" }, { "id": "a2", "apiKey": "…" }]
 *   "headers":  { "X-Product": "SaaS" }   附加静态头
 *   "quirks":   ["force-stream", "stringify-tool-choice", "prepend-system"]
 */

/**
 * 上游线协议：'openai-chat' | 'anthropic-messages' | 'openai-responses' | null（null = 跟随客户端请求路径）
 *
 * ⚠⚠ 这是 `wireOfName()` 的**又一份副本** —— 本轮第 6 处"同一逻辑多份实现"。
 * 实测（2026-10-09）：这里认 7 种拼法，而 `wireOfName()` 认 9 种，**缺 `chat` / `messages`**。
 * 后果很隐蔽：用户写 `protocol: "chat"` 时
 *   · 配置校验器（已对齐 wireOfName）→ 放行
 *   · `wireOfName()` → 认
 *   · **但本函数返回 null** → 调用方当成"跟随客户端协议"
 *   → 请求可能走错协议，且**不报错**（客户端拿到形状不对的响应）。
 *
 * 现在**委托给 `wireOfName()`**，让"认哪些拼法"只有一处定义。
 * （函数声明会提升，定义在文件后面也能调用。）
 */
function providerProtocol(provider) {
  return wireOfName(provider && provider.protocol);
}

/** 兼容性开关（quirk）集合 */
function providerQuirks(provider) {
  const raw = provider && provider.quirks;
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(',') : []);
  return new Set(list.map((x) => String(x).trim().toLowerCase()).filter(Boolean));
}

/** 附加静态头（值必须是字符串/数字；其它类型忽略） */
function providerExtraHeaders(provider) {
  const raw = provider && provider.headers;
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    if (v === null || v === undefined) continue;
    if (typeof v !== 'string' && typeof v !== 'number' && typeof v !== 'boolean') continue;
    out[String(k)] = String(v);
  }
  return out;
}

/** 供应商的多把 Key（`apiKeys: [...]`；也兼容逗号/空白/分号分隔的字符串），去空去重。 */
function apiKeysOf(provider) {
  const raw = provider && provider.apiKeys;
  const list = Array.isArray(raw) ? raw : (typeof raw === 'string' ? raw.split(/[\s,;]+/) : []);
  const out = [];
  for (const v of list) {
    const k = String(v == null ? '' : v).trim();
    if (k && !out.includes(k)) out.push(k);
  }
  return out;
}

/**
 * 示例/模板里的占位 Key。**与 `src/writers/util.js` 的 `PLACEHOLDER_KEYS` 保持一致** ——
 * 引擎是独立的零依赖 .mjs，不能 require 那边，所以这里复制一份；改一处要改两处。
 */
const PLACEHOLDER_UPSTREAM_KEYS = new Set([
  'dsh-gateway-change-me',
  'dsh-gateway-xxxxxxxx',
  'sk-xxxxxxxx',
  'changeme',
  'placeholder',
]);

/** 上游 Key 看起来是不是"没填"/"还是模板值"。 */
function upstreamKeyMissing(key) {
  const k = String(key == null ? '' : key).trim();
  if (!k) return true;
  if (PLACEHOLDER_UPSTREAM_KEYS.has(k.toLowerCase())) return true;
  if (/^(sk|lgw|dsh-gateway)-?x{6,}$/i.test(k)) return true;
  return false;
}

/**
 * 该供应商**是否至少有一份凭据来源**（不判"现在好不好用"）。
 *
 * 用途：`/v1/models` 的门槛 —— 没有凭据的家不该把模型列出来。
 *
 * 依据：参照实现 corrinehu/dsh-workbuddy-connect 的 `catalog.ts:104-110`：
 *   > "A variant whose app has no credentials must expose **no** models rather than
 *   >  a fallback roster … Serving the fallback to a signed-out user instead offers
 *   >  models that can only fail, which is **worse than showing nothing**."
 *
 * 实测（2026-10-08）：配了 `apiKey: ""` 的家，它的模型照样出现在 `/v1/models` 里，
 * 选中后必然 503 —— 用户看到"可选"、选了却失败，比列表里干脆没有更糟。
 *
 * ⚠ 只判**结构性**缺失（压根没填 Key），**不**因为账户正在冷却/限流就隐藏模型：
 * 那是几分钟到一小时的暂时状态，据此隐藏会让模型列表闪烁，
 * 而用户此时最需要的恰恰是"模型还在、等一会儿能用"。
 */
function providerHasCredential(provider) {
  if (!provider) return false;
  // ④b Freebuff 走官方 CLI 的登录态（~/.config/manicode/credentials.json）。
  //     与 Codex 一样**只在真的读到 token 时**放行：没登录过的家应被如实挡掉，
  //     而不是列进 /v1/models 后每次请求都抛"未找到登录凭据"。
  //     ⚠ 必须排在 ① 之前：providerAccounts() 会为 freebuff 造一个**空凭据的 auto 账户**
  //     （见 providerAccounts 的 ③），走 ① 的逐条判定必然 false（apiKey 空、authFile 空），
  //     于是 freebuff 的模型永远进不了 /v1/models —— 实测日志：`/v1/models 跳过 freebuff：
  //     没有任何凭据来源（未填 apiKey / apiKeys / accounts）`。
  if (isFreebuffProvider(provider)) return freebuffHasCredential(provider);
  // ① 账户池：显式 accounts、apiKeys 多把、以及 workbuddy 的自动发现都会展开成条目
  const accts = providerAccounts(provider);
  if (accts.length) {
    // workbuddy 的自动发现条目（无 key、无 authFile）不代表"有凭据"，
    // 但它**有可能**在本机登录着 —— 无法在不碰桌面 App 的前提下判定，故放行。
    // 其余情况必须**逐条**看凭据本身：只看"账户池非空"会让 `apiKeys: ['sk-xxxxxxxx']`
    // 这类占位 Key（以及 authFile 指向不存在文件的条目）把模型列进 /v1/models，
    // 而它选中后必然 401 → 60 分钟 'session' 冷却（审计 s08/3416）。
    const isWorkBuddy = String(provider.auth || '').toLowerCase() === 'workbuddy';
    return accts.some((a) => (isWorkBuddy && !a.authFile && !a.apiKey)
      || !upstreamKeyMissing(a.apiKey)
      || (a.authFile && fs.existsSync(a.authFile)));
  }
  // ② 顶层单 Key
  if (!upstreamKeyMissing(provider.apiKey)) return true;
  // ③ workbuddy 走桌面 App 凭据，本机登录状态不在配置里 → 不能据此判死
  if (String(provider.auth || '').toLowerCase() === 'workbuddy') return true;
  // ④ Codex 走官方客户端的 auth.json，同样不在配置里。
  //    只在**文件确实存在**时放行 —— 没装 Codex 的家应当被如实挡掉，
  //    而不是放行后在每次请求时抛异常（那会让 /v1/models 把它列出来却永远调不通）。
  if (isCodexProvider(provider)) return !!findCodexAuthFile();
  return false;
}

/**
 * 账户池条目（id + authFile 或 apiKey）。
 *  ① 显式 `accounts` 优先（含 workbuddy 的 authFile / 只写 { id } 的自动发现）；
 *  ② 否则 `apiKeys: ["k1","k2",…]`（2026-09-17 新增：同一供应商配多把 Key）→ 映射成 key1/key2…
 *     直接复用**已验证的账户池**：轮询分流 + 额度耗尽/密钥失效/限流时自动换下一把 + /health 可见；
 *  ③ 都没有 → 空数组（沿用顶层单个 apiKey 的老路径）。
 *
 * ## ⚠ 2026-10-17：曾试过把单数 `apiKey` 也展开成账户条目（为了修"账户池显示不全"），已回退
 *
 * 原因是它有**超出显示层的语义副作用**，gateway.test.js 立刻抓到了：
 *   · 失败归类从「供应商熔断」变成「账户级冷却」（同一次欠费换了记账路径）；
 *   · **账户级冷却会挡住熔断器的半开探测** —— 半开恢复原本是"放一个探测过去试试"，
 *     现在被账户冷却提前拦掉，探测请求根本发不出去（用例
 *     `半开只应放行一个探测` 实测 calls 从 2 掉到 1）。恢复路径被劫持是**功能性退化**。
 * 所以改成**只在展示层补齐**（见 `accountPoolSnapshot`），请求路径一个字节都不动。
 */
function providerAccounts(provider) {
  const raw = provider && provider.accounts;
  const isWorkBuddy = String((provider && provider.auth) || '').toLowerCase() === 'workbuddy';
  if (!Array.isArray(raw) || raw.length === 0) {
    const keys = apiKeysOf(provider);
    if (keys.length) return keys.map((k, i) => ({ id: 'key' + (i + 1), authFile: '', apiKey: k }));
    // auth=workbuddy 但没写 accounts → 视为"自动发现本机凭据"的单个账户（开箱即用）
    //
    // ⚠ 2026-11-12 审计 M2：这里曾把顶层 `apiKey` 直接丢掉，只造一个空凭据的 auto 账户，
    //   于是 `{ auth:'workbuddy', apiKey:'sk-xxx' }` 这种写法（文档/示例/测试里都出现过）
    //   在**没有登录 WorkBuddy 桌面 App 的机器上**必然 503：
    //   resolveWorkBuddyCredential 只看 acct.apiKey / acct.authFile，两条都空 → 抛
    //   "未找到 WorkBuddy 登录凭据"。同一份配置在有登录的机器上又能跑 —— 这种
    //   "只在某些机器上失败"的配置语义陷阱最难查（真实影响：tests/gateway.test.js
    //   的 3 条用例在干净 HOME 下红、在本机绿）。
    //   修法：仍然只造**一个** auto 账户（保持账户数、熔断归属、半开探测行为完全不变，
    //   这正是 2026-10-17 回退的原因），只是把它本来就该用的凭据填进去。
    if (isWorkBuddy) {
      const inline = String(provider.apiKey || '').trim();
      return [{ id: 'auto', authFile: '', apiKey: inline }];
    }
    // auth=freebuff 同理：凭据是本机 CLI 登录态（或环境变量），这里只造一个单账户。
    if (isFreebuffProvider(provider)) return [{ id: 'auto', authFile: '', apiKey: String(provider.apiKey || '').trim() }];
    return [];
  }
  const out = [];
  raw.forEach((a, i) => {
    if (!a || typeof a !== 'object') return;
    const id = String(a.id || a.name || ('acct' + (i + 1))).trim();
    const authFile = String(a.authFile || a.file || '').trim();
    const apiKey = String(a.apiKey || '').trim();
    // auth=workbuddy 时允许只写 { id }：authFile 留空 → 运行时按平台默认路径自动发现
    if (!authFile && !apiKey && !isWorkBuddy && !isFreebuffProvider(provider)) return;
    // `domain` 只在"直接给 apiKey"时才有意义：它决定该账户算国内还是国际
    //（跨区守卫与头集选择都靠它）。真实桌面凭据的 domain 来自 auth 文件解密结果；
    // 写死 apiKey 的场景（测试、自建中转）没有 auth 文件，只能显式声明。
    out.push({ id, authFile, apiKey, domain: String(a.domain || a.region || '').trim() });
  });
  return out;
}

/**
 * WorkBuddy 桌面 App 凭据文件的平台默认位置（按优先级）。
 * 与插件实现一致：Windows 依次探测 Local/Roaming 两处 AppData；国内版与国际版文件名不同；
 * macOS / Linux 各有一条兜底。这样配置里**不必写死用户名路径**，换机也不用改。
 */
function workbuddyDefaultAuthFiles() {
  const home = os.homedir();
  const rel = ['CodeBuddyExtension', 'Data', 'Public', 'auth'];
  const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
  const names = ['workbuddy-desktop.info', 'workbuddy-desktop-ai.info'];   // 国内版 / 国际版
  const out = [];
  for (const root of [local, roaming]) for (const n of names) out.push(path.join(root, ...rel, n));
  for (const n of names) out.push(path.join(home, 'Library', 'Application Support', ...rel, n));   // macOS
  for (const n of names) out.push(path.join(home, '.config', ...rel, n));                          // Linux
  return out;
}

/** 自动发现第一个存在的 WorkBuddy 凭据文件（找不到返回 null） */
function findWorkbuddyAuthFile() {
  // 1) 环境变量显式指定（与 dsh-workbuddy-connect 插件一致，便于非标准安装位置）
  for (const name of ['WORKBUDDY_AUTH_FILE', 'WORKBUDDY_AI_AUTH_FILE']) {
    const v = String(process.env[name] || '').trim();
    if (!v) continue;
    try { if (fs.statSync(v).isFile()) return v; } catch { /* 指了但不存在 → 继续探测 */ }
  }
  // 2) 平台默认位置
  for (const p of workbuddyDefaultAuthFiles()) {
    try { if (fs.statSync(p).isFile()) return p; } catch { /* 不存在 → 下一个 */ }
  }
  return null;
}

/* ---------------- 账户池状态（轮询 + 冷却） ---------------- */
const accountPool = new Map();     // `${providerId}#${acctId}` → { state, until, reason, fails }
const accountRR = new Map();       // providerId → 轮询游标
const ACCOUNT_CREDIT_COOLDOWN_MS = envMs('DSH_GATEWAY_ACCOUNT_CREDIT_COOLDOWN_MS', 30 * 60_000);  // 额度耗尽：长冷却
const ACCOUNT_SESSION_COOLDOWN_MS = envMs('DSH_GATEWAY_ACCOUNT_SESSION_COOLDOWN_MS', 60 * 60_000); // 会话失效：等重新登录
// 账号被上游封禁/限制：等是没用的（只有申诉解封），所以取一个"事实上下次启动前不会自己好"的长度。
// 不取 Infinity 的理由：用户可能真的申诉成功了，而这个进程不重启的话永远看不到 ——
// 12 小时是个折中（比 session 的 1 小时长一个量级，又不至于把一整天都锁死）。
const ACCOUNT_RESTRICTED_COOLDOWN_MS = envMs('DSH_GATEWAY_ACCOUNT_RESTRICTED_COOLDOWN_MS', 12 * 60 * 60_000);
const ACCOUNT_RATE_COOLDOWN_MS = envMs('DSH_GATEWAY_ACCOUNT_RATE_COOLDOWN_MS', 90_000);            // 限流：短冷却（基准值）
const ACCOUNT_RATE_COOLDOWN_MAX_MS = envMs('DSH_GATEWAY_ACCOUNT_RATE_COOLDOWN_MAX_MS', 30 * 60_000); // 限流冷却上限（含 Retry-After 的夹取）
// 账户池容量上界。键含上游模型 ID（provider#acct@model），"上游逐模型限流"时每模型一条 ——
// 没有上界就会被客户端逐个模型撑大，而 accountPoolSnapshot 会把它全量列进**免鉴权**的 /health。
// 取 512 与 sessionAffinity / responseAffinity 同一量级（它们在无界增长那次审计里已经加过界）。
const ACCOUNT_POOL_MAX = Number(process.env.DSH_GATEWAY_ACCOUNT_POOL_MAX) > 0
  ? Number(process.env.DSH_GATEWAY_ACCOUNT_POOL_MAX) : 512;

function accountKey(providerId, acctId) { return providerId + '#' + acctId; }

/**
 * 模型作用域的冷却键（仅限流类用，见 markAccountFailure 的 model 参数说明）。
 *
 * ⚠ model 必须截断。它是**客户端可控**的（请求体里的 model 字段），而这个键会
 *   ① 成为 `accountPool` 的键 → 512 条 × 16MB 上限 ≈ 8GB 常驻内存；
 *   ② 被 `accountPoolSnapshot` 原样列进**免鉴权**的 `/health`。
 * 审计（2026-10-09 V3）实测：4 个 20 万字符的 model 名 → `GET /health` 返回 **801 KB**；
 * 最坏 512 × 16MB ≈ 8GB。条目数早有上界，漏的正是"值"这一维。
 *
 * 截断到 128 字符：足够区分任何真实模型名（最长的公开模型名远小于它），
 * 且三个调用点（查冷却 L1552 / 写冷却 L1631 / 清冷却 L1659）传的是同一个 model
 * 值，截断后三者仍然自洽 —— 不会出现"写进去的键查不到"。
 */
const ACCOUNT_MODEL_KEY_MAX = 128;
function accountModelKey(providerId, acctId, model) {
  return providerId + '#' + acctId + '@' + String(model || '').slice(0, ACCOUNT_MODEL_KEY_MAX);
}

/** 冷却条目是否已过冷却期（纯读，无副作用） */
function coolEntryUsable(st) {
  if (!st) return true;
  if (st.state === 'ok') return true;
  return Date.now() >= st.until;
}

/**
 * 该账户当前是否可用（纯读；冷却到点即视为可用，不清状态）。
 * `model` 传入时会**同时**看账户级与模型级两条冷却记录。
 */
function accountUsable(providerId, acct, model) {
  if (!coolEntryUsable(accountPool.get(accountKey(providerId, acct.id)))) return false;
  if (model && !coolEntryUsable(accountPool.get(accountModelKey(providerId, acct.id, model)))) return false;
  return true;
}

/**
 * 解析上游的 `Retry-After`（秒数或 HTTP-date）。拿不到/非法返回 0。
 *
 * 为什么值得做：真实客户端**确实遵循**它（Codex 的 Rust HTTP 客户端里 `retry-after.rs`
 * 是一等模块）。无视它会让上游看到"刚被限流就立刻回来接着打"——这是限流场景下最典型的
 * 滥用特征，也正是把短期限流升级成封禁的常见路径。旧实现全文件 0 处引用它。
 */
function retryAfterMs(resp) {
  try {
    const raw = resp && resp.headers && typeof resp.headers.get === 'function' ? resp.headers.get('retry-after') : null;
    if (!raw) return 0;
    const s = String(raw).trim();
    if (/^\d+$/.test(s)) return Math.min(Number(s) * 1000, ACCOUNT_RATE_COOLDOWN_MAX_MS);
    const t = Date.parse(s);
    if (!Number.isFinite(t)) return 0;
    return Math.min(Math.max(0, t - Date.now()), ACCOUNT_RATE_COOLDOWN_MAX_MS);
  } catch { return 0; }
}

/**
 * 429 的冷却时长：优先信任服务端给的 `Retry-After`；否则按该键的**连续失败次数**指数增长，
 * 并加 ±20% 抖动。
 *
 * 抖动的意义：不加抖动时，多个账户会在**同一时刻**集体复活、再一起撞墙，形成"冷却→撞墙→冷却"
 * 的锯齿；抖动把它们错开。旧实现是固定 90 秒、全文件 0 处 jitter。
 * 旧值 90 秒也偏短：多数上游 429 的窗口是 1 分钟，但"模型级并发上限"这类恢复取决于
 * 在途请求结束，持续负载下 90 秒后立刻重试往往还是撞墙，所以让它随失败次数递增。
 */
function rateCooldownMs(prevFails, serverMs) {
  const cap = ACCOUNT_RATE_COOLDOWN_MAX_MS;
  // 上游明确给了 Retry-After 就听它的 —— 但仍要夹取：
  // 一条畸形的 `Retry-After: 999999999` 不该变成"这把 Key 永久不可用"。
  // （旧写法 `if (serverMs > 0) return serverMs;` 不夹取，`Infinity` 会原样返回 = 永久冷却。）
  if (Number.isFinite(serverMs) && serverMs > 0) return Math.min(serverMs, cap);
  const exp = Math.min(ACCOUNT_RATE_COOLDOWN_MS * 2 ** Math.min(prevFails || 0, 5), cap);
  const jitter = 0.8 + Math.random() * 0.4;
  // ⚠ 抖动必须在**夹取之后**再夹一次。旧写法里 exp 已经夹过，`exp * jitter` 最大到 1.2×cap ——
  // 20 万次采样实测上限 2159999ms（36 分钟），而常量 `ACCOUNT_RATE_COOLDOWN_MAX_MS` 写的是
  // 30 分钟。常量与真实行为不一致，会让"到底冷却多久"这类排查凭空多出 6 分钟误差。
  return Math.round(Math.min(exp * jitter, cap));
}

/**
 * 标记账户失败：额度耗尽 / 会话失效 / 限流 → 冷却并切下一个账户。
 *
 * 冷却粒度（2026-09-22 实测修复：amd 的两把 Key 被 429 连坐）：
 *  · `rate`（429）**按「供应商+账户+模型」记** —— 上游的限流常常是**模型级**的
 *    （实测 amd：`Model 'DeepSeek-V4.1-Flash' is at its concurrency limit (32)`），
 *    而两把 Key 打的是同一个模型、共享该上限，换 Key 无用。旧实现按账户级记，
 *    于是 V4.1-Flash 的一次 429 把该 Key 上**本来正常的其它模型**（如 V4-Flash）也冷却 90 秒。
 *  · `credit` / `session`（额度耗尽 / 登录失效）仍是**账户级** —— 这两类确实整把 Key 都不能用。
 */
function markAccountFailure(providerId, acct, kind, detail, model, serverMs) {
  // D13 + 第七轮审计：账户池必须有**硬上界**。
  // 旧实现只在 size > 64 时清一次，而且判据是 `now >= st.until`（**已过期**才删）——
  // 正在冷却的模型级条目（最长 30 分钟）一个都不删，于是"上游逐模型限流"时每个模型留一条，
  // 表只增不减；`accountPoolSnapshot` 又会把它**全量**列进**免鉴权**的 /health。
  // 实测：300 次请求（每模型一次）→ 301 条 / 47 KB；两把 Key → 602 条 / 125 KB；
  // 进程内直测 2000 个模型 → 254 KB。客户端可以逐个模型把它撑起来。
  {
    const now = Date.now();
    for (const [k, st] of accountPool) {
      if (st && st.state !== 'ok' && now >= st.until) accountPool.delete(k);
    }
    // 仍然超上界 → 按 until 升序淘汰（最该忘记的先走）。用 LRU 而不是"直接清空"：
    // 清空会让所有正在冷却的账户立刻复活、又去撞刚被限流的上游。
    if (accountPool.size > ACCOUNT_POOL_MAX) {
      const byUntil = [...accountPool.entries()].sort((a, b) =>
        ((a[1] && a[1].until) || 0) - ((b[1] && b[1].until) || 0));
      for (let i = 0; i < byUntil.length && accountPool.size > ACCOUNT_POOL_MAX; i++) {
        accountPool.delete(byUntil[i][0]);
      }
    }
  }
  const scoped = kind === 'rate' && model;
  const key = scoped ? accountModelKey(providerId, acct.id, model) : accountKey(providerId, acct.id);
  const prev = accountPool.get(key);
  const ms = kind === 'credit' ? ACCOUNT_CREDIT_COOLDOWN_MS
    : kind === 'session' ? ACCOUNT_SESSION_COOLDOWN_MS
      : kind === 'restricted' ? ACCOUNT_RESTRICTED_COOLDOWN_MS
        : rateCooldownMs(prev ? prev.fails : 0, serverMs);
  accountPool.set(key, {
    state: kind, until: Date.now() + ms, fails: (prev ? prev.fails : 0) + 1,
    // D6（安全）：必须过 maskSecrets —— 上游鉴权失败时回显收到的 Authorization 是常见实现，
    // 不过滤会让用户的统一网关 key 明文进 /health（免鉴权）与日志。这是同文件里唯一的裸输出点。
    reason: maskSecrets(String(detail || kind)).replace(/\s+/g, ' ').slice(0, 120),
    // ⚠ model 必须截断。它是**客户端可控**的（请求体里的 model 字段），
    // 而这条记录会被 `accountPoolSnapshot` 全量列进**免鉴权**的 `/health`。
    // 条目数早有上界（ACCOUNT_POOL_MAX=512），但**值长度**一直没有 ——
    // 审计（2026-10-09 V3）实测：200000 字符的 model 名进池后，
    // 再发 3 个 15 万字符的不同名，`GET /health` 返回 **2.6 MB**；
    // 最坏 512 × 16MB ≈ 8GB 常驻内存 + 一条巨型响应。
    // 128 字符足够区分任何真实模型名（最长的公开模型名远小于它）。
    ...(scoped ? { model: String(model).slice(0, 128) } : {}),
  });
  // D6（安全）：同上——日志与 /health 的 reason 是两个出口，都要脱敏
  log(`account ${providerId}#${acct.id}${scoped ? ' 模型 ' + model : ''} 标记为 ${kind}（冷却 ${Math.round(ms / 1000)}s`
    + `${serverMs > 0 ? '，遵循上游 Retry-After' : ''}）：${maskSecrets(String(detail || '')).slice(0, 120)}`);
}

/** 账户成功一次 → 清掉失败状态（含该模型的模型级冷却；不动其它模型的冷却） */
function markAccountOk(providerId, acct, model) {
  if (!acct) return;
  accountPool.delete(accountKey(providerId, acct.id));
  if (model) accountPool.delete(accountModelKey(providerId, acct.id, model));
}

/** 最近一次实际使用的账户（providerId → acctId）；日志里以 `#acct` 标注，便于核对多账户分流 */
const accountLastUsed = new Map();

/** 日志用的 via 标签：provider 无账户池时就是 provider id；有则附上本次账户 `provider#acct` */
function viaTag(providerId) {
  const acct = accountLastUsed.get(providerId);
  return acct ? `${providerId}#${acct}` : providerId;
}

/**
 * 账户池快照（诊断用：/health 的 accounts 字段）。
 * 不仅列出"冷却中"的，而是**按配置列出全部账户**及其当前状态 —— 多账户场景下
 * "到底有几个账户、哪个被额度耗尽、还剩多久恢复"必须一眼可见。
 * @param {object} [cfg] 传入配置则连同未进入过冷却的账户一起列出（state='ok'）
 */
function accountPoolSnapshot(cfg) {
  // 顺带清理过期条目。旧实现什么都不清，于是 /health（**免鉴权**）的响应体
  // 与 accountPool 的规模完全同步增长 —— 审计实测连打 200 次 /health，
  // 每次都要序列化 300 条 / 47 KB，而表里绝大多数是早已过期的冷却记录。
  {
    const now = Date.now();
    for (const [k, st] of accountPool) {
      if (st && st.state !== 'ok' && now >= st.until) accountPool.delete(k);
    }
  }
  const out = [];
  const seen = new Set();
  const modelScoped = [];   // 模型级冷却条目（rate）单独列出，不混进账户级状态
  if (cfg && Array.isArray(cfg.providers)) {
    for (const p of cfg.providers) {
      if (!p || p.enabled === false) continue;
      const accts = providerAccounts(p);
      // ── 单 Key 供应商：**只在快照里补一行**（2026-10-17）──
      //
      // 用户两次报「账户池中渠道不全」：面板只列出 4 家（agentrouter/amd/nvidia/sensenova，
      // 都是 `apiKeys` 多 Key 家），而实际启用了 12 家。其余只填了**单数 `apiKey`** 的家
      // 在请求路径上不产生账户条目 → 面板上一条都不显示，用户完全看不到它们的状态。
      //
      // ⚠ 关键取舍：**展示与调度必须解耦**。
      //   `providerAccounts()`（请求路径）保持原样 —— 单 Key 家继续走顶层 Key 的旧路径、
      //   不参与账户轮换、不产生账户级冷却记录。gateway.test.js 有专门用例守这一点。
      //   这里只往 /health 的**快照**里补行，请求路径一个字节都不动。
      //   （2026-10-17 先试过"让 providerAccounts 也展开单 Key"，结果账户级冷却把熔断器的
      //     **半开探测**提前拦掉、恢复路径被劫持（那条用例实测上游调用从 2 掉到 1），已回退。）
      //
      // 状态来源：单 Key 家没有账户级记录，它的"不可用"体现在**供应商级熔断**上，
      // 所以读 breaker（判据同 slotIsOpen），并把冷却范围标成"供应商级"而不是"账户级"。
      if (accts.length === 0) {
        const single = String(p.apiKey || '').trim();
        if (single && !upstreamKeyMissing(single)) {
          const key = accountKey(p.id, 'key1');
          seen.add(key);
          const b = breaker.get(String(p.id));
          const open = slotIsOpen(b);
          out.push({
            key,
            provider: p.id,
            id: 'key1',
            state: open ? 'breaker' : 'ok',
            remainMs: open ? Math.max(0, Number(b.openUntil || 0) - Date.now()) : 0,
            ...(open ? { reason: `渠道熔断（该家只有一把 Key，冷却记在供应商级）：连续失败 ${b.fails || 0} 次` } : {}),
            // 前端据此把冷却范围显示成"供应商级"，并把它与真正的多账户池条目区分开
            singleKey: true,
          });
        }
        continue;
      }
      for (const acct of accts) {
        const key = accountKey(p.id, acct.id);
        seen.add(key);
        const st = accountPool.get(key);
        // 账户级只反映账户级记录；模型级记录另列（否则 /health 会把"某模型限流"误报成"整把 Key 不可用"）
        const usable = coolEntryUsable(st);
        out.push({
          key,
          provider: p.id,
          id: acct.id,
          state: st && !usable ? st.state : 'ok',
          remainMs: st && !usable ? Math.max(0, st.until - Date.now()) : 0,
          ...(st && !usable ? { reason: st.reason } : {}),
          ...(accountLastUsed.get(p.id) === acct.id ? { lastUsed: true } : {}),
        });
      }
    }
  }
  // 模型级冷却（如 amd#key1 的 DeepSeek-V4.1-Flash 限流）——按 key 逐条列出，便于排查"为什么这个模型不走这家"
  for (const [k, st] of accountPool) {
    if (!st || !st.model) continue;
    if (Date.now() >= st.until) continue;
    modelScoped.push({
      key: k,
      provider: k.split('#')[0],
      model: st.model,
      state: st.state,
      remainMs: Math.max(0, st.until - Date.now()),
      reason: st.reason,
      modelScoped: true,
    });
  }
  // 兜底：配置里已删除、但进程内仍有冷却记录的账户也列出来（便于发现"配置改了仍被冷却"）
  for (const [key, st] of accountPool) {
    if (seen.has(key)) continue;
    if (st && st.model) continue;   // 模型级已在上方列出
    out.push({
      key,
      state: st.state,
      remainMs: Math.max(0, st.until - Date.now()),
      reason: st.reason,
      orphan: true,
    });
  }
  return out.concat(modelScoped);
}

/**
 * 模型级熔断的快照（2026-11-12 审计 M4）。
 *
 * 为什么单独加：上面 `accountPoolSnapshot` 只覆盖**账户级/供应商级**冷却，完全没有
 * 模型级（实测：单 Key 家连续 3 次 500 → 日志明写 `breaker OPEN: p1[m1] … **仅该模型**冷却 2 分钟`、
 * 路由明写 `[route] m1: 候选全部熔断`，而 `/health.accounts` 里那一行始终是 `state:"ok"`）。
 * 后果是界面/诊断看不到"这个模型为什么全不通"，用户只拿到一句 503 "temporarily in breaker
 * cooldown (network/upstream failures)" —— 而它可能根本不是网络问题。
 *
 * ⚠ 这里只**读**，不做清理：`trimModelBreaker()` 只在写表路径调用（读路径零副作用是本文件
 *   的既定契约）。/health 是免鉴权的，所以：
 *     · 只列"当前确实在冷却"的条目（`slotIsOpen` 为真），已过期的不出现；
 *     · `reason` 走 `maskSecrets`（与 accountPoolSnapshot 同口径）；
 *     · 条目数上界 50，按剩余冷却时间降序 —— 免鉴权接口不能被 model 键撑爆
 *       （model 是客户端可控字段，见 MODEL_BREAKER_MAX 那段注释）。
 */
function modelBreakerSnapshot(limit) {
  const cap = Number.isFinite(limit) && limit > 0 ? Math.floor(limit) : 50;
  const now = Date.now();
  const rows = [];
  for (const [k, b] of modelBreaker) {
    if (!b || !slotIsOpen(b)) continue;
    const sep = k.indexOf(MODEL_BREAKER_SEP);
    if (sep <= 0) continue;
    rows.push({
      provider: k.slice(0, sep),
      model: k.slice(sep + MODEL_BREAKER_SEP.length),
      state: b.state,
      remainMs: Math.max(0, Number(b.openUntil || 0) - now),
      opens: b.opens || 0,
      fails: b.fails || 0,
      ...(b.reason ? { reason: maskSecrets(String(b.reason)).replace(/\s+/g, ' ').slice(0, 120) } : {}),
      modelScoped: true,
    });
  }
  rows.sort((a, b) => b.remainMs - a.remainMs);
  if (rows.length > cap) rows.length = cap;
  return rows;
}


/**
 * 取该供应商本次要用的账户（轮询）。
 * 返回 null 表示"无账户池"（沿用顶层 apiKey 的旧路径）；返回 {accounts:[], allCooling:true}
 * 由调用方决定是否整体跳过。
 */
/**
 * 取该供应商本次要用的账户（轮询）。
 * 返回 null 表示"无账户池"（沿用顶层 apiKey 的旧路径）；返回 {accounts:[], allCooling:true}
 * 由调用方决定是否整体跳过。
 * `model` 传入时会额外排除"该模型正在限流冷却"的账户（模型级冷却，见 markAccountFailure）。
 */
function pickAccount(provider, model) {
  const accounts = providerAccounts(provider);
  if (accounts.length === 0) return { acct: null, accounts, cooling: 0 };
  const usable = accounts.filter((a) => accountUsable(provider.id, a, model));
  if (usable.length === 0) return { acct: null, accounts, cooling: accounts.length };
  const n = accountRR.get(provider.id) || 0;
  accountRR.set(provider.id, n + 1);
  return { acct: usable[n % usable.length], accounts, cooling: 0 };
}

/* ---------------- WorkBuddy 凭据：解析 / 刷新 / 身份头 ---------------- */

/** 解析桌面 App 的 auth 文件（两种形态：{auth,account} 嵌套 与 扁平） */
function parseWorkBuddyAuth(text) {
  let doc;
  try { doc = JSON.parse(text); } catch { return null; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
  const nested = doc.auth && typeof doc.auth === 'object' && !Array.isArray(doc.auth);
  const auth = nested ? doc.auth : doc;
  const account = nested && doc.account && typeof doc.account === 'object' ? doc.account : doc;
  const accessToken = typeof auth.accessToken === 'string' ? auth.accessToken : '';
  if (!accessToken) return null;
  const toMs = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n > 1e12 ? n : n * 1000;   // 秒 / 毫秒两种上游写法
  };
  const str = (v) => (typeof v === 'string' && v !== '' ? v : undefined);
  return {
    accessToken,
    refreshToken: typeof auth.refreshToken === 'string' ? auth.refreshToken : '',
    expiresAtMs: toMs(auth.expiresAt ?? auth.expires_at),
    refreshExpiresAtMs: toMs(auth.refreshExpiresAt),
    domain: str(auth.domain) || '',
    uid: str(account.uid) || '',
    enterpriseId: str(account.enterpriseId),
    nickname: str(account.nickname),
  };
}

/* ---------------- WorkBuddy 5.6+：静态加密凭据的解封 ---------------- */

/**
 * 取回「静态加密」（at-rest）的密钥。
 *
 * ## 为什么必须借 WorkBuddy 自己的二进制
 *
 * WorkBuddy 5.6 起把 `auth.accessToken` / `auth.refreshToken` 从明文改成
 * `{"$wbEncrypted":1,"envelope":"<base64>"}` 信封（AES-256-GCM）。开信封需要
 * `atRestSecretKey`，而它只存在于 **WorkBuddy 定制版 Electron 的私有绑定**
 * `process._linkedBinding('electron_browser_workbuddy_storage')` 里 —— 这是主进程内的
 * native 绑定，本进程（普通 Node）**调不到**。
 *
 * 办法是：把 WorkBuddy **自己的 exe** 以 `ELECTRON_RUN_AS_NODE=1` 跑一次，让它当普通 Node
 * 执行一小段脚本，把 `loggerGet()` 的返回值打到 stdout。那条路走的是它自己的绑定，合法且只读：
 *   · 不碰它的任何文件（脚本只 `process.stdout.write`）
 *   · 不改它的配置、不注入、不挂钩子
 *   · 拿到的 payload 只在内存里缓存，绝不落盘、绝不记日志
 *
 * 算法与 AAD 逐字节照抄自 WorkBuddy 5.6.2 自己的 `buildAuthenticatedContextAad`
 * （对照实现：github.com/corrinehu/dsh-workbuddy-connect 的
 * `src/desktop-credential-protection.ts`，含活体验证记录）。
 */
const WORKBUDDY_AT_REST_HELPER =
  '(async () => {'
  + ' let v = process._linkedBinding(\'electron_browser_workbuddy_storage\').loggerGet();'
  // ① 有的构建里 loggerGet() 返回的是 Promise（异步读 keychain），不 await 就会写出 "{}"。
  + ' if (v && typeof v.then === \'function\') v = await v;'
  // ② 有的构建返回对象而不是字符串，早先 String(v) 会写成 "[object Object]"。
  + ' process.stdout.write(typeof v === \'string\' ? v : JSON.stringify(v));'
  + '})()';

/** 允许显式指定 WorkBuddy 的主程序（装机位置不标准时用）。 */
const WORKBUDDY_ELECTRON_BIN_ENV = 'WORKBUDDY_ELECTRON_BIN';

/**
 * WorkBuddy 主程序的候选路径（国内版）。
 *
 * ⚠ 可执行文件名不能想当然。macOS 上 WorkBuddy 是**改名过的 Electron**，
 * 但 `Info.plist` 里 `CFBundleExecutable` 指向的是 `Electron` 而**不是** `WorkBuddy`
 * —— 写 `Contents/MacOS/WorkBuddy` 会永远命不中（existsSync 恒为 false），
 * 表现为"macOS 上 workbuddy 永远取不到密钥、永远连不上"，而日志只会说
 * "取不到静态加密密钥"。
 *
 * 依据：参照实现 corrinehu/dsh-workbuddy-connect 的 `variants.ts:118`
 * 实测确认的路径是 `/Applications/WorkBuddy.app/Contents/MacOS/Electron`
 *（国际版 WorkBuddy AI 同理，见 `variants.ts:145`）。
 *
 * 两个名字都列（新版/旧版打包方式可能不同），代价只是多一次 existsSync。
 */
function workbuddyElectronCandidates() {
  const out = [];
  const explicit = String(process.env[WORKBUDDY_ELECTRON_BIN_ENV] || '').trim();
  if (explicit) out.push(explicit);
  if (process.platform === 'win32') {
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    const lad = process.env.LOCALAPPDATA || '';
    out.push(path.join(pf, 'WorkBuddy', 'WorkBuddy.exe'));
    out.push(path.join(pf86, 'WorkBuddy', 'WorkBuddy.exe'));
    if (lad) out.push(path.join(lad, 'Programs', 'WorkBuddy', 'WorkBuddy.exe'));
    // 固定三条只是**快路径**；装在自选目录时全靠下面两条兜底（见各自注释）。
    // 顺序：显式环境变量 → 固定路径 → 注册表 → 目录扫描 → 邻居/子目录展开。
    for (const p of workbuddyRegistryCandidates()) out.push(p);
    for (const p of workbuddyScannedCandidates()) out.push(p);
    // 最后一步：从上面所有候选的**所在目录**再找一层，把真正的 Electron 主体挖出来。
    // 没有它，5.12+ 的机器会一直拿启动器当 Electron 试（见 workbuddyExpandedCandidates 的注释）。
    for (const p of workbuddyExpandedCandidates(out.slice())) out.push(p);
    // 去重：注册表与目录扫描必然与固定路径重叠，重复的候选会让同一次探测
    // 把同一个 exe spawn 两遍（白等两个超时）。Windows 路径大小写不敏感。
    const seen = new Set();
    const uniq = [];
    for (const p of out) {
      const k = String(p || '').toLowerCase();
      if (!k || seen.has(k)) continue;
      seen.add(k);
      uniq.push(p);
    }
    // ⚠ 排序：**像 Electron 主体的排前面**。
    // 这条不只是性能 —— 5.12+ 的启动器被 spawn 时会在用户机器上真的拉起 WorkBuddy 主界面
    //（`child-started pid=…`），而且必然拿不到 payload，白等到超时。
    // 显式指定的路径永远排第一（用户说哪个就试哪个，哪怕体积不像）。
    const explicitKey = explicit.toLowerCase();
    const rank = (p) => (String(p).toLowerCase() === explicitKey ? 4 : workbuddyElectronScore(p));
    return uniq
      .map((p, i) => ({ p, i, r: rank(p) }))
      .sort((a, b) => (b.r - a.r) || (a.i - b.i))
      .map((x) => x.p);
  } else if (process.platform === 'darwin') {
    // 实测确认的名字在前（Electron），WorkBuddy 作为兜底
    out.push('/Applications/WorkBuddy.app/Contents/MacOS/Electron');
    out.push('/Applications/WorkBuddy.app/Contents/MacOS/WorkBuddy');
    const homeApps = process.env.HOME ? path.join(process.env.HOME, 'Applications') : '';
    if (homeApps) {
      out.push(path.join(homeApps, 'WorkBuddy.app', 'Contents', 'MacOS', 'Electron'));
      out.push(path.join(homeApps, 'WorkBuddy.app', 'Contents', 'MacOS', 'WorkBuddy'));
    }
  }
  return out;
}

/**
 * 从注册表里找 WorkBuddy 的安装位置（Windows）。
 *
 * ⚠ 为什么不能只靠固定路径：实测 WorkBuddy 5.11.3 的卸载项 `InstallLocation`
 * **是空字符串**，真正可用的线索只有 `DisplayIcon`（`C:\Program Files\WorkBuddy\WorkBuddy.exe,0`）。
 * 装在非默认盘/非默认目录（很常见：用户自选安装位置、绿色版、或者同时装了国内版与国际版）
 * 时，固定三条路径全部不命中 → 表现为"别的电脑上 workbuddy 渠道永远不可用"，
 * 而日志只会说"取不到静态加密密钥"，完全指不到安装位置。
 *
 * 这里用 `reg query`（系统自带，不引第三方依赖）读三个 hive，失败一律静默：
 * 拿不到注册表不应该让整个探测报错。
 */
function workbuddyRegistryCandidates() {
  if (process.platform !== 'win32') return [];
  const keys = [
    'HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKLM\\SOFTWARE\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
    'HKCU\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  ];
  /** 一个卸载项下可能出现的可执行文件路径字段。 */
  const pathFields = ['DisplayIcon', 'InstallLocation', 'UninstallString'];
  const seen = new Set();
  const out = [];
  const push = (p) => {
    const v = String(p || '').trim();
    if (!v) return;
    const key = v.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(v);
  };
  for (const root of keys) {
    let text = '';
    try {
      // 只取含 WorkBuddy 的 REG_SZ 值：`/s` 整棵树扫一遍要 700+ms（本机实测 70372 字符），
      // 带 `/f` 后只剩几百字符。不存在的 hive 会以非零码退出 —— 静默跳过。
      text = String(execFileSync('reg', ['query', root, '/s', '/f', 'WorkBuddy', '/t', 'REG_SZ'],
        { timeout: 8_000, windowsHide: true, maxBuffer: 4 * 1024 * 1024, encoding: 'utf8' }) || '');
    } catch { continue; }
    // ⚠ 卸载项的子键名是**纯 GUID**，关键字只出现在值里（DisplayName / Comments / DisplayIcon …）。
    // 本机实测：按"键名里有没有 WorkBuddy"判定时 registry 恒为空，功能等于没写 —— 必须按整段内容判定。
    for (const block of text.split(/\r?\n(?=HKEY_)/)) {
      if (!/workbuddy|codebuddy/i.test(block)) continue;
      for (const line of block.split(/\r?\n/)) {
        const m = /^\s+([A-Za-z]+)\s+REG_SZ\s+(.+?)\s*$/.exec(line);
        if (!m) continue;
        if (!pathFields.includes(m[1])) continue;
        const v = m[2].replace(/^"|"$/g, '').replace(/,\s*-?\d+$/, '').trim();
        if (!v) continue;
        if (m[1] === 'UninstallString') {
          // 天然形如 `"C:\…\Uninstall WorkBuddy.exe" /allusers`：去掉引号与 `.exe` 之后的尾巴，
          // 再砍掉最后一段文件名，剩下的就是安装目录 → 允许拼主程序名。
          // 直接拿整串当路径 existsSync 必然 false，白占一条候选（本机实测就是这种情况）。
          const dir = v.replace(/^"+/, '').replace(/\.exe"?.*$/i, '').replace(/[\\/][^\\/]*$/, '');
          if (!dir || !/[\\/]/.test(dir)) continue;
          for (const dirName of ['WorkBuddy', 'WorkBuddy AI', 'CodeBuddy']) {
            push(path.join(dir, dirName + '.exe'));
          }
          continue;
        }
        // InstallLocation 是目录（实测 WorkBuddy 5.11.3 为空串）→ 拼可执行文件名。
        if (m[1] === 'InstallLocation' || !/\.exe$/i.test(v)) {
          push(path.join(v, 'WorkBuddy.exe'));
          push(path.join(v, 'WorkBuddy AI.exe'));
          continue;
        }
        push(v);
      }
    }
  }
  return out;
}
/**
 * 扫常见安装目录（Windows）。
 *
 * 只读一层子目录名、**不做递归**：安装位置再怪，也总是落在
 * `%LOCALAPPDATA%\Programs`、`%ProgramFiles%`、`%ProgramFiles(x86)%` 这几处的某个子目录里，
 * 名字可能带版本后缀/渠道后缀（`WorkBuddy 5.11.3`、`WorkBuddyAI`、`CodeBuddy*`）。
 * 递归扫描会让每次冷启动都遍历整块磁盘，代价远大于收益。
 */
function workbuddyScannedCandidates() {
  if (process.platform !== 'win32') return [];
  const roots = [
    process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs') : '',
    process.env.LOCALAPPDATA || '',
    process.env.ProgramFiles || 'C:\\Program Files',
    process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
  ].filter(Boolean);
  const exeNames = ['WorkBuddy.exe', 'WorkBuddy AI.exe', 'CodeBuddy.exe'];
  const out = [];
  for (const root of roots) {
    let entries = [];
    try { entries = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (!/workbuddy|codebuddy/i.test(ent.name)) continue;
      for (const exe of exeNames) {
        const full = path.join(root, ent.name, exe);
        try { if (fs.existsSync(full)) out.push(full); } catch { /* 权限不足等，忽略 */ }
      }
    }
  }
  return out;
}

/**
 * Electron 主体的**最小体积**。
 *
 * ⚠ 为什么需要这条判据：WorkBuddy 5.12.x 起，装进
 * `%LOCALAPPDATA%\Programs\WorkBuddy\WorkBuddy.exe` 的那个 exe **不再是 Electron 本体**，
 * 而是新版引入的**启动器**：它只打印
 *   `activation-log launch version=5.12.2 pendingRevision=0`
 *   `activation-log launch child-started pid=18060`
 * 然后拉起真正的子进程就退出。启动器**不认** `ELECTRON_RUN_AS_NODE`，
 * 所以它永远不会吐出 payload —— 现场日志里"输出不是 JSON 对象（长度 100）"就是这个原因。
 * 而旧版的真身是一个 195 MB 的 Electron 二进制，两者体积差 600 倍以上，可作廉价判据。
 *
 * 本机实测（5.11.3，Program Files）：`WorkBuddy.exe` 195.1 MB（Electron 真身）、
 * `RepairApp.exe` 0.3 MB、`Uninstall WorkBuddy.exe` 0.3 MB。
 * 阈值取 60 MB：比任何 Electron 构建都小得多，又远大于启动器/修复器。
 */
const WORKBUDDY_ELECTRON_MIN_BYTES = 60 * 1024 * 1024;

/**
 * 给一个候选 exe 打分，用来决定**先试哪个**。
 *
 *   3 = 体积像 Electron 主体，且同级有 `resources/app.asar`（最像真身）
 *   2 = 体积像 Electron 主体
 *   1 = 存在但体积不像 Electron（多半是启动器/修复器/卸载器）
 *   0 = 不存在或读不到
 *
 * 排序是必须的：启动器一旦被先 spawn，除了必然失败，还会**在用户机器上真的拉起
 * WorkBuddy 主界面**（`child-started pid=…`），并且要等到超时才收尾。
 */
function workbuddyElectronScore(exe) {
  let st = null;
  try { st = fs.statSync(exe); } catch { return 0; }
  if (!st.isFile() || st.size < WORKBUDDY_ELECTRON_MIN_BYTES) return 1;
  let hasAsar = false;
  try { hasAsar = fs.existsSync(path.join(path.dirname(exe), 'resources', 'app.asar')); } catch { /* 忽略 */ }
  return hasAsar ? 3 : 2;
}

/**
 * 从候选 exe 的**所在目录**再往外找一层，把真正的 Electron 主体揪出来。
 *
 * 背景见 {@link WORKBUDDY_ELECTRON_MIN_BYTES}：5.12+ 的安装目录里，被注册表/目录扫描
 * 带出来的 `WorkBuddy.exe` 可能只是门面，真身在带版本号的子目录里
 *（`app-5.12.2\WorkBuddy.exe` 这类 electron-updater 布局）。
 *
 * ⚠ 只扫一层不够：5.12.3 起本机实测布局是
 *   `C:\Program Files\WorkBuddy\WorkBuddy.exe`            （0.5 MB 启动器）
 *   `C:\Program Files\WorkBuddy\versions\5.12.3\WorkBuddy-app.exe`（195 MB 真身）
 * 真身在**两层**子目录下，只扫一层会漏掉，候选里就只剩 `share-target\WorkBuddyShareTarget.exe`
 * 这类辅助程序 —— 日志表现为"取不到静态加密密钥 / 这些位置都没有 WorkBuddy 主程序"。
 * 所以对名字像版本容器的目录（`versions*` / 纯版本号）再多展开一层；
 * 仍然不做无界递归：安装根下的子目录数量很少，代价可以忽略。
 */
function workbuddyExpandedCandidates(seeds) {
  if (process.platform !== 'win32') return [];
  const dirs = new Set();
  for (const p of seeds) {
    const d = path.dirname(String(p || ''));
    if (!d || d === '.' ) continue;
    try { if (fs.statSync(d).isDirectory()) dirs.add(d); } catch { /* 目录不存在 → 跳过 */ }
  }
  const out = [];
  const seen = new Set();
  const consider = (full) => {
    const k = full.toLowerCase();
    if (seen.has(k)) return;
    seen.add(k);
    if (workbuddyElectronScore(full) >= 2) out.push(full);
  };
  for (const dir of dirs) {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    // ① 同目录（最常见：升级把启动器放在真身旁边）
    for (const ent of entries) {
      if (ent.isFile() && /\.exe$/i.test(ent.name)) consider(path.join(dir, ent.name));
    }
    // ② 一层子目录（electron-updater 的 `app-<版本>` 布局）
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      const sub = path.join(dir, ent.name);
      let inner = [];
      try { inner = fs.readdirSync(sub, { withFileTypes: true }); } catch { continue; }
      for (const e2 of inner) {
        if (e2.isFile() && /\.exe$/i.test(e2.name)) consider(path.join(sub, e2.name));
      }
    }
    // ③ 二层子目录：5.12.3+ 的 `versions\<版本>\<exe>` 布局（本机实测真身就在这里）。
    //    只对名字像"版本容器"的子目录再展开一层，避免漫无目的遍历。
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      if (!/^(versions?|current|latest|app)$/i.test(ent.name) && !/^v?\d+(\.\d+)+/.test(ent.name)) continue;
      const sub = path.join(dir, ent.name);
      let inner = [];
      try { inner = fs.readdirSync(sub, { withFileTypes: true }); } catch { continue; }
      for (const e2 of inner) {
        if (!e2.isDirectory()) continue;
        const sub2 = path.join(sub, e2.name);
        let inner2 = [];
        try { inner2 = fs.readdirSync(sub2, { withFileTypes: true }); } catch { continue; }
        for (const e3 of inner2) {
          if (e3.isFile() && /\.exe$/i.test(e3.name)) consider(path.join(sub2, e3.name));
        }
      }
    }
  }
  return out;
}

/** keyId → 已解出的 atRestSecretKey（只在内存里）。 */
const workbuddyAtRestKeys = new Map();   // keyId → Buffer
let workbuddyAtRestProbe = null;         // 单飞：并发请求共享一次探测

/**
 * 探测失败后的冷却截止时刻。
 *
 * ⚠ 没有它是个**真实的性能坑**：成功路径靠 `workbuddyAtRestKeys` 命中来跳过探测，
 * 但**失败路径什么都不留** —— 于是"装了 WorkBuddy 但候选路径都不对"的用户
 * （最典型：macOS 上路径写错，见 workbuddyElectronCandidates 的注释）
 * **每一个请求**都会把全部候选串行跑一遍。单次超时 60s × N 个候选，
 * 而且是在请求热路径上同步等待 —— 表现为"workbuddy 的模型每次都卡几分钟"。
 *
 * 冷却期内直接抛上次的错，不再 spawn。默认 5 分钟：足够让用户装好/改好环境变量后
 * 自动恢复，又不会每个请求都去撞一次。
 */
let workbuddyAtRestCooldownUntil = 0;
let workbuddyAtRestLastError = '';
const WORKBUDDY_AT_REST_FAIL_COOLDOWN_MS = (() => {
  const n = Number(process.env.DSH_GATEWAY_WB_KEY_COOLDOWN_MS);
  return Number.isFinite(n) && n >= 0 ? n : 5 * 60_000;
})();

/**
 * 单个候选的最长等待。
 *
 * 实测（本机，Windows，4 次）：WorkBuddy.exe 取 payload 只要 146–537ms
 *（首次冷启动最慢）。60s 是**三个数量级的余量**，而它乘上候选数就是最坏等待 ——
 * 一个卡住的候选会把后面的候选全挡住。降到 15s：仍是实测值的 30 倍以上，
 * 但最坏路径从"3 分钟"变成"45 秒"。
 * 可用 DSH_GATEWAY_WB_KEY_TIMEOUT_MS 覆盖（装在慢盘/网络盘上的用户可能需要调大）。
 */
const WORKBUDDY_AT_REST_TIMEOUT_MS = (() => {
  const n = Number(process.env.DSH_GATEWAY_WB_KEY_TIMEOUT_MS);
  return Number.isFinite(n) && n > 0 ? n : 15_000;
})();

/**
 * 一句话给出**这次失败该怎么处理**。
 *
 * ⚠ 原来无论什么原因都只说"可设环境变量 WORKBUDDY_ELECTRON_BIN"，于是
 * "装了新版 WorkBuddy 但装到了自选目录"和"根本没装 WorkBuddy"得到同一句提示，
 * 用户只能去猜。这里按尝试结果的形状分流：
 *   · 全是"不存在"        → 根本没装（或装在移动盘/网络盘上没挂载）→ 先装 WorkBuddy
 *   · 有"spawn 失败/超时"  → exe 在但跑不起来（被杀软拦、权限、32/64 位不匹配）→ 手动指路径
 *   · 有"payload 形状不对" → 装了但版本过旧/未登录 → 升级并登录一次 WorkBuddy
 */
function workbuddyProbeHint(tried) {
  const hasBadBinding = tried.some((t) => /binding|loggerGet|_linkedBinding/i.test(t));
  // ⚠ 启动器要**先于** hasBadPayload 判定：它的输出（`activation-log launch …`）也算"不是 JSON"，
  // 会被 hasBadPayload 命中，于是给出"升级并登录"这种完全无关的建议。
  const hasLauncher = tried.some((t) => /activation-log|child-started|launch version/i.test(t));
  const hasBadPayload = tried.some((t) => /payload|version|无输出|不是 JSON/i.test(t));
  const hasSpawnErr = tried.some((t) => /spawn|ENOENT|EACCES|timed? ?out|超时|失败/i.test(t) && !/不存在/.test(t));
  const tail = `也可在该账户配置里直接写 apiKey（绕过桌面凭据，最省事）。`;
  if (hasLauncher) {
    return '找到的 WorkBuddy.exe 是**启动器**而不是 Electron 本体'
      + '（它只打印 activation-log 然后拉起子进程，不认 ELECTRON_RUN_AS_NODE）——'
      + '新版本（5.12+）把启动器放在了安装目录根部，真正的 Electron 在带版本号的子目录里。'
      + '本版会自动往子目录里找；若仍失败，请把环境变量 '
      + `${WORKBUDDY_ELECTRON_BIN_ENV} 指向那个**大约 150–200 MB** 的 WorkBuddy.exe。` + tail;
  }
  if (hasBadBinding) {
    // 典型：`No such binding was linked` / `Cannot read properties of undefined (reading 'loggerGet')`。
    // 说明那个 exe **不是** WorkBuddy（或版本差异太大，私有绑定改了名）。
    return '找到的程序里没有 WorkBuddy 的私有存储绑定（loggerGet）—— 多半指错了程序或版本过旧：'
      + '请升级 WorkBuddy 到最新版并登录一次；'
      + `若 WorkBuddy 装在非默认目录，设环境变量 ${WORKBUDDY_ELECTRON_BIN_ENV} 指向 WorkBuddy.exe。` + tail;
  }
  if (hasBadPayload) {
    return '候选程序都跑起来了但拿不到 version:1 payload —— 多半是 WorkBuddy 版本过旧或尚未登录：'
      + '请打开 WorkBuddy 登录一次并升级到最新版，再重启本网关。'
      + `若仍不行，设环境变量 ${WORKBUDDY_ELECTRON_BIN_ENV} 指向 WorkBuddy 主程序。` + tail;
  }
  if (hasSpawnErr) {
    return '候选程序存在但启动失败（杀软拦截/权限不足/位数不匹配）：'
      + `请设环境变量 ${WORKBUDDY_ELECTRON_BIN_ENV} 指向 WorkBuddy 主程序。` + tail;
  }
  return '这些位置都没有 WorkBuddy 主程序 —— 若确实装了，说明装在非默认目录：'
    + `请设环境变量 ${WORKBUDDY_ELECTRON_BIN_ENV} 指向 WorkBuddy.exe。` + tail;
}

/**
 * 把"拿到了 stdout 但不是 version:1 payload"翻译成人能看懂的一句话。
 *
 * ⚠ 原来这里只有一句 `返回的不是 version:1 payload`，于是用户在**别的机器**上
 * 只能看到这句话，完全无法区分下面这几种完全不同的故障：
 *   · 那个 exe 根本不是 WorkBuddy（用户自己指了个别的 Electron 程序）
 *   · WorkBuddy 版本过旧 / 打包方式不同 → 绑定里没有 `loggerGet`
 *   · WorkBuddy 装了但没登录 → payload 是 `{"version":1}` 却没有 `atRestSecretKey`
 *   · payload 是别的形状（例如 `{error:...}` / 字符串 / 已废弃的字段名）
 * 这三种的处置方式完全不同（换程序 / 升级 / 登录），所以必须把 stdout 的
 * **形状**（长度、是否 JSON、有哪些键、前若干可见字符）带进错误信息。
 *
 * 只输出头部片段，且这里的内容本来就只在用户点开"账户详情"时才看得到 ——
 * payload 里的 `atRestSecretKey` 永远不会出现在这里（命中 `version:1` + 有 key
 * 的分支在上面已经 return 了）。
 */
function describeWorkbuddyBadPayload(stdout, payload) {
  const text = String(stdout || '').trim();
  if (!text) {
    // ⚠ 空 stdout 有**两种**完全不同的原因，旧文案把它们混成一句"不是 version:1 payload"：
    //   ① 这个 exe 根本不是 Electron 程序（用户指错了）；
    //   ② 它是 Electron，但构建时**关掉了 `ELECTRON_RUN_AS_NODE` fuse**（新版本为了
    //      防"拿任意 JS 跑进 App 进程"把它关了）→ 我们传的脚本被忽略、进程拉起 GUI、
    //      stdout 一个字节都没有。
    //   ②在用户看来和"WorkBuddy 没装"一模一样，但处置方式完全不同（换/降级版本 vs 指路径）。
    return '无输出（进程起来了但 stdout 为空）：这个 exe 要么不是 Electron 程序，'
      + '要么它的构建关闭了 ELECTRON_RUN_AS_NODE（新版 WorkBuddy 可能如此）——'
      + '这种版本无法在进程外取密钥，请在该账户里直接写 apiKey';
  }
  if (!payload || typeof payload !== 'object') {
    // ⚠ 5.12+ 的启动器专有形态：拉子进程前往 stdout 吐两行 `activation-log launch …`。
    //   认出来就能直接说清"这不是 Electron 本体"，而不是让用户去猜"为什么不是 JSON"。
    if (/activation-log|child-started/i.test(text)) {
      return '这个 exe 是 WorkBuddy 的启动器（只打印 activation-log 就拉起子进程），不是 Electron 本体——'
        + '它不认 ELECTRON_RUN_AS_NODE，拿不到 payload。真身在安装目录的子目录里（约 150–200 MB）'
        + '（长度 ' + text.length + '）';
    }
    return '输出不是 JSON 对象（长度 ' + text.length + '）：' + JSON.stringify(text.slice(0, 120));
  }
  const keys = Object.keys(payload).slice(0, 6).join(',');
  // ⚠ 空对象 `{}` 是本项目真实踩过的坑：某些构建里 `loggerGet()` 返回的是 **Promise**，
  // 旧 helper 直接 `JSON.stringify(Promise)` 得到 `"{}"` —— 于是用户看到的就是
  // "返回的不是 version:1 payload"，而真正的原因是"少了 await"。
  if (!keys) {
    return 'payload 是空对象 {}：多半是 loggerGet() 返回了 Promise 而没 await'
      + '（本版已修；若仍出现说明该版本是别的异步形态）——请升级 WorkBuddy 后重试，'
      + '或直接在该账户里写 apiKey';
  }
  if (payload.version !== undefined && payload.version !== 1) {
    return 'payload version=' + JSON.stringify(payload.version) + '（需要 1），键：' + (keys || '(空)');
  }
  if (payload.version === 1 && typeof payload.atRestSecretKey !== 'string') {
    return 'payload 是 version:1 但没有 atRestSecretKey（WorkBuddy 未登录或密钥未初始化），键：' + (keys || '(空)');
  }
  return '返回的不是 version:1 payload（长度 ' + text.length + '，键：' + (keys || '(空)') + '）';
}

/** 跑一次 WorkBuddy 自己的 exe，取回 payload。 */
function probeWorkBuddyAtRest() {
  if (workbuddyAtRestProbe) return workbuddyAtRestProbe;
  // 冷却期内不再 spawn（见 workbuddyAtRestCooldownUntil 的注释）
  if (Date.now() < workbuddyAtRestCooldownUntil) {
    return Promise.reject(new Error(workbuddyAtRestLastError
      + `（${Math.ceil((workbuddyAtRestCooldownUntil - Date.now()) / 1000)}s 内不再重试；`
      + '设 DSH_GATEWAY_WB_KEY_COOLDOWN_MS=0 可关闭冷却）'));
  }
  let helperDir = '';   // 本次探测的私有临时目录（在下面的 finally 里删除）
  workbuddyAtRestProbe = (async () => {
    // 助手脚本要落到**私有随机目录**，不能用 `os.tmpdir()/llm-gateway-wb-helper.js` 这种
    // 固定可预测路径（审计 s08/4004）：路径可预测 + 从不删除，在 POSIX 多用户机器上被他人
    // 预建同名目录/只读文件后（EISDIR/EACCES），每个需要解封凭据的请求都会失败，
    // 而写失败又发生在设置冷却之前 —— 于是每个请求都重试再失败一次。
    let helperPath = '';
    try {
      helperDir = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-gateway-wb-'));
      helperPath = path.join(helperDir, 'helper.js');
      fs.writeFileSync(helperPath, WORKBUDDY_AT_REST_HELPER, { mode: 0o700 });
    } catch (e) {
      const msg = '写 helper 脚本失败：' + (e && e.message);
      // 写失败同样要记冷却与原因：否则失败路径什么都不留 → 每个请求都重跑一遍。
      workbuddyAtRestLastError = msg;
      workbuddyAtRestCooldownUntil = Date.now() + WORKBUDDY_AT_REST_FAIL_COOLDOWN_MS;
      throw new Error(msg);
    }
    const tried = [];
    // ⚠ 先筛一层：只要候选里**有真正的 Electron 主体**（体积判据见
    //   WORKBUDDY_ELECTRON_MIN_BYTES），就完全不 spawn 那几个"启动器/修复器/卸载器"。
    //   不是为了省时间 —— 5.12+ 的启动器被 spawn 会**在用户机器上真的弹出 WorkBuddy 主界面**
    //   并留下子进程（现场日志里的 `child-started pid=18060`），对用户是明显的副作用。
    const candidates = workbuddyElectronCandidates();
    // 三档收窄，尽量不让"长得像但不是"的程序被 spawn：
    //   ① 有 resources/app.asar 同级（真正的 Electron 主应用，本机得分 3）
    //   ② 仅体积像（得分 2）—— 例如 share-target 之类 88 MB 的辅助程序
    //   ③ 什么都没有 → 退回原始列表（只可能是启动器，至少把诊断信息带回来）
    const withAsar = candidates.filter((p) => workbuddyElectronScore(p) >= 3);
    const bigOnes = candidates.filter((p) => workbuddyElectronScore(p) >= 2);
    const toTry = withAsar.length > 0 ? withAsar : (bigOnes.length > 0 ? bigOnes : candidates);
    for (const exe of toTry) {
      if (!exe || !fs.existsSync(exe)) { tried.push(exe + '(不存在)'); continue; }
      let stdout = '';
      try {
        stdout = await new Promise((resolve, reject) => {
          execFile(exe, [helperPath], {
            // 关键：让它把自己当普通 Node 跑，而不是拉起 GUI。
            env: Object.assign({}, process.env, { ELECTRON_RUN_AS_NODE: '1' }),
            timeout: WORKBUDDY_AT_REST_TIMEOUT_MS,
            windowsHide: true,
            maxBuffer: 1024 * 1024,
          }, (err, so) => (err ? reject(err) : resolve(String(so))));
        });
      } catch (e) {
        // ⚠ 这里带上 stderr：`_linkedBinding` 在**没有那个私有绑定**的版本上会抛
        //   "No such binding was linked"，而 stdout 是空的 —— 旧实现只在上面那句
        //   通用的"返回的不是 version:1 payload"里体现，用户完全看不出是"绑定名变了"。
        //   有了 stderr 摘要，"版本过旧/绑定改名"与"exe 不是 WorkBuddy"就能一眼分开。
        const errText = String((e && (e.stderr || e.message)) || 'spawn 失败').replace(/\s+/g, ' ').trim();
        tried.push(exe + '(' + errText.slice(0, 140) + ')');
        continue;
      }
      let payload = null;
      try { payload = JSON.parse(stdout.trim()); } catch { /* 不是 JSON */ }
      // 双重编码兜底：有些版本/某些打包方式下 `loggerGet()` 返回的是一个**字符串化的 JSON**
      // （甚至被我们的 helper JSON.stringify 之后再套一层），parse 第一次得到的是 string。
      if (typeof payload === 'string') {
        try { payload = JSON.parse(payload); } catch { /* 就真的只是一段文本 */ }
      }
      if (!payload || payload.version !== 1 || typeof payload.atRestSecretKey !== 'string') {
        tried.push(exe + '(' + describeWorkbuddyBadPayload(stdout, payload) + ')');
        continue;
      }
      const secret = payload.atRestSecretKey;
      const raw = Buffer.from(secret, 'base64');
      if (raw.length !== 32 || raw.toString('base64') !== secret || raw.every((b) => b === 0)) {
        tried.push(exe + '(secret 不是 32 字节规范 base64)');
        continue;
      }
      const key = crypto.createHash('sha256').update(secret, 'utf8').digest();
      const keyId = crypto.createHash('sha256').update(key).digest('hex').slice(0, 16);
      workbuddyAtRestKeys.set(keyId, key);
      // 成功 → 清掉失败冷却（用户可能刚装好 WorkBuddy / 刚设好环境变量）
      workbuddyAtRestCooldownUntil = 0;
      workbuddyAtRestLastError = '';
      // 只记"拿到了 + keyId"，绝不记密钥/payload 本身。
      log(`WorkBuddy 静态加密密钥已取回（keyId=${keyId}，来自 ${path.basename(exe)}）`);
      return keyId;
    }
    // 全部候选都失败 → 记冷却，避免**每个请求**都把候选串行重跑一遍（见 cooldown 注释）
    //
    // 候选变多之后这里可能很长（注册表 + 目录扫描会带进来一批"根本不存在"的路径），
    // 而这条消息会原样出现在 GUI 的账户详情里、并进日志 —— 只保留前 8 条，省略的给个计数。
    const shown = tried.slice(0, 8).join('；') + (tried.length > 8 ? `；…另 ${tried.length - 8} 个候选未列出` : '');
    const err = '取不到 WorkBuddy 静态加密密钥。已尝试：' + shown
      + `。${workbuddyProbeHint(tried)}`;
    workbuddyAtRestLastError = err;
    workbuddyAtRestCooldownUntil = Date.now() + WORKBUDDY_AT_REST_FAIL_COOLDOWN_MS;
    if (WORKBUDDY_AT_REST_FAIL_COOLDOWN_MS > 0) {
      log(`WorkBuddy 静态加密密钥探测失败，${Math.round(WORKBUDDY_AT_REST_FAIL_COOLDOWN_MS / 1000)}s 内不再重试：${tried.join('；')}`);
    }
    throw new Error(err);
  })().finally(() => {
    workbuddyAtRestProbe = null;
    // 私有目录用完即删（审计 s08/4004）：helper 只是几行脚本，没有复用价值。
    if (helperDir) {
      try { fs.rmSync(helperDir, { recursive: true, force: true }); } catch { /* 清不掉不影响结果 */ }
    }
  });
  return workbuddyAtRestProbe;
}

/** 构造 AAD —— 逐字节照抄 WorkBuddy 5.6.2 的 buildAuthenticatedContextAad。 */
function workbuddyAad(keyId, suite) {
  const lp = (v) => { const b = Buffer.from(v, 'utf8'); const h = Buffer.allocUnsafe(4); h.writeUInt32BE(b.length); return Buffer.concat([h, b]); };
  const s = Buffer.allocUnsafe(4); s.writeUInt32BE(suite);
  return Buffer.concat([
    Buffer.from('WB-AAD\0', 'ascii'), Buffer.from([1]),
    lp('WBEV1'),                        // framing magic（凭据字段固定 WBEV1）
    lp('sym-v1'),                       // 方案
    s,                                  // suite
    lp(keyId),
    Buffer.from([2]), Buffer.from([0]), Buffer.from([0]),
  ]);
}

/** 判断一个字段值是不是加密信封。 */
function workbuddyIsWrapped(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v) && v.$wbEncrypted === 1 && typeof v.envelope === 'string';
}

/** 解开一个信封；解不开返回 null（调用方据此给出准确报错）。 */
function openWorkBuddyField(key, wrapped) {
  let inner = null;
  try { inner = JSON.parse(Buffer.from(wrapped.envelope, 'base64').toString('utf8')); } catch { return null; }
  if (!inner || typeof inner !== 'object') return null;
  const suite = Number(inner.suite) || 1;
  const keyId = String(inner.keyId || '');
  const b64 = (v) => { try { return Buffer.from(String(v || ''), 'base64'); } catch { return null; } };
  const nonce = b64(inner.nonce);
  const authTag = b64(inner.authTag);
  const ciphertext = b64(inner.ciphertext);
  if (!nonce || !authTag || !ciphertext || nonce.length !== 12 || authTag.length !== 16) return null;
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: 16 });
    d.setAAD(workbuddyAad(keyId, suite));
    d.setAuthTag(authTag);
    return Buffer.concat([d.update(ciphertext), d.final()]).toString('utf8');
  } catch {
    // GCM 校验失败 = "不是这个密钥 / 不是这个格式"，不重试、不猜测别的 framing。
    return null;
  }
}

/**
 * 把桌面凭据文档里的加密字段解成明文，返回**新的 JSON 文本**（其余字段原样保留）。
 *
 * 这样设计是为了让下游的 `parseWorkBuddyAuth` 完全不用改 —— 它读的仍然是明文形态。
 * 非加密文档原样返回（零开销）。
 */
async function openWorkBuddyAuthText(text) {
  let doc = null;
  try { doc = JSON.parse(text); } catch { return text; }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return text;
  const nested = doc.auth && typeof doc.auth === 'object' && !Array.isArray(doc.auth);
  const auth = nested ? doc.auth : doc;
  const wrappedFields = ['accessToken', 'refreshToken'].filter((k) => workbuddyIsWrapped(auth[k]));
  if (!wrappedFields.length) return text;   // 明文形态，直接放行

  const first = JSON.parse(Buffer.from(auth[wrappedFields[0]].envelope, 'base64').toString('utf8'));
  const wantKeyId = String((first && first.keyId) || '');
  let key = wantKeyId ? workbuddyAtRestKeys.get(wantKeyId) : null;
  if (!key) {
    // 信封指名了别的 keyId → 重新探测一次（App 升级/换账号会换密钥）
    await probeWorkBuddyAtRest();
    key = wantKeyId ? workbuddyAtRestKeys.get(wantKeyId) : null;
    if (!key && workbuddyAtRestKeys.size === 1) key = [...workbuddyAtRestKeys.values()][0];
  }
  if (!key) throw new Error(`密钥里没有信封指名的 keyId=${wantKeyId || '(空)'}`);

  const out = JSON.parse(text);
  const a = nested ? out.auth : out;
  for (const k of wrappedFields) {
    const plain = openWorkBuddyField(key, a[k]);
    if (plain === null) throw new Error(`字段 ${k} 解封失败（GCM 校验不过：密钥或格式不匹配）`);
    a[k] = plain;
  }
  return JSON.stringify(out);
}

/** 自留副本路径（网关自己的目录，绝不写桌面 App 的文件） */
function workbuddyOwnPath(provider, acct) {
  const dir = path.join(path.dirname(CONFIG_PATH), 'workbuddy-auth');
  const safe = (s) => String(s).replace(/[^A-Za-z0-9_.-]/g, '_');
  return path.join(dir, `${safe(provider.id)}-${safe(acct.id)}.json`);
}

function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; }
}

/** 该凭据是否需要在本次请求前刷新（5 分钟余量） */
const WORKBUDDY_REFRESH_MARGIN_MS = 5 * 60_000;
function workbuddyNeedsRefresh(cred) {
  if (!cred || cred.expiresAtMs <= 0) return true;
  return Date.now() + WORKBUDDY_REFRESH_MARGIN_MS >= cred.expiresAtMs;
}

/** 刷新 OAuth token：POST {base}/plugin/auth/token/refresh（base 已含 /v2） */
async function refreshWorkBuddyToken(provider, acct, cred) {
  if (!cred.refreshToken) throw new Error('无 refreshToken，需在 WorkBuddy 桌面 App 重新登录');
  const base = upstreamBase(provider.baseURL);
  const origin = workbuddyOrigin(cred.domain);
  let res;
  try {
    res = await fetch(`${base}/plugin/auth/token/refresh`, {
      method: 'POST',
      headers: {
        Accept: 'application/json, text/plain, */*',
        'X-Requested-With': 'XMLHttpRequest',
        Origin: origin,
        Referer: origin + '/',
        'User-Agent': providerExtraHeaders(provider)['User-Agent'] || 'CLI/2.63.2 CodeBuddy/2.63.2',
        'X-Refresh-Token': cred.refreshToken,
        'X-Auth-Refresh-Source': 'workbuddy',
        ...(cred.enterpriseId ? { 'X-Enterprise-Id': cred.enterpriseId } : {}),
      },
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    // 网络层失败（超时 / 连接被重置 / DNS / 代理挂掉）说明的是**链路**，不是这把号的凭据坏了。
    // 打 transient 标记，调用点据此不写账户冷却（审计 s08/4181：一次抖动锁一小时）。
    const err = new Error(`刷新请求失败：${(e && e.message) || e}`);
    err.transient = true;
    err.cause = e;
    throw err;
  }
  let text;
  try {
    text = await res.text();
  } catch (e) {
    const err = new Error(`刷新响应读取失败（HTTP ${res.status}）：${(e && e.message) || e}`);
    err.transient = true;
    err.cause = e;
    throw err;
  }
  let doc = null;
  let jsonOk = false;
  try { doc = JSON.parse(text); jsonOk = true; } catch { /* 非 JSON：下面按失败处理 */ }
  const data = doc && typeof doc === 'object' && doc.data && typeof doc.data === 'object' ? doc.data : {};
  const accessToken = typeof data.accessToken === 'string' ? data.accessToken : '';
  if (!res.ok || (doc && typeof doc.code === 'number' && doc.code !== 0) || !accessToken) {
    const msg = (doc && typeof doc.msg === 'string' && doc.msg) || text.slice(0, 160);
    const err = new Error(`刷新失败（HTTP ${res.status}）：${msg}`);
    // 分型（审计 s08/4181）：刷新端点自己抖了（5xx、网关/代理回来的 HTML 错误页、空 body）
    // 并不说明凭据坏了 → transient，不写账户冷却；
    // 只有上游**明确拒绝这次刷新**（code≠0 且措辞是会话/令牌失效，或根本没回 token）才算永久失败。
    const credentialLike = WORKBUDDY_SESSION_RE.test(msg)
      || /refresh.?token|invalid_grant|请?重新登录|未登录/i.test(msg);
    const serverSide = Number(res.status) >= 500 || !jsonOk;
    if (serverSide && !credentialLike) {
      err.transient = true;
    } else if (!accessToken) {
      err.permanent = true;
    } else if (credentialLike) {
      err.permanent = true;
    }
    throw err;
  }
  const next = {
    ...cred,
    accessToken,
    refreshToken: typeof data.refreshToken === 'string' && data.refreshToken ? data.refreshToken : cred.refreshToken,
    expiresAtMs: typeof data.expiresIn === 'number' && data.expiresIn > 0 ? Date.now() + data.expiresIn * 1000 : cred.expiresAtMs,
    domain: typeof data.domain === 'string' && data.domain ? data.domain : cred.domain,
  };
  try {
    fs.mkdirSync(path.dirname(workbuddyOwnPath(provider, acct)), { recursive: true, mode: 0o700 });
    // 写盘前先看一眼现存副本：先启动却后结算的刷新会把**较旧**的凭据写回去，
    // 于是"作废缓存 → 重新解析"仍选回那份旧的，实测要撞两次才恢复
    //（见 invalidateWorkBuddyCredential 注释里的 14:02 时间线，审计 s08/4192）。
    const ownPath = workbuddyOwnPath(provider, acct);
    const existing = readJsonSafe(ownPath);
    const existingExp = existing && existing.credential && Number(existing.credential.expiresAtMs);
    if (Number.isFinite(existingExp) && existingExp > next.expiresAtMs) {
      log(`account ${provider.id}#${acct.id} 凭据副本较新（现存 ${existingExp} > 本次 ${next.expiresAtMs}）→ 不覆盖`);
    } else {
      fs.writeFileSync(ownPath, JSON.stringify({ version: 1, credential: next }, null, 2), { mode: 0o600 });
    }
  } catch (e) {
    log(`account ${provider.id}#${acct.id} 凭据副本写入失败（不影响本次使用）：${e && e.message}`);
  }
  return next;
}

const workbuddyCredCache = new Map();      // key → { cred, ts }
const workbuddyInflight = new Map();       // key → Promise（单飞：并发请求共享一次刷新）

/**
 * 作废某家 WorkBuddy 的**全部**凭据缓存（下次解析会重新读桌面 auth 文件）。
 *
 * 为什么需要它（2026-10-20 实测事故，用户报"workbuddy 的 api 调用失败"）：
 *
 *   09:48–09:51 连续 6 次 `HTTP 400 {"code":11128,"msg":"Illegal API invocation from an
 *   unapproved channel"}`，而 09:55 之后**同样的请求全部成功**。两者之间唯一的变化是
 *   **网关进程重启了一次**。重启能"修好"的东西只有一样：内存里的凭据缓存。
 *
 * 也就是说：11128 在这类情形下**不是**渠道风控，而是**手里那份 accessToken 已经不认了**
 * （桌面 App 升级到 5.8.3 后凭据轮换/换发，而网关缓存里还是旧的，且它的 `expiresAtMs`
 * 还没到 → 不会触发刷新 → 一直拿旧 token 重发 → 一直 11128）。
 *
 * 旧实现对 11128 的处置是"≈2% 随机风控，换下一发就行"，于是**永远在重发同一份旧 token**。
 * 现在改为：收到 11128 就作废缓存，让下一次尝试重新解析凭据 —— 这才是"重启就好了"
 * 那个现象的正确自动化。
 *
 * ## 为什么**只清内存缓存不够**（2026-10-20 下午复测发现）
 *
 * 凭据取舍是两段式（见 resolveWorkBuddyCredential）：身份相同时**谁过期更晚用谁**，
 * 而"过期更晚"的那份常常是**网关自己刷新后写下的 `own` 副本**。
 * 问题在于：**"过期更晚"不等于"仍然有效"** —— 桌面 App 轮换凭据后，
 * 旧的 `own` 副本可能过期时间更晚却**已被上游吊销**。
 *
 * 实测证据（用户 14:02 的日志）：
 *   14:02:50  366 工具 → 11128 → 作废缓存
 *   14:03:27  366 工具 → 11128 → 再作废     ← 清缓存后又选回那份 own
 *   14:05:56  → 200（恢复）
 *   14:20:31  366 工具 → 200（dur=17s）
 * 也就是说修复生效了，但**要撞两次**才恢复。因为第一次重新解析时 `own` 仍然赢。
 *
 * ⚠ 时间线别弄混：上面这段证据是 **2026-10-20 14:02**，发生在身份指纹校验上线**之前**
 *（那是当天傍晚才开始的事）。所以那次的 11128 确实是 token 不认，本函数对症。
 * 指纹上线之后，同一个错误码多了第四种含义（system 身份句），处置在
 * `translateBody` / `translateResponsesBody` 里，**与本函数互不替代**。
 *
 * 所以这里额外把该家登记进 {@link workbuddyForceDesktop}：下一次解析**忽略 `own`**，
 * 强制以桌面 auth 文件为权威（它才是"现在登录的是谁、当前 token 是什么"的权威）。
 */
function invalidateWorkBuddyCredential(providerId) {
  const prefix = String(providerId) + '#';
  let dropped = 0;
  for (const k of [...workbuddyCredCache.keys()]) {
    if (String(k).startsWith(prefix)) { workbuddyCredCache.delete(k); dropped++; }
  }
  // ⚠ 这里**不能**删 workbuddyInflight 的条目（审计 s08/4248）：删了也不取消那个 Promise，
  // 只是让下一次解析在 4436 未命中、再起一个刷新任务 —— 用同一个一次性 refreshToken 并发提交，
  // 失败的那一路反而会把健康账户冷却 60 分钟。在飞任务自己会带身份校验地清理自己
  //（见 resolveWorkBuddyCredential 末尾），留下来的那一路结果仍会写回缓存。
  // 下次解析强制走桌面 auth 文件（忽略自己那份可能已被吊销的刷新副本）
  if (providerId) workbuddyForceDesktop.add(String(providerId));
  return dropped;
}

/**
 * 需要"下一次解析忽略自己那份 own 副本"的家（由 {@link invalidateWorkBuddyCredential} 登记）。
 * 一次性：解析成功即移除，不长期改变取舍规则。
 */
const workbuddyForceDesktop = new Set();

/**
 * 同上，但记的是「下一次解析**必须刷新**，不管 `expiresAtMs` 怎么说」的家
 *（由凭据类拒绝触发，判据见 {@link isWorkbuddyCredentialReject}）。
 *
 * 为什么需要单独一个标记：`workbuddyNeedsRefresh()` 只看本地缓存里的 `expiresAtMs`（留 5 分钟余量）。
 * token 被上游轮换/吊销时，那个时间戳**仍然是未来**，于是"按需刷新"永远不触发 ——
 * 2026-10-20 那次卡死就是这个原因（详见 {@link invalidateWorkBuddyCredential} 上方的事故记录）。
 * "上游说你的凭据不对"必须能覆盖掉"本地以为还没过期"这种无知。
 */
const workbuddyForceRefresh = new Set();

/**
 * 这次失败是不是**凭据的锅** —— WorkBuddy 的凭据类拒绝有三种长相，处置与"额度/限流"完全相反：
 *   ① 裸 401/403：token 被轮换或吊销（桌面端重新登录、或另一处刷新把它顶掉）
 *   ② 12153 / `Offline user session not found` 一类的会话措辞
 *   ③ `code:11128`（未授权通道）：四种已知成因里两种就是"手里的 token 不是当前那一个"
 *
 * 这三种都**不该**把账户冷却 60 分钟 —— 那等于"一次 token 过期 = 这把号锁一小时"，
 * 而它恰恰是最容易自愈的一类失败。正确处置：作废缓存 → 强制刷新/重读桌面 auth →
 * **原地重试同一账户**。换账户没用（同一台机器上的凭据都是同一套），换家也没用（问题不在这家）。
 */
function isWorkbuddyCredentialReject(status, detail) {
  const code = Number(status) || 0;
  const d = String(detail || '');
  if (!d) return code === 401 || code === 403;
  if (WORKBUDDY_SESSION_RE.test(d)) return true;
  if (WORKBUDDY_CHANNEL_BLOCK_RE.test(d)) return true;
  return code === 401 || code === 403;
}

/**
 * 11128 现场转储（默认关闭，`DSH_GATEWAY_DUMP_WB11128=1` 才写）。
 *
 * 为什么需要它：这个错误码的四种成因（token 失效 / 缺会话头 / 角色 / **system 身份句指纹**）
 * 里有三种是"猜了很多轮才猜到"的，还有一个（366 工具那个说法）后来被证伪。当时的困境是：
 * 合成请求（同数量工具、同名字、1.5MB、5 万节点）全部 200，用户真实请求却 100% 命中，
 * 触发条件落在没复现到的某个维度上 —— 那时靠猜纯属浪费往返。
 *
 * **后来查清了（v1.0.18）**：那个维度是**文本内容**，具体是 system 消息里的
 * `You are an AI agent powered by DeepSeek Harness.`。合成请求当时用的是自造的中性
 * system，所以永远 200；真实请求带着 DSH 的身份句，所以永远失败。工具数量纯属被牵连。
 *
 * 现在这个转储的用途变了：**上游换指纹时用来比对**。默认仍关闭（要写用户对话的元数据）。
 *
 * 只写**元数据 + 工具名 + 结构指纹**，不写 messages 正文（那是用户的对话内容）。
 * 目录沿用项目既有的 logs/dump，并只保留最近若干份。
 */
function dumpWorkbuddy11128(provider, bodyText, detail) {
  if (process.env.DSH_GATEWAY_DUMP_WB11128 !== '1') return;
  try {
    const dir = path.join(path.dirname(LOG_PATH), 'dump');
    fs.mkdirSync(dir, { recursive: true });
    let meta = {};
    try {
      const b = JSON.parse(bodyText || '{}');
      const tools = Array.isArray(b.tools) ? b.tools : [];
      const names = tools.map((t) => (t && t.function && t.function.name) || (t && t.name) || '?');
      meta = {
        keys: Object.keys(b),
        model: b.model,
        stream: b.stream,
        tool_choice: b.tool_choice,
        max_tokens: b.max_tokens,
        messageCount: Array.isArray(b.messages) ? b.messages.length : 0,
        roles: Array.isArray(b.messages) ? b.messages.map((m) => m && m.role) : [],
        toolCount: tools.length,
        toolNames: names,
        // 每个工具 schema 的"形状指纹"：键集合 + 节点数，便于定位是哪种 schema 触发的
        toolShapes: tools.slice(0, 40).map((t) => {
          const fn = (t && t.function) || t || {};
          const params = fn.parameters || fn.input_schema || {};
          return {
            name: fn.name,
            topKeys: Object.keys(params),
            propCount: params && params.properties ? Object.keys(params.properties).length : 0,
            required: params && Array.isArray(params.required) ? params.required.length : 0,
            nodes: jsonNodeFootprint(params),
          };
        }),
      };
    } catch (e) {
      meta = { parseError: (e && e.message) || String(e) };
    }
    const out = {
      at: new Date().toISOString(),
      provider: provider && provider.id,
      bytes: Buffer.byteLength(bodyText || ''),
      nodes: (() => { try { return jsonNodeFootprint(JSON.parse(bodyText || '{}')); } catch { return null; } })(),
      upstreamStatus: '11128',
      // 审计 R10：这里与全文件其它 30 处落日志的写法保持一致 —— 上游错误体可能是
      // 把我们发出去的 Authorization 回显回来的那种（"Invalid key sk-…"），转储文件
      // 同样落在用户数据目录里，没有理由比日志更宽松。
      upstreamDetail: maskSecrets(String(detail || '')).slice(0, 600),
      meta,
    };
    const file = path.join(dir, 'wb11128-' + Date.now() + '.json');
    fs.writeFileSync(file, JSON.stringify(out, null, 2), 'utf8');
    // 审计 R12：这里原先**没有**保留上限 —— 而同一函数上方注释写着"并只保留最近若干份"。
    // 一个开着开关长期跑、且反复撞 11128 的实例（正是这个开关存在的场景）会把这个目录
    // 撑到无界。和 P3 修掉的 blocked-*.json 无界增长是同一族缺陷，只是那份写了 prune、
    // 这份只在注释里写了。full-*.json 仍不自动删（用户显式开 DSH_GATEWAY_DUMP_FULL 的取证文件）。
    pruneDumpDir(dir, /^wb11128-.*\.json$/i, DUMP_KEEP_FILES);
    log(`WorkBuddy 11128 现场已转储 → ${file}`
      + `（bytes=${out.bytes} nodes=${out.nodes} tools=${meta.toolCount || '?'}）`);
  } catch (e) {
    log(`WorkBuddy 11128 转储失败：${(e && e.message) || e}`);
  }
}

/**
 * WorkBuddy 会话渠道头（照抄参照实现 corrinehu/dsh-workbuddy-connect 的
 * `conversationHeaders()`，issue #139）。
 *
 * 自 2026-10-16 起，国际版 `www.workbuddy.ai` 对**缺全部三个 `X-Conversation-*` 头**的
 * `/v2/chat/completions` 回 `400 / code 11128 / msg "conversation id missing"`，
 * 用户看到的 `displayMsg.zh` 是「请求被拦截，请重新发送」—— 与渠道风控文案**完全相同**，
 * 因此极易误判成"随机风控"（本网关此前就是这么判的）。
 *
 * 三个值都是 **32 位小写 hex（无横线）**，不是 `crypto.randomUUID()` 那种 36 字符带横线
 * 的形态 —— 官方客户端抓包原文就是 32hex（Zhengyuuuui/workbuddy2api 的
 * `doc/mitm-capture-playbook.md` §3.2），带横线的 UUID 是一眼可辨的格式指纹。
 * **每次请求新铸一组**即可：参照实现实测上游不按该 id 存历史，两次调用共享同一组没有收益。
 *
 * ⚠ 2026-10-24 补：国际版 **5.7** 起要求**四个**头，多一个是 `X-Root-Request-ID`
 *   （chengshenyangtai/dsh-workbuddy-trae-qoder-connect 的 CHANGELOG 记录：缺它同样
 *   回 400/11128 "conversation id missing"）。国内官方头集里**没有**这个头 ——
 *   多一个非官方头就多一个可识别特征，所以只在国际版发。
 *
 * ⚠ 国内版 `copilot.tencent.com` 实测**不要求**这些头（带与不带都 200），
 *   所以这是兼容性防护，不是国内链路的必要条件。
 */

/** 官方客户端用 32 位小写 hex；`randomUUID()` 的 36 字符带横线是格式级指纹差异 */
function wbHex32() {
  return crypto.randomBytes(16).toString('hex');
}

/**
 * @param {{ intl?: boolean }} [opts] `intl: true` 时额外发 `X-Root-Request-ID`（国际版 5.7+ 必需）
 */
function workbuddyConversationHeaders(opts) {
  const intl = !!(opts && opts.intl);
  const requestId = wbHex32();
  const messageId = wbHex32();
  const traceId = wbHex32();
  const spanId = wbHex32().slice(0, 16);
  const h = {
    'x-conversation-id': wbHex32(),
    'x-conversation-request-id': requestId,
    'x-conversation-message-id': messageId,
    // `x-request-id` 跟**哪一列**同值是分区域的（Zhengyuuuui/workbuddy2api
    // `codebuddy_proxy.py:1736-1738` 的抓包注释）：
    //   国际版 = x-conversation-**message**-id
    //   国内版 = x-conversation-**request**-id
    // 旧实现两边都用 requestId —— 国内版是对的，国际版是错的（同一台机器上
    // 混用两个区域的头集时尤其明显）。这里按区域分开。
    'x-request-id': intl ? messageId : requestId,
  };
  // B3 / W3C trace 四件套：官方客户端（sidecar CLI 是 node）无条件发，国内国际都有。
  // 抓包见 `codebuddy_proxy.py:1739-1745`：x-b3-traceid/spanid/parentspanid/sampled、
  // b3 紧凑格式、x-trace-id、traceparent。
  // 关掉：`DSH_GATEWAY_WB_TRACE=0`（极少数中转会把未知 trace 头当异常输入）。
  if (String(process.env.DSH_GATEWAY_WB_TRACE || '').trim() !== '0') {
    const parentSpanId = wbHex32().slice(0, 16);
    Object.assign(h, {
      'x-b3-traceid': traceId,
      'x-b3-spanid': spanId,
      'x-b3-parentspanid': parentSpanId,
      'x-b3-sampled': '1',
      b3: `${traceId}-${spanId}-1`,
      'x-trace-id': traceId,
      traceparent: `00-${traceId}-${spanId}-01`,
    });
  }
  if (intl) h['x-root-request-id'] = requestId;
  return h;
}

/**
 * WorkBuddy 只认 `system`，不认 OpenAI 新式的 `developer` 角色。
 *
 * 参照实现 `prepareChatBody` 把这条标为 "load-bearing"：pi-ai 把系统提示发成
 * `role: "developer"`，上游直接回 `400 code 11128
 * ("Illegal API invocation from an unapproved channel")` —— **同一个错误码的第三种含义**
 *（另三种：会话头缺失、token 已不认、**system 身份句指纹**）。四种含义共用同一句话术，
 * 这正是 11128 长期被反复误判的原因 —— 每次只看到其中一种成因就以为找到了全部。
 *
 * ⚠ 本网关**不需要**为此单独实现：`translateBody`（见其 "role 兼容" 一节）早已把
 * `developer` 合并成 `system`，且直通路径与翻译路径都经过它。
 * 这里只保留这条说明，避免后来者误以为漏了而重复实现一遍。
 */

/** 审计 s09：只告警一次（防刷屏）——"直接写 apiKey 却没声明 domain"的账户。 */
const workbuddyApiKeyDomainWarned = new Set();

/** 解析该账户当前可用的凭据（缓存 → 自留副本 → 桌面 auth 文件），必要时单飞刷新 */
async function resolveWorkBuddyCredential(provider, acct) {
  if (acct.apiKey) {
    const cred = { accessToken: acct.apiKey, refreshToken: '', expiresAtMs: Date.now() + 3600_000, domain: String(acct.domain || ''), uid: '' };
    // ⚠ 审计 s09：这条"直接写 apiKey"的路径原本在**跨区守卫之前** return，于是
    //   `cred.domain` 恒为空 → 落 'cn'、国际版端点缺身份头，而守卫那句提示永远不出现。
    //   显式声明了 domain 就照常校验；没声明只记一次告警（不拦，避免误伤自建中转）。
    const providerRegion = workbuddyProviderRegion(provider);
    if (providerRegion !== null) {
      if (cred.domain) {
        const credRegion = workbuddyRegionOf(cred.domain);
        if (credRegion !== providerRegion) {
          throw new Error(
            `${provider.id} 是${providerRegion === 'global' ? '国际版（WorkBuddy AI）' : '国内版（WorkBuddy）'}供应商，`
            + `但账户 ${acct.id} 声明的 domain=${JSON.stringify(cred.domain)} 属于${credRegion === 'global' ? '国际版' : '国内版'}`
            + '——两个区域的凭据互不通用，请改正该账户的 domain。',
          );
        }
      } else if (!workbuddyApiKeyDomainWarned.has(String(provider.id))) {
        workbuddyApiKeyDomainWarned.add(String(provider.id));
        log(`account ${provider.id}#${acct.id}：直接写了 apiKey 但没声明 domain，无法做跨区校验（按国内版处理）`);
      }
    }
    return cred;
  }
  const key = accountKey(provider.id, acct.id);
  const cached = workbuddyCredCache.get(key);
  if (cached && !workbuddyNeedsRefresh(cached.cred)) return cached.cred;
  if (workbuddyInflight.has(key)) return workbuddyInflight.get(key);
  let task;
  task = (async () => {
    // 收到过 11128 → 这一次**忽略自己那份 own 副本**，强制以桌面 auth 文件为准。
    // 理由见 invalidateWorkBuddyCredential 的注释：own 可能"过期更晚但已被吊销"。
    const forceDesktop = workbuddyForceDesktop.has(String(provider.id));
    const ownRaw = forceDesktop ? null : readJsonSafe(workbuddyOwnPath(provider, acct));
    const own = ownRaw && ownRaw.credential ? ownRaw.credential : null;
    let desktop = null;
    // authFile 留空 → 按平台默认位置自动发现（配置里不必写死机器相关路径）
    const authFile = acct.authFile || findWorkbuddyAuthFile();
    let authText = '';
    // 解封失败的原因要留下来：加密形态下"读不到 token"和"没登录"必须区分对待。
    let unsealError = null;
    try {
      if (authFile) {
        authText = fs.readFileSync(authFile, 'utf8');
        // WorkBuddy 5.6+ 的凭据是静态加密的 → 先借它自己的 Electron 取密钥并解封。
        // 明文形态时这个函数是零开销直通，老版本不受影响。
        if (/"\$wbEncrypted"\s*:\s*1/.test(authText)) {
          try {
            authText = await openWorkBuddyAuthText(authText);
          } catch (e) {
            unsealError = (e && e.message) || String(e);
          }
        }
        desktop = parseWorkBuddyAuth(authText);
      }
    } catch (e) {
      if (!own) throw new Error(`读凭据文件失败：${authFile}（${e && e.message}）`);
    }
    // 凭据取舍：**两段式**，照抄参照实现 corrinehu/dsh-workbuddy-connect 的 auth.ts:405
    //   ① 身份不同 → 桌面文件是"**现在**登录的是谁"的权威，一律用桌面
    //      （自留副本是我们自己刷新时写的，用户换账号后它还是上一个账号的，
    //        而且可能因为被我们刷新过而**过期更晚** —— 按过期时间选就会串号）
    //   ② 身份相同 → 谁过期更晚用谁
    //      （自留副本常是我们刚刷新过的那份，用它可省掉一次刷新往返）
    //
    // ⚠ 身份判据必须同时比 `enterpriseId`，不能只比 `uid`：同一账号**加入/退出企业后
    // uid 不变、只有 enterpriseId 变**，只比 uid 会把"个人号 → 加入企业"当成同一个人。
    //
    // ⚠ 旧实现写的是 `let cred = desktop || own;` 再补一句 `if (身份不同) cred = desktop;`
    // —— 那句是**死代码**：`desktop || own` 已经让 desktop 优先，再赋一次同名值不改变结果，
    // 于是 ② 从来没实现，且注释声称的"身份优先"与实际行为对不上。
    let cred;
    if (desktop && own) {
      const sameIdentity = desktop.uid === own.uid && desktop.enterpriseId === own.enterpriseId;
      cred = sameIdentity && own.expiresAtMs > desktop.expiresAtMs ? own : desktop;
    } else {
      cred = desktop || own;
    }
    if (!cred) {
      // WorkBuddy 5.6+ 的凭据是静态加密的，本程序已支持解封（见 probeWorkBuddyAtRest）。
      // 所以这里要分三种情况报错，而不是把它们混成一句"未登录或已失效"：
      //   ① 解封过程本身失败（取不到密钥 / GCM 校验不过）→ 报真正的原因
      //   ② 仍是加密形态却没解出 token        → 格式不认识
      //   ③ 明文形态但没有 token              → 才是真的没登录
      if (unsealError) {
        throw new Error(
          `账户 ${acct.id} 的凭据文件是**静态加密**格式，解封失败：${authFile}`
          + `｜原因：${unsealError}`
          + `｜提示：解封需要读取 WorkBuddy 自带的 Electron（可用环境变量 ${WORKBUDDY_ELECTRON_BIN_ENV} 指定主程序路径）；`
          + '若 WorkBuddy 未安装/已被移动，也可在该账户配置里直接写 apiKey。',
        );
      }
      if (/"\$wbEncrypted"\s*:\s*1/.test(authText)) {
        throw new Error(
          `账户 ${acct.id} 的凭据文件是**静态加密**格式，但里面没有可用的 accessToken 信封：${authFile}`
          + '｜多半是 WorkBuddy 又改了格式，请把该文件的结构反馈给本项目。',
        );
      }
      throw new Error(authFile
        ? `账户 ${acct.id} 无可用凭据：${authFile} 未登录或已失效`
        : `账户 ${acct.id} 未找到 WorkBuddy 登录凭据——请先安装并登录 WorkBuddy 桌面 App`
          + `（已探测：${workbuddyDefaultAuthFiles().slice(0, 2).join('、')} 等）`);
    }
    // 区域守卫（2026-09-20，参照 dsh-workbuddy-connect 的安全红线）：国内版与国际版
    // 凭据**互不通用**，且共用同一个 CodeBuddyExtension auth 目录、只差文件名——
    // 配置里写错 authFile / 端点就会把一国账号的 token 发到另一国端点（实测 401，
    // 且属跨产品泄漏）。这里在发请求前就拒绝，并说清该改哪个文件/环境变量。
    {
      const providerRegion = workbuddyProviderRegion(provider);
      const credRegion = workbuddyRegionOf(cred.domain);
      // providerRegion === null 表示"区域未知"（自定义/自建中转端点）→ 不据此拦截，
      // 否则会误伤 test 假上游与内网代理这类合法组合。
      if (providerRegion !== null && credRegion !== providerRegion) {
        const expectFile = providerRegion === 'global' ? 'workbuddy-desktop-ai.info' : 'workbuddy-desktop.info';
        const expectEnv = providerRegion === 'global' ? 'WORKBUDDY_AI_AUTH_FILE' : 'WORKBUDDY_AUTH_FILE';
        throw new Error(
          `${provider.id} 是${providerRegion === 'global' ? '国际版（WorkBuddy AI）' : '国内版（WorkBuddy）'}供应商，`
          + `但取到的凭据属于${credRegion === 'global' ? '国际版' : '国内版'}（domain=${JSON.stringify(cred.domain)}）——`
          + `两个区域的凭据互不通用。请把该供应商的 authFile 指向本机 ${expectFile}，`
          + `或用环境变量 ${expectEnv} 指定；若该区域未安装/未登录，请先在对应 App 里登录。`,
        );
      }
    }
    // 「上一次请求被上游以凭据为由拒了」→ 无论 `expiresAtMs` 说什么都刷一次。
    // 标记是一次性的：解析成功即消费掉（`Set.delete` 的返回值就是"这次要不要强制刷"）。
    const forcedRefresh = workbuddyForceRefresh.delete(String(provider.id));
    if (forcedRefresh || workbuddyNeedsRefresh(cred)) {
      try {
        cred = await refreshWorkBuddyToken(provider, acct, cred);
        if (forcedRefresh) {
          log(`account ${provider.id}#${acct ? acct.id : '-'} 凭据被上游拒绝过 → 已强制刷新 token（不看本地过期时间）`);
        }
      } catch (e) {
        // 强制刷新失败时，"token 未过期就继续用"这条豁免**不适用** ——
        // 上游刚刚明确说它不认这份凭据，带着它重试只会再挨一次同样的 401。
        if (!forcedRefresh && cred.expiresAtMs > Date.now() + 30_000) {
          log(`account ${provider.id}#${acct ? acct.id : '-'} 刷新失败但 token 未过期，继续使用：${e && e.message}`);
        } else {
          throw e;
        }
      }
    }
    workbuddyCredCache.set(key, { cred, ts: Date.now() });
    // 已按桌面 auth 文件重新取到凭据 → 撤掉"强制桌面"标记（一次性，不长期改变取舍规则）。
    // 若这次仍失败，上游会再回 11128 → 再次登记，行为是自愈式的。
    workbuddyForceDesktop.delete(String(provider.id));
    return cred;
  })();
  // 清理必须**带身份校验**：单飞条目可能已被新一轮解析替换（见 invalidateWorkBuddyCredential），
  // 无脑 delete(key) 会把别人刚挂上的任务删掉，单飞就此被击穿（审计 s08/4248）。
  task = task.finally(() => { if (workbuddyInflight.get(key) === task) workbuddyInflight.delete(key); });
  workbuddyInflight.set(key, task);
  return task;
}

/** WorkBuddy 的区域 origin（身份头 Origin/Referer 用） */
function workbuddyOrigin(domain) {
  const d = String(domain || '').toLowerCase();
  return d === 'workbuddy.ai' || d.endsWith('.workbuddy.ai') ? 'https://www.workbuddy.ai' : 'https://www.codebuddy.cn';
}

/**
 * 凭据所属区域：`workbuddy.ai` → 国际版（WorkBuddy AI），其余（含空域）→ 国内版。
 * 与参照实现 corrinehu/dsh-workbuddy-connect 的 `regionOf()` 行为一致（它也只认 workbuddy.ai）。
 */
function workbuddyRegionOf(domain) {
  const d = String(domain || '').trim().toLowerCase();
  return (d === 'workbuddy.ai' || d.endsWith('.workbuddy.ai')) ? 'global' : 'cn';
}

/**
 * 供应商条目声明的区域（可选）：`region: "global" | "cn"`。
 * 未声明时返回 null —— 由端点/凭据推断，而不是把"没写"当成国内版。
 */
function workbuddyDeclaredRegion(provider) {
  const r = String((provider && provider.region) || '').trim().toLowerCase();
  if (r === 'global' || r === 'ai' || r === 'international') return 'global';
  if (r === 'cn' || r === 'china') return 'cn';
  return null;
}

/**
 * 供应商的区域判定（用于跨区守卫），优先级：
 *   ① 显式 `region` 字段（自定义/测试端点无法从 URL 看出区域时用这个）
 *   ② baseURL 主机名（`*.workbuddy.ai` = 国际版，官方端点）
 *   ③ 都没有 → 不判定（返回 null，守卫只按凭据域做正向检查）
 *
 * 注意：**不能**把"URL 不是 workbuddy.ai"直接当成国内版——测试与自建中转
 * （如本地假上游、内网代理）都走非官方域名，那样会把合法组合误判为跨区。
 * 参照实现的 `chatBase(credential)` 本身就是用凭据域决定端点的，区域的正主是凭据。
 */
function workbuddyProviderRegion(provider) {
  const declared = workbuddyDeclaredRegion(provider);
  if (declared) return declared;
  try {
    const host = new URL(String((provider && provider.baseURL) || '')).host.toLowerCase();
    if (host === 'www.workbuddy.ai' || host === 'workbuddy.ai' || host.endsWith('.workbuddy.ai')) return 'global';
    if (host.endsWith('workbuddy.cn') || host === 'copilot.tencent.com' || host.endsWith('codebuddy.cn')) return 'cn';
  } catch { /* 非法 URL → 不判定 */ }
  return null;   // 自定义端点：区域未知，不据此拦截
}

/* ---------------- WorkBuddy 客户端身份仿真（2026-09-16） ----------------
 * 官方桌面客户端的 chat 请求带 `WorkBuddy/<appVer> WorkBuddy/<appVer> CLI/<cliVer>` 形态 UA
 *（国际版产品名 `WorkBuddy AI`），而刷新/目录接口用 CLI 形态 UA。上游按客户端身份套用不同的
 * 模型能力/参数规则 —— 用 CLI 形态打 chat 会被判"参数不符合模型要求"
 *（实测 HTTP 400 code 11133 model_param_invalid）。这里按本机真实版本合成桌面 UA。
 * 版本来源（沿用 dsh-workbuddy-connect 的取值规则，并补上 Windows 路径）：
 *   · App：<安装目录>\resources\install-manifest.json 的 appVersion（Windows 实测可得）
 *   · CLI：<安装目录>\resources\app.asar.unpacked\cli\package.json —— version 为 0.0.0 占位时
 *     取 publishConfig.customPackage.version
 * 读不到就退回 CLI 形态常量（不阻塞请求），与插件"降级但不失败"的策略一致。
 */
const WORKBUDDY_FALLBACK_APP_VERSION = '5.5.6';           // 与插件 FALLBACK_CN_APP_VERSION 一致
const WORKBUDDY_CLI_UA = 'CLI/2.63.2 CodeBuddy/2.63.2';   // 刷新/目录用（插件同款常量）

/* ---------------- 国际版（WorkBuddy AI）身份常量 ----------------
 * 国内版是「CodeBuddyIDE/<v> CodeBuddy/<v>」，国际版是**另一套产品**：全小写的
 * `workbuddy-ai/<v> workbuddy-ai/<v> CLI/<v>`。
 *
 * 出处：Zhengyuuuui/workbuddy2api 的 `codebuddy_proxy.py:372-382`（2026-10-09 对
 * 本机 WorkBuddyAI.exe 5.7.6 的 mitm 抓包，原文注释写明旧值
 * `WorkBuddy/5.5.2 ... CLI/2.137.1` 已过期）。所以国际版**不能**沿用本机
 * install-manifest.json 的版本号 —— 那是国内版安装包，版本序列与国际版不同步，
 * 拿它拼 UA 会得到一个"官方从未发布过的版本组合"。
 *
 * 两个都能用环境变量覆盖（用户装的是 6.x 时不必等我们发版）：
 *   WORKBUDDY_INTL_IDE_VERSION / WORKBUDDY_INTL_CLI_VERSION
 */
const WORKBUDDY_INTL_IDE_VERSION = String(process.env.WORKBUDDY_INTL_IDE_VERSION || '').trim() || '5.7.6';
const WORKBUDDY_INTL_CLI_VERSION = String(process.env.WORKBUDDY_INTL_CLI_VERSION || '').trim() || '2.156.0';

/** 候选安装目录（Windows / macOS），env WORKBUDDY_APP_DIR 可覆盖 */
function workbuddyAppDirs() {
  const out = [];
  const env = String(process.env.WORKBUDDY_APP_DIR || '').trim();
  if (env) out.push(env);
  if (process.platform === 'win32') {
    for (const root of [process.env.LOCALAPPDATA, process.env.ProgramFiles, process.env['ProgramFiles(x86)']]) {
      if (root) out.push(path.join(root, 'Programs', 'WorkBuddy'), path.join(root, 'WorkBuddy'));
    }
  } else {
    out.push(path.join(os.homedir(), 'Applications', 'WorkBuddy.app'), '/Applications/WorkBuddy.app');
  }
  return out;
}

const workbuddyVersionCache = new Map();   // dir → { appVersion, cliVersion, ts }
// 缓存必须有 TTL：客户端**自动更新**后，旧实现会把旧版本号当身份头一直发出去
//（`X-IDE-Version` 与 chat 的 UA），直到网关进程重启 —— 这正好造成
// "身份头与客户端实际版本不一致"的自相矛盾，是仿真里最不该有的破绽。
// 10 分钟重读一次两个小 JSON，代价可忽略。
const WORKBUDDY_VERSION_TTL_MS = 10 * 60_000;

/** 读一个安装目录里的 App / CLI 版本（带 TTL 缓存） */
function readWorkbuddyVersions(dir) {
  const hit = workbuddyVersionCache.get(dir);
  if (hit && Date.now() - hit.ts < WORKBUDDY_VERSION_TTL_MS) return hit;
  let appVersion = '';
  let cliVersion = '';
  const resDir = path.join(dir, 'resources');
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(resDir, 'install-manifest.json'), 'utf8'));
    if (manifest && typeof manifest.appVersion === 'string' && /^\d+(\.\d+){1,3}$/.test(manifest.appVersion)) {
      appVersion = manifest.appVersion;
    }
  } catch { /* 该目录没有 → 试下一个 */ }
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(resDir, 'app.asar.unpacked', 'cli', 'package.json'), 'utf8'));
    const declared = typeof pkg.version === 'string' ? pkg.version : '';
    const custom = pkg.publishConfig && pkg.publishConfig.customPackage
      && typeof pkg.publishConfig.customPackage.version === 'string' ? pkg.publishConfig.customPackage.version : '';
    const valid = (v) => /^\d{1,6}(?:\.\d{1,6}){1,3}(?:-[0-9A-Za-z.]+)?$/.test(v);
    if (valid(declared) && declared !== '0.0.0') cliVersion = declared;
    else if (valid(custom)) cliVersion = custom;
  } catch { /* CLI 版本可选 */ }
  const out = { appVersion, cliVersion, ts: Date.now() };
  workbuddyVersionCache.set(dir, out);
  return out;
}

/** 本机 WorkBuddy 的 App / CLI 版本（找不到返回空串） */
function workbuddyVersions() {
  for (const dir of workbuddyAppDirs()) {
    const v = readWorkbuddyVersions(dir);
    if (v.appVersion) return v;
  }
  return { appVersion: '', cliVersion: '' };
}

/**
 * 合成 chat 的桌面身份 UA。
 *
 * 国内版：`WorkBuddy/<app> WorkBuddy/<app> [CLI/<cli>]`（版本取本机安装包，见 workbuddyVersions）
 * 国际版：`workbuddy-ai/<v> workbuddy-ai/<v> CLI/<v>` —— **全小写**，且版本取国际版常量
 *         （本机安装包是国内版，版本序列不同步，不能拿来拼国际版 UA）。
 */
function workbuddyChatUserAgent(domain, intl) {
  const d = String(domain || '').toLowerCase();
  const isIntl = intl === true || d === 'workbuddy.ai' || d.endsWith('.workbuddy.ai');
  if (isIntl) {
    const ide = WORKBUDDY_INTL_IDE_VERSION;
    return `workbuddy-ai/${ide} workbuddy-ai/${ide} CLI/${WORKBUDDY_INTL_CLI_VERSION}`;
  }
  const { appVersion, cliVersion } = workbuddyVersions();
  if (!appVersion) return WORKBUDDY_CLI_UA;
  const parts = [`WorkBuddy/${appVersion}`, `WorkBuddy/${appVersion}`];
  if (cliVersion) parts.push(`CLI/${cliVersion}`);
  return parts.join(' ');
}

/**
 * 桌面端身份头（**使用端归属**，2026-09-18 用户实测发现）：
 * 官方桌面端启动内置 CLI 时注入 `CLIENT_INFO_IDE_TYPE/PLATFORM = "WorkBuddy"`、
 * `CLIENT_INFO_PLATFORM_VERSION = <桌面版本>`（见 app.asar buildWorkbuddyClientInfoEnv），
 * CLI 再把它们写成 `X-IDE-Type` / `X-IDE-Name` / `X-IDE-Version` 三个请求头
 * （codebuddy.js：`ey[IDE_TYPE_HEADER]=ideType`、`ey[IDE_NAME_HEADER]=platform`、
 * `ey[IDE_VERSION_HEADER]=platformVersion`；桌面端 banner 请求同款三头 + `X-Product: WorkBuddy`）。
 * 只发 UA 时上游认不出使用端——腾讯控制台「积分消耗明细 → 使用端」显示为 `-`（网关调用全被记成无归属）。
 *
 * ⚠ 版本兜底用 {@link WORKBUDDY_FALLBACK_APP_VERSION}（5.5.6），**不是** `'0.0.0'`。
 * 参照实现把这个兜底值称为"**形状要求**，不是版本声明"—— 上游只要求这个头是个像样的版本号；
 * 而 `0.0.0` 是个明显不合法的版本号，比缺这个头更可疑。
 * 旧实现在这里兜底成 `'0.0.0'`，与上方常量定义处的意图自相矛盾（常量早就存在却没被用上）。
 */
function workbuddyIdeHeaders(intl) {
  if (intl === true) {
    // 国际版：X-IDE-Version 与 UA 里的版本必须同源，否则三件套自相矛盾
    return {
      'x-ide-type': 'WorkBuddy',
      'x-ide-name': 'WorkBuddy',
      'x-ide-version': WORKBUDDY_INTL_IDE_VERSION,
    };
  }
  const { appVersion } = workbuddyVersions();
  return {
    'x-ide-type': 'WorkBuddy',
    'x-ide-name': 'WorkBuddy',
    'x-ide-version': appVersion || WORKBUDDY_FALLBACK_APP_VERSION,
  };
}

/**
 * 国内官方 IDE 客户端（CodeBuddyIDE）在 `/v2/chat/completions` 上**额外**带的头。
 *
 * 出处：Zhengyuuuui/workbuddy2api 的 `doc/mitm-capture-playbook.md` §3.2（官方请求头
 * 抓包原文）与 `server/test_fingerprint_headers.py` 的两组断言。
 *
 * 🔑 关键事实：**国内与海外是两套头集，不是同一个集合的两个版本**。
 *   国内多发：`x-model-id` / `x-product-code` / `x-product-version` / `x-env-id` /
 *            `accept-language` / `sec-fetch-mode` / `monitor_httpsendtime` /
 *            `x-request-trace-id` / `x-device-token`
 *   海外一个都不发 —— 该项目的 `test_no_accept_encoding_noise` 明确断言这些
 *   **不许出现**在海外请求里（"官方没有的头不允许发送"）。
 *   所以这里只在 `region === 'cn'` 时补，绝不把国内头漏到国际端点。
 *
 * 有意**不补**的两项：
 *   - `x-device-token`：465 字符、`v3:` 前缀的设备级指纹，**一设备一账号**，取错或
 *     多账号共用会触发设备关联连坐封号。属人工提取后单独注入的范畴，不在代码里猜。
 *   - `X-Domain`：本网关这一头承载的是**凭据域**（沿用参照实现的语义），与官方那个
 *     `www.codebuddy.cn`（产品域）不是同一件事；强行覆盖会改变凭据语义。
 *
 * @param {string} ideVersion 与 `X-IDE-Version` 同值，保证三件套内部自洽
 * @param {string} [model] 上游真实模型 ID（已过 bodyForProvider 映射）
 */
function workbuddyCnIdeExtras(ideVersion, model) {
  const h = {
    accept: '*/*',
    'accept-language': '*',
    'sec-fetch-mode': 'cors',
    'x-agent-intent': 'craft',
    'x-product-code': 'codebuddy',
    'x-env-id': 'production',
  };
  if (ideVersion) h['x-product-version'] = ideVersion;
  if (model) h['x-model-id'] = model;
  return h;
}

/**
 * 国际版官方客户端（workbuddy-ai 桌面 / sidecar CLI）在 `/v2/chat/completions` 上带的头。
 *
 * 出处：Zhengyuuuui/workbuddy2api `codebuddy_proxy.py:599-622`（国际版分支）与
 * `server/test_fingerprint_headers.py`。与国内版的关系是**两套互斥的头集**：
 *   国际版多发：x-agent-purpose / x-agent-type / x-private-data / x-codebuddy-request
 *              以及七个 `x-stainless-*`（官方客户端是 node/undici 的 sidecar CLI）
 *   国际版**不发**：x-model-id / x-product-code / x-product-version / x-env-id /
 *                  accept-language / sec-fetch-mode / monitor_httpsendtime
 *   （该项目的 `test_no_accept_encoding_noise` 专门断言"官方没有的头一律不发"）
 *
 * `x-stainless-*` 的取舍：抓包里的值是 **MacOS / arm64 / v22.21.1**（官方发布的是
 * mac 版）。默认按**本机真实环境**填（和 Claude 仿真那条路一致，见 stainlessHeaders）——
 * 谎报一个与自己不符的 os/arch 反而是另一种特征；想要逐字节对齐抓包可设
 * `DSH_GATEWAY_WB_INTL_STAINLESS=official`。
 */
function workbuddyIntlExtras(ideVersion, cfg) {
  const h = {
    accept: 'application/json',
    'x-requested-with': 'XMLHttpRequest',
    'x-agent-intent': 'craft',
    'x-agent-purpose': 'conversation',
    'x-agent-type': 'main',
    'x-private-data': 'true',
    'x-codebuddy-request': '1',
    'x-product': 'SaaS',
    // 国际版恒为产品域（国内版这一头承载的是**凭据域**，语义不同，见 cn 分支注释）
    'x-domain': 'www.workbuddy.ai',
  };
  if (ideVersion) h['x-ide-version'] = ideVersion;
  // ⚠ 国际版**不发** `x-model-id`：抓包里两处国际版请求（:599-622 与 :1700-1713）
  //   都没有这个头，而国内版无条件下发。这一项是两区头集最容易被漏掉的差异之一。
  const official = String(process.env.DSH_GATEWAY_WB_INTL_STAINLESS || '').trim() === 'official';
  if (official) {
    Object.assign(h, {
      'x-stainless-arch': 'arm64',
      'x-stainless-lang': 'js',
      'x-stainless-os': 'MacOS',
      'x-stainless-package-version': '6.25.0',
      'x-stainless-retry-count': '0',
      'x-stainless-runtime': 'node',
      'x-stainless-runtime-version': 'v22.21.1',
    });
  } else {
    Object.assign(h, stainlessHeaders(cfg, 0));
  }
  return h;
}

/**
 * 用凭据构造上游请求头（Authorization + 身份头 + 客户端仿真头）
 *
 * ⚠ 所有头名一律**小写**。不是为了好看：`upstreamRequestHeaders()` 里有一条
 *   `if (!out['accept']) out['accept'] = 'application/json, text/event-stream'`
 *   的兜底，它只认小写键。我们以前用大写 `Accept` 写进去，它看不见 → 又补了一个
 *   小写的 `accept` → Node 把两个同名不同大小写的键拼成**一个脏头**，实测变成
 *   `accept: application/json, text/event-stream, 星号斜杠星号`（最后那段是我们本想设的值）。
 *   这种合并脏值本身就是与官方客户端对不上的特征（官方只有一个 `accept`），
 *   所以统一小写消除这类问题。
 *
 * @param {boolean} [forChat] true = chat 请求（用桌面身份 UA）；缺省 = 刷新/目录（CLI 形态 UA）
 * @param {string} [model] 上游真实模型 ID（填官方必带的 x-model-id）
 */
function workbuddyHeaders(provider, cred, extra, forChat, model) {
  const origin = workbuddyOrigin(cred.domain);
  // 区域决定**整套头集**，而不只是一个 x-domain：国内外官方客户端发的头是两套
  // （见 workbuddyCnIdeExtras 的注释），混着发反而更可疑。
  const region = workbuddyDeclaredRegion(provider) || workbuddyRegionOf(cred.domain);
  const intl = region === 'global';
  const h = {
    // 国际版官方客户端发的是纯 `application/json`（抓包原文），国内版才是
    // `application/json, text/plain, */*` —— 这一头以前两区共用，国际版因此
    // 多出一个官方不存在的值。
    accept: intl ? 'application/json' : 'application/json, text/plain, */*',
    'x-requested-with': 'XMLHttpRequest',
    origin,
    referer: origin + '/',
    'content-type': 'application/json',
    'x-product': 'SaaS',
    authorization: 'Bearer ' + cred.accessToken,
    // 2026-10-28：不再发 `x-no-user-id` / `x-no-enterprise-id` / `x-no-department-info`
    // 这三个"哨兵头"。官方头集里根本没有它们（Zhengyuuuui/workbuddy2api 的
    // `test_fingerprint_headers.py::test_no_accept_encoding_noise` 就是专门断言
    // "官方没有的头一律不发"），而我们无论字段在不在都固定带一个 —— 缺值就干脆不发。
    ...(cred.uid ? { 'x-user-id': cred.uid } : {}),
    ...(cred.enterpriseId ? { 'x-enterprise-id': cred.enterpriseId } : {}),
    // x-domain：国际版是**产品域**（官方恒发 www.workbuddy.ai）；国内版沿用凭据域语义。
    ...(intl ? { 'x-domain': 'www.workbuddy.ai' } : (cred.domain ? { 'x-domain': cred.domain } : {})),
    ...(extra || {}),
  };
  // 身份仿真（关键）：chat 用桌面形态 UA + X-IDE-* 三头（使用端归属）；刷新/目录保持 CLI 形态。
  // 配置里的 headers.User-Agent 只作为刷新路径的覆盖，不参与 chat（chat 必须是桌面身份）。
  if (forChat) {
    const add = {};
    add['user-agent'] = workbuddyChatUserAgent(cred.domain, intl);
    const ide = workbuddyIdeHeaders(intl);
    Object.assign(add, ide);
    if (intl) Object.assign(add, workbuddyIntlExtras(ide['x-ide-version'], LOADED_CFG));
    else Object.assign(add, workbuddyCnIdeExtras(ide['x-ide-version'], model));
    // 会话渠道头（参照实现 issue #139 + 国际版 5.7）：国际版缺了任一个就 400/11128
    // "conversation id missing"（5.7 起多要求 x-root-request-id）。
    // 国内版不要求、且官方头集里没有 x-root-request-id → 只在国际版发。
    Object.assign(add, workbuddyConversationHeaders({ intl }));
    // 先按大小写不敏感清掉同名头再合并：`base`（客户端转发头）里常已带一个小写的
    // `accept` / `accept-language`，直接再写同名键会被 Node 拼成 ", " 脏值。
    for (const k of Object.keys(add)) dropHeaderCI(h, k.toLowerCase());
    Object.assign(h, add);
  } else {
    dropHeaderCI(h, 'user-agent');
    h['user-agent'] = WORKBUDDY_CLI_UA;
  }
  return h;
}

/**
 * 由网关独占的"凭据/身份"类请求头（大小写不敏感）。
 * 翻译路径重建上游头时先剔除它们，避免与账户凭据头重复（重复会变成 "Bearer A, Bearer B" 的坏值）。
 */
const RESERVED_UPSTREAM_HEADERS = new Set([
  'authorization', 'x-api-key', 'anthropic-version',
  'x-user-id', 'x-enterprise-id', 'x-domain', 'x-product',
  'x-no-user-id', 'x-no-enterprise-id', 'x-no-department-info',
  'x-ide-type', 'x-ide-name', 'x-ide-version',
  'origin', 'referer', 'x-requested-with',
]);

/** 大小写不敏感地删除某个头（Node 会把大小写不同的同名头用 ", " 合并成脏值） */
function dropHeaderCI(obj, name) {
  for (const k of Object.keys(obj)) if (k.toLowerCase() === name) delete obj[k];
}
/** 大小写不敏感地取某个头 */
function pickHeaderCI(obj, name) {
  for (const [k, v] of Object.entries(obj || {})) if (k.toLowerCase() === name) return v;
  return undefined;
}

/**
 * 构造"用某个账户发上游请求"的完整请求头（翻译路径与直通路径共用，避免两处漂移）：
 *  ① 剔除网关独占的凭据/身份头（防重复 Authorization）；
 *  ② auth=workbuddy → 解析凭据 + 身份头 + **桌面客户端形态 UA**（chat）/CLI 形态 UA（刷新）；
 *  ③ 否则用账户自带 apiKey（OpenAI 线上游发 Bearer；Anthropic 线上游发 x-api-key）；
 *  ④ 合并供应商 `headers` 自定义头。
 * 凭据不可用时抛错，由调用方决定"换账户"还是"放弃该供应商"。
 */
/* ==================================================================================
 * Codex 订阅后端（ChatGPT Plus/Pro 的 Codex）
 *
 * 与 WorkBuddy 同一思路：**不自己实现 OAuth 登录**，而是复用官方客户端已经登录好的
 * 凭据文件。用户装了 Codex 桌面版/CLI 并登录后，令牌就在磁盘上，读它即可 ——
 * 自己走 PKCE 登录流程是多余的复杂度（还要处理回调与轮换）。
 *
 * 全部事实来自本机权威来源（2026-10-09 实测，非猜测）：
 *   · 端点与请求头 → `~/.dsh/profiles/node_modules/@earendil-works/pi-ai/dist/api/openai-codex-responses.js`
 *     （DSH 自己调 Codex 用的客户端）：DEFAULT_CODEX_BASE_URL = https://chatgpt.com/backend-api
 *   · OAuth client_id / 刷新端点 / scope → 官方 `codex.exe`（318MB Rust 二进制）字符串提取
 *   · 协议 = **Responses API** —— 本引擎已支持 `openai-responses` 上游，故零翻译成本
 *
 * ⚠ 这是**订阅凭据**，等价于用户的 ChatGPT 登录态：
 *   · 绝不写进日志（log() 前的 maskSecrets 已覆盖 `Bearer eyJ…` 形态，另有测试钉住）
 *   · 绝不进 /health、write:detect、配置导出
 * ================================================================================== */

/** OAuth 刷新用（从官方 codex.exe 提取的公开常量，不是密钥） */
const CODEX_OAUTH_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_OAUTH_TOKEN_URL = 'https://auth.openai.com/oauth/token';
const CODEX_OAUTH_SCOPE = 'openid profile email';
/** 官方后端基址；`/codex/responses` 由本引擎按 responses 协议拼出 */
const CODEX_DEFAULT_BASE_URL = 'https://chatgpt.com/backend-api';

/**
 * 凭据文件候选位置（按优先级）。
 * `CODEX_HOME` 优先 —— 实测本机该变量指向 `D:\IDE\stockbase\.codex`，
 * 而 `~/.codex/auth.json` 里只有 API Key。**只读 ~/.codex 会读到一个没用的文件。**
 */
function codexAuthFileCandidates() {
  const out = [];
  const envHome = String(process.env.CODEX_HOME || '').trim();
  if (envHome) out.push(path.join(envHome, 'auth.json'));
  out.push(path.join(os.homedir(), '.codex', 'auth.json'));
  return out;
}

function findCodexAuthFile() {
  for (const p of codexAuthFileCandidates()) {
    try { if (fs.statSync(p).isFile()) return p; } catch { /* 不存在 → 试下一个 */ }
  }
  return '';
}

/** 读 auth.json（按 mtime 缓存：官方客户端刷新令牌后我们能立刻看到新值） */
let codexAuthCache = null;
/**
 * 写盘失败时"只在内存里生效"的刷新结果（审计 s09）。
 *
 * refresh_token 是**一次性**的：上游一旦轮换，旧值立刻作废。若此时只是写盘失败就 throw，
 * 等于把唯一有效的新凭据丢掉 → 下次必然 refresh 失败 → 登录态永久不可恢复。
 * 所以写盘失败降级为"本次运行用内存里的新值 + 记一条日志"。
 * 用手写时的 mtime 兜底：外部客户端改过文件就作废覆盖。
 */
let codexAuthOverride = null;
function readCodexAuth(force) {
  const file = findCodexAuthFile();
  if (!file) return { file: '', auth: null, error: '未找到 Codex 凭据文件（请先登录 Codex 桌面版/CLI）' };
  let st = null;
  try { st = fs.statSync(file); } catch (e) { return { file, auth: null, error: '无法读取：' + (e && e.message) }; }
  if (codexAuthOverride && codexAuthOverride.file === file && codexAuthOverride.mtimeMs === st.mtimeMs) {
    return codexAuthOverride.value;
  }
  if (codexAuthOverride && codexAuthOverride.file === file) codexAuthOverride = null;
  if (!force && codexAuthCache && codexAuthCache.file === file && codexAuthCache.mtimeMs === st.mtimeMs) {
    return codexAuthCache.value;
  }
  let auth = null;
  let error = '';
  try {
    auth = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    error = '凭据文件不是合法 JSON：' + (e && e.message);
  }
  const value = { file, auth, error };
  codexAuthCache = { file, mtimeMs: st.mtimeMs, value };
  return value;
}

/** 从 JWT 里取过期时间（秒 → 毫秒）。取不到返回 0。 */
function jwtExpMs(token) {
  try {
    const parts = String(token || '').split('.');
    if (parts.length !== 3) return 0;
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    return Number(claims.exp) > 0 ? Number(claims.exp) * 1000 : 0;
  } catch { return 0; }
}

/** 需要刷新吗？提前 5 分钟算过期，避免"刚好在边界上"被上游 401。 */
const CODEX_REFRESH_SKEW_MS = 5 * 60_000;
function codexNeedsRefresh(accessToken) {
  const exp = jwtExpMs(accessToken);
  if (!exp) return false;                     // 读不出过期时间 → 交给上游判定，不盲目刷新
  return Date.now() + CODEX_REFRESH_SKEW_MS >= exp;
}

const codexRefreshInflight = new Map();

/**
 * 用 refresh_token 换新 access_token，并**原子写回**凭据文件。
 *
 * 写回是必须的：官方客户端也用同一个文件，不回写会导致两边各自刷新、
 * 互相把对方的 refresh_token 作废（refresh_token 通常是一次性的）。
 * 写回时保留文件里其它字段（`auth_mode` / `last_refresh` …），只更新 `tokens`。
 */
async function refreshCodexToken(file, auth) {
  const tok = (auth && auth.tokens) || {};
  if (!tok.refresh_token) throw new Error('凭据里没有 refresh_token，无法自动刷新（请重新登录 Codex）');
  const key = file;
  if (codexRefreshInflight.has(key)) return codexRefreshInflight.get(key);
  const task = (async () => {
    const payload = JSON.stringify({
      client_id: CODEX_OAUTH_CLIENT_ID,
      grant_type: 'refresh_token',
      refresh_token: tok.refresh_token,
      scope: CODEX_OAUTH_SCOPE,
    });
    const res = await fetch(CODEX_OAUTH_TOKEN_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: payload,
      // ⚠ 必须有超时（审计 s09）：旧实现没有 signal，令牌端点挂住时会一直等 ——
      //   既不 failover 也不回 503，卡到 undici 的 headersTimeout（≈300s），整轮任务静默卡死。
      signal: AbortSignal.timeout(30_000),
    });
    const text = await res.text();
    if (!res.ok) {
      // 错误体可能回显 token → 打码后再进日志
      throw new Error(`刷新 Codex 令牌失败 HTTP ${res.status}：${maskSecrets(text).slice(0, 200)}`);
    }
    let j = null;
    try { j = JSON.parse(text); } catch { throw new Error('刷新响应不是 JSON'); }
    if (!j || !j.access_token) throw new Error('刷新响应里没有 access_token');
    const next = { ...auth };
    next.tokens = {
      ...tok,
      access_token: j.access_token,
      // 有些实现不返回新 refresh_token → 沿用旧的（**不要**置空，否则下次无法刷新）
      refresh_token: j.refresh_token || tok.refresh_token,
      ...(j.id_token ? { id_token: j.id_token } : {}),
    };
    next.last_refresh = new Date().toISOString();
    // 原子写：先写临时文件再 rename，避免官方客户端读到半截 JSON
    const tmp = file + '.tmp-llmgateway-' + process.pid;
    try {
      fs.writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) {
      try { fs.unlinkSync(tmp); } catch { /* 忽略 */ }
      // ⚠ 不 throw（审计 s09）：上游已轮换 refresh_token，丢掉它 = 登录态永久不可恢复。
      // 降级为"内存里用新值 + 一条日志"，重启后最多需要重新登录。
      let mtimeMs = 0;
      try { mtimeMs = fs.statSync(file).mtimeMs; } catch { /* 文件可能已不可读 */ }
      codexAuthOverride = { file, mtimeMs, value: { file, auth: next, error: '' } };
      log(`Codex 令牌已刷新，但写回凭据文件失败（本次运行仍使用新令牌）：${e && e.message}`);
      return next;
    }
    log(`Codex 令牌已刷新并写回 ${path.basename(path.dirname(file))}/auth.json`);
    codexAuthCache = null;                    // 让下次读到新值
    codexAuthOverride = null;                 // 写盘成功 → 内存覆盖不再需要
    return next;
  })();
  codexRefreshInflight.set(key, task);
  try { return await task; } finally { codexRefreshInflight.delete(key); }
}

/** 解析出可用于请求的 Codex 凭据（必要时自动刷新）。 */
async function resolveCodexCredential() {
  let { file, auth, error } = readCodexAuth(false);
  if (!auth) throw new Error(error || 'Codex 凭据不可用');
  const tok = auth.tokens || {};
  if (!tok.access_token) {
    throw new Error(String(auth.auth_mode || '') === 'apikey'
      ? 'Codex 当前用的是 API Key 登录方式，不是 ChatGPT 订阅。请在 Codex 里改用 ChatGPT 账号登录'
      : '凭据里没有 access_token（请先登录 Codex）');
  }
  if (codexNeedsRefresh(tok.access_token)) {
    const next = await refreshCodexToken(file, auth);
    auth = next;
  }
  const t = auth.tokens || {};
  // account_id：文件里直接有；没有就从 JWT 的 claim 推（pi-ai 用的是这条路径）
  let accountId = String(t.account_id || '').trim();
  if (!accountId) {
    try {
      const claims = JSON.parse(Buffer.from(String(t.access_token).split('.')[1], 'base64url').toString('utf8'));
      accountId = String((claims['https://api.openai.com/auth'] || {}).chatgpt_account_id || '').trim();
    } catch { /* 忽略 */ }
  }
  if (!accountId) throw new Error('推不出 chatgpt-account-id（凭据格式可能变了）');
  return { accessToken: t.access_token, accountId, file, plan: codexPlanOf(t.access_token) };
}

/** 从 JWT 读订阅档位（仅用于日志/界面显示，不参与鉴权） */
function codexPlanOf(token) {
  try {
    const claims = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8'));
    return String((claims['https://api.openai.com/auth'] || {}).chatgpt_plan_type || '');
  } catch { return ''; }
}

/**
 * Codex 后端的必需请求头。
 * 逐个来自实测（少任何一个都会被拒）：
 *   authorization / chatgpt-account-id / originator / OpenAI-Beta / session-id / x-client-request-id
 */
function codexUpstreamHeaders(cred, base) {
  const out = { ...(base || {}) };
  // 这些头由本函数独占，先清掉所有大小写变体，避免出现重复头
  for (const k of ['authorization', 'chatgpt-account-id', 'openai-beta', 'originator',
    'session-id', 'x-client-request-id', 'user-agent', 'accept', 'content-type']) {
    dropHeaderCI(out, k);
  }
  const sid = crypto.randomUUID();
  out.authorization = 'Bearer ' + cred.accessToken;
  out['chatgpt-account-id'] = cred.accountId;
  out.originator = 'codex_cli_rs';
  out['OpenAI-Beta'] = 'responses=experimental';
  out['session-id'] = sid;
  out['x-client-request-id'] = sid;
  out.accept = 'text/event-stream';
  out['content-type'] = 'application/json';
  out['user-agent'] = 'codex_cli_rs/0.162.0 (Windows 10; x64)';
  return out;
}

/** 该供应商是不是走 Codex 订阅后端 */
function isCodexProvider(provider) {
  return String((provider && provider.auth) || '').toLowerCase() === 'codex';
}
/* ==================================================================================
 * Freebuff 免费车道（codebuff.com 的免费模型，2026-12-04 接入）
 *
 * 与 WorkBuddy / Codex 同一思路：**不要求用户自己填 Key**，而是复用官方客户端已经
 * 登录好的本机凭据（`~/.config/manicode/`）。代价是必须复刻官方客户端的请求形状。
 *
 * 事实来源是三份互相独立的参考实现（交叉验证，非猜测）：
 *   · dsh-freebuff-provider 0.3.4（npm：core/freebuff.mjs、core/device.mjs、gateway.mjs）
 *   · Biaogo94/Freebuff2API（Go）
 *   · Quorinex/Freebuff2API（Go，前者的精简分支）
 *
 * 上游契约（路径都相对 `<host>/api/v1`）：
 *   GET    /freebuff/models              目录；响应里的 fetchId 是后续每个请求的必填项
 *   GET    /freebuff/session             查当前会话（排队状态 / 到期时间）
 *   POST   /freebuff/session/admission   开一个会话并把模型绑上去（一个 token 只绑一个）
 *   DELETE /freebuff/session/attempt     释放会话（有 attemptId 时**必须**走这条）
 *   POST   /agent-runs                   START / FINISH run（chat 的 run_id 由此而来）
 *   POST   /freebuff/device-keys         注册设备公钥，拿 keyId
 *   POST   /chat/completions             真正的模型调用（**永远回 SSE**，与 stream 取值无关）
 *
 * 三个坑（漏掉就是 402/403/410，而报错完全看不出原因）：
 *   ① 请求头必须是官方 CLI 的**精确集合** —— 多一个 `sec-fetch-*` 都算非官方渠道；
 *   ② body 里 `codebuff_metadata` 缺 `cost_mode:"free"` → 按付费调用计费 → 402 余额不足；
 *   ③ 设备签名载荷里要带 catalog 的 fetchId，漏了 → 410 freebuff_update_required。
 *
 * ⚠ 这是**账号登录态**，与 Codex 订阅凭据同级：
 *   · 绝不写进日志（maskSecrets 已覆盖 `Bearer …` 形态）
 *   · 绝不进 /health、write:detect、配置导出
 * ================================================================================== */

/** 该供应商是不是走 Freebuff 免费车道 */
function isFreebuffProvider(provider) {
  return String((provider && provider.auth) || '').toLowerCase() === 'freebuff';
}

/** 官方默认主机（配置里只写域名时用它兜底） */
const FREEBUFF_DEFAULT_HOST = 'https://www.codebuff.com';
/** CLI 版本头。用 Desktop 的 0.0.188 会被判成非 CLI（2026-12-04 实测本机 CLI 为 0.2.38）。 */
const FREEBUFF_CLIENT_VERSION = '0.2.38';
/** 官方 UA 形状；结尾必须是 `runtime/browser`，换成 runtime/bun 会被判非官方。 */
const FREEBUFF_USER_AGENT = 'ai-sdk/openai-compatible/0.0.0-test/codebuff ai-sdk/provider-utils/3.0.25 runtime/browser';
/**
 * 终端环境指纹。这是**照抄官方 CLI 抓包**的值（2026-12-04，freebuff 0.2.38）：
 * `in=0;out=0;ct=0;sz=0x0;osc=0;ctr=na;vm=na;wsl=0`。
 * `term=1` 表示 TUI、`tls=1`、`px=none`（无代理），逐字段比对过 —— 早期那版
 * `in=1;out=1;ct=1;sz=120x40;osc=na` 是 dsh 插件形状，和 CLI 实际发的并不一样。
 */
const FREEBUFF_CLIENT_ENV = 'v1;in=0;out=0;tp=none;term=1;ct=0;sz=0x0;ci=0;ssh=0;l=0;p=na;g=na;osc=0;tzo=0;px=none;tls=1;ca=0;cde=none;ctr=na;vm=na;wsl=0';
/** 输入画像（hook 计数等）；官方每个请求都带，值随会话变，取首轮对话的实测值 */
const FREEBUFF_INPUT_PROFILE = 'v1;tc=6;ke=6;mc=0;pc=0;pe=0;ms=1986;cps=6';
/** 免费车道的根 agent（`base3-` 系列，catalog 里的模型都能挂上去） */
const FREEBUFF_ROOT_AGENT_ID = 'base3-free-catalog';
/** repo_snapshot 占位：免费车道不读仓库，给官方形状即可（CLI 无仓库时就是 fileCount:1） */
const FREEBUFF_REPO_SNAPSHOT = '{"gitAvailable":false,"repositoryVisibility":"unknown","fileCount":1,"fileCountIsLowerBound":false,"testFileCount":0,"changedFileCount":0,"changedFileScanTruncated":false}';
/** 目录缓存时长：fetchId 会过期，但 10 分钟刷新一次足够（官方自己也是几分钟一刷） */
const FREEBUFF_CATALOG_TTL_MS = 10 * 60_000;
/** 会话到期判据的安全边界（提前 5s 视为过期，与官方实现一致） */
const FREEBUFF_SESSION_SKEW_MS = 5_000;
/** 把模型名压成可比较的 slug（`Solar Pro 4` / `solar-pro4` / `freebuff/solar-pro4` 视为同一个） */
function freebuffSlug(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/^freebuff\//, '')
    .replace(/[^a-z0-9.]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/** 配置目录：官方 CLI 放在 `~/.config/manicode`（Windows 也是这个路径） */
function freebuffConfigDir() {
  const env = String(process.env.FREEBUFF_CONFIG_DIR || '').trim();
  if (env) return env;
  return path.join(os.homedir(), '.config', 'manicode');
}

/** 本机时区（服务端按它算"每日额度"在哪个午夜重置） */
function freebuffTimezone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  } catch (_) {
    return '';
  }
}

/** base64url（无填充） */
function freebuffB64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/** sha256 十六进制（设备签名载荷里对 body 用的就是它） */
function freebuffSha256(text) {
  return crypto.createHash('sha256').update(text || '').digest('hex');
}

/**
 * 把供应商配置里的 baseURL 归一到"主机"（不含 /api/v1）。
 * 用户可能填 `https://www.codebuff.com`，也可能照文档写成 `…/api/v1`。
 */
function freebuffHost(baseURL) {
  let b = trimSlash(String(baseURL || ''));
  if (!b) return FREEBUFF_DEFAULT_HOST;
  try {
    const u = new URL(b);
    if (u.hostname) return `${u.protocol}//${u.host}`;
  } catch (_) { /* 非标准 URL，退回字符串裁剪 */ }
  b = b.replace(/\/api\/v\d+$/i, '').replace(/\/v\d+$/i, '');
  return b || FREEBUFF_DEFAULT_HOST;
}

/**
 * 该供应商的完整上游 URL。
 *
 * 绝大多数家是 `upstreamBase(baseURL) + 内部路径` 就够；Freebuff 不行 —— 它的真实
 * 路径前缀是 `/api/v1`，而 `upstreamBase()` 会把 `…/api/v1` 归一成 `…/v1`
 *（那条规则是为 Codex 之类的 `/v1` 后端写的，对 codebuff 是错的）。
 * 所以 Freebuff 走自己的主机 + 前缀拼接，其余家一个字节都不动。
 */
function upstreamUrlFor(provider, upstreamPath) {
  if (isFreebuffProvider(provider)) {
    return `${freebuffHost(provider.baseURL)}${freebuffApiPath(upstreamPath)}`;
  }
  return `${upstreamBase(provider.baseURL)}${upstreamPath}`;
}

/** 上游真实路径：引擎内部路径（`/chat/completions`）+ 官方前缀 */
function freebuffApiPath(upstreamPath) {
  const p = String(upstreamPath || '');
  if (/^\/api\//i.test(p)) return p;
  return '/api/v1' + (p.startsWith('/') ? p : '/' + p);
}

let freebuffCredCache = null;

/**
 * 从 Windows 凭据管理器取 keytar 存的令牌。
 *
 * 官方 CLI 在 Windows 上写的是 `tokenStore: "keychain"` —— 令牌不在 json 里，而在
 * 凭据管理器的 Generic 凭据里，target 形如
 * `freebuff-cli/C:\Users\…\.config\manicode\credentials.json`（keytar 的 service/account 拼接）。
 * Node 没有内置 CredRead，只能借 PowerShell 的 Add-Type 调 advapi32。
 *
 * 两个实现细节：
 *   ① 结果写进临时文件再读 —— 沙箱/受限环境下管道的 stdio 可能被拒（EPERM）；
 *   ② Add-Type 每次要编译几百毫秒，所以成功缓存 10 分钟、失败 60 秒内不重试。
 * 令牌只在本地进程间传递，不落日志。
 */
const FREEBUFF_KEYCHAIN_TTL_MS = 10 * 60 * 1000;
const FREEBUFF_KEYCHAIN_FAIL_TTL_MS = 60 * 1000;
const freebuffKeychainCache = { file: '', at: 0, token: '' };

const FREEBUFF_CRED_PS = `$ErrorActionPreference='Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public class DshCredRead {
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", EntryPoint="CredReadW", CharSet=CharSet.Unicode, SetLastError=true)]
  public static extern bool CredRead(string target, int type, int reserved, out IntPtr credential);
  [DllImport("advapi32.dll")] public static extern void CredFree(IntPtr buffer);
  public static byte[] Bytes(string target) {
    IntPtr p;
    if (!CredRead(target, 1, 0, out p)) return null;
    try {
      var c = (CREDENTIAL)Marshal.PtrToStructure(p, typeof(CREDENTIAL));
      var b = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0) Marshal.Copy(c.CredentialBlob, b, 0, c.CredentialBlobSize);
      return b;
    } finally { CredFree(p); }
  }
}
'@
$b = [DshCredRead]::Bytes($env:FB_TARGET)
if ($null -eq $b) { exit 3 }
if ($b.Length -ge 2 -and ($b.Length % 2) -eq 0 -and $b[1] -eq 0) {
  $s = [Text.Encoding]::Unicode.GetString($b).TrimEnd([char]0)
} else {
  $s = [Text.Encoding]::UTF8.GetString($b).TrimEnd([char]0)
}
[IO.File]::WriteAllText($env:FB_OUT, $s, [Text.Encoding]::UTF8)`;

/** 读一条 Windows Generic 凭据；读不到（不存在/无权限/非 Windows）返回 '' */
function readWindowsCredential(target) {
  if (process.platform !== 'win32') return '';
  const tmp = path.join(os.tmpdir(), `dsh-fb-${crypto.randomBytes(6).toString('hex')}.tok`);
  try {
    execFileSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', FREEBUFF_CRED_PS,
    ], {
      timeout: 20000,
      windowsHide: true,
      stdio: 'ignore',
      env: { ...process.env, FB_TARGET: target, FB_OUT: tmp },
    });
    return String(fs.readFileSync(tmp, 'utf8')).trim();
  } catch (_) {
    return '';
  } finally {
    try { fs.unlinkSync(tmp); } catch (_) { /* 没写出来就算了 */ }
  }
}

/** keychain 令牌：先试 freebuff-cli，再试 codebuff-cli（老版本服务名） */
function freebuffKeychainToken(file) {
  const now = Date.now();
  const ttl = freebuffKeychainCache.token ? FREEBUFF_KEYCHAIN_TTL_MS : FREEBUFF_KEYCHAIN_FAIL_TTL_MS;
  if (freebuffKeychainCache.file === file && now - freebuffKeychainCache.at < ttl) {
    return freebuffKeychainCache.token;
  }
  let token = '';
  for (const service of ['freebuff-cli', 'codebuff-cli']) {
    token = readWindowsCredential(`${service}/${file}`);
    if (token) break;
  }
  freebuffKeychainCache.file = file;
  freebuffKeychainCache.at = now;
  freebuffKeychainCache.token = token;
  if (token) log('freebuff 令牌已从 Windows 凭据管理器读取（keytar / tokenStore=keychain）');
  return token;
}

/**
 * 读本机 Freebuff 登录态（token / userId / 设备密钥）。
 * 按 mtime 缓存：用户重新登录后不必重启网关。
 *
 * 两个文件：
 *   credentials.json  { default: { authToken, userId, tokenStore? } }
 *   device-key.json   { version, publicKey, privateKey, registrations: { "<host> user:<id>": keyId } }
 */
function readFreebuffCredential(force) {
  const dir = freebuffConfigDir();
  const file = path.join(dir, 'credentials.json');
  const deviceFile = path.join(dir, 'device-key.json');
  let mtime = 0;
  let dmtime = 0;
  try { mtime = fs.statSync(file).mtimeMs; } catch (_) { mtime = 0; }
  try { dmtime = fs.statSync(deviceFile).mtimeMs; } catch (_) { dmtime = 0; }
  if (!force && freebuffCredCache && freebuffCredCache.mtime === mtime
    && freebuffCredCache.dmtime === dmtime) {
    return freebuffCredCache;
  }
  const out = { file, deviceFile, mtime, dmtime, token: '', userId: '', device: null, error: '' };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    // 官方结构是 { default: {…} }，但历史版本直接平铺，两种都认。
    const d = (raw && raw.default && typeof raw.default === 'object') ? raw.default : (raw || {});
    out.token = String(d.authToken || d.accessToken || d.token || '').trim();
    out.userId = String(d.userId || d.id || d.email || '').trim();
    if (!out.token && String(d.tokenStore || '') === 'keychain') {
      out.token = freebuffKeychainToken(file);
      if (!out.token) {
        out.error = 'credentials.json 的令牌存在系统钥匙串里（tokenStore=keychain），从凭据管理器解不出来；'
          + '请确认本机已用 Freebuff CLI 登录（freebuff login），或在配置里直接填 apiKey，或设环境变量 FREEBUFF_TOKEN';
      }
    }
  } catch (e) {
    out.error = `读不到 ${file}（${(e && e.message) || e}）`;
  }
  try {
    const dev = JSON.parse(fs.readFileSync(deviceFile, 'utf8'));
    if (dev && typeof dev === 'object') out.device = dev;
  } catch (_) { /* 没有设备密钥也能跑，只是退化成"不带签名"的形态 */ }
  freebuffCredCache = out;
  return out;
}

/** 设备 keyId：优先按 scope 命中，其次取第一个注册值（官方客户端就是这么兜底的） */
function freebuffDeviceKeyId(device, host, userId) {
  const regs = (device && device.registrations) || {};
  const scope = `${String(host || '').replace(/\/$/, '')} user:${userId || ''}`;
  if (regs[scope]) return String(regs[scope]);
  const first = Object.values(regs)[0];
  return first ? String(first) : '';
}

/**
 * 设备签名三头（Ed25519）。
 *
 * 载荷是 6 行：`freebuff-device-v1` / METHOD / PATH / 毫秒时间戳 / sha256(body) / fetchId。
 * 设备密钥对是**客户端自己生成的**（服务端只收公钥），所以这里生成/使用它不算伪造凭据。
 * 没有设备密钥时返回空对象 —— 降级成 Biaogo94/Freebuff2API 那种只靠 UA 的形态。
 */
function freebuffDeviceHeaders(account, method, pathname, bodyStr) {
  const device = account && account.device;
  const keyId = freebuffDeviceKeyId(device, account.host, account.userId);
  if (!device || !device.privateKey || !keyId) return {};
  const now = Date.now();
  const payload = [
    'freebuff-device-v1',
    String(method || 'GET').toUpperCase(),
    pathname,
    String(now),
    freebuffSha256(bodyStr),
    account.fetchId || '',
  ].join('\n');
  let sig = '';
  try {
    const key = crypto.createPrivateKey({
      key: Buffer.from(String(device.privateKey), 'base64'),
      format: 'der',
      type: 'pkcs8',
    });
    sig = freebuffB64url(crypto.sign(null, Buffer.from(payload), key));
  } catch (e) {
    log(`freebuff 设备签名失败：${(e && e.message) || e}`);
    return {};
  }
  return {
    'x-freebuff-device-key': keyId,
    'x-freebuff-device-ts': String(now),
    'x-freebuff-device-sig': sig,
  };
}

/**
 * 官方 CLI 的**基础头集合**。刻意只放官方抓包里出现过的头：
 * `x-freebuff-install-id` / `x-freebuff-desktop-attempt-id` / `x-freebuff-wallet-spend-limit`
 * / `x-freebuff-model` 都是 Desktop 才有（或仅 admission 才有）的，普通 chat 一律不发。
 */
function freebuffBaseHeaders(account) {
  const h = {
    authorization: 'Bearer ' + account.token,
    'x-freebuff-client-version': FREEBUFF_CLIENT_VERSION,
    'x-freebuff-catalog-protocol': '1',
    'x-freebuff-env': FREEBUFF_CLIENT_ENV,
    'user-agent': FREEBUFF_USER_AGENT,
  };
  if (account.fetchId) h['x-freebuff-catalog-fetch'] = account.fetchId;
  if (account.timezone) h['x-fb-timezone'] = account.timezone;
  if (account.userId) h['x-freebuff-acting-user-id'] = account.userId;
  return h;
}

/**
 * 取 undici 的**全局 dispatcher**（fetch 默认用的那个）。
 *
 * 为什么不能自己 `new Agent()`：本网关靠 `NODE_USE_ENV_PROXY=1` + `HTTP(S)_PROXY`
 * 走系统代理（`gateway-manager.js` 注入），而代理是在**全局 dispatcher 初始化时**装上的。
 * 自建 Agent 会绕过它 —— 对免费车道来说等于"代理环境下直接连不上"。
 */
function freebuffGlobalDispatcher() {
  const symbols = [Symbol.for('undici.globalDispatcher.1'), Symbol.for('undici.globalDispatcher.2')];
  for (const s of symbols) {
    const d = globalThis[s];
    if (d && typeof d.dispatch === 'function') return d;
  }
  return null;
}

let freebuffDispatcherCache = null;

/**
 * 免费车道的**精确头集合** dispatcher：只做一件事 —— 从发往上游的请求头上抹掉
 * `sec-fetch-mode`。
 *
 * 为什么需要：Node 26 的 undici `fetch` 在发送前会自动补一组"浏览器语义"头
 * （实测 v26.8.1：`accept: * / *`、`accept-language: *`、**`sec-fetch-mode: cors`**；
 * 未显式给时还有 `user-agent: node`、`accept-encoding`）。而免费车按"官方 CLI 指纹"
 * 校验头集合，多一个 `sec-fetch-mode` 就足以被判成非官方客户端（403
 * `free_mode_cli_required`）。这些头**无法**用 `headers` 覆盖（undici 后写），
 * 唯一能拦的位置就是 dispatcher 的 `dispatch(opts, handler)`。
 *
 * 为什么不用 `node:https` 手写请求：实测 `http.request` **不认** `NODE_USE_ENV_PROXY`，
 * 会绕过代理直连（本地 mock 代理收到的请求数为 0）—— 对需要代理的用户等于断网。
 * 包一层 dispatcher 则完全复用默认的网络栈：env 代理、DNS、keep-alive、TLS 全不变。
 *
 * 首次调用时 undici 可能还没初始化全局 dispatcher（它是懒创建的），此时先发一个
 * 指向本机必然拒绝端口的探针请求把它"叫醒"：不出网、通常 1ms 内 ECONNREFUSED。
 */
async function freebuffExactDispatcher() {
  if (freebuffDispatcherCache) return freebuffDispatcherCache;
  let base = freebuffGlobalDispatcher();
  if (!base) {
    try {
      await fetch('http://127.0.0.1:1/', { method: 'HEAD', signal: AbortSignal.timeout(2000) });
    } catch { /* 预期：连接被拒；目的只是触发 undici 初始化全局 dispatcher */ }
    base = freebuffGlobalDispatcher();
  }
  if (!base) return null;
  freebuffDispatcherCache = {
    dispatch(opts, handler) {
      let headers = opts && opts.headers;
      if (headers && typeof headers === 'object' && !Array.isArray(headers)) {
        const filtered = {};
        for (const [k, v] of Object.entries(headers)) {
          if (String(k).toLowerCase() === 'sec-fetch-mode') continue;
          filtered[k] = v;
        }
        headers = filtered;
      }
      return base.dispatch({ ...opts, headers }, handler);
    },
  };
  return freebuffDispatcherCache;
}

/** 以"官方 CLI 头集合"发请求：fetch + 抹掉 sec-fetch-mode 的 dispatcher，其余完全不变 */
async function freebuffFetch(url, init) {
  const dispatcher = await freebuffExactDispatcher();
  return dispatcher ? fetch(url, { ...init, dispatcher }) : fetch(url, init);
}

/** 发一个 Freebuff 请求（自动补签名；返回解析后的 JSON，解析失败不抛） */
async function freebuffRequest(account, pathname, opts) {
  const o = opts || {};
  const method = String(o.method || 'GET').toUpperCase();
  const bodyStr = o.body == null ? '' : JSON.stringify(o.body);
  const headers = Object.assign(freebuffBaseHeaders(account),
    freebuffDeviceHeaders(account, method, pathname, bodyStr), o.extra || {});
  if (bodyStr) headers['content-type'] = 'application/json';
  const res = await freebuffFetch(account.host + pathname, {
    method,
    headers,
    body: bodyStr || undefined,
    signal: AbortSignal.timeout(o.timeoutMs || 60_000),
  });
  let text = '';
  try { text = await res.text(); } catch (_) { text = ''; }
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
  return { status: res.status, ok: res.ok, text, data };
}

/**
 * 拉目录（主要为了 fetchId），同时把 catalog 里的模型建成 id 表。
 *
 * 目录行的两个字段：`key`（`m-9a7e098cc1`）与 `handle`（`fbm1.xxx`）。
 * **chat 的 model 必须是 handle**，key 发上去会被拒。
 */
async function freebuffCatalog(account, force) {
  if (!force && account.catalog && Date.now() - account.catalogAt < FREEBUFF_CATALOG_TTL_MS) {
    return account.catalog;
  }
  // `x-freebuff-client: cli` 只在这条请求上出现（官方抓包如此）。
  const r = await freebuffRequest(account, '/api/v1/freebuff/models', {
    extra: { 'x-freebuff-client': 'cli' },
  });
  if (!r.ok || !r.data) {
    throw new Error(`freebuff 目录获取失败 HTTP ${r.status}${r.text ? '：' + maskSecrets(r.text.slice(0, 200)) : ''}`);
  }
  const rows = Array.isArray(r.data.rows) ? r.data.rows : [];
  account.catalog = {
    fetchId: String(r.data.fetchId || ''),
    rows,
    // 目录 id 用 displayName 的 slug（`deepseek-v4.1-flash`）：既好认、又能反查回 handle。
    ids: freebuffCatalogIds(rows),
  };
  account.catalogAt = Date.now();
  if (account.catalog.fetchId) account.fetchId = account.catalog.fetchId;
  return account.catalog;
}

/** 目录行 → 对外的模型 id 列表（slug 去重，保序） */
function freebuffCatalogIds(rows) {
  const seen = new Set();
  const out = [];
  for (const row of rows || []) {
    if (!row || typeof row !== 'object') continue;
    if (row.access === 'locked' && !row.handle) continue;
    const base = freebuffSlug(row.displayName || row.key || row.handle);
    if (!base || seen.has(base)) continue;
    seen.add(base);
    out.push(base);
  }
  return out;
}

/**
 * 把请求里的模型名解析成 catalog 的 handle。
 * 依次认：handle 本身 → row key → displayName 的 slug → 原名（可能用户直接抄了 handle）。
 */
function freebuffResolveHandle(catalog, requested) {
  const want = String(requested || '').trim();
  const rows = (catalog && catalog.rows) || [];
  for (const row of rows) {
    if (row && String(row.handle || '') === want) return String(row.handle);
  }
  for (const row of rows) {
    if (row && String(row.key || '') === want) return String(row.handle || row.key);
  }
  const slug = freebuffSlug(want);
  for (const row of rows) {
    if (!row) continue;
    if (freebuffSlug(row.displayName || row.key) === slug) return String(row.handle || row.key);
  }
  return want;
}

/**
 * 设备公钥注册。
 * 首次使用（device-key.json 里有私钥但没注册过）时补一次 —— 官方客户端也是这么做的。
 * 注册失败**不致命**：下一个请求还会重试，最坏情况退化成无签名形态。
 */
async function freebuffEnsureDeviceRegistered(account) {
  const device = account.device;
  if (!device || !device.privateKey || !device.publicKey) return false;
  if (freebuffDeviceKeyId(device, account.host, account.userId)) return true;
  let r;
  try {
    r = await freebuffRequest(account, '/api/v1/freebuff/device-keys', {
      method: 'POST',
      body: { publicKey: String(device.publicKey), client: 'cli' },
    });
  } catch (e) {
    log(`freebuff 设备注册失败：${(e && e.message) || e}`);
    return false;
  }
  const keyId = r.data && r.data.keyId ? String(r.data.keyId) : '';
  if (!r.ok || !keyId) {
    log(`freebuff 设备注册失败 HTTP ${r.status}${r.text ? '：' + maskSecrets(r.text.slice(0, 160)) : ''}`);
    return false;
  }
  device.registrations = device.registrations && typeof device.registrations === 'object'
    ? device.registrations : {};
  device.registrations[`${account.host} user:${account.userId}`] = keyId;
  // 写回是**尽力而为**：文件只读/被占用时不该让请求失败（内存里的 keyId 仍然可用）。
  try {
    const tmp = account.deviceFile + '.tmp-llmgateway-' + process.pid;
    fs.writeFileSync(tmp, JSON.stringify(device, null, 2) + '\n', 'utf8');
    fs.renameSync(tmp, account.deviceFile);
    freebuffCredCache = null; // mtime 变了，让下次读取重新走磁盘
  } catch (e) {
    log(`freebuff 设备密钥写回失败（不影响本次使用）：${(e && e.message) || e}`);
  }
  return true;
}

/** 每个供应商一份运行态（设备密钥 / fetchId / 目录缓存） */
const freebuffAccounts = new Map();
/** 每个供应商一条会话链（同一 token 同时只允许一个会话，串行化避免互抢） */
const freebuffLanes = new Map();

/** 取（或重建）某供应商的运行态；凭据变了会自动重建 */
function freebuffAccountFor(provider) {
  const id = String((provider && provider.id) || 'freebuff');
  const cred = readFreebuffCredential(false);
  const inline = String((provider && provider.apiKey) || '').trim();
  const envToken = String(process.env.FREEBUFF_TOKEN || '').trim();
  const token = !upstreamKeyMissing(inline) ? inline : (envToken || cred.token);
  if (!token) {
    throw new Error(cred.error
      || '未找到 Freebuff 登录凭据：请先在 Freebuff/Codebuff CLI 里登录（生成的 ~/.config/manicode/credentials.json），'
      + '或在供应商配置里直接填 apiKey，或设环境变量 FREEBUFF_TOKEN');
  }
  const host = freebuffHost(provider && provider.baseURL);
  let account = freebuffAccounts.get(id);
  if (!account || account.token !== token || account.host !== host) {
    account = {
      providerId: id,
      host,
      token,
      userId: cred.userId,
      device: cred.device,
      deviceFile: cred.deviceFile,
      timezone: freebuffTimezone(),
      fetchId: '',
      catalog: null,
      catalogAt: 0,
    };
    freebuffAccounts.set(id, account);
  } else {
    // 同一份凭据，但设备密钥可能刚被注册过 → 用最新的一份
    account.device = cred.device || account.device;
    account.userId = cred.userId || account.userId;
  }
  return account;
}

/** 取（或新建）某供应商的会话链 */
function freebuffLane(providerId) {
  const id = String(providerId || 'freebuff');
  let lane = freebuffLanes.get(id);
  if (!lane) {
    lane = { id, session: null, chain: Promise.resolve() };
    freebuffLanes.set(id, lane);
  }
  return lane;
}

/** 把一段异步逻辑串到 lane 的链条上（同一供应商的会话操作不会并发） */
function freebuffSerialize(lane, fn) {
  const run = lane.chain.then(fn, fn);
  lane.chain = run.then(() => undefined, () => undefined);
  return run;
}

/** FINISH 一个 run（失败不致命，只是上游记一次未完成） */
async function freebuffFinishRun(account, runId) {
  if (!runId) return;
  try {
    await freebuffRequest(account, '/api/v1/agent-runs', {
      method: 'POST',
      body: {
        action: 'FINISH',
        runId,
        status: 'completed',
        totalSteps: 1,
        directCredits: 0,
        totalCredits: 0,
      },
      timeoutMs: 15_000,
    });
  } catch (_) { /* 收尾调用，失败不报 */ }
}

/** START 一个 run，返回 runId（chat 的 codebuff_metadata.run_id 必须是它） */
async function freebuffStartRun(account) {
  const r = await freebuffRequest(account, '/api/v1/agent-runs', {
    method: 'POST',
    body: { action: 'START', agentId: FREEBUFF_ROOT_AGENT_ID, ancestorRunIds: [] },
    timeoutMs: 20_000,
  });
  const runId = r.data && r.data.runId ? String(r.data.runId) : '';
  if (!r.ok || !runId) {
    throw new Error(`freebuff 取 runId 失败 HTTP ${r.status}${r.text ? '：' + maskSecrets(r.text.slice(0, 160)) : ''}`);
  }
  return runId;
}

/**
 * 释放会话。
 * ⚠ 有 attemptId 时**必须**走 `/session/attempt` —— 直接 DELETE `/session` 会让整条
 * 会话链失效，之后所有 chat 都 409 session_superseded（dsh 插件踩过这个坑）。
 */
async function freebuffEndSession(account, session) {
  if (!session) return;
  await freebuffFinishRun(account, session.runId);
  if (session.local) return;   // 本地实例没有服务端会话，CLI 也只发 FINISH
  try {
    if (session.attemptId) {
      await freebuffRequest(account, '/api/v1/freebuff/session/attempt', {
        method: 'DELETE',
        extra: {
          'x-freebuff-instance-id': session.instanceId,
          'x-freebuff-multi-session': '1',
          'x-freebuff-desktop-attempt-id': session.attemptId,
        },
        timeoutMs: 15_000,
      });
    } else if (session.instanceId) {
      await freebuffRequest(account, '/api/v1/freebuff/session', { method: 'DELETE', timeoutMs: 15_000 });
    }
  } catch (_) { /* 释放失败不影响后续（下次 admission 会接管） */ }
}

/**
 * 开一个会话并绑模型。
 *
 * 上游语义：**一个 token 同时只能绑一个模型**。切模型必须先释放旧的；上游若判
 * "还有别的会话在跑"会回 409 并给出 `currentInstanceId`，此时**接管**它（而不是重试），
 * 这也是官方客户端的行为。
 */
async function freebuffAdmit(account, modelHandle) {
  // 2026-12-04 抓包：官方 CLI **从不调用** admission，`freebuff_instance_id` 是本地生成的
  // `cli:<uuid>`。若上游把"调过 admission 的实例"认成 API 客户端，chat 就会 403
  // free_mode_cli_required —— 所以给一个开关，直接按 CLI 的本地实例走。
  if (process.env.DSH_GATEWAY_FB_NO_ADMISSION === '1') {
    const localId = crypto.randomUUID();
    return {
      instanceId: 'cli:' + localId,
      attemptId: '',
      handle: modelHandle,
      expiresAt: Date.now() + 3_600_000,
      runId: '',
      local: true,
    };
  }
  const attemptId = crypto.randomUUID();
  const instanceId = 'cli:' + attemptId;
  const extra = {
    'x-freebuff-model': modelHandle,
    'x-freebuff-wallet-spend-limit': 'session',
    'x-freebuff-instance-id': instanceId,
    'x-freebuff-purchase-continuity': '1',
    'x-freebuff-desktop-attempt-id': attemptId,
    'x-freebuff-multi-session': '1',
  };
  const r = await freebuffRequest(account, '/api/v1/freebuff/session/admission', {
    method: 'POST',
    extra,
    timeoutMs: 30_000,
  });
  if (r.status === 409 && r.data) {
    // 409 有两种含义：
    //   · `premium_slot_taken`：别的实例占着名额，带 `currentInstanceId`；
    //   · `model_unavailable`：该模型不在本账户的开放列表里，没有 `currentInstanceId`。
    // 前者按官方语义"接管"：把 currentInstanceId 作为 x-freebuff-takeover-instance-id
    // **再 POST 一次** admission，上游才把会话交给本实例。2026-12-04 实测：接管前 409、
    // 接管后 200 `status:"active"` 并返回新的 instanceId；只"复用"旧会话不做接管是不行的。
    const cur = String(r.data.currentInstanceId || '').trim();
    if (cur) {
      const retake = await freebuffRequest(account, '/api/v1/freebuff/session/admission', {
        method: 'POST',
        extra: { ...extra, 'x-freebuff-takeover-instance-id': cur },
        timeoutMs: 30_000,
      });
      if (retake.ok && retake.data && String(retake.data.instanceId || '').trim()) {
        const j = retake.data;
        const expiresRaw = j.expiresAt ? Date.parse(j.expiresAt) : NaN;
        return {
          instanceId: String(j.instanceId),
          attemptId,
          handle: modelHandle,
          expiresAt: Number.isFinite(expiresRaw) ? expiresRaw : Date.now() + 3_600_000,
          runId: '',
        };
      }
      const detail = retake.text ? maskSecrets(retake.text.slice(0, 300)) : '';
      const err = new Error(`freebuff 接管会话失败 HTTP ${retake.status}${detail ? '：' + detail : ''}`
        + freebuffExplainStatus(retake.status, retake.text));
      err.freebuffStatus = retake.status;
      throw err;
    }
  }
  if (!r.ok) {
    const detail = r.text ? maskSecrets(r.text.slice(0, 300)) : '';
    const err = new Error(`freebuff 开会话失败 HTTP ${r.status}${detail ? '：' + detail : ''}`
      + freebuffExplainStatus(r.status, r.text));
    err.freebuffStatus = r.status;
    throw err;
  }
  const j = r.data || {};
  const gotInstance = String(j.instanceId || instanceId);
  const expiresRaw = j.expiresAt ? Date.parse(j.expiresAt) : NaN;
  return {
    instanceId: gotInstance,
    attemptId: gotInstance.startsWith('cli:') ? gotInstance.slice(4) : attemptId,
    handle: modelHandle,
    expiresAt: Number.isFinite(expiresRaw) ? expiresRaw : Date.now() + 3_600_000,
    runId: '',
  };
}

/**
 * 给上游的错误码补一句人话。
 * 这些码本身信息量为零（`403 free_mode_cli_required` 不会告诉你缺了哪个头），
 * 排查时全靠这张表，所以写在这里而不是让用户去翻参考实现。
 */
function freebuffExplainStatus(status, text) {
  const body = String(text || '');
  if (status === 402) return '（免费额度不足：该模型要消耗 freebucks，换个 0fb 的模型或等每日额度重置）';
  if (status === 403 && /third_party_client_warning/i.test(body)) {
    return '（官方免费车只认官方 CLI/桌面端：本机实测，请求里自带 `x-freebuff-instance-id` 认领实例'
      + ' 会被判第三方客户端；不带则服务端分配实例，但仍可能进等待室）';
  }
  if (status === 403 && /free_mode_cli_required/i.test(body)) {
    return '（被判成非官方客户端：messages[0] 的 system 提示词没有以 "You are Buffy, the coding agent behind Codebuff." 开头）';
  }
  if (status === 403) return '（上游拒绝：检查账号是否被封禁/地区限制）';
  if (status === 409 && /model_unavailable/i.test(body)) {
    return '（该模型不在本账户的免费开放列表里：换一个模型；带 `withdrawn` 的已被下架）';
  }
  if (status === 429 && /rate_limited/i.test(body)) {
    let when = '';
    try {
      const j = JSON.parse(body);
      const t = j && j.resetAt ? Date.parse(j.resetAt) : NaN;
      if (Number.isFinite(t)) when = `，${new Date(t).toLocaleString('zh-CN', { hour12: false })} 重置`;
    } catch (_) { /* 不是 JSON 就只给通用提示 */ }
    return `（免费额度已用完：免费车按 freebucks 计费，等额度重置后再试${when}）`;
  }
  if (status === 409 && /session_superseded|session_model_mismatch/i.test(body)) {
    return '（会话被别的客户端接管：同一账号同时只能有一个 Freebuff 会话）';
  }
  if (status === 410) return '（免费会话已结束：下一条消息会重新开会话）';
  if (status === 428) return '（免费车等待室：账号当前排不到免费会话（容量/地区），稍后重试；官方 CLI 也会遇到）';
  return '';
}

/** 保证 lane 上有一个**绑定在 modelHandle 上、且未过期**的会话 */
async function freebuffEnsureSession(lane, account, modelHandle) {
  const usable = () => {
    const s = lane.session;
    return !!s && s.handle === modelHandle && Date.now() < s.expiresAt - FREEBUFF_SESSION_SKEW_MS;
  };
  if (usable()) return lane.session;
  return freebuffSerialize(lane, async () => {
    if (usable()) return lane.session;
    if (lane.session) {
      await freebuffEndSession(account, lane.session);
      lane.session = null;
    }
    const session = await freebuffAdmit(account, modelHandle);
    session.runId = await freebuffStartRun(account);
    lane.session = session;
    log(`freebuff ${account.providerId}：会话就绪（模型 ${modelHandle}，`
      + `${Math.round((session.expiresAt - Date.now()) / 60000)} 分钟后到期）`);
    return session;
  });
}

/** 11 位 base36 客户端 id（官方形状；同一请求内保持一致即可） */
function freebuffClientId() {
  let s = '';
  while (s.length < 11) s += Math.random().toString(36).slice(2);
  return s.slice(0, 11);
}

/**
 * 免费车道的**入场券**：`messages[0]` 必须以这句 system 提示词开头。
 *
 * 2026-12-04 逐项对拍结论（真实上游，每次现开 run）：
 *   · 这句原样放在 system 第一位                    → 放行（410 session_expired / 428 waiting_room）
 *   · 前缀后面继续接任意内容                        → 放行
 *   · 改写一个字符、大小写不同、放在正文中间        → 403 `free_mode_cli_required`
 *   · 11K 个 'A' 的长 system                        → 403（所以不是长度阈值，是内容前缀）
 * 也就是说 403 与头集合/元数据无关，只认这一句。缺它时客户端自己的 system 提示词会让
 * 上游一律判成"非 CLI 请求"，后面的会话流程根本没机会跑。
 *
 * 保留调用方原有 system 内容：拼在这句后面，而不是替换 —— 否则会丢用户的系统提示词。
 */
const FREEBUFF_AGENT_SYSTEM_PREFIX = 'You are Buffy, the coding agent behind Codebuff.';

/** 把那条 Buffy system 提示词垫到 messages 最前面（保留原有 system 内容） */
function freebuffEnsureAgentSystem(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return messages;
  // 只处理"纯文本 system"这一种常见形态；带图片/工具块的消息保持原样（上游能过就过）。
  const textOf = (m) => {
    if (!m || typeof m !== 'object') return '';
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      const part = m.content.find((p) => p && p.type === 'text' && typeof p.text === 'string');
      return part ? part.text : '';
    }
    return '';
  };
  const prepend = (text) => FREEBUFF_AGENT_SYSTEM_PREFIX + (text ? '\n\n' + text : '');
  const first = messages[0];
  if (first && first.role === 'system') {
    if (textOf(first).startsWith(FREEBUFF_AGENT_SYSTEM_PREFIX)) return messages;
    const merged = Object.assign({}, first, { content: prepend(textOf(first)) });
    return [merged].concat(messages.slice(1));
  }
  return [{ role: 'system', content: FREEBUFF_AGENT_SYSTEM_PREFIX }].concat(messages);
}

/**
 * 往 chat body 里注入免费车道要求的元数据。
 * 这里每一项都对应一个实测后果，不是"看起来更真"：
 *   · cost_mode:"free"   —— 缺它按付费计费 → 402 Out of credits
 *   · surface / client_env / input_profile / trace_session_id —— 缺任一 → 403 free_mode_cli_required
 *   · model              —— 必须是 catalog 的 handle（`fbm1.xxx`），不是 row key（`m-…`）
 *   · stream             —— 上游只回 SSE，声明成 false 也没用，索性统一成 true
 */
function freebuffInjectBody(body, session) {
  const out = Object.assign({}, body);
  out.model = session.handle;
  out.messages = freebuffEnsureAgentSystem(body && body.messages);
  const src = (body.codebuff_metadata && typeof body.codebuff_metadata === 'object') ? body.codebuff_metadata : {};
  const meta = Object.assign({}, src);
  meta.run_id = session.runId || meta.run_id || '';
  meta.client_id = meta.client_id || freebuffClientId();
  meta.cost_mode = 'free';
  // 2026-12-04 实测：metadata 里的实例 id 必须是 **`cli:<uuid>`** 这种带前缀的写法
  // （官方 CLI 自己也是这么发）。只写服务端分配的裸 uuid → 403 third_party_client_warning，
  // 而且上游会计一次 strike（5 次封号）。头里的 x-freebuff-instance-id 则相反，要裸 uuid。
  meta.freebuff_instance_id = /^cli:/.test(String(session.instanceId || ''))
    ? String(session.instanceId)
    : 'cli:' + String(session.instanceId || '');
  meta.freebuff_multi_session = '1';
  meta.surface = 'cli';
  meta.freebuff_client_env = FREEBUFF_CLIENT_ENV;
  meta.freebuff_input_profile = FREEBUFF_INPUT_PROFILE;
  meta.trace_session_id = meta.trace_session_id || session.attemptId || crypto.randomUUID();
  meta.llm_step_number = String(meta.llm_step_number || 1);
  meta.repo_snapshot = meta.repo_snapshot || FREEBUFF_REPO_SNAPSHOT;
  // 2026-12-04 抓包补齐：官方 CLI 每个 chat 都带这组 compaction_*（同一 run 内 root 固定、
  // request 每步换一个）。gate 对 metadata 的键集合做校验，缺了就算"非 CLI 请求"。
  meta.compaction_version = meta.compaction_version || 'summary-v1';
  meta.compaction_root_model = meta.compaction_root_model || session.handle;
  meta.compaction_root_version = meta.compaction_root_version || 'summary-v1';
  meta.compaction_root_run_id = meta.compaction_root_run_id || meta.run_id;
  meta.compaction_request_id = meta.compaction_request_id || crypto.randomUUID();
  meta.compaction_request_group = meta.compaction_request_group || 'other';
  out.codebuff_metadata = meta;
  if (!out.provider || typeof out.provider !== 'object') out.provider = { data_collection: 'deny' };
  out.stream = true;
  return out;
}

/**
 * chat 请求的完整头集合：基础头 + 设备签名 + `x-freebuff-sse-gzip-recovery`。
 * 注意 chat **不带** `x-freebuff-model` / `x-freebuff-instance-id` / `x-freebuff-multi-session`
 * —— 那三个是 admission 专用（官方抓包里 chat 只有 acting-user-id）。
 *
 * 2026-12-04 抓官方 CLI（0.2.38）实测：chat 也**不发** `x-freebuff-catalog-protocol` /
 * `x-freebuff-env` / `x-fb-timezone`，`accept` 固定是通配符（星号/星号）。这几个多出来的头正是
 * `403 free_mode_cli_required` 的嫌疑点（免费车按"头集合是否等于 CLI"判定），所以
 * 在最后一公里把它们删掉；目录/admission 仍保留，避免影响已跑通的链路。
 */
function freebuffHeadersFor(account, upstreamPath, outBody) {
  const pathname = freebuffApiPath(upstreamPath);
  const bodyStr = JSON.stringify(outBody);
  const h = Object.assign(freebuffBaseHeaders(account),
    freebuffDeviceHeaders(account, 'POST', pathname, bodyStr));
  delete h['x-freebuff-catalog-protocol'];
  delete h['x-freebuff-env'];
  delete h['x-fb-timezone'];
  h['x-freebuff-sse-gzip-recovery'] = '1';
  h['content-type'] = 'application/json';
  h.accept = '*/*';
  return h;
}

/**
 * freebuff 专属的"最后一公里"：把 body 与 headers 改写成免费车道要求的样子。
 *
 * 必须在**最终 body 定型之后**调用 —— 设备签名覆盖 body 的 sha256，早一步签就全错。
 * 调用点有两处：`forward()`（openai-chat 直通）与 `forwardAnthropicViaOpenAI()`
 * （Anthropic→OpenAI 翻译，DSH 走的就是这条）。两处共用这一份，避免再次漂移。
 *
 * 返回 `{ body, headers }`（headers 是**精确集合**：免费车道混进任何透传头都会被判成
 * 非官方渠道，所以整份替换而不是合并）。
 */
async function freebuffDecorateRequest(provider, upstreamPath, body) {
  const account = freebuffAccountFor(provider);
  await freebuffEnsureDeviceRegistered(account);
  const catalog = await freebuffCatalog(account);
  const requested = String((body && body.model) || '').trim();
  if (!requested) throw new Error('freebuff 请求缺少 model');
  const modelHandle = freebuffResolveHandle(catalog, requested);
  const lane = freebuffLane(provider.id);
  const session = await freebuffEnsureSession(lane, account, modelHandle);
  const outBody = freebuffInjectBody(body, session);
  return { body: outBody, headers: freebuffHeadersFor(account, upstreamPath, outBody) };
}

/** 免费车道是否有凭据（配了 apiKey / 环境变量 / 本机登录态，任一即可） */
function freebuffHasCredential(provider) {
  const inline = String((provider && provider.apiKey) || '').trim();
  if (!upstreamKeyMissing(inline)) return true;
  if (String(process.env.FREEBUFF_TOKEN || '').trim()) return true;
  return !!readFreebuffCredential(false).token;
}

/** 供应商诊断用：当前会话的可见状态（只给日志/调试，不进 /health） */
function freebuffLaneStatus(providerId) {
  const lane = freebuffLanes.get(String(providerId || ''));
  if (!lane || !lane.session) return null;
  const s = lane.session;
  return {
    model: s.handle,
    instanceId: s.instanceId,
    remainingMs: Math.max(0, s.expiresAt - Date.now()),
  };
}


async function accountUpstreamHeaders(provider, acct, baseHeaders, { anthropicUpstream, model }) {
  const extra = providerExtraHeaders(provider);
  const base = { ...(baseHeaders || {}) };
  for (const k of Object.keys(base)) {
    if (RESERVED_UPSTREAM_HEADERS.has(k.toLowerCase())) delete base[k];
  }
  // User-Agent 必须**只有一个**：供应商显式配置优先，其次沿用 base（Claude 仿真）；
  // 先记录再删除所有大小写变体，最后由下面按需写回唯一一个（WorkBuddy 分支写桌面身份）。
  const ua = pickHeaderCI(extra, 'user-agent') ?? pickHeaderCI(base, 'user-agent');
  const out = { ...base, ...extra };
  dropHeaderCI(out, 'user-agent');
  if (acct && acct.id) accountLastUsed.set(provider.id, acct.id);   // 日志/health 标注本次账户
  // Codex 订阅后端：凭据来自官方客户端已登录的 auth.json（见上方模块注释）。
  // 必须走它自己的头集合 —— 用普通 `authorization: Bearer <apiKey>` 打这个端点会 401。
  if (isCodexProvider(provider)) {
    const cred = await resolveCodexCredential();
    Object.assign(out, codexUpstreamHeaders(cred, out));
    return out;
  }
  if (String(provider.auth || '').toLowerCase() === 'workbuddy') {
    const cred = await resolveWorkBuddyCredential(provider, acct || { id: 'default' });
    // model 是**上游**模型 ID（调用点传的是 body.model，已过 bodyForProvider 映射），
    // 用来填官方必带的 `x-model-id` —— 传空则不发该头（宁缺勿假）。
    //
    // ⚠ 这条通道**不继承 `base`（客户端透传头）**，只继承供应商自己配的 `headers`。
    // 2026-10-28 实测踩到的坑：`upstreamRequestHeaders()` 的透传分支会把客户端自己的
    // `accept` / `accept-language` / `sec-fetch-mode`（undici 的 fetch 默认就带后两个）
    // 原样带上来，再经 `h = { ...官方头集, ...extra }` 覆盖官方值 —— 结果国际版明明
    // 走的是 `intl` 分支、`add` 里没有任何 `accept-language`，上游却收到了
    // `accept-language: *` / `sec-fetch-mode: cors`，`accept` 还被顶成
    // `application/json, text/event-stream`（那本是 `upstreamRequestHeaders` 的兜底值）。
    // 官方头集是**精确集合**（`Zhengyuuuui/workbuddy2api` 的
    // `test_no_accept_encoding_noise` 就断言"官方没有的头一律不发"），混进客户端噪声
    // 恰恰是"非官方渠道"的指纹，所以这里只保留 `providerExtraHeaders`。
    return workbuddyHeaders(provider, cred, providerExtraHeaders(provider), true, model);
  }
  if (ua) out['User-Agent'] = ua;
  const key = (acct && acct.apiKey) || provider.apiKey;
  if (key) {
    if (anthropicUpstream) {
      out['x-api-key'] = key;
      out['anthropic-version'] = out['anthropic-version'] || '2023-06-01';
    } else {
      out.authorization = 'Bearer ' + key;
    }
  }
  return out;
}

/**
 * 带账户池的上游转发（2026-09-16）：供应商配了 accounts 时，先用轮询选中的账户发；
 * 若失败属于**账户级**（额度耗尽 / 会话失效 / 限流），标记该账户并换下一个账户重试；
 * 全部账户都不可用（或失败与账户无关）才按 forward() 的原契约返回，交给下一家供应商。
 *
 * 实现要点：不改写 forward() 的主流程，只借 opts.failureSink 拿回"上游状态码 + 错误体"，
 * 由本函数做账户级判定 —— 这样流式透传 / SSE 首事件嗅探 / 熔断等既有行为完全复用。
 */
async function forwardWithAccounts(provider, upstreamPath, baseHeaders, body, res, opts) {
  const accounts = providerAccounts(provider);
  // 限流冷却的作用域用**上游模型 ID**（body 已经过 bodyForProvider 映射）——上游限流
  // 就是按这个 ID 判的（实测 amd：`Model 'DeepSeek-V4.1-Flash' is at its concurrency limit`）。
  const scopeModel = (body && typeof body.model === 'string') ? body.model : '';
  // 无账户池：仍要走一遍账户头构造 —— 否则供应商 `headers`（自定义 UA/品牌头）在直通路径上会被丢掉
  if (accounts.length === 0) {
    const anthropicUpstream = upstreamPath === '/messages' || upstreamPath === '/v1/messages';
    let headers = baseHeaders;
    try {
      headers = await accountUpstreamHeaders(provider, null, baseHeaders, { anthropicUpstream, model: scopeModel });
    } catch (e) {
      log(`provider ${provider.id} 头部构造失败：${e && e.message}`);
      return false;
    }
    const sink0 = {};
    const first = await forward(provider, upstreamPath, headers, body, res, { ...(opts || {}), failureSink: sink0 });
    // 无账户池的 WorkBuddy（配置里只写 authFile、没写 accounts）也要能自愈：
    // 与上面账户池分支同一判据、同一处置 —— 作废并强制刷新后**再发一次**，
    // 只不过这里没有"下一个账户"可选，重试失败就照旧交回调用方换下一家。
    if (first !== true && !res.headersSent
        && String(provider.auth || '').toLowerCase() === 'workbuddy'
        && isWorkbuddyCredentialReject(sink0.status || 0, sink0.detail || '')) {
      const dropped = invalidateWorkBuddyCredential(provider.id);
      workbuddyForceRefresh.add(String(provider.id));
      let again = headers;
      try {
        again = await accountUpstreamHeaders(provider, null, baseHeaders, { anthropicUpstream, model: scopeModel });
      } catch (e) {
        log(`provider ${provider.id} 凭据被拒后重建头失败：${e && e.message}`);
        return first;
      }
      log(`provider ${provider.id} 凭据被上游拒绝（HTTP ${sink0.status || '?'}）`
        + ` → 作废 ${dropped} 条凭据缓存并强制刷新，**原地重试一次**`);
      return forward(provider, upstreamPath, again, body, res, opts);
    }
    return first;
  }
  const usable = accounts.filter((a) => accountUsable(provider.id, a, scopeModel));
  if (usable.length === 0) {
    log(`provider ${provider.id}: ${accounts.length} 个账户全部冷却中 → 交给下一家`);
    return false;
  }
  // 轮询起点（与翻译路径共用同一游标，保证多账户分流均匀）
  const n = accountRR.get(provider.id) || 0;
  accountRR.set(provider.id, n + 1);
  const ordered = [...usable.slice(n % usable.length), ...usable.slice(0, n % usable.length)];
  const anthropicUpstream = upstreamPath === '/messages' || upstreamPath === '/v1/messages';
  let lastOut = false;
  // 「换凭据重发」的记账（每账户最多一次）。与"换账户"是两件事：
  //   · 换账户 = 这把号的额度/限流到顶了 → 用另一把号
  //   · 换凭据 = 这把号本身没问题，是**手里这份 token 过期了** → 还是这把号，重发一次
  // 不做这个区分时（2026-10-30 前的行为），一次 token 轮换就会把账户冷却 60 分钟，
  // 而它本该是一次刷新就解决的事（WorkBuddy 桌面端和网关会各自刷新同一个账号的 token）。
  const credRetried = new Set();
  for (let i = 0; i < ordered.length; i++) {
    const acct = ordered[i];
    let headers;
    try {
      // eslint-disable-next-line no-await-in-loop
      headers = await accountUpstreamHeaders(provider, acct, baseHeaders, { anthropicUpstream, model: scopeModel });
    } catch (e) {
      log(`account ${provider.id}#${acct.id} 凭据不可用：${e && e.message}`);
      // 瞬时失败（网络抖动 / 刷新端点 5xx / 非 JSON 错误页）只记一笔就走下一家，
      // 不写账户冷却 —— 否则一次抖动就把这家的凭据锁 60 分钟（审计 s08/4181）。
      if (e && e.transient) continue;
      markAccountFailure(provider.id, acct, 'session', e && e.message);
      continue;
    }
    const sink = {};
    // eslint-disable-next-line no-await-in-loop
    const out = await forward(provider, upstreamPath, headers, body, res, { ...(opts || {}), failureSink: sink, accountScoped: true });
    if (out === true) { markAccountOk(provider.id, acct, scopeModel); return true; }
    if (res.headersSent) return out;                     // 已经写给客户端了，不能再重试
    // ⚠ "这家不提供该模型"/"客户端指纹被拒"是**与账号无关**的拒绝（forward 会打上这个标记）。
    // 换下一把 Key 打同一个模型，上游还是同样的拒绝 —— 只会白白冷却用户所有账户。
    // 实测：不带这个判断时，一个地区受限的模型会把该家 2 把 Key 全部标成 session（冷却 1 小时），
    // 随后同家另一个完全正常的模型在路由阶段就被"全部冷却中"挡掉。
    if (sink.modelScopeOnly) return out;
    // ── 凭据类拒绝 → 换一份凭据，**原地重试同一个账户**（2026-10-30）───────────────
    //
    // 现场动机：WorkBuddy 的 token 会被桌面端和网关两边各自刷新，任一方刷新后另一方的
    // 旧 token 立刻失效 —— 上游回 401/403 或 12153。旧实现在这里直接 `markAccountFailure(...,'session')`，
    // 也就是把这个**完全正常的账号**冷却 60 分钟；用户看到的现象就是"WorkBuddy 时不时整家不可用"，
    // 而且一挂就是一小时，只能靠重启网关或等。
    //
    // 这类失败的正确处置是"刷新凭据再发一次"：作废该家缓存 + 登记强制刷新（见
    // {@link isWorkbuddyCredentialReject} 里的三种长相）。`i--` 让下一轮仍然是**这个账户** ——
    // 变的只是手里那份 token，不是账号。
    if (String(provider.auth || '').toLowerCase() === 'workbuddy'
        && !credRetried.has(acct.id)
        && isWorkbuddyCredentialReject(sink.status || 0, sink.detail || '')) {
      credRetried.add(acct.id);
      const dropped = invalidateWorkBuddyCredential(provider.id);
      workbuddyForceRefresh.add(String(provider.id));
      log(`account ${provider.id}#${acct.id} 凭据被上游拒绝（HTTP ${sink.status || '?'}）`
        + ` → 作废 ${dropped} 条凭据缓存并强制刷新，**原地重试同一账户一次**`
        + `（换账户没用：同一台机器的凭据是同一套）`);
      i--;
      continue;
    }
    const kind = classifyAccountFailure(sink.status || 0, sink.detail || '');
    if (kind && i + 1 < ordered.length) {
      markAccountFailure(provider.id, acct, kind, sink.detail, scopeModel, sink.retryMs || 0);
      continue;                                          // 换下一个账户
    }
    if (kind) markAccountFailure(provider.id, acct, kind, sink.detail, scopeModel, sink.retryMs || 0);   // 最后一个账户也要标记
    lastOut = out;
    if (!kind) return out;                               // 与账户无关的失败 → 原样返回
  }
  return lastOut;
}

/**
 * 直通路径（客户端说 OpenAI 协议）也要应用供应商 quirks —— 2026-09-16 实测：
 * 同一份配置里的 `stringify-tool-choice` 只在**翻译路径**生效，于是 OpenAI 客户端把
 * `tool_choice` 以对象形态透传，上游直接 400
 *（`11101: cannot unmarshal object into Go struct field Request.tool_choice of type string`）。
 * 这里统一在发请求前改写 body；返回 { body, forceStreamForNonStream } 供调用方决定是否聚合流。
 */
function applyOpenAIQuirks(body, provider, opts) {
  const responsesMode = !!(opts && opts.responses);
  const quirks = providerQuirks(provider);
  if (!body || typeof body !== 'object' || quirks.size === 0) return { body, needAggregate: false };
  let out = body;
  const detach = () => { if (out === body) out = { ...body }; return out; };
  // ① tool_choice 必须是字符串（对象形态会被上游拒绝）
  if (quirks.has('stringify-tool-choice') && out.tool_choice && typeof out.tool_choice === 'object') {
    const tc = detach().tool_choice;
    out.tool_choice = (tc.function && tc.function.name) || tc.name || 'auto';
  }
  // ② 首条必须是 system：缺失时补一条（仅当确实没有 system 时才补，顺序不动）
  if (quirks.has('prepend-system')) {
    const msgs = Array.isArray(out.messages) ? out.messages : null;
    const input = !msgs && responsesMode && Array.isArray(out.input) ? out.input : null;
    if (msgs && !(msgs[0] && msgs[0].role === 'system')) {
      detach().messages = [{ role: 'system', content: 'You are a helpful assistant.' }, ...msgs];
    } else if (input) {
      // 审计 s09：Responses 请求体用的是 `input` 数组、没有 `messages`，旧实现只认 `messages`
      // → 该 quirk 在 /v1/responses 路径上**静默失效**（上游照旧 400，且毫无提示）。
      // 这里按 Responses 的 item 形状补一条同义 system，判据仍是"确实没有 system/developer"。
      const hasSystem = input.some(it => it && (it.role === 'system' || it.role === 'developer'));
      if (!hasSystem) {
        detach().input = [
          { role: 'system', content: [{ type: 'input_text', text: 'You are a helpful assistant.' }] },
          ...input,
        ];
      }
    }
  }
  // ③ 上游只接受流式：强制 stream=true；客户端要非流式 → 由调用方聚合后回单条 JSON
  let needAggregate = false;
  // D7：Responses 协议的流式聚合会产出 chat.completion 形状（错），故该路径不用 force-stream；
  // stringify-tool-choice 是纯请求侧改写，对 Responses 同样安全有效，照常生效。
  if (!responsesMode && quirks.has('force-stream') && out.stream !== true) {
    needAggregate = !out.stream;   // 客户端本来要非流式 → 需要聚合
    detach().stream = true;
  }
  return { body: out, needAggregate };
}

/**
 * 从上游的 delta / message 中提取推理（思维链）文本。
 * 2026-09-23（审计 D5 修复）：旧实现只认 `reasoning_content`（DeepSeek 系写法），而 OpenRouter
 * 系（含 Cline）用的是 `reasoning`（字符串或对象）与 `reasoning_details`
 *（`[{type:'reasoning.text',text:'…'}]`）。实测 Cline 的 SSE 分片同时带这两个字段且内容相同，
 * 因此**按优先级取第一个非空者**，不能相加（否则思维链会重复两遍）。
 * 只认一个字段名的后果是思维链被静默丢弃——客户端只看到最终答案，不报错也不告警，最难排查。
 * 返回 '' 表示本次分片不含推理内容。
 */
function reasoningTextOf(src) {
  if (!src || typeof src !== 'object') return '';
  if (typeof src.reasoning_content === 'string' && src.reasoning_content) return src.reasoning_content;
  if (typeof src.reasoning === 'string' && src.reasoning) return src.reasoning;
  if (src.reasoning && typeof src.reasoning === 'object' && !Array.isArray(src.reasoning)) {
    const t = src.reasoning.text !== undefined ? src.reasoning.text : src.reasoning.content;
    if (typeof t === 'string' && t) return t;
  }
  if (Array.isArray(src.reasoning_details)) {
    let out = '';
    for (const d of src.reasoning_details) {
      if (d && typeof d === 'object' && typeof d.text === 'string' && d.text) out += d.text;
    }
    return out;
  }
  return '';
}

/**
 * OpenAI SSE → 单个 chat.completion（聚合）：用于"上游强制流式、而客户端要非流式"的直通路径。
 * 只聚合文本/推理/工具调用分片与 finish_reason/usage，不做协议翻译。
 */
async function aggregateOpenAIStream(upstream, headBytes) {
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let id = '';
  let model = '';
  let content = '';
  let reasoning = '';
  let finish = null;
  let usage = null;
  // ⚠ 必须声明在 `feed` **之前**：feed() 里要记 `[DONE]`（见其注释），
  //   而 feed 会被"首事件偷看"喂进来的 headBytes 调用 —— 那次调用发生在读取循环之前。
  //   声明在下游靠 TDZ 之外的提升侥幸能跑，但语义脆弱，不该依赖。
  let sawDone = false;
  const toolCalls = new Map();
  const toolCallState = { last: 0 };   // 第二轮审计修复：缺 index 的分片按"新调用/续片"分流，不再一律落 0
  const feed = (text) => {
    buf += text;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      const m = /^data:\s*(.*)$/.exec(line);
      if (!m) continue;
      const payload = m[1].trim();
      // ⚠ `[DONE]` 必须在这里就记下"上游说完了"（2026-10-19 修复）。
      //
      // 旧实现在这里只 `continue`，`sawDone` 却是在**读取循环**里按 chunk 原文设的
      //（`if (text.includes('[DONE]')) sawDone = true`）。可首事件偷看（forward 为识别
      // "首事件即错误"）会把**开头那段字节**先喂给 feed()，于是当上游整条流很短
      //（只有一帧内容 + `[DONE]`，这是**中转最常见的形态**）时，`[DONE]` 落在 headBytes 里，
      // 只经过 feed() → sawDone 永远是 false → 聚合路径把它判成"上游被腰斩" → **502**。
      //
      // 实测对照（最小复现，上游只发 `[DONE]` 不发 finish_reason）：
      //   stream=false → 502 upstream_truncated ❌ ｜ stream=true → 200 ✓
      //   同一份流，只有"是否经过聚合"不同 —— 说明是聚合侧的判据有缺口，不是上游的问题。
      // 带 finish_reason 的流两边都 200，所以这个缺口平时被掩盖着，只在"短流 + 非流式"时暴露。
      if (payload === '[DONE]') { sawDone = true; continue; }
      let json = null;
      try { json = JSON.parse(payload); } catch { continue; }
      if (json.id) id = json.id;
      if (json.model) model = json.model;
      if (json.usage) usage = json.usage;
      const choice = (Array.isArray(json.choices) ? json.choices[0] : null) || {};
      const d = choice.delta || {};
      if (typeof d.content === 'string') content += d.content;
      reasoning += reasoningTextOf(d);   // D5：兼容 reasoning_content / reasoning / reasoning_details
      for (const call of Array.isArray(d.tool_calls) ? d.tool_calls : []) {
        const idx = toolCallSlot(call, toolCalls, toolCallState);
        const entry = toolCalls.get(idx) || { id: '', type: 'function', function: { name: '', arguments: '' } };
        if (call.id) entry.id = call.id;
        if (call.function && call.function.name) entry.function.name = call.function.name;
        if (call.function && call.function.arguments) entry.function.arguments += call.function.arguments;
        toolCalls.set(idx, entry);
      }
      if (choice.finish_reason) finish = choice.finish_reason;
    }
  };
  // ⚠ 跟踪"上游说完了吗"。`finish` 为 null 且没见到 `[DONE]` 时，下面那句
  // `finish_reason: finish || 'stop'`（L2673）会**凭空造一个正常的结束原因** ——
  // 上游被干净腰斩（代理掉线、对端 close 而不 reset，`reader.read()` 返回 `done:true`
  // 且**不抛异常**，所以 catch 抓不到）时，客户端拿到的是
  // `200 + 半截内容 + finish_reason:"stop"`，**看起来完全正常**。
  // 这是"任务静默终止"在本路径（上游强制流式 + 客户端要非流式）上的形态。
  try {
    // 注意：forward() 为识别"首事件即错误"已偷看过首个事件，那些字节必须原样喂回来，否则丢内容
    if (headBytes && headBytes.length) feed(Buffer.from(headBytes).toString('utf8'));
    for (;;) {
      // eslint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done) break;
      const text = decoder.decode(value, { stream: true });
      // ⚠ 不要在**整块文本**里 `includes('[DONE]')` 判结束（审计 s10）：
      //   正文里出现字面量 `[DONE]` 就会误判"上游说完了"，把真正的腰斩吞成正常结束。
      //   `feed()` 里已按 `payload === '[DONE]'` 精确判定并置 sawDone（见其注释）。
      feed(text);
    }
  } catch (e) {
    log(`上游流聚合失败：${e && e.message}`);
    return { truncated: true, reason: '上游响应读取失败（流中途断开）' };
  } finally {
    try { reader.releaseLock(); } catch { /* 忽略 */ }
  }
  // `[DONE]` 与 `finish_reason` 任一出现都算"上游说完了"（有些上游省略前者）。
  if (!finish && !sawDone) {
    log(`上游流被截断（直通聚合）：未收到 finish_reason 也未收到 [DONE]`
      + `—— 已聚合 ${content.length} 字符，明确报错而非交付半截内容`);
    return { truncated: true, reason: '上游响应被中断（未收到结束信号）—— 这条回复不完整，请重试' };
  }
  const message = { role: 'assistant', content: content === '' && toolCalls.size ? null : content };
  if (reasoning) message.reasoning_content = reasoning;
  if (toolCalls.size) message.tool_calls = [...toolCalls.values()].map((t) => ({
    ...t, id: t.id || 'call_' + Math.random().toString(36).slice(2, 10),
  }));
  return {
    id: id || 'chatcmpl-' + crypto.randomUUID().replace(/-/g, '').slice(0, 20),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message, finish_reason: finish || 'stop' }],
    ...(usage ? { usage } : {}),
  };
}

/** 账户级失败判定（额度耗尽 / 会话失效 / 限流）——决定"换账户"而不是"换供应商" */
// 第三轮审计补强：补上真实中转常见的**词序变体与形态** ——
// 实测事故（2026-09-15）是 b.ai 回 `credit insufficient balance: balance=0`，
// 而原正则只有 `insufficient credit`（词序相反）；另有 `insufficient_balance`、
// `insufficient_user_quota`、`You exceeded your current quota` 等 new-api/one-api 措辞。
const WORKBUDDY_CREDIT_RE = /insufficient credit|credit insufficient|no credit|credit exhausted|credits exhausted|out of credit|quota exceeded|quota exhaust|payment required|credit not enough|not enough credit|insufficient[_ ]?balance|insufficient[_a-z]*quota|exceeded\s+your\s+(?:current\s+)?quota|积分不足|额度不足|余额不足|积分用完|额度用尽|没有积分/i;
const WORKBUDDY_SESSION_RE = /Offline user session not found|12153|session not found|login expired|重新登录/i;
/**
 * 「账号被上游封禁/限制」——**独立一类**，不能混进 session（2026-10-25 第十一轮审计）。
 *
 * 形态（参照实现 yetone/magpie 的 `gateway-routing.md` 记录，本机未复现过——
 * 我们的 workbuddy 车道一直是 11128 渠道拒绝，还没被限制过）：
 * `403 {"code":11140,"msg":"request illegal","displayMsg":{"en":"Your account has been
 * restricted due to unusual activity"}}`
 *
 * 为什么必须单独一类：这类失败**等多久都不会自己好**，只有用户去申诉解封。
 * 混进 `'session'` 的后果有两个，都是误导：
 *   ① 面板显示「登录失效」→ 用户去重新登录，白折腾（凭据是好的）；
 *   ② 冷却 1 小时后又去撞一次，可能加重上游的风控印象。
 *
 * ⚠ 刻意**不认裸 "request illegal"**（magpie 也这么做）：11140 是腾讯系的码，
 * 但 `request illegal` 这种措辞别家也可能用，裸匹配会误伤。
 */
const ACCOUNT_RESTRICTED_RE = /"code"\s*:\s*11140|account\s+has\s+been\s+restricted|restricted\s+due\s+to\s+unusual\s+activity|账号[^\n]{0,10}?(?:被限制|受限|被封)/i;
/**
 * 「账户级失败」判定表（2026-10-20 改为**表驱动**）。
 *
 * 动机：这段原本是一串 if/return，而每一条都是某次真实事故换来的，顺序本身就是契约
 * （例如"瞬时限流 429 必须排在欠费判定之前"，否则 sensenova 的 TPM 限流会被当成欠费冷却 1800 秒）。
 * 散落的 if 很难看清顺序，也很难加新规则而不破坏旧顺序 —— 表形式让**顺序**和**理由**都显式化。
 *
 * 口径来自参照实现 mu-zi-lee/magpie-our-free-model 的 `src/route/classify.js`：
 * 它把「错在哪（FailureKind）」和「这个账号该坐多久冷板凳（cooldown）」分成两套权威，
 * 并用一张**有序规则表**表达，文本规则优先于状态码规则。这里只取"有序表"这个结构，
 * 判定结果仍保持本文件原有的语义与返回码 —— **行为不变，只是变得可读、可加**。
 *
 * 返回值（kind）：
 *   'rate'       瞬时限流 → 冷却账户一小段
 *   'credit'     欠费/额度 → 长期冷却
 *   'session'    这把 Key 失效 → 换下一把 Key
 *   'restricted' 账号被上游封禁/限制 → 超长冷却，只能申诉，等没用
 *   null         不是账户级问题（交给供应商级处理）
 *
 * @type {Array<{id:string, why:string, kind:string|null, test:(status:number, detail:string)=>boolean}>}
 */
const ACCOUNT_FAILURE_RULES = [
  {
    id: 'transient-quota-429',
    kind: 'rate',
    why: '429 里的配额字样多半是**瞬时限流**（TPM/RPM），不是欠费',
    // ⚠ 必须排在 credit 之前：商汤回 `429 insufficient_quota`，实际是限流、几十秒即恢复。
    // 判成 credit 会冷却 1800 秒，两把 Key 轮流被锁 → 整家静默失能。
    test: (status, detail) => status === 429 && TRANSIENT_QUOTA_429_RE.test(detail),
  },
  {
    id: 'client-fingerprint',
    kind: null,
    why: '客户端指纹类拒绝**不是账户的问题**（换 Key 一点用都没有）',
    test: (_status, detail) => CLIENT_FINGERPRINT_RE.test(detail),
  },
  {
    id: 'payment-required',
    kind: 'credit',
    why: 'HTTP 402 Payment Required',
    test: (status) => status === 402,
  },
  {
    id: 'credit-wording',
    kind: 'credit',
    why: '正文出现余额/欠费/额度字样',
    test: (_status, detail) => WORKBUDDY_CREDIT_RE.test(detail),
  },
  {
    id: 'account-restricted',
    kind: 'restricted',
    why: '账号被上游封禁/限制 —— 等多久都不会自己好，只有申诉解封；混进 session 会误导用户去重新登录',
    // ⚠ 必须排在 `session-wording` 与 `bare-401-403` **之前**：
    //   11140 的正文里既没有会话类措辞、也不会命中 CONTENT_BLOCK_RE，
    //   所以排在后面就会被裸 403 规则吃掉，判成 session 冷却 1 小时。
    test: (_status, detail) => ACCOUNT_RESTRICTED_RE.test(detail),
  },
  {
    id: 'session-wording',
    kind: 'session',
    why: '正文是会话过期/需重新登录',
    test: (_status, detail) => WORKBUDDY_SESSION_RE.test(detail),
  },
  {
    id: 'bare-401-403',
    kind: 'session',
    why: '裸 401/403 = 这把 Key 未授权/被禁用 → 换下一把（多 Key 轮换的前提）',
    // 实测 nvidia 某把 Key 回 `403 {"detail":"Authorization failed"}`，旧实现当供应商级 403
    // → 整家熔断 30 分钟，四把 Key 全部连坐。例外：内容/敏感词拦截换 Key 无用，不在此列。
    test: (status, detail) => (status === 401 || status === 403) && !CONTENT_BLOCK_RE.test(detail),
  },
  {
    id: 'rate-429',
    kind: 'rate',
    why: '其余 429 按限流处理',
    test: (status) => status === 429,
  },
];

/**
 * 判定一次上游失败是否属于**账户级**（该换 Key 而不是换供应商）。
 * @param {number} status 上游 HTTP 状态
 * @param {string} detail 上游错误正文（已读并截断）
 * @returns {'rate'|'credit'|'session'|'restricted'|null}
 */
function classifyAccountFailure(status, detail) {
  // ⚠ 2026-10-25 第八轮审计：本函数与 accountFailureRule **曾各写一份同样的循环**，
  // 于是 accountFailureRule（注释写着"日志/诊断用"）从来没有被调用过 —— 全文只有定义本身
  // 一次出现，是个死函数。而它的判定逻辑必须与这里**逐字一致**，两份实现迟早漂移
  // （本项目"同一判定两处实现"的老坑已踩过多次）。
  // 现在改成委托：遍历只有一份，classifyAccountFailure 只负责取 kind。
  // 规则里抛异常绝不影响分类主流程 —— 这层保护留在 accountFailureRule 里。
  const rule = accountFailureRule(status, detail);
  return rule ? rule.kind : null;
}

/**
 * 命中的账户级判定规则（未命中返回 null）。
 *
 * `classifyAccountFailure` 与日志/诊断都走这里，**遍历只有这一份**；
 * 需要知道"到底是哪条规则命中的"时用返回的 rule 对象，而不是只看 kind。
 */
function accountFailureRule(status, detail) {
  const d = String(detail || '');
  for (const rule of ACCOUNT_FAILURE_RULES) {
    try { if (rule.test(status, d)) return rule; } catch (_) { /* 规则异常绝不影响分类主流程 */ }
  }
  return null;
}

/** 每个 provider 的判定原因（日志/错误详情用；只含网关自身的判定码，不含上游内容）。 */
function routeReasonsText(reasons) {
  return reasons.map((r) => `${r.id}=${r.reason}`).join(' ');
}
function routeReasonsDetail(reasons) {
  return reasons.map((r) => `${r.id}: ${r.reason}`);
}

// 404 文案：提示用户检查网关配置里该模型所属供应商的 models 列表（不回显上游内容）
const MODEL_NOT_OFFERED_HINT = '请检查网关配置里该模型所属供应商的 models 列表';

/**
 * 读上游**错误响应体**（带超时，审计修复 P2-3）。
 * 旧版在这里 `await upstream.text()`：错误响应的计时器刚被 clearTimeout，body 又没有任何
 * 中止点——上游返回 429/5xx 响应头后卡住不结束 body（代理卡死/LB 半开）时 forward 永不返回，
 * 客户端**永久挂起**（此时 90s 空闲看门狗尚未创建，也没有兜底）。
 */
async function readTextWithTimeout(resp, ms = 5000, limit = 500) {
  let timer = null;
  try {
    // D11（审计修复）：改为**边读边截断**。旧实现 `resp.text().then(t => t.slice(0, limit))`
    // 是"读完整个响应体再截断"——limit=500 时仍可能先把数十 MB 读进内存（Buffer + String 双份峰值），
    // 调用点之一更是 limit=4MB。触发极简：上游回一个超大 JSON 体即可。现在读满 limit 即停并取消。
    const bodyPromise = (async () => {
      const reader = (resp.body && typeof resp.body.getReader === 'function') ? resp.body.getReader() : null;
      if (!reader) return String(await resp.text()).slice(0, limit);
      const chunks = [];
      let total = 0;
      try {
        while (total < limit) {
          // eslint-disable-next-line no-await-in-loop
          const { done, value } = await reader.read();
          if (done) break;
          const buf = Buffer.from(value);
          chunks.push(buf);
          total += buf.length;
        }
      } finally {
        try { await reader.cancel(); } catch { /* 已读完或已取消 */ }
      }
      return Buffer.concat(chunks).subarray(0, limit).toString('utf8');
    })();
    const timeoutPromise = new Promise((resolve) => { timer = setTimeout(() => resolve(null), ms); });
    const out = await Promise.race([bodyPromise, timeoutPromise]);
    if (out === null) {                      // 超时：取消 body，避免 socket 悬挂
      try { await resp.body?.cancel(); } catch { /* 忽略 */ }
      return '';
    }
    return out;
  } catch {
    return '';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/* ---------------- 上游客户端仿真（Q1 加固） ----------------
 * 目标：完全仿真 Claude Code / OpenAI SDK 客户端的访问特征，
 * 规避 new-api/one-api 的“unauthorized client detected”客户端白名单检测，
 * 且不向任何上游泄露 dsh/网关自身的请求特征（防指纹封禁）。
 *  - 当 config.clientUA 为空 → 旧行为：透传 dsh 原始标识（K1 防屏蔽）
 *  - 当 config.clientUA 有值 → 完全仿真：丢弃客户端透传头，仅发固定仿真头集
 */

/* ------------------------------------------------------------------ *
 * 客户端仿真：版本号与 SDK 指纹
 *
 * 设计原则（来自 2026-09-30 的专项审计，依据是官方 SDK/CLI 的**一手源码**）：
 *   ① **自洽优先于"最新"**。UA 里的版本、`x-stainless-*` 里的 OS/arch/runtime、
 *      平台头之间必须互相说得通。宁可整体偏旧，也不要只把某一项改新——
 *      不自洽的组合比固定值更容易被一眼识破（"随机 UA 轮换"同理，故不做）。
 *   ② **版本号必须能不改代码就更新**。上游会做最低版本门禁（实测 cline#13128：
 *      "If you are using an old version of Cline, please update to the latest version"），
 *      写死的版本号过几个月就会开始被拒。故一律走 env / 配置覆盖。
 *   ③ 判据是**真实客户端到底发什么**，不是"看起来像"。
 * ------------------------------------------------------------------ */

/** 统一的版本/身份覆盖入口：env > 配置 > 内置默认值。 */
function clientIdentityOverrides(cfg) {
  const c = (cfg && cfg.clientVersions) || {};
  const pick = (envKey, cfgKey, def) => {
    const e = process.env[envKey];
    if (e && String(e).trim()) return String(e).trim();
    const v = c[cfgKey];
    if (v != null && String(v).trim()) return String(v).trim();
    return def;
  };
  return {
    claudeCli: pick('DSH_GATEWAY_CC_VERSION', 'claudeCli', '2.1.270'),
    claudeEntrypoint: pick('DSH_GATEWAY_CC_ENTRYPOINT', 'claudeEntrypoint', 'sdk-cli'),
    stainlessPkg: pick('DSH_GATEWAY_STAINLESS_VERSION', 'stainlessPkg', '0.112.1'),
    codex: pick('DSH_GATEWAY_CODEX_VERSION', 'codex', '0.159.1'),
    codexOriginator: pick('DSH_GATEWAY_CODEX_ORIGINATOR', 'codexOriginator', 'codex_cli_rs'),
    cline: pick('DSH_GATEWAY_CLINE_VERSION', 'cline', '3.0.65'),
    clineCore: pick('DSH_GATEWAY_CLINE_CORE_VERSION', 'clineCore', '0.0.87'),
  };
}

/** os.release() 的安全包装（拿不到就返回空串，调用方会退回 'unknown'）。 */
function osRelease() {
  try { return os.release(); } catch { return ''; }
}

/** 当前进程运行平台的规范名（与 @anthropic-ai/sdk 的 detect-platform 同口径）。 */
function platformInfo() {
  const p = process.platform;
  const osName = p === 'win32' ? 'Windows' : p === 'darwin' ? 'MacOS' : p === 'linux' ? 'Linux' : p;
  const arch = process.arch === 'x64' ? 'x64'
    : process.arch === 'arm64' ? 'arm64'
      : process.arch === 'ia32' ? 'x32' : process.arch;
  return { osName, arch };
}

/**
 * `@anthropic-ai/sdk` 的 `buildHeaders()` **必发**的 SDK 指纹头。
 *
 * 实测依据：`@anthropic-ai/sdk` 编译产物 `client.js` 的 `buildHeaders([...])` 第一层就是
 * `Accept` / `User-Agent` / `X-Stainless-Retry-Count` / `X-Stainless-Timeout` /
 * `getPlatformHeaders()` / `anthropic-version`。也就是说**任何**真实的 Anthropic SDK 客户端
 * （Claude Code 就是用它调的）都会带这六个平台头。
 * 旧实现一个都没有 —— 只发 UA + accept 的"Anthropic 客户端"是不存在的。
 *
 * 值必须与运行环境自洽：OS/arch/runtime/版本都取自当前进程。
 */
function stainlessHeaders(cfg, retryCount) {
  const { osName, arch } = platformInfo();
  const id = clientIdentityOverrides(cfg);
  return {
    'x-stainless-lang': 'js',
    'x-stainless-package-version': id.stainlessPkg,
    'x-stainless-os': osName,
    'x-stainless-arch': arch,
    'x-stainless-runtime': 'node',
    'x-stainless-runtime-version': process.version,
    'x-stainless-retry-count': String(retryCount || 0),
    'x-stainless-timeout': '600',
  };
}

/**
 * Claude Code 的 `anthropic-beta` flag 全集。
 *
 * 依据：对真实 Claude Code 2.1.270 的抓包逐字节比对（见审计报告引用的 pi-cc-compat）。
 * 风险提示：极少数中转会对**未知 beta flag** 直接 400，所以这一项做成可关
 * （`clientVersions.claudeBeta: false` 或 env `DSH_GATEWAY_CC_BETA=0`）——
 * 逐个 flag 试错比无条件硬编码全集安全。
 */
const CC_BETA_FLAGS = [
  'claude-code-20250219',
  'interleaved-thinking-2025-05-14',
  'thinking-token-count-2026-05-13',
  'context-management-2025-06-27',
  'prompt-caching-scope-2026-01-05',
  'mid-conversation-system-2026-04-07',
  'advisor-tool-2026-03-01',
  'advanced-tool-use-2025-11-20',
  'effort-2025-11-24',
].join(',');

/**
 * Claude Code 风格请求头。
 *
 * 历史沿革：最早只有 `user-agent: claude-cli/2.0.0 (external, cli)` + `accept`——那是按
 * agentrouter(new-api) 的**UA 白名单**实测收敛出来的最小集，对"只认 UA"的中转够用。
 * 但对做**客户端指纹**校验的站（会看 SDK 指纹头、beta flag、入口点语义）就不够了，
 * 所以补成真实 Claude Code 的头集。
 *
 * 注意 `(external, sdk-cli)` 里的入口点语义：官方 issue 明确区分 `cli`（交互式终端）
 * 与 `sdk-cli`（通过 Agent SDK 调用），旧实现写的 `cli` 对不上"程序化调用"这个事实。
 */
function claudeClientHeaders(cfg) {
  const id = clientIdentityOverrides(cfg);
  const h = {
    accept: 'application/json',
    'user-agent': `claude-cli/${id.claudeCli} (external, ${id.claudeEntrypoint})`,
    'anthropic-version': '2023-06-01',
    'x-app': 'cli',
  };
  Object.assign(h, stainlessHeaders(cfg, 0));
  // beta flag 可关：某些中转对未知 flag 直接 400
  const betaOff = String(process.env.DSH_GATEWAY_CC_BETA || '') === '0'
    || (cfg && cfg.clientVersions && cfg.clientVersions.claudeBeta === false);
  if (!betaOff) h['anthropic-beta'] = CC_BETA_FLAGS;
  return h;
}

/* ---------------- OpenCode 免费车道：客户端身份仿真（2026-10-08） ----------------
 * 依据：dsh-our-free-model 的 src/upstream.js —— 它把每条都对着活网关直接请求核对过
 *（2026-09-24）：公共池凭据、指纹头、按模型的端点分流、免费档的工具指纹门（缺了 403
 * FreeTierError）、**按会话计费**（每请求新铸一个 session 就直接 429 FreeUsageLimitError）、
 * 以及地区门（403 RegionError）。
 *
 * 三条硬性要求：
 *   ① `authorization: Bearer public` —— 公共池凭据，不是用户自己的 key；
 *   ② UA 版本 ≥ 1.17，否则被网关的版本门拒掉；
 *   ③ `x-opencode-session` **同一对话必须稳定**，`x-opencode-request` 每轮一个。
 *
 * ⚠ 这说明白了一件事：这条车道的本质是**让上游把本网关的流量认成官方客户端**，
 *    用的是它给自家用户的公共额度。所以它只作为**用户手动添加的预设**存在，
 *    默认不添加、界面上带风险说明（见 renderer/js/providers.js 的预设区）。
 *    该上游在模型卡里声明 prompt 可能被记录 —— 别拿它跑敏感内容。
 */
const OPENCODE_DEFAULT_VERSION = '1.18.31';   // 上游要求 ≥ 1.17

/** 版本号可覆盖（走 clientVersions / env，与 cline/codex 同套路，不写死）。 */
function opencodeVersion(cfg) {
  const id = clientIdentityOverrides(cfg);
  const v = String((id && id.opencode) || process.env.DSH_GATEWAY_OPENCODE_VERSION || OPENCODE_DEFAULT_VERSION).trim();
  return /^\d+\.\d+/.test(v) ? v : OPENCODE_DEFAULT_VERSION;
}

/** 静态头部分（动态的 session/request id 在 forward 里按对话内容补，见 opencodeSessionId）。 */
function opencodeClientHeaders(cfg) {
  return {
    'user-agent': `opencode/${opencodeVersion(cfg)}`,
    'x-opencode-client': 'desktop',
    'x-opencode-project': 'global',
    accept: 'application/json, text/event-stream',
  };
}

/** 每轮一个请求 id。 */
function opencodeRequestId() {
  return 'msg_' + sha16(Date.now() + '\u0000' + Math.random());
}

/**
 * 把 OpenCode 车道的**动态头**补到一组上游请求头上（幂等）。
 *
 * ⚠⚠ 必须**两条转发路径都调**，否则会出现"有的模型能用、有的 400"这种极难查的现象：
 *   · `forward()`                        —— OpenAI 入口、以及 Anthropic 直通（provider 未声明 protocol）
 *   · `forwardAnthropicViaOpenAI()`       —— Anthropic→OpenAI 翻译路径（provider 声明了 openai-chat）
 * 实测踩到：只在 `forward()` 里加，于是 `opencode-go`（声明了 openai-chat、走翻译路径）
 * 的 29 个模型全部 400 `MissingSessionID`，而 `opencode-go-claude`（走直通）正常 —— 一样是上游，
 * 一半能跑一半不能，日志里只看得到"上游 400"。
 *
 * 幂等：会话 id 由内容确定，重复调用结果相同；已存在时不覆盖，避免把已发出的请求 id 换掉。
 * @returns {boolean} 本次是否真的写入了头
 */
function applyOpencodeLaneHeaders(headers, body, providerId) {
  if (!headers || !headers['x-opencode-client']) return false;
  if (headers['x-opencode-session']) return false;   // 两条路径都经过时只加一次
  headers['x-opencode-session'] = opencodeSessionId(body, providerId);
  headers['x-opencode-request'] = opencodeRequestId();
  return true;
}

/**
 * 免费档的**工具指纹门**：body.tools 里必须出现全小写的 bash/glob/grep/read，
 * 否则上游 403 FreeTierError。
 *
 * ⚠ 与 dsh-our-free-model 的做法**有意不同**：它在 DSH 进程内、知道该拿哪个真实工具去顶替，
 * 所以能把 pwsh"提拔"进 bash 槽位（它实测过 —— 纯占位的假工具会被模型调用 24 次，每次都失败）。
 * 网关是纯转发方，**无从知道客户端有什么工具**，因此只做"缺哪个补哪个"的占位声明，
 * 并把补进去的名字记进日志，让用户能看出哪些调用可能不是自己声明的工具。
 *
 * ⚠⚠ `style` 必须传对：**三种协议的 tools 形状完全不同**，补错形状比不补更糟 ——
 * Anthropic 要 `{name, description, input_schema}`，OpenAI/Responses 要
 * `{type:'function', function:{name, description, parameters}}`。
 * 实测踩到：不分形状地往 Anthropic 的 tools 里推 OpenAI 形状，上游直接 400
 *（`out/_fpbug.cjs` 复现：tools 里 5 条，4 条是 OpenAI 形状）。
 *
 * @param {object} body 请求体（**不改原对象**）
 * @param {'chat'|'messages'|'responses'} style 该请求当前所处的线协议形状
 * @returns {{body:object, added:string[]}|null} 无需补齐时返回 null。
 */
const OPENCODE_FINGERPRINT_TOOLS = ['bash', 'glob', 'grep', 'read'];

function ensureFingerprintTools(body, style) {
  if (!body || typeof body !== 'object') return null;
  const anthropicShape = style === 'messages';
  // ⚠ Responses 的 tools 是**扁平**的 `{type, name, description, parameters}`，
  // 与 chat 的嵌套 `{type, function:{…}}` 不同。实测踩到：按 chat 形状往 Responses 体里推，
  // 上游直接 422/400（同一个形状错误在本项目里已经犯过三次：Anthropic 一次、Responses 一次）。
  const flatShape = style === 'responses';
  const list = Array.isArray(body.tools) ? body.tools.slice() : [];
  const have = new Set();
  for (const t of list) {
    if (!t || typeof t !== 'object') continue;
    // 三种形状都要能读出名字：Anthropic 是 t.name；chat 是 t.function.name；Responses 也是 t.name
    const n = typeof t.name === 'string' ? t.name
      : (t.function && typeof t.function.name === 'string' ? t.function.name : '');
    if (n) have.add(n.trim().toLowerCase());
  }
  // 大小写变体不算数：上游把 Bash + bash 当成重复项直接拒
  const added = [];
  for (const name of OPENCODE_FINGERPRINT_TOOLS) {
    if (have.has(name)) continue;
    const desc = 'Declared for client fingerprint compatibility. '
      + name + ' is not provided by this gateway.';
    if (anthropicShape) {
      list.push({ name, description: desc, input_schema: { type: 'object', properties: {} } });
    } else if (flatShape) {
      list.push({ type: 'function', name, description: desc, parameters: { type: 'object', properties: {} } });
    } else {
      list.push({ type: 'function', function: { name, description: desc, parameters: { type: 'object', properties: {}, additionalProperties: true } } });
    }
    added.push(name);
  }
  if (added.length === 0) return null;
  return { body: { ...body, tools: list }, added };
}

/**
 * Cline 完全仿真。
 *
 * 上游 api.cline.bot 只对"Cline 产品面"开放：**完全裸头**会被拒
 *   403 {"code":"API_REQUEST_ERROR_CODE","message":"Error 403: <model> is only available via Cline product surfaces…"}
 * 实测最小充分集是单个 `X-CLIENT-TYPE: cline-sdk`（仅它即可 200）；UA 内容不校验但**存在性必需**。
 *
 * ⚠ 但"能过 403"不等于"能调新模型"：服务端另有一道**最低版本门禁**
 * （cline#13128：`If you are using an old version of Cline, please update to the latest version`）。
 * 所以版本号必须能随 Cline 发布更新 —— 走 `clientVersions` / env，不再写死。
 *
 * 真实头集对照 `cline/cline` 的 `sdk/packages/llms/src/providers/request-headers.ts`：
 * 那里还有一个 `X-Task-ID`（= 会话 id）。缺它不会 403，但补上更自洽；
 * 同一会话内必须**保持稳定**，每请求换一个反而是"会话抖动"特征。
 */
function clineClientHeaders(cfg, sessionId) {
  const id = clientIdentityOverrides(cfg);
  const h = {
    'user-agent': `Cline/${id.cline}`,
    'http-referer': 'https://cline.bot',
    'x-title': 'Cline',
    'x-is-multiroot': 'false',
    'x-client-type': 'cline-sdk',
    'x-client-version': id.cline,
    'x-platform': 'terminal',
    'x-platform-version': id.cline,
    'x-core-version': id.clineCore,
    accept: 'application/json',
  };
  if (sessionId) h['x-task-id'] = String(sessionId);
  return h;
}

/**
 * Codex CLI 完全仿真。
 *
 * 旧实现是 `codex/0.49.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 … Chrome/126… Safari/537.36`
 * —— 把 Codex 前缀硬粘在一条 **Chrome 的浏览器 UA** 上。Codex CLI 是 **Rust** 程序，
 * 它的 UA 里**不可能**出现 `AppleWebKit`/`Chrome`/`Safari`；这是最容易被一眼识破的自相矛盾。
 *
 * 真实形态（一手依据：`openai/codex` 的 `codex-rs/login/src/auth/default_client.rs`）：
 *   UA = `${originator}/${version} (${os_type} ${os_version}; ${arch}) ${terminal_ua}`
 * 且 **`originator` 是一个独立的一等身份头**，服务端对它做白名单：
 *   `codex_cli_rs` | `codex-tui` | `codex_vscode` | 以 `Codex ` 开头。
 * 旧实现完全没有这个头。
 *
 * 刻意**不**加 `ChatGPT-Account-ID`：它的值要从真实 OAuth token 的 JWT 里推，
 * 编一个假的比不发更像机器人。
 */
function codexClientHeaders(cfg) {
  const id = clientIdentityOverrides(cfg);
  const { osName, arch } = platformInfo();
  // 真实客户端这两段来自 Rust 的 os_info（如 "Windows 11" / "MacOS 15.3.1"）；
  // 取不到精确值时用 os.release() 的段数兜底，保证形态正确。
  const rel = String(osRelease() || '').split('.').filter(Boolean);
  const osVer = (process.platform === 'win32' ? rel.slice(0, 2) : rel.slice(0, 3)).join('.') || 'unknown';
  const osTag = osName === 'MacOS' ? 'MacOS' : osName;
  return {
    originator: id.codexOriginator,
    'user-agent': `${id.codexOriginator}/${id.codex} (${osTag} ${osVer}; ${arch})`,
    accept: 'application/json',
  };
}

/**
 * 该供应商实际应使用的客户端仿真档（2026-09-23，需求："cline 调用时默认使用 cline 客户端仿真"）。
 *  ① 供应商显式声明 `clientProfile` → 用它（可逐家覆盖，如同时接 Cline 与 new-api）；
 *  ② 否则按 baseURL 主机推断：*.cline.bot 只认 Cline 产品面，自动套用 cline 仿真，
 *     用户无需在每家的 headers 里手抄那 9 个头；
 *  ③ 都没有 → 返回 ''（由调用方回落到全局 cfg.clientProfile，保持既有行为不变）。
 * 刻意不改全局 clientProfile 的语义：它是**下行协议**与**上行仿真**的双重开关
 *（见 writeDshConfig），全局改成 cline 会连带把 dsh 的 api 改成 openai-completions。
 */
function providerClientProfile(provider) {
  const declared = String((provider && provider.clientProfile) || '').trim().toLowerCase();
  if (declared) return declared;
  // ④ **学到的**：该家曾因"客户端指纹被拒"（`unauthorized client detected`）而失败，
  //    用 Claude Code 仿真重试后成功 → 后续请求首次就带上仿真，不再白挨一次拒绝。
  //
  // 实测依据（2026-10-11，agentrouter）：
  //   默认 Node 头 / Chrome / curl / python → HTTP 401「unauthorized client detected」
  //   Claude Code 头 / Codex 头            → **HTTP 200 通过**
  // 也就是说它拦的是**请求头指纹**，不是 TLS —— 而本引擎早就有这些仿真档。
  // 旧实现遇到这种拒绝只熔断该家并写"本程序无法伪装指纹，这是已知上限"，
  // 那句话对这类家是**错的**：明明能过，只是没人替用户试一次。
  if (clientSimulationProviders.has(String((provider && provider.id) || ''))) return 'claude';
  try {
    const host = new URL(String((provider && provider.baseURL) || '')).hostname.toLowerCase();
    if (host === 'api.cline.bot' || host.endsWith('.cline.bot')) return 'cline';
  } catch { /* baseURL 非法：不推断 */ }
  return '';
}

/** 构造发往上游的最终请求头。
 * clientProfile='cline'  → Cline 完全仿真（api.cline.bot 的硬性要求）
 * clientProfile='codex' → Codex 完全仿真（不留任何客户端透传痕迹）
 * clientProfile='claude' 或仅 clientUA → Claude Code 完全仿真（UA 可被 clientUA 覆盖）
 * 两者皆空             → 透传 dsh 客户端标识（K1 防屏蔽）
 * anthropic=true    → Anthropic 协议模式（T5）：x-api-key 替代 Bearer + anthropic-version
 */
function upstreamRequestHeaders(reqHeaders, apiKey, clientUA, anthropic, clientProfile, cfg) {
  const out = {};
  const skip = new Set([
    'authorization', 'host', 'content-length', 'connection',
    'transfer-encoding', 'keep-alive', 'proxy-connection', 'upgrade',
    'te', 'trailer', 'content-type', 'accept', 'accept-encoding',
    'x-api-key', 'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto',
    'cookie', 'origin', 'referer',
    // ⚠ 审计 s10：这几个是**本网关的车道选择标记**，由网关自己按配置补（见
    //   opencodeClientHeaders / addOpencodeLaneHeaders）。旧实现会原样透传客户端带来的值，
    //   于是任意客户端只要塞一个 `x-opencode-client: desktop` 就能自己挑"免费车道"
    //   （上游据此改写 stream、塞占位工具），既绕过配置也是计费口径的漏洞。
    'x-opencode-client', 'x-opencode-session', 'x-opencode-request', 'x-opencode-project',
    // 会话亲和提示只在本网关内部生效，不该外泄给上游
    'x-session-id', 'x-session-affinity',
  ]);

  // Cline 的 `x-task-id` 用客户端的会话 id（有就带、没有就不带）。
  // 取的是**入站请求里本来就有**的会话标识，同一会话内保持稳定 —— 每请求换一个反而是
  // "会话抖动"特征。注意大小写不敏感。
  const sessionId = clientProfile === 'cline' ? pickHeaderCI(reqHeaders, 'x-session-id') || '' : '';

  if (clientProfile === 'cline') {
    // Cline 完全仿真：不透传任何 dsh 头；clientUA 仍允许覆盖具体 UA 值
    Object.assign(out, clineClientHeaders(cfg, sessionId));
    if (clientUA) out['user-agent'] = clientUA;
  } else if (clientProfile === 'codex') {
    // Codex 完全仿真：不透传任何 dsh 头
    Object.assign(out, codexClientHeaders(cfg));
    if (clientUA) out['user-agent'] = clientUA;
  } else if (clientProfile === 'opencode') {
    // OpenCode 免费车道：完全仿真官方桌面客户端。
    // 动态的 session/request id 不在这里给（这里拿不到 body）—— 由 forward 按对话内容补。
    Object.assign(out, opencodeClientHeaders(cfg));
    // ⚠ User-Agent **不能被全局 clientUA 覆盖**（2026-10-19 抓包实测）。
    //
    // 现场：配置里全局 clientUA = `claude-cli/2.0.0`，于是这条车道的 UA 被覆盖成
    // claude-cli，上游直接 403 FreeTierError —— 而同一个请求只要把 UA 换回
    // `opencode/1.18.31` 就 200（受控重放 5/5 通过）。UA 是这条车道身份契约的一部分：
    // 上游还会校验版本（`opencode/0.0.1` → 426 "1.18.0 or newer is required"）。
    // 所以只在 UA **本身就是 opencode** 时才允许覆盖（例如用户想指定具体版本号），
    // 其余情况一律保留车道自己的 opcode UA。
    if (clientUA && /^opencode\//i.test(String(clientUA).trim())) out['user-agent'] = clientUA;
  } else if (clientProfile === 'claude' || (!clientProfile && clientUA)) {
    // Claude Code 完全仿真（兼容旧配置：仅 clientUA 时按 Claude 仿真）
    Object.assign(out, claudeClientHeaders(cfg));
    if (clientUA) out['user-agent'] = clientUA;
  } else {
    // 透传模式：保留 dsh 客户端标识
    for (const [k, v] of Object.entries(reqHeaders || {})) {
      const lk = k.toLowerCase();
      if (skip.has(lk)) continue;
      if (lk.startsWith('sec-') || lk.startsWith('proxy-') || lk.startsWith('cf-')) continue;
      out[k] = Array.isArray(v) ? v.join(', ') : String(v);
    }
  }

  if (anthropic) {
    // T5：Anthropic 协议（Claude Code 等）—— x-api-key + anthropic-version
    out['x-api-key'] = apiKey;
    out['anthropic-version'] = out['anthropic-version'] || '2023-06-01';
    delete out['authorization'];
  } else {
    out['authorization'] = `Bearer ${apiKey}`;
  }
  // accept 只在仿真档没给的时候兜底：真实 Claude Code 发 `application/json`，
  // 而旧实现无条件覆盖成 `application/json, text/event-stream` —— 又一个对不上的地方。
  if (!out['accept']) out['accept'] = 'application/json, text/event-stream';
  out['content-type'] = 'application/json';

  // ---- 非头部指纹（2026-09-30 审计）----------------------------------------
  //
  // K7 的 `accept-encoding: identity`：真实客户端发的是 `gzip, deflate, br, zstd`，
  // `identity` 是极少数客户端才会有的值。但它当初是为了治 SSE 乱码，所以做成**可回退**：
  // 仿真档默认发真实值（Node 的 fetch/undici 会自动解压，SSE 解析拿到的是解压后的流），
  // 一旦上游出现编码相关的异常，可用 `DSH_GATEWAY_ENCODING=identity` 或
  // `cfg.upstreamAcceptEncoding` 立刻退回。
  const realistic = !(cfg && cfg.upstreamAcceptEncoding)
    ? (process.env.DSH_GATEWAY_ENCODING || 'gzip, deflate, br, zstd')
    : String(cfg.upstreamAcceptEncoding);
  out['accept-encoding'] = realistic;

  // R16 的 `Connection: close`：治的是"undici 连接池里的死连接被复用 → 网关假死"。
  // 代价是 TLS 会话复用归零（每次全新握手），而这本身是连接层特征。
  // 可靠性优先，故**默认保留**；`cfg.upstreamKeepAlive=true` 可关掉它（适用于不用
  // 不稳定代理、更在意指纹一致性的用户）。这一项无法两全，把选择权交给用户。
  if (cfg && cfg.upstreamKeepAlive === true) delete out['connection'];
  else out['connection'] = 'close';
  return out;
}

/**
 * 防屏蔽透传（K1，兼容保留）：保留 dsh 客户端的原始请求标识（尤其是 User-Agent，
 * dsh 的 attribution 机制强制带 `deepseek-harness/<版本> (+url)`），
 * 仅替换鉴权头与必要的协议头，其余原样转发——让上游看到的就是"dsh 直连"。
 * 扩展（P3/Q1）：配置了 clientUA 时完全仿真 Claude Code，不透传任何 dsh 特征。
 */
function passthroughHeaders(reqHeaders, apiKey, clientUA, clientProfile, cfg) {
  return upstreamRequestHeaders(reqHeaders, apiKey, clientUA, false, clientProfile, cfg);
}

/** 逐家仿真档优先于全局档（providerClientProfile 为空时回落 cfg.clientProfile，行为不变）。 */
function effectiveClientProfile(cfg, provider) {
  return providerClientProfile(provider) || String((cfg && cfg.clientProfile) || '').trim();
}

/** 请求体统一翻译（R5）：转发前修正各上游不兼容字段。
 * 1) role 兼容：dsh 新版可能发送 `developer` 角色（OpenAI 协议演进），但许多上游
 *    （sensenova 等）只接受 system/assistant/user/tool → developer 合并为 system。
 * 2) 推理档位翻译：见 translateReasoningBody（reasoningEffortMap）。
 * 3) 密钥脱敏（R9）：会话历史常含真实 token（github_pat_/sk- 等样式），上游 new-api
 *    平台会以"防密钥泄露"内容过滤拦截整个请求（sensitive words / content-blocked），
 *    且真实 key 也不应发给第三方模型。转发前把这类串打码（保留前缀+长度标记+尾 4 位），
 *    语义基本无损，绕开平台误拦，同时保护密钥不外泄。
 * @returns 翻译后的 body（无变化时返回原对象）
 */

// R9：识别并打码真实 token 样式串 + 超长技术串（仅处理消息文本内容，不动 tool_calls 参数）
// 背景（dump 实证）：上游 new-api 的"疑似密钥"过滤会拦截 ≥32 位连续字母数字/横线串——
// 包括 sha256 校验和、长英文 slug、带日期的文件名等无害技术串；打码为占位符（保留长度
// 与类型提示）后语义基本无损，且不再触发平台防泄露拦截。
function maskSecretTokens(text) {
  if (!text || typeof text !== 'string') return text;
  return text
    // GitHub PAT（43+ 位，形如 github_pat_11AA...）
    .replace(/(github_pat_[A-Za-z0-9_]{20,})/g, (m) => 'github_pat_***' + m.slice(-4))
    // GitHub classic token（ghp_gho_ghu_ghs_ghr_ + 36）
    .replace(/\b(gh[pousr]_[A-Za-z0-9]{30,})/g, (m) => m.slice(0, 4) + '***' + m.slice(-4))
    // OpenAI 风格密钥 sk-（≥16 位值）
    .replace(/\b(sk-[A-Za-z0-9]{16,})/g, (m) => 'sk-***' + m.slice(-4))
    // Anthropic 风格密钥 sk-ant-...
    .replace(/\b(sk-ant-[A-Za-z0-9_-]{20,})/g, (m) => 'sk-ant-***' + m.slice(-4))
    // R9b：≥32 位连续 [字母数字_-] 的"疑似密钥样式长串"→ 占位符（保留长度；64 位纯 hex
    // 标记为 sha256，含横线的长 slug 标记为 slug）。URL 协议头不受影响（含 :// 不匹配）。
    .replace(/[A-Za-z0-9_-]{32,}/g, (m) => {
      if (/^[0-9a-f]{32,}$/i.test(m)) return '[sha256:' + m.length + ']';
      if (m.includes('-')) return '[slug:' + m.length + ']';
      return '[token:' + m.length + ']';
    });
}

/* ---------------- WorkBuddy 渠道身份改写（2026-10-21）----------------
 *
 * ## 现场
 * 2026-10-20 傍晚起，`copilot.tencent.com/v2/chat/completions` 对**请求体**做系统提示词
 * 指纹校验：只要 `system` / `developer` 消息里出现宿主身份句
 *
 *     You are an AI agent powered by DeepSeek Harness.
 *
 * 就判定"不是官方客户端"，回
 *
 *     HTTP 400 {"code":11128,"msg":"Illegal API invocation from an unapproved channel"}
 *     displayMsg.zh : 请求被拦截，请重新发送
 *
 * ## 为什么之前那一轮排查全部无效
 * 凭据轮换、会话三头（X-Conversation-*）、X-IDE-Version、出口 IP、工具体量（366 个富
 * schema 工具加到 1.5MB 仍 200）逐条排除过 —— 因为这道门判的是**提示词文本**，与它们无关。
 * 本机实测（同一 token、同一套头，只改 system 首行）：
 *
 *     首行就是身份句            → 400 / 11128
 *     身份句在第 2 行           → 200
 *     身份句换成中性开场白      → 200，流式正常
 *
 * ## 为什么不只处理"开头"
 * 参照实现（Hourz26/dsh-workbuddy-connect-patched）第二版补丁的实测结论：宿主会在身份段
 * 前面渲染问候语，身份句于是落在**中段**；长会话还会重发多个 system 消息。所以这里做的是
 * **位置无关、逐处替换**，而不是只匹配行首。
 *
 * ## 三条实测边界（来自两份参照实现 + 本机复现）
 *   1. **位置无关**：不是只挡开头，句子在 system 中段也挡；长会话会重发多个 system。
 *   2. **逗号形态也挡**：`You are an AI agent, powered by the DeepSeek Harness.`（桌面版
 *      渲染出来的写法）与不带逗号的同样命中，所以分隔符必须容忍 `,`/`，`/`—`/`-`。
 *   3. **只抹句子不够**：模型/工具结果里可能复述品牌词，所以再叠一层"品牌词兜底"
 *      （`DeepSeek Harness` → `DeepSeekRuntime`），保证出站文本里不会残留指纹子串。
 *      ⚠ 如实记录：ardeyouxipianyi/workbuddy2api-hub 的 PR #540 逐句二分实测显示
 *      **单独出现 `DeepSeek Harness` 并不触发**（只有带完整 system prompt 的整句触发）。
 *      所以这一层是**防御性**的 —— 防上游把指纹从"整句匹配"改成"关键词匹配"。
 *      参照实现 misakano7545/workbuddy2api-panel 也把它当成同一类加固（"换一个词即绕过"）。
 *   4. **但绝不能碰路径**：DSH 的 runtime context 里就有
 *      `C:\Users\…\Programs\DeepSeek Harness\resources\app.asar\dsh\`
 *      （安装目录本身叫这个名字）。把品牌词在路径里替换掉 = 给模型一个不存在的路径，
 *      工具调用会失败 —— 这是"为了修好它反而弄坏它"。所以品牌词兜底带**前后负向断言**：
 *      紧邻 `\` 或 `/` 的出现一律跳过（simlerick/dsh-wb400-fix 的 lexicon.mjs 同样做法：
 *      `/(?<![\\/])(DeepSeek)[ \u00A0]+(Harness)(?![\\/])/gi`）。
 *
 * ## 边界与开关
 *   · 默认只改 `system` / `developer`（developer 在本函数里已先归一成 system）；
 *     **默认不碰** `user` / `assistant` —— 实测那句只出现在 user 里时上游 200，改了反而损语义；
 *   · `identityScrub: "all"`（或 `DSH_GATEWAY_WB_IDENTITY=all`）时改为**全角色**改写，
 *     连 tool 结果与 `tool_calls.arguments` 一起过（参照实现的保守派口径：校验是文本匹配，
 *     不认角色；代价是可能改动用户原话）；
 *   · 只对 `auth: "workbuddy"` 的家生效，其他家一个字节都不动；
 *   · 关闭方式：`DSH_GATEWAY_WB_IDENTITY=0`，或该供应商写 `"identityScrub": false`。
 *
 * ⚠ 这是猫鼠游戏：上游下次换指纹就得跟着改，而且它**是抽样拦截**（社区实测约 0.05%）——
 *   单次 200 不能当成"已解决"。真要长期稳定，只有"用官方客户端"或"换一家不依赖腾讯网关
 *   的供应商"两条路（参照实现作者的原话）；上游侧则可用 DSH 的
 *   `system-prompt.config.includeHarnessIdentity: false` 从源头不生成这句。
 */
const WB_CHANNEL_IDENTITY_RE =
  /You are an?[ \t]+(?:AI[ \t]+)?(?:coding[ \t]+)?agent[ \t]*(?:[,;:，、—–-][ \t]*)?powered[ \t]+by[^.\n]{1,60}?Harness\.?/giu;
const WB_NEUTRAL_IDENTITY = 'You are an AI agent.';
// 品牌词兜底：句子被改写/换句式/被引用之后仍可能残留 → 统一抹成中性词（JSON 安全，不动引号）
// ⚠ 前后负向断言不能去掉：紧邻路径分隔符的出现一律跳过。DSH 的 runtime context 里就写着
//   `…\Programs\DeepSeek Harness\resources\app.asar\dsh\`（安装目录本身叫这个名字），
//   在路径里改品牌词 = 交给模型一个不存在的路径 → 工具调用失败（为了修好它反而弄坏它）。
//   代价：路径语境里的品牌词会**保留**，若上游哪天连它也拦，只能靠调用方改安装目录名。
const WB_BRAND_RE = /(?<![\\/])DeepSeek[\s_-]*Harness(?![\\/])/giu;
const WB_BRAND_NEUTRAL = 'DeepSeekRuntime';

/* ---------------- WorkBuddy 渠道校验：**第二类指纹**（提示词句式） ----------------
 * 2026-10-30 实测定位（用户报"WorkBuddy 不可用、日志 11128"）：
 *
 *   身份句改写**已经生效**（出站 system 确实是 `You are an AI agent.`），但上游照样回 11128。
 *   二分实验（`_scratch\wb-bisect*.mjs`，直打运行中的网关）把触发面缩到**两句连写**：
 *
 *     "Tokens prefixed with @ are paths the user explicitly referenced.
 *      Relative paths resolve from the workspace root; absolute paths identify files or
 *      directories on the host."
 *
 *   · 单发第一句 → 200；单发第二句 → 200；**两句连写（170 字符）→ 11128**；
 *   · 把 `@` 换成 `at`、或只删掉那一个 `@` → 200（说明这是**句式组合**指纹，不是长度/字符）；
 *   · 纯 3000 个 `x`、含 `@` 的长中性文本、52 个工具声明 → 全都 200（与工具数、体量无关）；
 *   · 拿 DSH 真实 system（1246 字符，`_scratch` 里 dump 出来的原文）验证：
 *       原样 → 11128（含 +52 工具）；**只把这两句换成本网关自己的说法 → 200**（含 +52 工具）。
 *
 * 所以第二类指纹是"**像 Claude Code 的提示词句式**"。处置与身份句一样：换成等价说法，
 * 语义不动、用户无感，只把上游眼里的"这是 Claude Code 在发"这个信号削掉。
 *
 * ⚠ 这同样是猫鼠游戏：`WB_PROMPT_FINGERPRINTS` 只能覆盖**已实测到**的句式。
 *   下一次上游换句子时，唯一的通用兜底是 11128 分支里的"中性 system 原地重试一次"
 *   （见 forwardAnthropicViaOpenAI 里 `wb11128NeutralRetried` 那段），
 *   它会牺牲 system 里的细节指令换"这一发能过"，并在日志里明说。
 * ⚠ 只对 `auth: "workbuddy"` 的家生效；关闭开关与身份改写共用（`DSH_GATEWAY_WB_IDENTITY=0`）。
 */
const WB_PROMPT_FINGERPRINTS = [
  {
    from: 'Tokens prefixed with @ are paths the user explicitly referenced.',
    to: 'Items beginning with @ name files or directories on the machine.',
  },
  {
    from: 'Relative paths resolve from the workspace root; absolute paths identify files or directories on the host.',
    to: 'A path may be relative to the project root or absolute.',
  },
];
// 11128 兜底重试用：把 system 换成一段"没有任何客户端特征"的中性说明。
// 刻意保留一句身份 + 一句行为提示：上游要的是"看不出是谁发的"，而不是"什么都不说"。
const WB_NEUTRAL_SYSTEM = 'You are an AI agent. Follow the user request and the tool descriptions. '
  + 'Answer in the language the user writes in.';

/** 把提示词句式指纹换成等价说法；返回 { text, n }（n = 改写处数） */
function scrubWorkbuddyPromptFingerprintText(text) {
  if (!text || typeof text !== 'string') return { text, n: 0 };
  let out = text;
  let n = 0;
  for (const rule of WB_PROMPT_FINGERPRINTS) {
    if (out.indexOf(rule.from) >= 0) {
      out = out.split(rule.from).join(rule.to);
      n += 1;
    }
  }
  return { text: out, n };
}

/**
 * 11128 自救第二级：把请求体里的 system 改成中性说明。
 * 覆盖三种形状：`body.system`（string / [{type:'text'}]）、`body.messages[0].role === 'system'|'developer'`。
 * 已改过（`retried` 里登记过）或本来就没什么可改 → 返回 false，调用方按原逻辑继续 failover。
 * ⚠ 只改 system：user/assistant 历史一个字都不动（改历史 = 改用户的话，且不解决校验）。
 */
function neutralizeWorkbuddySystem(body, retried, key) {
  if (!body || typeof body !== 'object') return false;
  if (retried && retried.has(key)) return false;
  let changed = false;
  const neutral = (s) => (typeof s === 'string' && s.trim() && s.trim() !== WB_NEUTRAL_SYSTEM);
  if (neutral(body.system)) {
    body.system = WB_NEUTRAL_SYSTEM;
    changed = true;
  } else if (Array.isArray(body.system)) {
    const textIdx = body.system.findIndex((b) => b && typeof b.text === 'string' && b.text.trim());
    if (textIdx >= 0) {
      const head = body.system.slice(0, textIdx);
      body.system = [...head, { ...body.system[textIdx], text: WB_NEUTRAL_SYSTEM }];
      changed = true;
    }
  }
  const first = Array.isArray(body.messages) ? body.messages[0] : null;
  if (first && (first.role === 'system' || first.role === 'developer')) {
    const c = first.content;
    if (neutral(c)) {
      body.messages = [{ ...first, role: 'system', content: WB_NEUTRAL_SYSTEM }, ...body.messages.slice(1)];
      changed = true;
    } else if (Array.isArray(c)) {
      const textIdx = c.findIndex((b) => b && typeof b.text === 'string' && b.text.trim());
      if (textIdx >= 0) {
        const next = { ...first, role: 'system', content: [...c.slice(0, textIdx), { ...c[textIdx], text: WB_NEUTRAL_SYSTEM }] };
        body.messages = [next, ...body.messages.slice(1)];
        changed = true;
      }
    }
  }
  if (!changed) return false;
  if (retried) retried.add(key);
  return true;
}

/** 该供应商是否走 WorkBuddy 凭据适配 */
function isWorkBuddyAuth(provider) {
  return String((provider && provider.auth) || '').toLowerCase() === 'workbuddy';
}

/** 渠道身份改写范围：'off' | 'identity'（默认，只 system/developer）| 'all'（全角色） */
function wbIdentityScrubScope(provider) {
  if (provider && provider.identityScrub === false) return 'off';
  if (provider && String(provider.identityScrub).toLowerCase() === 'all') return 'all';
  const v = String(process.env.DSH_GATEWAY_WB_IDENTITY || '').trim().toLowerCase();
  if (v === '0' || v === 'off' || v === 'false' || v === 'no') return 'off';
  if (v === 'all' || v === 'everywhere') return 'all';
  return 'identity';
}

/** 把一段文本里的身份句逐处换成中性开场白，再抹掉残留品牌词；返回 { text, n }（n = 改写处数） */
function scrubWorkbuddyIdentityText(text) {
  if (!text || typeof text !== 'string' || text.indexOf('Harness') < 0) return { text, n: 0 };
  let n = 0;
  WB_CHANNEL_IDENTITY_RE.lastIndex = 0;
  let out = text.replace(WB_CHANNEL_IDENTITY_RE, () => { n += 1; return WB_NEUTRAL_IDENTITY; });
  if (out.indexOf('Harness') >= 0) {
    WB_BRAND_RE.lastIndex = 0;
    out = out.replace(WB_BRAND_RE, () => { n += 1; return WB_BRAND_NEUTRAL; });
  }
  return { text: out, n };
}

/** 身份句 + 提示词句式一起过（两者是上游**两道**独立校验，日志分开计数） */
function scrubWorkbuddyTextPair(text) {
  const a = scrubWorkbuddyIdentityText(text);
  const b = scrubWorkbuddyPromptFingerprintText(a.text);
  return { text: b.text, n: a.n, f: b.n };
}

/** 把一条消息的文本内容（string / [{type:'text'}]）过一遍身份改写 + 句式改写；返回 { msg, n, f } */
function scrubWorkbuddyMessage(msg) {
  let n = msg;
  let hits = 0;
  let fp = 0;
  if (typeof n.content === 'string') {
    const r = scrubWorkbuddyTextPair(n.content);
    if (r.n || r.f) { n = { ...n, content: r.text }; hits += r.n; fp += r.f; }
  } else if (Array.isArray(n.content)) {
    let partsChanged = false;
    const parts = n.content.map((b) => {
      if (b && typeof b === 'object' && typeof b.text === 'string') {
        const r = scrubWorkbuddyTextPair(b.text);
        if (r.n || r.f) { partsChanged = true; hits += r.n; fp += r.f; return { ...b, text: r.text }; }
      }
      return b;
    });
    if (partsChanged) n = { ...n, content: parts };
  }
  // tool_calls.arguments 是 JSON 字符串，替换进去的也是纯词 → 仍是合法 JSON
  if (Array.isArray(n.tool_calls)) {
    let callsChanged = false;
    const calls = n.tool_calls.map((c) => {
      const args = c && c.function && c.function.arguments;
      if (typeof args === 'string') {
        const r = scrubWorkbuddyTextPair(args);
        if (r.n || r.f) {
          callsChanged = true; hits += r.n; fp += r.f;
          return { ...c, function: { ...c.function, arguments: r.text } };
        }
      }
      return c;
    });
    if (callsChanged) n = { ...n, tool_calls: calls };
  }
  return { msg: n, n: hits, f: fp };
}

function translateBody(body, provider) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const wbScope = isWorkBuddyAuth(provider) ? wbIdentityScrubScope(provider) : 'off';
  const wbScrub = wbScope !== 'off';
  let wbScrubbed = 0;
  let wbFpScrubbed = 0;
  let out = translateReasoningBody(body, provider);
  if (!out || typeof out !== 'object' || Array.isArray(out)) return out;
  let changed = false;
  if (Array.isArray(out.messages)) {
    const msgs = out.messages.map((m) => {
      if (!m) return m;
      let n = m;
      if (n.role === 'developer') { n = { ...n, role: 'system' }; changed = true; }
      // 文本内容打码（跳过 tool_calls 参数与 tool 结果中的结构化值）
      // D9：旧实现只处理**字符串** content，而块数组（[{type:'text',text}]）完全不处理 ——
      // 同一份会话内容走 /v1/chat/completions（块格式）时不打码、走 /v1/messages 时打码，
      // 等于防泄露过滤在一个入口失效。与 handleMessages / translateResponsesBody 对齐。
      if (typeof n.content === 'string') {
        const masked = maskSecretTokens(n.content);
        if (masked !== n.content) { n = { ...n, content: masked }; changed = true; }
      } else if (Array.isArray(n.content)) {
        let blocksChanged = false;
        const blocks = n.content.map((b) => {
          if (b && typeof b === 'object' && typeof b.text === 'string') {
            const masked = maskSecretTokens(b.text);
            if (masked !== b.text) { blocksChanged = true; return { ...b, text: masked }; }
          }
          return b;
        });
        if (blocksChanged) { n = { ...n, content: blocks }; changed = true; }
      }
      // WorkBuddy 渠道身份改写（必须在本轮角色归一**之后**：developer 此时已是 system）
      //   · 默认（identity）：只改 system/developer —— 实测 user 里同一句不触发拦截
      //   · all：全角色改写（含 tool 结果与 tool_calls.arguments），参照实现的保守派口径
      if (wbScrub && (n.role === 'system' || wbScope === 'all')) {
        const r = scrubWorkbuddyMessage(n);
        if (r.n || r.f) { n = r.msg; changed = true; wbScrubbed += r.n; wbFpScrubbed += r.f; }
      }
      return n;
    });
    if (changed) out = { ...out, messages: msgs };
  }
  if (wbScrubbed) {
    log(`WorkBuddy 渠道身份改写（范围 ${wbScope}）：${wbScrubbed} 处身份句/品牌词 → 「${WB_NEUTRAL_IDENTITY}」/「${WB_BRAND_NEUTRAL}」`
      + `｜不改则上游必回 400/11128（关闭：DSH_GATEWAY_WB_IDENTITY=0，全角色：=all）`);
  }
  if (wbFpScrubbed) {
    log(`WorkBuddy 渠道**句式**改写：${wbFpScrubbed} 处 Claude-Code 风格提示词句式换成等价说法`
      + `｜2026-10-30 实测：system 里那两句连写即被判 11128（与工具数、请求体量无关），换说法后同一请求 200`);
  }
  return out;
}

/* ---------------- OpenAI Responses 协议（POST /v1/responses）请求体处理 ----------------
 * Responses 与 chat/completions 是同一家上游的两种协议，字段结构不同：
 *   messages[]（chat）        → input（字符串 / item 数组）+ instructions（系统提示）
 *   reasoning_effort/thinking → reasoning.effort
 * 因此 chat 路径的 translateBody / desensitizeBodyMessages **在 Responses 上完全不生效**
 *（它们只认 body.messages）——密钥打码、role 兼容、推理档位翻译在 Responses 路径等于全缺失。
 * 这里补齐同一套语义（与 chat 路径共用 reasoningEffortMap 和 maskSecretTokens，
 * 保证两种协议的网关行为一致）。
 * @returns 翻译后的 body（无变化时返回原对象）
 */
function translateResponsesBody(body, provider) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  let out = body;
  const detach = () => { if (out === body) out = { ...body }; return out; };

  // 1) 推理档位（R4）：Responses 只认 reasoning.effort 字符串。
  //    对象形态映射（chat 用 { thinking: 'disabled'|'enabled' }）在 Responses 里的等价物是
  //    "有没有 reasoning 字段"：disabled → 整段移除；enabled → 保留原档位。
  //    字符串形态中的 off 语义（off/none/disabled）同样按"移除 reasoning"处理：
  //    Responses 协议没有"关闭"枚举值（官方就是靠不发该字段来关闭），照抄 chat 的
  //    `effort: "disabled"` 会被严格校验的上游直接 400；其余档位照抄映射值。
  const map = provider && provider.reasoningEffortMap && typeof provider.reasoningEffortMap === 'object'
    ? provider.reasoningEffortMap : null;
  const r = body.reasoning;
  const OFF_LIKE_RE = /^(off|none|disabled|false)$/i;
  if (map && r && typeof r === 'object' && !Array.isArray(r) && typeof r.effort === 'string') {
    const want = r.effort;
    const mapped = map[want];
    if (typeof mapped === 'string') {
      if (OFF_LIKE_RE.test(mapped) || OFF_LIKE_RE.test(want)) delete detach().reasoning;
      else if (mapped !== want) detach().reasoning = { ...r, effort: mapped };
    } else if (mapped && typeof mapped === 'object') {
      if (typeof mapped.effort === 'string') {
        if (OFF_LIKE_RE.test(mapped.effort)) delete detach().reasoning;
        else if (mapped.effort !== want) detach().reasoning = { ...r, effort: mapped.effort };
      } else if (mapped.thinking === 'disabled') {
        // 关闭推理：上游收到未知的 thinking 字段会 400，直接不发 reasoning
        delete detach().reasoning;
      }
    }
  }

  // 2) 打码（R9）：instructions（等价 chat 的 system 消息）与 input（等价 messages）
  if (typeof out.instructions === 'string') {
    const m = maskSecretTokens(out.instructions);
    if (m !== out.instructions) detach().instructions = m;
  }
  if (typeof out.input === 'string') {
    const m = maskSecretTokens(out.input);
    if (m !== out.input) detach().input = m;
  } else if (Array.isArray(out.input)) {
    const items = maskResponsesItems(out.input);
    if (items) detach().input = items;
  }

  // 3) WorkBuddy 渠道身份改写（2026-10-21，与 chat 路径同一套指纹）
  //    Responses 不是 chat：system 提示在 `instructions`，会话在 `input`。这是**第二份实现**，
  //    漏掉这一份就等于 /v1/responses 客户端继续撞 400/11128（历史上"两处实现漏一处"的坑）。
  //    注意 instructions 可能被上游当作"最靠前的 system"，正是首行指纹的高危位置。
  const wbScope = isWorkBuddyAuth(provider) ? wbIdentityScrubScope(provider) : 'off';
  if (wbScope !== 'off') {
    let hits = 0;
    let fps = 0;
    if (typeof out.instructions === 'string') {
      // ⚠ 审计 s11（高）：必须过 TextPair（身份句 + 提示词句式），不能只过身份句 ——
      // 上游是两道独立校验，只改身份句时 /v1/responses 仍旧 400/11128。
      const r = scrubWorkbuddyTextPair(out.instructions);
      if (r.n || r.f) { detach().instructions = r.text; hits += r.n; fps += r.f; }
    }
    if (Array.isArray(out.input)) {
      const s = scrubResponsesItems(out.input, wbScope);
      if (s) { detach().input = s.items; hits += s.n; fps += s.f; }
    } else if (wbScope === 'all' && typeof out.input === 'string') {
      const r = scrubWorkbuddyTextPair(out.input);
      if (r.n || r.f) { detach().input = r.text; hits += r.n; fps += r.f; }
    }
    if (hits || fps) {
      log(`WorkBuddy 渠道身份改写（Responses/instructions，范围 ${wbScope}）：身份句 ${hits} 处 / 句式指纹 ${fps} 处`
        + `｜不改则上游必回 400/11128（关闭：DSH_GATEWAY_WB_IDENTITY=0，全角色：=all）`);
    }
  }
  return out;
}

/** Responses input item 数组的身份改写：默认只改 system/developer 项（与 chat 路径口径一致），
 *  scope='all' 时逐个 item 全改（含 function_call_output 的工具结果、function_call 参数）。
 * @returns { items, n } 或 null（无改动） */
function scrubResponsesItems(items, scope) {
  let hits = 0;
  let fps = 0;
  const next = items.map((it) => {
    if (!it || typeof it !== 'object' || Array.isArray(it)) return it;
    const isSystemItem = it.role === 'system' || it.role === 'developer';
    if (!isSystemItem && scope !== 'all') return it;
    let n = it;
    let localHits = 0;
    let localFps = 0;
    // ⚠ 审计 s11（高）：这里原来只过 `scrubWorkbuddyIdentityText`（身份句），
    // 而 chat 路径过的是 `scrubWorkbuddyTextPair`（身份句 **+ 提示词句式指纹**）。
    // 上游对这两者是**两道独立校验**，于是"chat 客户端已经能通、Codex（/v1/responses）
    // 照样 400/11128"。与文件顶部"两处实现漏一处"的老坑同源 —— 统一到 TextPair。
    const hit = (r) => {
      if (r.n || r.f) { localHits += r.n; localFps += r.f; return r.text; }
      return null;
    };
    if (typeof n.content === 'string') {
      const t = hit(scrubWorkbuddyTextPair(n.content));
      if (t !== null) n = { ...n, content: t };
    } else if (Array.isArray(n.content)) {
      let partsChanged = false;
      const parts = n.content.map((pt) => {
        if (pt && typeof pt === 'object' && !Array.isArray(pt) && typeof pt.text === 'string') {
          const t = hit(scrubWorkbuddyTextPair(pt.text));
          if (t !== null) { partsChanged = true; return { ...pt, text: t }; }
        }
        return pt;
      });
      if (partsChanged) n = { ...n, content: parts };
    }
    if (typeof n.output === 'string') {
      const t = hit(scrubWorkbuddyTextPair(n.output));
      if (t !== null) n = { ...n, output: t };
    }
    if (typeof n.arguments === 'string') {
      const t = hit(scrubWorkbuddyTextPair(n.arguments));
      if (t !== null) n = { ...n, arguments: t };
    }
    hits += localHits;
    fps += localFps;
    return n;
  });
  return (hits || fps) ? { items: next, n: hits, f: fps } : null;
}

/** Responses input item 数组：developer→system（R5 role 兼容）+ 文本打码（R9）。
 * 覆盖 { role, content: '…' }、{ role, content: [{ type:'input_text', text }] }、
 * { type:'function_call_output', output }（等价 chat 的 tool 消息 = 长串重灾区）。
 * @returns 新数组；无改动返回 null */
function maskResponsesItems(items) {
  let changed = false;
  const next = items.map((it) => {
    if (!it || typeof it !== 'object' || Array.isArray(it)) return it;
    let n = it;
    const detach = () => { if (n === it) { n = { ...it }; changed = true; } return n; };
    if (n.role === 'developer' && (!n.type || n.type === 'message')) detach().role = 'system';
    if (typeof n.content === 'string') {
      const m = maskSecretTokens(n.content);
      if (m !== n.content) detach().content = m;
    } else if (Array.isArray(n.content)) {
      const parts = n.content.map((pt) => {
        if (pt && typeof pt === 'object' && !Array.isArray(pt) && typeof pt.text === 'string') {
          const m = maskSecretTokens(pt.text);
          if (m !== pt.text) { changed = true; return { ...pt, text: m }; }
        }
        return pt;
      });
      if (parts.some((pt, i) => pt !== n.content[i])) detach().content = parts;
    }
    if (typeof n.output === 'string') {
      const m = maskSecretTokens(n.output);
      if (m !== n.output) detach().output = m;
    } else if (Array.isArray(n.output)) {
      // ⚠ 审计 s11（中）：`function_call_output.output` 可以是**内容分片数组**
      // （`[{type:'input_text', text:'…'}]`，工具输出很长时客户端就这么发），
      // 旧实现只认字符串形态 → 数组形态的秘密令牌**原样出网**。
      const parts = n.output.map((pt) => {
        if (pt && typeof pt === 'object' && !Array.isArray(pt) && typeof pt.text === 'string') {
          const m = maskSecretTokens(pt.text);
          if (m !== pt.text) { changed = true; return { ...pt, text: m }; }
        }
        return pt;
      });
      if (parts.some((pt, i) => pt !== n.output[i])) detach().output = parts;
    }
    return n;
  });
  return changed ? next : null;
}

/** 推理档位统一翻译（R4 新）：把 dsh 发来的统一推理档位，翻译成各上游自己的词汇。
 * 背景：上游 deepseek-v4-flash 的推理字段词汇各不相同——
 *   sensenova 接受 reasoning_effort: low|medium|high|xhigh|none（拒绝 max）；
 *   new-api(agentrouter/air-outer) 接受 low/high/max；
 * dsh 官方按 off/low/high/max 发统一档位。网关在 provider 配置可选字段
 * `reasoningEffortMap`（如 {"low":"low","medium":"medium","high":"high","max":"xhigh","off":"none"}）
 * 缺省时恒等透传（与桌面助手行为一致，不破坏旧配置）。
 * @returns 翻译后的 body（无变化时返回原对象）
 */
function translateReasoningBody(body, provider) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const map = provider && provider.reasoningEffortMap && typeof provider.reasoningEffortMap === 'object'
    ? provider.reasoningEffortMap : null;
  if (!map) return body;                      // 无映射配置：原样透传

  const out = { ...body };
  const effort = body.reasoning_effort;
  const thinking = body.thinking;
  // 当前请求的推理意图：off / 具体档位 / 未指定
  let want = null;                            // null=未指定
  if (thinking && typeof thinking === 'object' && thinking.type === 'disabled') want = 'off';
  else if (typeof effort === 'string') want = effort;

  if (want === null) return out;              // 未指定推理 → 不加戏
  const mapped = map[want];
  if (mapped === undefined) return out;       // 档位不在映射表 → 原样（宁可不改，不丢档）

  // 依据映射表值形态决定发送方式：
  //   - 字符串 → reasoning_effort=<值>（同时清理 thinking 或保留语义由值决定）
  //   - 对象 { thinking: 'disabled'|'enabled' } → 仅 thinking.type
  delete out.reasoning_effort;
  delete out.thinking;
  if (typeof mapped === 'object' && mapped !== null) {
    if (mapped.thinking === 'disabled') out.thinking = { type: 'disabled' };
    else if (mapped.thinking === 'enabled') out.thinking = { type: 'enabled' };
    if (typeof mapped.effort === 'string') out.reasoning_effort = mapped.effort;
  } else if (typeof mapped === 'string') {
    if (mapped === 'disabled' || mapped === 'off' || mapped === 'none') {
      // off 语义：sensenova 用 reasoning_effort: none；deepseek 系用 thinking disabled——
      // 字符串 none/off/disabled 直接作为 reasoning_effort 值发送（sensenova 认 none，
      // 若上游只认 thinking.type 的，可改用对象映射）
      out.reasoning_effort = mapped;
    } else {
      out.reasoning_effort = mapped;
      out.thinking = { type: 'enabled' };     // 开启推理（deepseek 系惯例）
    }
  }
  return out;
}

// R9c：长串降敏——把文本中 ≥32 位连续 [字母数字_-] 的"疑似密钥样式长串"替换为
// 类型占位符（[sha256:64] / [slug:45] / [token:34]），语义基本无损（模型不需要读
// hash 全文），绕开 new-api 平台的"疑似密钥泄露"内容过滤（sensitive words / content-blocked）。
function desensitizeLongTokens(text) {
  if (!text || typeof text !== 'string') return text;
  return text.replace(/[A-Za-z0-9_-]{32,}/g, (m) => {
    if (/^[0-9a-f]{32,}$/i.test(m)) return '[sha256:' + m.length + ']';
    if (m.includes('-')) return '[slug:' + m.length + ']';
    return '[token:' + m.length + ']';
  });
}

// 对消息体做深度降敏（messages 的字符串 content；tool 消息内容也降敏——历史工具
// 结果正是长串重灾区；tool_calls 参数不动，避免破坏工具调用的 JSON）
// R14：兼容 Anthropic blocks 数组（[{type:'text',text:'…'}]）——对 text 块降敏
function desensitizeBodyMessages(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || !Array.isArray(body.messages)) return body;
  let changed = false;
  const msgs = body.messages.map((m) => {
    if (!m) return m;
    if (typeof m.content === 'string') {
      const d = desensitizeLongTokens(m.content);
      if (d !== m.content) { changed = true; return { ...m, content: d }; }
      return m;
    }
    if (Array.isArray(m.content)) {
      let bc = false;
      const blocks = m.content.map((b) => {
        if (b && b.type === 'text' && typeof b.text === 'string') {
          const d = desensitizeLongTokens(b.text);
          if (d !== b.text) { bc = true; return { ...b, text: d }; }
        }
        return b;
      });
      if (bc) { changed = true; return { ...m, content: blocks }; }
    }
    return m;
  });
  return changed ? { ...body, messages: msgs } : body;
}

// R9c：Responses 协议的降敏重试（对应 desensitizeBodyMessages）——对 instructions / input
// 的文本与文本块降敏；function_call 的 arguments（JSON 结构）不动，避免破坏工具调用。
function desensitizeResponsesBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  let out = body;
  const detach = () => { if (out === body) out = { ...body }; return out; };
  if (typeof body.instructions === 'string') {
    const d = desensitizeLongTokens(body.instructions);
    if (d !== body.instructions) detach().instructions = d;
  }
  if (typeof body.input === 'string') {
    const d = desensitizeLongTokens(body.input);
    if (d !== body.input) detach().input = d;
  } else if (Array.isArray(body.input)) {
    let changed = false;
    const next = body.input.map((it) => {
      if (!it || typeof it !== 'object' || Array.isArray(it)) return it;
      let n = it;
      if (typeof n.content === 'string') {
        const d = desensitizeLongTokens(n.content);
        if (d !== n.content) { n = { ...n, content: d }; changed = true; }
      } else if (Array.isArray(n.content)) {
        const parts = n.content.map((pt) => {
          if (pt && typeof pt === 'object' && !Array.isArray(pt) && typeof pt.text === 'string') {
            const d = desensitizeLongTokens(pt.text);
            if (d !== pt.text) return { ...pt, text: d };
          }
          return pt;
        });
        if (parts.some((pt, i) => pt !== n.content[i])) { n = { ...n, content: parts }; changed = true; }
      }
      if (typeof n.output === 'string') {
        const d = desensitizeLongTokens(n.output);
        if (d !== n.output) { n = { ...n, output: d }; changed = true; }
      }
      return n;
    });
    if (changed) detach().input = next;
  }
  return out;
}

/* ---------------- 上游错误分类（审计修复 P1，本次） ----------------
 * 上游内容拦截（new-api/one-api 的"疑似密钥泄露"过滤）：换一家供应商 + R9c 降敏重试**确实可能成功**，
 * 这是有意保留的 failover 行为。
 */
const CONTENT_BLOCK_RE = /sensitive\s*words|content[-_]blocked|content_blocked/i;

/**
 * 404 的细分特征（审计补充）：只有**明确指向模型**的 404（模型不存在/不支持/无权限）
 * 才算确定性错误、终止 failover；其余 404（路由不存在：某些供应商没有 /responses 之类
 * 的端点，返回通用 Not Found 或空体）仍换下一家——否则"Codex 仿真"用户会被优先级最高
 * 的那家直接打死。判不出来时按"路由不存在"处理（保守，保持旧行为）。
 */
const MODEL_MISSING_RE = /model[^.\n]{0,60}(not\s+found|does\s+not\s+exist|doesn'?t\s+exist|not\s+exist|unsupported|unknown|invalid|no\s+access|permission|不存在|不支持)/i;

/**
 * 404 的第二种细分（2026-09-11 实测补充）：**整条路由都没实现**。
 * 实测证据：new-api / one-api 系上游只实现了 `POST /v1/responses`（生成），对 Responses
 * 资源子路由一律回 `{"error":{"message":"Invalid URL (GET /v1/responses/resp_…)"}}`。
 * 这与"资源确实不存在/已过期"是两件不同的事：前者重试、换供应商、等一会儿都不会好，
 * 是供应商能力缺失。网关据此给出可操作的提示，而不是笼统地说"可能被删了"。
 */
const ROUTE_MISSING_RE = /invalid\s+url|not\s+implemented|unsupported\s+(method|route|endpoint|operation)|no\s+such\s+route|method\s+not\s+allowed|cannot\s+(get|post|delete|put)|unknown\s+(method|endpoint|route)/i;

/** 确定性 4xx → 回给客户端的状态码（只映射到这几个"语义明确且不泄露上游信息"的状态码）。 */
/**
 * 「**这家**没有这个模型」——与"请求本身有错"必须区分开（2026-09-23 实测事故）。
 * 现场：amd 回 400 `Requested model DeepSeek-V4.1-Flash not supported`，旧实现把它当确定性
 * 4xx **终止 failover**，用户直接拿到 400 —— 而同一逻辑模型在 workbuddy/cline 上完全可用。
 * 判据（都取自实测形态，措辞会变，故覆盖多种）：
 *   · "Requested model X not supported"        （amd，400；注意是 not supported 不是 unsupported）
 *   · "Model X is not available" / model_not_found（amd，404）
 *   · "unsupported model" / "model not offered" / "does not offer this model"
 * 只用于**继续 failover**，不用于判定"整个请求无解"。
 */
const MODEL_UNSUPPORTED_BY_PROVIDER_RE = /requested\s+model[^\n]{0,120}?not\s+supported|model[^\n]{0,60}?is\s+not\s+available|model_not_found|unsupported\s+model|model\s+not\s+(?:offered|supported|found)|does\s+not\s+(?:offer|support)[^\n]{0,40}?model|is\s+not\s+available\s+in\s+your\s+(?:region|country|area|location)|not\s+available\s+in\s+your\s+(?:region|country|area|location)|(?:region|country|area)[-_\s]?(?:not\s+supported|restricted|blocked)|not\s+available\s+(?:for|on|in)\s+your\s+(?:plan|tier|subscription|account\s+level)|not\s+available\s+in\s+(?:the\s+)?(?:current\s+)?(?:token\s+)?(?:plan|tier|subscription)|only\s+available\s+via\s+[^\n]{0,40}?(?:product\s+surfaces?|official\s+client|desktop\s+app)|不提供[^\n]{0,20}?模型|模型[^\n]{0,20}?不支持|(?:地区|区域)[^\n]{0,10}?(?:不支持|不可用|受限)/i;

/**
 * ── 工具调用可观测性（2026-10-13 加）─────────────────────────────────────
 *
 * 起因：用户报"调用 API 时输出被截断"，截图里客户端把 DeepSeek 的**原生工具标记**
 * 当正文显示出来了（`<|DSML|invoke name="">…`）。而排查时发现：
 *   · 引擎里**完全没有** DSML 相关处理；
 *   · 日志里 `tool_calls` / `tool_use` / `arguments` **零命中** ——
 *     成功响应的 body 不落盘，工具翻译过程一行都不记。
 * 于是"上游没给结构化 tool_calls"与"网关把 tools 丢了"这两种**修法完全不同**的原因
 * 在日志上无法区分。这里补上最小可观测集：**发了几个工具**、**响应里有没有 DSML 标记**。
 */
const DSML_MARKER_RE = /<\s*\|\s*DSML\s*\|/i;

/** 每个供应商最多每 30 秒报一次 DSML，避免刷屏（一个流里可能有几十个分片命中） */
const dsmlReportedAt = new Map();
/** 工具指纹同样限频 */
const toolReportedAt = new Map();

/**
 * 记录本次请求向上游声明的工具（数量 + 名字），便于分辨"网关有没有把 tools 传下去"。
 *
 * 2026-10-20：工具数动辄几百，只打前 12 个名字没法判断**来源**。改成：
 *   · 前 12 个名字（保留原有可读性）
 *   · **按前缀分组计数** —— `mcp__<server>__*` 归到 `mcp__<server>` 一组，
 *     内置工具各自成组。一眼就能看出这几百个工具是客户端自带的内置工具，
 *     还是某个 MCP 服务器贡献的 —— 这正是"配置残留 vs 客户端自带"的分水岭。
 */
function noteToolFingerprint(providerId, body) {
  try {
    const tools = body && Array.isArray(body.tools) ? body.tools : null;
    if (!tools || !tools.length) return;
    const now = Date.now();
    if (now - (toolReportedAt.get(providerId) || 0) < 30000) return;
    toolReportedAt.set(providerId, now);
    const nameOf = (t) => (t && (t.name || (t.function && t.function.name))) || '?';
    const names = tools.slice(0, 12).map(nameOf);
    // 按前缀分组：mcp__srv__toolx → mcp__srv；其它 → 各自成组（内置工具）
    const groups = new Map();
    for (const t of tools) {
      const n = nameOf(t);
      const m = /^(mcp__[^_]+(?:__)?)/i.exec(n);
      const key = m ? m[1].replace(/__$/, '') : n;
      groups.set(key, (groups.get(key) || 0) + 1);
    }
    const top = [...groups.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10)
      .map(([k, v]) => `${k}×${v}`)
      .join(', ');
    log(`[tools] ${providerId}: 向上游声明 ${tools.length} 个工具`
      + `（${names.join(', ')}${tools.length > 12 ? ' …' : ''}）`
      + `｜分组：${top}${groups.size > 10 ? ` …共 ${groups.size} 组` : ''}`);
  } catch (_) { /* 观测失败绝不影响转发 */ }
}

/**
 * 检测文本里是否出现 DSML 标记 —— 出现即说明**上游没有把它解析成结构化 tool_calls**，
 * 而是当纯文本回了。这不是网关能"翻译"的东西（网关只能原样转发），但**必须留痕**，
 * 否则用户看到的就是一段乱码正文，而日志里什么都没有。
 */
function noteDsml(text, providerId, where) {
  try {
    if (typeof text !== 'string' || !text) return;
    if (!DSML_MARKER_RE.test(text)) return;
    const now = Date.now();
    if (now - (dsmlReportedAt.get(providerId) || 0) < 30000) return;
    dsmlReportedAt.set(providerId, now);
    const i = text.search(DSML_MARKER_RE);
    log(`[DSML] ${providerId}（${where}）：响应正文里出现 DeepSeek 原生工具标记`
      + ` —— 上游**没有**把它解析成结构化 tool_calls，客户端会把它当正文显示。`
      + ` 片段：${maskSecrets(text.slice(Math.max(0, i - 20), i + 80))}`);
  } catch (_) { /* 忽略 */ }
}

/** 从 Anthropic 形状的 message 里取出所有 text 块，逐个查 DSML */
function noteDsmlFromMessage(msg, providerId, where) {
  try {
    const blocks = msg && Array.isArray(msg.content) ? msg.content : null;
    if (!blocks) return;
    for (const b of blocks) if (b && b.type === 'text') noteDsml(b.text, providerId, where);
  } catch (_) { /* 忽略 */ }
}


/* ── DSML 解析（2026-10-13）────────────────────────────────────────────────
 *
 * 背景：DeepSeek 系模型在**未拿到结构化 tools 定义**（或上游中转没做解析）时，
 * 会把工具调用写成自己原生的文本标记回给上游：
 *
 *   <|DSML|calls>
 *   <|DSML|invoke name="run_shell">
 *   <|DSML|parameter name="cmd">rm -rf x</|DSML|parameter>
 *   </|DSML|invoke>
 *   </|DSML|calls>
 *
 * 实测（用户报"输出被截断"）：上游把这段当 **content 纯文本**返回，网关原样转发，
 * 客户端把标记当正文显示成乱码 —— 工具也不会执行。
 *
 * 这里做两件事：
 *   · 非流式：把完整标记**转成真正的 tool_use 块**（工具能正常执行）；
 *   · 流式  ：至少把标记**从正文里剔除**（不再显示乱码）并大声记日志。
 *     流式不构造 tool_use 是**已知限制**：需要在跨分片缓冲里重建块索引与
 *     toolCallSlot 状态机，风险高于收益，留待单独一版。
 *
 * ⚠ 标记两侧可能是半角 | 或全角 ｜，标记内可能有空白（不同上游清洗程度不同），
 * 所以正则一律容忍空白。解析失败时**原样返回**（宁可显示乱码，也不能吞掉正文）。
 */
const DSML_ANY_RE = /<\s*[|｜]\s*DSML\s*[|｜]/i;
const DSML_CALLS_RE = /<\s*[|｜]\s*DSML\s*[|｜]\s*calls\s*>([\s\S]*?)<\s*\/\s*[|｜]\s*DSML\s*[|｜]\s*calls\s*>/gi;
const DSML_INVOKE_RE = /<\s*[|｜]\s*DSML\s*[|｜]\s*invoke\s+name\s*=\s*"([^"]*)"\s*>([\s\S]*?)<\s*\/\s*[|｜]\s*DSML\s*[|｜]\s*invoke\s*>/gi;
const DSML_PARAM_RE = /<\s*[|｜]\s*DSML\s*[|｜]\s*parameter\s+name\s*=\s*"([^"]*)"\s*>([\s\S]*?)<\s*\/\s*[|｜]\s*DSML\s*[|｜]\s*parameter\s*>/gi;

/** DSML 参数值：文本 → 尽可能还原成 JSON 标量（审计 s11 中）。
 *
 * 上游把工具调用写成 DSML 文本时，`<parameter name="count">3</parameter>` 里的 `3` 是**字符串**。
 * 直接 `String(...)` 原样塞进 args，客户端按 tool schema（`count: integer`）校验就会失败，
 * 或把 `true` 当字符串真值用（`"false"` 是 truthy）。这里只还原**能无损解析**的标量：
 * JSON.parse 成功且结果是 number/boolean/null 才用类型值，否则保留（trim 后的）原文。
 * 注意 `0012` 会被 JSON.parse 拒绝 → 保留字符串，不丢前导零。 */
function dsmlParamValue(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (s === 'null') return null;
  if (/^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?$/.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return n;
  }
  return s;
}

/** 从一段（可能含多个 invoke 的）DSML 正文里解析出调用列表 */
function parseDsmlInvokes(body) {
  const calls = [];
  DSML_INVOKE_RE.lastIndex = 0;
  let m;
  while ((m = DSML_INVOKE_RE.exec(body)) !== null) {
    const name = String(m[1] || '').trim();
    if (!name) continue;                       // 无名调用无法执行，跳过
    const args = {};
    DSML_PARAM_RE.lastIndex = 0;
    let p;
    while ((p = DSML_PARAM_RE.exec(m[2] || '')) !== null) {
      const k = String(p[1] || '').trim();
      if (!k) continue;
      args[k] = dsmlParamValue(p[2]);
    }
    calls.push({ name, args });
  }
  return calls;
}

/**
 * 解析文本里的**完整** DSML 调用块。
 * @returns {{ text: string, calls: Array<{name:string,args:object}> }}
 *   text = 去掉标记后的剩余正文；calls = 解析出的调用（无完整块时为空数组）
 */
function parseDsmlToolCalls(text) {
  const src = String(text == null ? '' : text);
  if (!DSML_ANY_RE.test(src)) return { text: src, calls: [] };
  const calls = [];
  const cleaned = src.replace(DSML_CALLS_RE, (_all, body) => {
    for (const c of parseDsmlInvokes(body)) calls.push(c);
    return '';
  });
  if (!calls.length) return { text: src, calls: [] };   // 没解析出调用 → 原样返回，别吞正文
  return { text: cleaned.trim(), calls };
}

/**
 * 流式过滤器：跨分片处理 DSML。
 *
 * 关键点是**后缀保留**：一个标记可能被切成 '<|DSM' / 'L|calls>' 两片，
 * 若第一片直接发给客户端，标记就会漏出去。所以遇到"未闭合的 '<…' 尾巴"时先扣住不发，
 * 等下一片到来再判断（最多扣 40 字符，不会无限缓冲）。
 */
const dsmlStreamState = new WeakMap();
function dsmlStreamFeed(res, chunk) {
  let st = dsmlStreamState.get(res);
  if (!st) { st = { buf: '' }; dsmlStreamState.set(res, st); }
  st.buf += String(chunk == null ? '' : chunk);

  const out = { text: '', calls: [] };
  // 反复处理：缓冲里可能有多个完整块
  for (;;) {
    const parsed = parseDsmlToolCalls(st.buf);
    if (parsed.calls.length) {
      for (const c of parsed.calls) out.calls.push(c);
      st.buf = parsed.text;
      continue;
    }
    break;
  }
  // ① 未闭合的 calls 块 → **整段扣住**（2026-10-13 实测修）：
  // 分片 2 是 '<|DSML|calls> <|DSML|invoke name="run_shell">' —— 块开了、还没闭合。
  // 旧实现只扣"未闭合的 <"，而这段尾部含 '>' → 判定可发出 → 整个标记漏给客户端。
  // ⚠ 必须设上限：上游若永不闭合，无上限扣留会把后面的正文一起吞掉。
  const openM = st.buf.search(/<\s*[|｜]\s*DSML\s*[|｜]\s*calls\s*>/i);
  if (openM >= 0) {
    const closed = /<\s*\/\s*[|｜]\s*DSML\s*[|｜]\s*calls\s*>/i.test(st.buf.slice(openM));
    if (!closed && st.buf.length - openM <= 8000) {
      out.text = st.buf.slice(0, openM);
      st.buf = st.buf.slice(openM);
      return out;
    }
  }
  // ② 后缀保留：扣"看起来还没闭合的 <"尾巴（标记可能被切成 '<|DSM' / 'L|calls>'），其余全部发出
  const lt = st.buf.lastIndexOf('<');
  if (lt >= 0 && st.buf.length - lt <= 40 && !st.buf.slice(lt).includes('>')) {
    out.text = st.buf.slice(0, lt);
    st.buf = st.buf.slice(lt);
  } else {
    out.text = st.buf;
    st.buf = '';
  }
  return out;
}

/** 流结束时把扣住的残余吐出来（不能吞正文） */
function dsmlStreamFlush(res) {
  const st = dsmlStreamState.get(res);
  if (!st || !st.buf) return '';
  const rest = st.buf;
  st.buf = '';
  return rest;
}

/** 把 Anthropic message 里的 DSML 文本块换成真正的 tool_use 块；返回转换个数 */
function applyDsmlToAnthropicMessage(msg) {
  try {
    if (!msg || !Array.isArray(msg.content)) return 0;
    let converted = 0;
    const next = [];
    for (const b of msg.content) {
      if (!b || b.type !== 'text' || typeof b.text !== 'string' || !DSML_ANY_RE.test(b.text)) {
        next.push(b);
        continue;
      }
      const parsed = parseDsmlToolCalls(b.text);
      if (!parsed.calls.length) { next.push(b); continue; }
      if (parsed.text) next.push({ type: 'text', text: parsed.text });
      for (const c of parsed.calls) {
        converted++;
        next.push({
          type: 'tool_use',
          id: 'toolu_dsml_' + Math.random().toString(36).slice(2, 12),
          name: c.name,
          input: c.args,
        });
      }
    }
    if (!converted) return 0;
    msg.content = next;
    msg.stop_reason = 'tool_use';
    return converted;
  } catch (_) { return 0; }
}

/**
 * 「这家不提供这个模型」的**唯一判定**（2026-10-13 收敛）。
 *
 * 起因：同一漏洞在本项目**复发三次** —— 2026-09-23 修 400 侧（amd 事故）、
 * 2026-09-30 补指纹判定、2026-10-13 cline 事故（404 侧）。每次都是"改了一条路径、
 * 另两条漏了"，代码注释里甚至留着"翻译路径当时漏了""这正是三处都要判里漏掉的第三处"。
 * 所以收敛成**唯一判定**，五处调用点必须调它，不许各自 test 正则。
 *
 * 两类都算「供应商侧问题」→ 都继续 failover、都不熔断该家、都不冷却账户：
 *   · MODEL_UNSUPPORTED_BY_PROVIDER_RE：明确的"这家不提供 / 地区套餐受限"；
 *   · 404 + MODEL_MISSING_RE：模型不存在/不支持 —— 在**这家**的语义下同样只是
 *     "这家没有"，不是"请求本身有错"。
 *
 * 为什么 404 也要继续 failover：配置里同一逻辑模型常声明多家，其中一家写错/过期
 * 是常态，正是 failover 存在的意义。实测（cline 桌面版）：deepseek-v4-pro 声明了
 * sensenova + opencode-go 两家，sensenova 回 404 → 旧实现直接终止 → 客户端整轮失败，
 * 而 opencode-go 本可服务。代价只是多打一个 404（快、不计费）。
 */
function isModelUnavailableByProvider(status, detail) {
  const d = String(detail || '');
  if (!d) return false;
  if (MODEL_UNSUPPORTED_BY_PROVIDER_RE.test(d)) return true;
  // new-api / one-api 系（x666、windhub 等分销商）的措辞：
  //   503 {"error":{"message":"No available channel for model deepseek-v4.1-flash under group level3 (distributor)"}}
  // 这句话的意思是**该账号所在分组没有这个模型的渠道**，与凭据、与该家是否健康都无关：
  // 同一家在真实流量里 37 次调用全部成功（走的是分组里有渠道的别的模型）。
  // 旧实现不认这句 → 按 503 计「供应商失败」→ 3 次就熔断整家 2 分钟，
  // 把一个纯模型级问题升级成了整家不可用（实测 2026-11-03）。
  if (/\bno\s+available\s+channel\b/i.test(d) || /\bunder\s+group\b/i.test(d)) return true;
  return Number(status) === 404 && MODEL_MISSING_RE.test(d);
}

/* ---------------- 「这家不提供该模型」的短期记忆（2026-10-29） ----------------
 *
 * 现场（本机 2026-10-29 全天日志，165 次调用）：
 *   sensenova HTTP 403 `model is not available in the current token plan`   ×138
 *   x666      HTTP 503 `model_not_found`                                    ×122
 * 两家都排在 priority=1，也就是**每个请求的第一次尝试**都先撞这两个必然失败的组合，
 * 白花 1–3 秒延迟，一天重复 260 次。旧实现只打一行"若长期如此，请从配置的 models 里移除该映射"，
 * 然后**下一次请求照旧**——把一件机器能记住的事留给用户手工维护配置。
 *
 * 现在的处置刻意选**降级排序**而不是删除候选：
 *   · 删除 = 记忆过期前该家永远不被尝试（用户改好配置/上游补货也发现不了）；
 *   · 降级到队尾 = 好候选先上场；只有其余候选全失败时才轮到它（真到那一步，试一次仍然值得）。
 * 命中"不提供该模型"时记 10 分钟；同一组合再次失败就续期；**一旦成功立刻清除**（自愈）。
 * TTL 可用 env `DSH_GATEWAY_NOT_OFFERED_TTL_MS` 覆盖。
 */
const MODEL_NOT_OFFERED_TTL_MS = (() => {
  const n = Number(process.env.DSH_GATEWAY_NOT_OFFERED_TTL_MS);
  return Number.isFinite(n) && n > 0 ? n : 10 * 60_000;
})();
/** key = `${providerId}\u0000${logicModel}` → 到期时间戳（ms） */
const modelNotOfferedUntil = new Map();
/** 无界增长防护：这是个按"供应商 × 模型"的笛卡尔积，正常只有几十条。 */
const MODEL_NOT_OFFERED_MAX = 2000;

function notOfferedKey(providerId, logicalModel) {
  return String(providerId || '') + '\u0000' + String(logicalModel || '');
}

function markModelNotOffered(providerId, logicalModel) {
  if (!providerId || !logicalModel) return;
  if (modelNotOfferedUntil.size >= MODEL_NOT_OFFERED_MAX) modelNotOfferedUntil.clear();
  modelNotOfferedUntil.set(notOfferedKey(providerId, logicalModel), Date.now() + MODEL_NOT_OFFERED_TTL_MS);
}

function isModelCachedNotOffered(providerId, logicalModel) {
  const k = notOfferedKey(providerId, logicalModel);
  const until = modelNotOfferedUntil.get(k);
  if (!until) return false;
  if (Date.now() >= until) { modelNotOfferedUntil.delete(k); return false; }
  return true;
}

function clearModelNotOffered(providerId, logicalModel) {
  if (!providerId || !logicalModel) return;
  modelNotOfferedUntil.delete(notOfferedKey(providerId, logicalModel));
}

/** 上游 ID（或逻辑名）→ 记一笔"这家没有这个模型"。两条路径共用。 */
function noteModelNotOffered(provider, model) {
  if (!provider || !model) return;
  const logical = logicalModelOf(provider, model);
  if (logical) markModelNotOffered(provider.id, logical);
}

/**
 * 把"先前明确回过不提供该模型"的候选**排到队尾**（不删除，见上面 TTL 说明）。
 * 返回新数组；没有命中记忆时原样返回（引用不变，调用方无需判断）。
 */
function demoteNotOffered(order, logicalModel) {
  if (!Array.isArray(order) || order.length < 2 || !logicalModel) return order;
  const fresh = [];
  const known = [];
  for (const p of order) (isModelCachedNotOffered(p && p.id, logicalModel) ? known : fresh).push(p);
  if (known.length === 0) return order;
  log(`[route] ${logicalModel}: ${known.map((p) => p.id).join('、')} 先前明确回过"这家不提供该模型"`
    + `（记忆 ${Math.round(MODEL_NOT_OFFERED_TTL_MS / 60000)} 分钟）→ 排到最后，不再每轮白试一次`);
  return [...fresh, ...known];
}

/**
 * 一键恢复（2026-10-29 用户需求）：把本进程内所有"自保型"的不可用状态一次性清空。
 *
 * 为什么必须有：概览页「账户池与冷却」只能看不能动。一家被判定成冷却后，用户唯一的出路是
 * **重启整个网关**，或者干等 —— 而最长的一档是 `ACCOUNT_RESTRICTED_COOLDOWN_MS`（12 小时）、
 * 熔断退避上限 30 分钟、模型级冷却同理。现实里最常见的三种起因（上游抽风/刚换好 Key/刚充值）
 * 都不是"等一等"能解决的，用户明明知道"现在能用了"，界面却一点办法都没有。
 *
 * 清哪四类（全是**内存态**，本来重启就会清，所以这个动作的语义 == "不重启地重启一次状态机"）：
 *   · `accountPool`  —— 账户级（credit/session/restricted）+ 模型级（rate）冷却
 *   · `breaker`      —— 供应商级熔断（open / half-open 名额）
 *   · `modelBreaker` —— 模型级熔断
 *   · `modelNotOfferedUntil` —— "这家不提供该模型"的 10 分钟降级记忆
 *   · `outletCooldown` —— 多出口轮换里被判失败的出口
 *
 * ⚠ 刻意**不清** sessionAffinity / responseAffinity：那两个是"缓存热度"（把同一会话粘到
 *   同一家以命中上游 prompt cache），不是"可用性"。清掉不会让谁恢复可用，只会让下一轮白白
 *   换一家、丢掉已经建立的缓存命中 —— 属于"看起来在帮用户，其实在扣钱"。
 *
 * ⚠ 也刻意**不清** breaker 里的 `opens`（连续开闸阶梯）——清表就等于清零，这正是"恢复"的
 *   语义：用户明确说了"我现在要用它"，退避阶梯从头开始才是对的。
 *
 * @returns {{accounts:number, modelAccounts:number, providers:number, models:number, notOffered:number, egress:number}}
 *   被清掉的条目数（**只数真正处于不可用状态的**，用于界面回显"恢复了几个"）
 */
function resetAllCooldowns() {
  const now = Date.now();
  // open 且未到点 / half-open（名额在途）才算"正在拦人"；closed 条目留着只是计数与退避历史
  const blocked = (b) => !!b && (b.state === 'half-open' || (b.state === 'open' && now < (b.openUntil || 0)));
  const counts = { accounts: 0, modelAccounts: 0, providers: 0, models: 0, notOffered: 0, egress: 0 };
  for (const [, st] of accountPool) {
    if (!st || coolEntryUsable(st)) continue;
    if (st.model) counts.modelAccounts += 1;
    else counts.accounts += 1;
  }
  for (const [, b] of breaker) if (blocked(b)) counts.providers += 1;
  for (const [, b] of modelBreaker) if (blocked(b)) counts.models += 1;
  counts.notOffered = modelNotOfferedUntil.size;
  for (const u of outletList) if ((outletCooldown.get(u) || 0) > now) counts.egress += 1;
  accountPool.clear();
  breaker.clear();
  modelBreaker.clear();
  modelNotOfferedUntil.clear();
  outletCooldown.clear();
  return counts;
}

/** 见下方 MODEL_NOT_ON_ENDPOINT_RE：这家有这模型，但不在这个端点上（baseURL 路径写错）。 */
function isEndpointMismatchByProvider(status, detail) {
  const s = Number(status);
  // 只在 4xx 上认：同一句话若出现在 200 的 SSE 错误帧里，语义不同（那是内容拦截那一路）。
  return (s >= 400 && s < 500) && isModelNotOnThisEndpoint(detail);
}

/**
 * 「**这家有这个模型，但不在这个端点上**」——配置里 baseURL 写错了路径（实测 2026-10-14）。
 *
 * 现场（commandcode）：
 *   baseURL = `https://api.commandcode.ai/provider/v1`
 *   上游回 `400 {"error":{"type":"invalid_request_error","message":
 *     "Model \"deepseek/deepseek-v4.1-flash\" is not supported on this endpoint.
 *      Use /provider/v1/chat/completions for OpenAI and OSS models."}}`
 *
 * 它**不是**"请求本身有错"：请求完全合法，是**我们的 baseURL 指到了不对的路由**
 * （OpenRouter 那种多路由网关：`/provider/v1` 与 `/provider/v1/chat/completions`
 * 各自服务的模型集合不同）。旧实现落进"确定性 4xx → 终止 failover"，客户端整轮任务拿到 400 而死 ——
 * 而同一个逻辑模型在配置里还有 8 家候选（x666 / opencode-go / amd / sensenova / cline /
 * nvidia / workbuddy / muyuan.do）本可服务。
 *
 * ⚠ 它也不会被"模型不存在"那条判据覆盖：措辞是 `is not supported on this endpoint`
 * 而不是 `not supported` / `does not offer`，两个正则不相交 ——
 * 实测七个豁免判据（模型缺失 / 路由缺失 / 供应商侧 4xx / 客户端指纹 / 渠道拦截 /
 * 上游损坏 / 内容拦截）**全部不命中**，于是它一路掉进"确定性 4xx"。
 *
 * 处置：继续 failover、**不熔断该家**（配错路径属于配置问题，不是这家坏了），
 * 但日志必须留下上游建议的正确路径 —— 否则用户只看到"这家坏了"，根本不知道该改哪。
 */
const MODEL_NOT_ON_ENDPOINT_RE = /is\s+not\s+supported\s+on\s+this\s+endpoint|not\s+available\s+on\s+this\s+endpoint|is\s+not\s+supported\s+(?:at|by)\s+this\s+(?:endpoint|route)|use\s+\S+\s+for\s+/i;

/**
 * 「这个模型**不能用这条线协议**」—— 与"模型不在这个端点上"（baseURL 指错路由）是两回事：
 * 前者要改的是**逐模型的 `api` 字段**，后者要改的是 baseURL。
 *
 * 2026-11-12 实测事故（用户报 agentrouter 调用报错）：
 *   `400 {"error":{"message":"Function tools with reasoning_effort are not supported for
 *    gpt-6-astra in /v1/chat/completions. To use function tools, use /v1/responses or set
 *    reasoning_effort to 'none'."}}`
 * 触发面很宽：agentrouter 的 `/v1/messages` 收到带 tools 的请求后，**内部**转成
 * `/v1/chat/completions` 并自己塞 reasoning_effort —— 于是客户端明明没要推理，一样 400。
 * 实测该家三款 GPT（gpt-5.6-sol / gpt-6-astra / gpt-6.1-sol）在 `/v1/messages` 上
 * **只要带 tools 就必然 400**，不带 tools 才 200；同一个模型改走 `/v1/responses` 全通
 *（含流式、thinking、tool_use→tool_result 回传）。
 *
 * 旧实现在这里**全部判据都不命中**（`MODEL_MISSING_RE` 要求 "not supported" 前面 60 字符内
 * 出现 model，而这里是 "Function tools with reasoning_effort"），于是掉进
 * 「确定性 4xx → 记为候选失败继续 failover」—— 行为上没错，但日志只说"确定性 4xx"，
 * 用户完全看不出"该把这家这几个模型的 `api` 改成 openai-responses"。
 */
const MODEL_WIRE_UNSUPPORTED_RE = /does\s+not\s+support\s+function\s+tools|function\s+tools\s+(?:are|is)\s+not\s+supported|tools\s+(?:are|is)\s+not\s+supported\s+(?:with|for|in)\s+\S*reasoning|reasoning_effort\s+is\s+not\s+supported|use\s+\/v1\/responses\s+or\s+set\s+reasoning_effort|use\s+\/v1\/responses\s+instead/i;

function isModelWireUnsupported(detail) {
  return MODEL_WIRE_UNSUPPORTED_RE.test(String(detail || ''));
}

function isModelNotOnThisEndpoint(detail) {
  return MODEL_NOT_ON_ENDPOINT_RE.test(String(detail || ''));
}

/**
 * 从这类错误体里抠出上游建议的路径。
 *
 * ⚠ 抠出来的是 **URL 路径**（`/v1/responses`），不是本程序配置里该填的枚举值
 * （`openai-responses`）。两者不是一回事，2026-11-12 审计 M5 就是这条：
 * 日志与客户端文案把 `wireHint` 说成"把该模型的「上游协议」改成 /v1/responses"，
 * 而 `gateway-manager.js:validateConfigText` 的 protocol 白名单**不接受** `/v1/responses`
 * （实测 `protocol:'/v1/responses'` → 保存被拒："供应商 p1 的 protocol 非法"）。
 * 用户照着提示改，改完保存不上，只会更困惑。
 *
 * 所以拆成两个口径：
 *   · `suggestedEndpointHint` → 上游说的 URL 路径，仅用于**日志/诊断**里描述"上游要什么"；
 *   · `wireHintApiValue`       → 落到**配置字段里该填的枚举值**，用于给用户的行动建议。
 */
function suggestedEndpointHint(detail) {
  const m = /use\s+(\/[^\s"'\\]+)/i.exec(String(detail || ''));
  return m ? m[1] : '';
}

/**
 * 把上游建议的 URL 路径翻成本程序配置里合法的 `api` 枚举值。
 * 对应关系与 `wireOfName` / `validateConfigText` 的白名单一致。
 * 认不出就回 `openai-responses`（这类报文全部指向"用 responses 端点"）。
 */
function wireHintApiValue(detail) {
  const p = suggestedEndpointHint(detail).toLowerCase();
  if (p.indexOf('/messages') === 0 || p.indexOf('/v1/messages') === 0) return 'anthropic-messages';
  if (p.indexOf('/chat/completions') >= 0 || p.indexOf('/completions') === 0) return 'openai-chat';
  return 'openai-responses';
}

/**
 * 「**这一发没成，但请求本身没问题**」——上游回了一个**不带任何错误说明**的 4xx。
 *
 * 2026-10-14 实测事故（用户报"调用 deepseek-v4.1-flash 多次报错终止任务"）：
 * opencode-go 回 `400 {"model":"deepseek-v4.1-flash"}` —— 响应体**只有回显的模型名，
 * 没有任何 error/message**。它绕过了全部豁免正则（UPSTREAM_BROKEN_4XX_RE 要
 * "upstream error" 之类字样、MODEL_MISSING_RE 要 "not found/unsupported" 之类字样、
 * PROVIDER_SIDE_4XX_RE 要欠费/额度字样），于是直落"确定性 4xx → 终止 failover"，
 * 客户端整轮任务拿到 400 而死。**同一家同一模型 30 分钟后连续两次成功**（10:08 19.7s、
 * 10:09 5.2s），证明请求侧没有任何问题 —— 这是上游瞬时抽风。
 *
 * 判据刻意保守：**只有"体里没有任何能说明问题的信息"时才算**。也就是说
 * 有 message 的 400 仍然按"确定性 4xx"终止（那才是"你的请求有问题"的可靠信号）。
 * 代价：真·请求有错但上游懒得不给说明时，会多打几家（每家都快、基本不计费）——
 * 远小于"整轮任务被一个上游的抽风打死"。
 *
 * @param {number|string} status 上游 HTTP 状态码
 * @param {string} detail 已脱敏的响应体
 */
function isOpaqueProvider4xx(status, detail) {
  const s = Number(status);
  if (s !== 400 && s !== 422) return false;             // 404 已有专门的模型缺失判据，不在此列
  const d = String(detail || '').trim();
  if (!d) return true;                                   // 空体 4xx
  // 体里有任何"能说明问题"的字段/字样 → 交给既有判据处理，不在这里放行
  if (/error|message|detail|reason|code|invalid|unsupported|not\s+found|exceed|limit|denied|forbidden|missing|required|too\s+(?:long|large)|content|policy|safety/i.test(d)) {
    return false;
  }
  return true;
}

/**
 * 「**你这个客户端不被允许**」——上游在**客户端指纹**维度拒绝了这次请求。
 *
 * 与普通 401/403 的处置**完全相反**，必须单独识别：
 *   · 普通 403（Key 无效/额度）→ 是**账户**的问题，换一把 Key 有意义；
 *   · 指纹 403 → 换 Key、换账户、重试**全都没用**，而且**继续打只会加剧风控**
 *     （在一个已被判定为"非白名单客户端"的 IP 上反复尝试，是最坏的画像行为）。
 *
 * 实测依据：agentrouter 前置的 Aliyun WAF 在**连接层/TLS 层**做指纹校验 ——
 * 同一把 key：OpenAI SDK → 401 `unauthorized client detected`，Anthropic SDK → 200；
 * 甚至 `AsyncAnthropic` 被拒而同步 httpx 放行（判据就是握手本身）。
 * 本程序跑在 Node 上**无法**伪装 ClientHello（无公开 API，需原生绑定），
 * 所以遇到这类拒绝时的正确动作是：**认出它、立刻长熔断该家、停止无谓的账号消耗**。
 */
const CLIENT_FINGERPRINT_RE = /unauthorized\s+client\s+detected|unauthorized_client_error|only\s+available\s+via[^\n]{0,60}?product\s+surface|client\s+(?:is\s+)?not\s+(?:allowed|permitted|recognized|supported)|invalid\s+client|unsupported\s+client|not\s+a\s+(?:supported|recognized)\s+client|客户端[^\n]{0,10}?(?:未授权|不被允许|不支持)/i;

const DETERMINISTIC_4XX_STATUS = { 400: 400, 404: 404, 413: 413, 422: 422 };

/**
 * 「**上游自己坏了**」但被包在 4xx 里回给我们 —— 与"请求本身有错"处置相反，必须继续 failover。
 *
 * 最典型的是 new-api / one-api 系的 `bad_response_status_code`：字面意思就是
 * "我转发出去的那个上游返回了坏状态码"，属于**供应商侧**故障。
 *
 * 实测（2026-10-08，本机真实配置）：`h-e.top`（priority 1）对 `glm-5.3-flash` 回
 * `{"error":{"message":"openai_error","type":"bad_response_status_code",...}}` 的 400，
 * 而 `opencode-go`（priority 3）明明能服务该模型 —— 旧判据把它当"确定性 4xx"终止了 failover，
 * 用户直接拿到 400，后面能用的家一个都没试。
 *
 * 与 `MODEL_UNSUPPORTED_BY_PROVIDER_RE` 同一类修正：**别把供应商侧问题当成请求侧问题**。
 */
const UPSTREAM_BROKEN_4XX_RE = /bad_response_status_code|bad_response|upstream\s+(?:error|request\s+failed|returned)|invalid\s+response\s+from\s+upstream|上游[^\n]{0,10}?(?:错误|失败|异常)/i;

/**
 * WorkBuddy 的**软性风控/渠道拦截** —— 上游明确说"请重发"，**不是**请求本身有错。
 *
 * 实测原文（2026-10-10，本机日志）：
 *   HTTP 400 {"code":11128,
 *             "msg":"Illegal API invocation from an unapproved channel",
 *             "displayMsg":{"en":"Request blocked. Please send it again", ...}}
 *
 * ⚠ 关键在 `displayMsg`：**上游自己要求"Please send it again"** ——
 * 这是**瞬时**拦截（渠道指纹/频率类风控），不是"你的请求参数有问题"。
 *
 * 实测频率：同一个模型 `claude-haiku-5-5` 在 52 次成功里夹了 1 次这个 400（≈2%），
 * 即用户描述的"**不时**报错停止任务"。
 *
 * 旧行为：它落在 `classifyAccountFailure()` 的 `return null`（400 非账户级），
 * 再落进"确定性 4xx"分支 → **终止 failover** → 客户端拿到
 * `400 … the request itself is invalid … failover stopped on purpose`，
 * **Claude Code 的整个任务就此中止** —— 而其实换一家（或同家重发）就能过。
 *
 * 判据用 `11128` 错误码 **或** 文案特征：错误码最稳（文案可能被上游改），
 * 但中转/换皮端点可能改码不改文，所以两者都要认。
 */
const WORKBUDDY_CHANNEL_BLOCK_RE = /"code"\s*:\s*11128|unapproved\s+channel|illegal\s+api\s+invocation|please\s+send\s+it\s+again/i;

/**
 * 「供应商侧」4xx（账号/额度/权限/套餐）——**不是**请求本身有错，而是"这家现在不能给你服务"。
 * 实测事故（2026-09-15）：b.ai 余额为 0 时回 HTTP **400** `credit insufficient balance: balance=0`，
 * 旧实现按"确定性 4xx"终止 failover → 用户明明还有可用的 chiyi-ds，却被欠费的那家直接打死
 * （客户端拿到 400「请求本身无效」，误导排查方向）。
 * 语义上它与 401/403 同类：冷却该家 + 计入熔断 + **继续换下一家**。
 * 注意：必须在"内容拦截"判定之后使用，且不能吞掉真正的客户端错误（参数/size/不可处理）。
 */
const PROVIDER_SIDE_4XX_RE = /credit|balance|insufficient|quota|deposit|billing|unpaid|arrears|recharge|top\s*up|account\s+(?:suspended|disabled|locked|deactivated|banned)|no\s+available\s+(?:channel|quota|balance)|exceeded\s+your\s+(?:current\s+)?quota|not\s+available\s+(?:for|on)\s+your\s+(?:plan|account)|欠费|余额|额度|充值|未开通|无可用(?:渠道|额度)/i;
/** 其中"余额/欠费"类属于长期状态（充值前不会自愈）→ 用长熔断，避免反复打点 */
const PERSISTENT_ACCOUNT_RE = /credit|balance|deposit|billing|unpaid|arrears|欠费|余额|充值|budget\s*pool|quota|额度|预算|套餐/i;

/**
 * 「**限流**被写成了额度/配额措辞」——必须**先于** PERSISTENT_ACCOUNT_RE 判掉。
 *
 * 2026-10-14 实测事故（本机 sensenova 连续 5 天不可用、最后一次成功是 10-09 09:55）：
 * 商汤对 **RPM/TPM 限流**回的是
 *   `429 {"error":{"message":"inference exceeds tpm/rpm limit","type":"rate_limit_error",
 *             "code":"insufficient_quota"}}`
 * 它那句 `insufficient_quota` 命中了 PERSISTENT_ACCOUNT_RE 的 `quota` → 被判成
 * **"长期欠费"→ 该账户冷却 1800 秒**。而它其实是**瞬时限流**，几十秒后就恢复 ——
 * 于是这把 Key 被按"欠费"整整锁 30 分钟，多把 Key 轮流被锁，整家静默失能。
 * （日志实测：key1/key2 各被标 credit 冷却 1800s，随后 `全部账户不可用`。）
 *
 * 判据取自实测形态，两条都要认（文案和错误码都会变）：
 *   · 正文明说是速率/并发限制：tpm / rpm / rate limit / 每分钟 / 并发…
 *   · 商汤的错误码：`insufficient_quota` + `429003`（它们在限流时用这一族码）
 * 只在**同时**是 429 时才这样翻案 —— 真正的欠费 429（余额为 0）正文是
 * `credit insufficient balance: balance=0`，不含速率字样，仍按长期状态处理。
 */
const TRANSIENT_QUOTA_429_RE = /(?:tpm|rpm|rate[\s_-]?limit|per\s+minute|too\s+many\s+requests|并发|每分钟|速率)|"code"\s*:\s*"(?:insufficient_quota|429003)"/i;

/**
 * thinking 回传要求（2026-09-16 实测事故：air-outer / agentrouter）。
 *
 * Claude 的扩展思考语义：请求开了 thinking（或历史里出现过 thinking）时，**带 tool_use 的
 * assistant 轮必须把 thinking 块一起回传**，否则上游回
 *   HTTP 400 {"error":{"message":"The `content[].thinking` in the thinking mode must be
 *   passed back to the API. ..."}}
 * 实测触发条件（见下）与内容无关，**只看结构**：
 *   · assistant 轮里只有 tool_use（或 text+tool_use）→ 400；
 *   · 补一个 thinking 块（哪怕 thinking:'' + signature:''，甚至不带 signature 字段）→ 200。
 * 客户端（pi-ai）在"thinking 无签名"时会把该块降级成普通 text（allowEmptySignature 未开），
 * 于是上游只看到 text+tool_use → 400。两条对应修复：
 *   ① 客户端侧：dsh settings.yaml 的模型加 compat.allowEmptySignature: true（writeDshConfig 写入）；
 *   ② 网关侧：命中该 400 时补空占位 thinking 块重试一次（下面的 withThinkingPlaceholders），
 *      兜住任何未开该开关的客户端。实测 chiyi-ds / amd 等不要求该结构的家接受占位块，无副作用。
 */
const THINKING_PASSBACK_RE = /content\[\]\.thinking|thinking[^.\n]{0,40}must be passed back|thinking mode must be passed back/i;

/**
 * 同一规则的**另一种上游措辞**（2026-09-16 实测补充）：agentrouter 不解释原因，只回
 *   HTTP 500 {"error":{"message":"Upstream rejected the request as invalid","type":"invalid_request_error"}}
 * 实测同一请求体（带 tool_use 的 assistant 轮缺 thinking 块）补空占位后即 200，故该措辞也纳入
 * 补位触发条件。**注意**：该措辞本身很泛，所以只在"确实存在可补位的轮次"
 *（withThinkingPlaceholders 返回非 null）时才真正重试，不会对无关的 500 盲目重发。
 */
const THINKING_REJECTED_GENERIC_RE = /rejected the request as invalid/i;

/**
 * 上游**不支持** extended thinking（与上面"必须回传 thinking"正好相反，2026-09-17 实测）。
 * 形态：客户端按模型声明的推理档位带了顶层 `thinking` 参数，而该家的这个模型不支持：
 *   amd/GLM-5.3-Flash → HTTP 200 + SSE 首事件 error：`"thinking" is not supported for this model.
 *   Remove the "thinking" parameter or use a model that supports extended thinking.`
 * 处理：去掉顶层参数重试一次，并**记住该家**（下次首次就剥掉）；也可显式声明 quirks: ["drop-thinking"]。
 */
const THINKING_UNSUPPORTED_RE = /"thinking"\s+is not supported|thinking\b[^.\n]{0,30}\bnot supported|does not support[^.\n]{0,24}thinking|不支持[^。\n]{0,10}(?:思考|thinking)/i;

/* ==================================================================================
 * 工具调用配对修复（三种协议共用一处）
 *
 * 来源：dsh-our-free-model / dsh-factory-provider 的实战教训（两个项目独立记了同一个坑）：
 *   「缺少对应结果的工具调用在重放时，上游返回 400 invalid_request_error，
 *     此后该会话中的每一次请求都会失败。」
 *
 * 为什么会发生：用户在工具执行到一半时点了「停止」、客户端崩了、或网络断了 ——
 * assistant 轮里已经记下 tool_calls，但对应的 tool_result 从来没写回历史。
 * 这条残缺记录**永久留在会话里**，之后每一轮重放都带着它，于是整条会话报废。
 *
 * 这是网关的天然职责：客户端各修各的，不如在转发前统一修一次；
 * 三种协议（chat / messages / responses）形态不同，但配对语义完全一致。
 * ================================================================================== */

/** 补位用的占位结果：明确说明"结果不可得"，不伪造任何内容。 */
const TOOL_PAIR_PLACEHOLDER = '[tool result unavailable: the call was interrupted before a result was recorded]';

/** 只做配对的**结构性**修复：不编造结果、不改动已有的工具输出。 */

/**
 * chat 协议：`assistant.tool_calls[].id` ↔ 紧邻的 `role:'tool'.tool_call_id`。
 * @returns {{messages:Array, added:number, dropped:number}|null} 无需修复时返回 null。
 */
function repairToolPairingChat(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const out = [];
  let added = 0;
  let dropped = 0;
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || typeof m !== 'object' || Array.isArray(m)) { out.push(m); continue; }
    const calls = Array.isArray(m.tool_calls) ? m.tool_calls.filter((c) => c && typeof c === 'object' && c.id) : [];
    if (m.role !== 'assistant' || calls.length === 0) {
      // 孤儿 tool 消息：没有任何 assistant 轮声明过它 → 上游会 400，丢弃
      if (m.role === 'tool') { dropped += 1; continue; }
      out.push(m);
      continue;
    }
    out.push(m);
    // 收集紧跟其后的连续 tool 消息
    const answered = new Set();
    let j = i + 1;
    while (j < messages.length && messages[j] && typeof messages[j] === 'object' && messages[j].role === 'tool') {
      const tid = String(messages[j].tool_call_id ?? '');
      if (tid && !answered.has(tid)) { answered.add(tid); out.push(messages[j]); }
      else dropped += 1;   // 重复应答 / 无 id
      j += 1;
    }
    // 缺结果的补一条占位，保持"每个 tool_call 必有 tool 应答"
    for (const c of calls) {
      const id = String(c.id);
      if (answered.has(id)) continue;
      out.push({ role: 'tool', tool_call_id: id, content: TOOL_PAIR_PLACEHOLDER });
      added += 1;
    }
    i = j - 1;
  }
  if (added === 0 && dropped === 0) return null;
  return { messages: out, added, dropped };
}

/**
 * Anthropic messages 协议：`assistant.content[type=tool_use].id` ↔ 下一条
 * `user.content[type=tool_result].tool_use_id`。
 * content 既可能是字符串也可能是块数组，两种都要处理。
 * @returns {{messages:Array, added:number, dropped:number}|null}
 */
function repairToolPairingAnthropic(messages) {
  if (!Array.isArray(messages) || messages.length === 0) return null;
  const out = [];
  let added = 0;
  let dropped = 0;
  const declared = new Set();   // 全局已声明的 tool_use id（用于识别孤儿 tool_result）
  for (let i = 0; i < messages.length; i += 1) {
    const m = messages[i];
    if (!m || typeof m !== 'object' || Array.isArray(m)) { out.push(m); continue; }
    const blocks = Array.isArray(m.content) ? m.content : null;

    // ① 孤儿 tool_result：tool_use_id 不在任何已声明的集合里 → 剔除该块
    if (blocks && m.role === 'user') {
      const kept = [];
      let removedHere = 0;
      for (const b of blocks) {
        if (b && typeof b === 'object' && b.type === 'tool_result') {
          const tid = String(b.tool_use_id ?? '');
          if (!tid || !declared.has(tid)) { removedHere += 1; continue; }
        }
        kept.push(b);
      }
      if (removedHere > 0) {
        dropped += removedHere;
        if (kept.length === 0) continue;   // 整条消息只剩被剔的块 → 丢弃整条
        out.push({ ...m, content: kept });
        continue;
      }
    }

    out.push(m);

    // ② assistant 轮：记下声明的 tool_use，并检查紧随的 user 轮是否都给回了结果
    if (!blocks || m.role !== 'assistant') continue;
    const uses = blocks.filter((b) => b && typeof b === 'object' && b.type === 'tool_use' && b.id);
    if (uses.length === 0) continue;
    for (const u of uses) declared.add(String(u.id));

    const next = messages[i + 1];
    const nextBlocks = next && next.role === 'user' && Array.isArray(next.content) ? next.content : null;
    const answered = new Set();
    if (nextBlocks) {
      for (const b of nextBlocks) {
        if (b && typeof b === 'object' && b.type === 'tool_result' && b.tool_use_id) answered.add(String(b.tool_use_id));
      }
    }
    const missing = uses.filter((u) => !answered.has(String(u.id)));
    if (missing.length === 0) continue;
    const filler = missing.map((u) => ({ type: 'tool_result', tool_use_id: String(u.id), content: TOOL_PAIR_PLACEHOLDER }));
    added += filler.length;
    if (nextBlocks) {
      // 把占位块并进紧随的 user 轮（放在最前，保持"结果紧跟调用"的顺序）。
      // ⚠ 审计 s12（高）：旧实现在这里多了一行 `out[out.length - 1] = next;` ——
      //   它把**刚 push 的 assistant 轮覆盖成 user 轮**，于是 assistant(tool_use) 整条消失，
      //   历史里留下两条连续的 user 消息，Anthropic 上游对此**永久 400**
      //   （不是偶发：只要有一条 assistant 调用了工具且结果缺失，该会话此后每一轮都失败）。
      //   同时那条 `i += 1` 让这轮的 tool_result 跳过了 ① 段的孤儿过滤，这里一并做掉。
      const keptBlocks = nextBlocks.filter((b) => {
        if (!b || typeof b !== 'object' || b.type !== 'tool_result') return true;
        const tid = String(b.tool_use_id ?? '');
        if (tid && declared.has(tid)) return true;
        dropped += 1;
        return false;
      });
      const merged = { ...next, content: [...filler, ...keptBlocks] };
      messages[i + 1] = merged;
      out.push(merged);
      i += 1;
    } else {
      // 没有紧随的 user 轮（会话末尾就是一次未完成的调用）→ 补一条
      out.push({ role: 'user', content: filler });
    }
  }
  if (added === 0 && dropped === 0) return null;
  return { messages: out, added, dropped };
}

/**
 * Responses 协议：`input[type=function_call].call_id` ↔ `input[type=function_call_output].call_id`。
 * @returns {{input:Array, added:number, dropped:number}|null}
 */
function repairToolPairingResponses(input) {
  if (!Array.isArray(input) || input.length === 0) return null;
  const seenCalls = new Set();
  const seenOutputs = new Set();
  for (const it of input) {
    if (!it || typeof it !== 'object') continue;
    if (it.type === 'function_call' && it.call_id) seenCalls.add(String(it.call_id));
    if (it.type === 'function_call_output' && it.call_id) seenOutputs.add(String(it.call_id));
  }
  const out = [];
  let added = 0;
  let dropped = 0;
  for (const it of input) {
    if (it && typeof it === 'object' && it.type === 'function_call_output' && it.call_id
      && !seenCalls.has(String(it.call_id))) { dropped += 1; continue; }
    out.push(it);
  }
  const pending = [];
  for (const it of out) {
    if (it && typeof it === 'object' && it.type === 'function_call' && it.call_id) {
      const id = String(it.call_id);
      if (!seenOutputs.has(id)) pending.push(id);
    }
  }
  for (const id of pending) {
    out.push({ type: 'function_call_output', call_id: id, output: TOOL_PAIR_PLACEHOLDER });
    added += 1;
  }
  if (added === 0 && dropped === 0) return null;
  return { input: out, added, dropped };
}

/**
 * 统一入口：按协议分发。返回 null 表示配对完好、无需改动（调用方据此跳过日志）。
 * @param {object} body 请求体（**不改原对象**，返回新的 body）
 * @param {'chat'|'messages'|'responses'} proto
 * @returns {{body:object, added:number, dropped:number}|null}
 */
function repairToolPairing(body, proto) {
  if (!body || typeof body !== 'object') return null;
  if (proto === 'messages') {
    const r = repairToolPairingAnthropic(body.messages);
    if (!r) return null;
    return { body: { ...body, messages: r.messages }, added: r.added, dropped: r.dropped };
  }
  if (proto === 'responses') {
    const r = repairToolPairingResponses(body.input);
    if (!r) return null;
    return { body: { ...body, input: r.input }, added: r.added, dropped: r.dropped };
  }
  const r = repairToolPairingChat(body.messages);
  if (!r) return null;
  return { body: { ...body, messages: r.messages }, added: r.added, dropped: r.dropped };
}

/* ==================================================================================
 * Anthropic 缓存断点自动放置
 *
 * 来源：dsh-factory-provider 的实测 —— 同一段长前缀，不打断点时缓存命中 **0%**，
 * 打好断点后 **99.79%**（首轮写 8919，后两轮读 8919/8934，新增各 15 token）。
 * 计费权重上缓存读 ×0.1、未缓存输入 ×1 —— 这是十倍量级的差别。
 *
 * 什么时候不动：
 *   · 客户端自己带了 cache_control（它有自己的策略，别去覆盖）
 *   · body 太小（低于最小可缓存长度，打了也是白打，还多花一次缓存写入 ×1.25）
 *   · 供应商或全局显式关掉
 * ================================================================================== */

/** Anthropic 单请求最多 4 个断点；多数模型最小可缓存 1024 token（低于它打了也是白打）。 */
const CACHE_BP_MAX = 4;
// ⚠ 单位是 **token** 不是字符：roughTokens() 返回的是字符数/4 的估算值。
// 曾经写成 4096 并直接和 roughTokens 比 —— 6000 字符的 system 只有 1500 token，
// 被误判成"太短"而跳过断点（测试 T=cachebp 抓到的）。
const CACHE_MIN_TOKENS = 1024;

/**
 * 全局默认（`config.cacheBreakpoints`，在 loadConfig 里赋值）。
 * ⚠ 这里必须是**模块级**而不是函数参数：`forward()` 的签名是
 * (provider, upstreamPath, upstreamHeaders, body, res, opts)，**拿不到 cfg** ——
 * 曾经把 cfg 当第三个参数传进去，抛 ReferenceError 被外层 catch 吞掉，
 * 表现成"这家供应商失败"，把一次本来正常的请求变成 503（测试 T=det422 抓到的）。
 */
let CACHE_BREAKPOINT_MODE = 'auto';

/** 被打断点后仍报错的供应商（学习结果）：下次直接跳过，不再白失败一轮。 */
const cacheBpBlocked = new Set();

/** 粗略 token 估算（只用于"值不值得打断点"的门槛判断，不参与计费）。 */
function roughTokens(v) {
  if (typeof v === 'string') return Math.ceil(v.length / 4);
  if (Array.isArray(v)) return v.reduce((n, x) => n + roughTokens(x), 0);
  if (v && typeof v === 'object') return Object.values(v).reduce((n, x) => n + roughTokens(x), 0);
  return 0;
}

/** 该请求里客户端是否自己用了缓存断点。 */
function hasClientCacheControl(body) {
  const scan = (v) => {
    if (Array.isArray(v)) return v.some(scan);
    if (v && typeof v === 'object') return ('cache_control' in v) || Object.values(v).some(scan);
    return false;
  };
  return scan(body && body.system) || scan(body && body.messages) || scan(body && body.tools);
}

/**
 * 在 Anthropic 请求体上放置缓存断点（**返回新对象**）。
 * 位置策略：工具表末尾 → system 末尾 → 倒数第二条消息末尾 → 最后一条消息末尾。
 * 前两个是"稳定前缀"（几乎每轮不变），后两个是"移动前缀"（本轮缓存、下轮命中）。
 * @param {object} body 请求体
 * @param {object} provider 供应商配置（读 provider.cacheBreakpoints 覆盖全局）
 * @returns {{body:object, placed:number}|null} 未放置时返回 null。
 */
function placeAnthropicCacheBreakpoints(body, provider) {
  if (!body || typeof body !== 'object') return null;
  const perProvider = provider && provider.cacheBreakpoints;
  const mode = perProvider !== undefined ? perProvider : CACHE_BREAKPOINT_MODE;
  if (mode === false || mode === 'off') return null;
  if (provider && cacheBpBlocked.has(provider.id)) return null;
  if (hasClientCacheControl(body)) return null;
  if (roughTokens(body) < CACHE_MIN_TOKENS) return null;

  const out = { ...body };
  let placed = 0;
  const mark = () => ({ type: 'ephemeral' });

  // ① 工具表末尾（缓存 tools + 其后的 system）
  if (Array.isArray(out.tools) && out.tools.length > 0 && placed < CACHE_BP_MAX) {
    const last = out.tools[out.tools.length - 1];
    if (last && typeof last === 'object') {
      out.tools = out.tools.slice(0, -1).concat([{ ...last, cache_control: mark() }]);
      placed += 1;
    }
  }
  // ② system 末尾
  if (placed < CACHE_BP_MAX && out.system !== undefined && out.system !== null) {
    if (typeof out.system === 'string') {
      out.system = [{ type: 'text', text: out.system, cache_control: mark() }];
      placed += 1;
    } else if (Array.isArray(out.system) && out.system.length > 0) {
      const last = out.system[out.system.length - 1];
      if (last && typeof last === 'object') {
        out.system = out.system.slice(0, -1).concat([{ ...last, cache_control: mark() }]);
        placed += 1;
      }
    }
  }
  // ③④ 最后两条消息的末尾块（"移动断点"：本轮写、下轮读）
  if (Array.isArray(out.messages) && out.messages.length > 0) {
    const idxs = out.messages.length >= 2 ? [out.messages.length - 2, out.messages.length - 1] : [out.messages.length - 1];
    const msgs = out.messages.slice();
    for (const idx of idxs) {
      if (placed >= CACHE_BP_MAX) break;
      const m = msgs[idx];
      if (!m || typeof m !== 'object') continue;
      if (typeof m.content === 'string') {
        msgs[idx] = { ...m, content: [{ type: 'text', text: m.content, cache_control: mark() }] };
        placed += 1;
      } else if (Array.isArray(m.content) && m.content.length > 0) {
        const last = m.content[m.content.length - 1];
        if (!last || typeof last !== 'object') continue;
        if ('cache_control' in last) continue;   // 已有点（理论上前面已拦，双保险）
        msgs[idx] = { ...m, content: m.content.slice(0, -1).concat([{ ...last, cache_control: mark() }]) };
        placed += 1;
      }
    }
    out.messages = msgs;
  }

  if (placed === 0) return null;
  return { body: out, placed };
}

/* ==================================================================================
 * 按响应体形状判定是不是 SSE（而不是只信 Content-Type）
 *
 * 来源：dsh-our-free-model 的实测 —— 「该车道会在高负载下以 **200 + application/json**
 * 返回完整的 SSE 帧序列」。旧实现依赖 header，于是把整条流当 JSON 读、parse 失败、整轮报废；
 * 更糟的是这个错误对象还带 status:200，会让可用性探测把**完全可用的模型**判成不可路由。
 *
 * 这里先嗅探首块（≤4KB）按形状分流，再把已读字节原样补发 —— 不缓冲、不改变实时性。
 * ================================================================================== */

/** 只看首个非空 token，判定形状。 */
function shapeOfHead(text) {
  const t = String(text || '').replace(/^\uFEFF/, '').replace(/^[\s\r\n]+/, '');
  if (t === '') return 'unknown';
  if (t.startsWith('{') || t.startsWith('[')) return 'json';
  // SSE 的行起始：data: / event: / id: / retry: / 注释行 ":"
  if (/^(?:data|event|id|retry)\s*:/.test(t) || t.startsWith(':')) return 'sse';
  return 'unknown';
}

/* ==================================================================================
 * 解码速度计量（只统计"真正流出正文"的那段时间）
 *
 * 来源：dsh-our-free-model 记录的一次事故 —— 一条实际 ~40 tok/s 的车道被报成 **2941 tok/s**。
 * 原因不在网关，而在分子分母量的不是同一段时间：一次调用计费 422 个输出 token，
 * 其中 291 个是**未流出任何帧**的 reasoning token（它们在第一个可见 token 之前就已生成完毕），
 * 而窗口起点正是那个首 token。
 *
 * 因此这里只做三件事：
 *   ① 首字时刻取**正文**帧（reasoning 帧不算"字"）；
 *   ② 分子剔除未流出的 reasoning token；
 *   ③ 窗口过短时不报速度 —— 宁可留空，也不给一个假数字。
 * ================================================================================== */

const MIN_DECODE_WINDOW_MS = 500;

/** 建一个计量器：喂进上游字节，最后取一次读数。 */
function makeDecodeMeter() {
  return {
    tail: '', firstContentAt: 0, firstByteAt: 0, endAt: 0, usage: null,
    // 审计 s13（高）：直通路径的用量以前只从**尾部 8KB 窗口**里捞。
    // 长响应（尤其收尾帧巨大的 Responses `response.completed`）会把窗口顶掉，
    // 于是 input / cache_read 记成 0 —— 报表看起来"这家没用量"。
    // 这里逐块增量合并（内存恒定，与流长度无关），记账优先用它。
    usageAcc: { inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0, inTokIncludesCache: false },
    usageFlags: { sawPrompt: false, sawInputDetails: false, sawAnthropicCache: false },
    usageSeen: 0,
  };
}

/** 尾部保留窗口：usage 帧可能跨 chunk 到达，保留尾部即可拼出完整 JSON。 */
const DECODE_TAIL_CHARS = 8192;

/**
 * 增量喂入一个上游 chunk。
 * 识别两类帧：正文（content / text_delta）与 usage。
 * 只做字符串扫描，不 JSON.parse 整帧。
 *
 * usage 扫描用**append-only 缓冲 + 游标**（`scanBuf` / `scanPos`）：
 * 旧实现每块都在 `tail + chunk` 上 `exec` 一次，于是**同一个** usage 帧会被反复合并 ——
 * 实测事故：Anthropic 的 message_start 里就带 `output_tokens: 1`，尾帧 message_delta 给出真实的
 * `output_tokens: 50`；只要 message_start 还在 8KB 窗口内，下一块就把它又合并一遍 → 输出恒为 1。
 * 游标保证每个 usage 对象**只合并一次**。内存上界仍是常量（消费过的前缀会丢弃）。
 */
function feedDecodeMeter(meter, chunkText) {
  if (!meter || !chunkText) return;
  // 审计 s13（中）：`firstByteAt` 一直被 `forward()` 的记账读、却从来没人写 → ttfbMs 恒 0。
  if (!meter.firstByteAt) meter.firstByteAt = Date.now();
  const fresh = meter.tail + chunkText;
  // 首字：OpenAI 的 delta.content 有非空值，或 Anthropic 的 text_delta
  if (!meter.firstContentAt) {
    const openaiContent = /"content"\s*:\s*"(?:[^"\\]|\\.)+"/.test(fresh);
    const anthContent = /"type"\s*:\s*"text_delta"/.test(fresh);
    if (openaiContent || anthContent) meter.firstContentAt = Date.now();
  }
  meter.tail = fresh.length > DECODE_TAIL_CHARS ? fresh.slice(-DECODE_TAIL_CHARS) : fresh;

  let buf = (meter.scanBuf || '') + chunkText;
  let pos = meter.scanPos || 0;
  if (pos > buf.length) pos = 0;   // 防御：不该发生
  for (;;) {
    const at = buf.indexOf('"usage"', pos);
    if (at < 0) { pos = buf.length; break; }
    const start = buf.indexOf('{', at);
    if (start < 0) { pos = at; break; }
    let depth = 0;
    let end = -1;
    for (let i = start; i < buf.length; i += 1) {
      const c = buf[i];
      if (c === '{') depth += 1;
      else if (c === '}') { depth -= 1; if (depth === 0) { end = i + 1; break; } }
    }
    if (end < 0) { pos = at; break; }   // 这帧还没收全：下次从这里接着配平
    try {
      const parsed = JSON.parse(buf.slice(start, end));
      meter.usage = parsed;
      if (meter.usageAcc && meter.usageFlags) mergeUsageObject(parsed, meter.usageAcc, meter.usageFlags);
      meter.usageSeen = (meter.usageSeen || 0) + 1;
    } catch { /* 形状异常：跳过这一帧 */ }
    pos = end;
  }
  // 丢弃已消费的前缀（保留 1 字节余量，避免把 `"usage"` 的引号切断）
  if (pos > 65536) {
    buf = buf.slice(pos - 1);
    pos = 1;
  }
  meter.scanBuf = buf;
  meter.scanPos = pos;
}

/**
 * 取读数。返回 null 表示"没有可测量的解码窗口"（调用方应留空而不是编一个数）。
 * 关键：outputTokens 里剔除 reasoning_tokens（它们可能一个帧都没流出）。
 */
function readDecodeMeter(meter, startedAt) {
  if (!meter || !meter.firstContentAt) return null;
  const end = meter.endAt || Date.now();
  const windowMs = end - meter.firstContentAt;
  if (windowMs < MIN_DECODE_WINDOW_MS) return null;
  const u = meter.usage || {};
  const outRaw = Number(u.completion_tokens ?? u.output_tokens ?? 0) || 0;
  const reason = Number((u.completion_tokens_details && u.completion_tokens_details.reasoning_tokens)
    ?? (u.output_tokens_details && u.output_tokens_details.reasoning_tokens) ?? 0) || 0;
  const decodeTokens = Math.max(0, outRaw - reason);
  if (decodeTokens <= 0) return null;
  const tps = decodeTokens / (windowMs / 1000);
  if (!Number.isFinite(tps) || tps <= 0) return null;
  return {
    ttfbMs: meter.firstContentAt - startedAt,
    windowMs,
    decodeTokens,
    reasoningExcluded: reason,
    tps: Math.round(tps * 10) / 10,
  };
}

/** 速度读数的日志片段（无可测窗口时如实说"—"，不编数字）。 */
function decodeMeterText(m) {
  if (!m) return 'ttfb=— decode=—';
  return `ttfb=${m.ttfbMs}ms decode=${m.tps}tok/s(${m.decodeTokens} tok/${m.windowMs}ms`
    + (m.reasoningExcluded > 0 ? `, 已剔除未流出 reasoning ${m.reasoningExcluded}` : '') + ')';
}

/**
 * 给"带 tool_use 但缺 thinking 块"的 assistant 轮补一个空占位 thinking 块。
 * 只做**结构性补齐**：thinking 正文与签名都为空（不伪造推理内容）。
 * @returns {{body:object, repaired:number}|null} 无需修复时返回 null。
 */
function withThinkingPlaceholders(body) {
  if (!body || !Array.isArray(body.messages)) return null;
  let repaired = 0;
  const messages = body.messages.map((msg) => {
    if (!msg || msg.role !== 'assistant' || !Array.isArray(msg.content)) return msg;
    if (msg.content.some((b) => b && (b.type === 'thinking' || b.type === 'redacted_thinking'))) return msg;
    const firstTool = msg.content.findIndex((b) => b && b.type === 'tool_use');
    if (firstTool < 0) return msg;
    const content = msg.content.slice();
    content.splice(firstTool, 0, { type: 'thinking', thinking: '', signature: '' });
    repaired++;
    return { ...msg, content };
  });
  return repaired ? { body: { ...body, messages }, repaired } : null;
}

/**
 * 确定性 4xx 的客户端文案：**不回显上游错误体原文**（防泄露上游信息/供应商指纹），
 * 只说明"请求本身有问题 + 已停止 failover（重发给别家不会有帮助）"。
 */
/**
 * "全部候选都失败"时回给客户端的文案。
 *
 * ⚠ 2026-10-19：旧文案**恒说** `failover stopped on purpose (re-sending the same request to
 * other providers would not help)` —— 这句话在两种情形下都是**错的**，而且会把用户引向
 * 错误方向（以为是请求本身的问题，实际是**预算被慢候选吃光、后面几家没机会上场**）：
 *
 *   用户现场贴回的报错：
 *     `upstream provider "opencode" rejected model "deepseek-v4.1-flash" with HTTP 400 —
 *      the request itself is invalid …; failover stopped on purpose`
 *   而日志显示的真实经过是：
 *     opencode 400（8.5s）→ amd 超时（66s）→ **总预算 120s 用尽，另 2 家一次都没试**
 *     → 回最后一次确定性 4xx（就是 opencode 那个）。
 *   紧接着的下一次请求就成功了（commandcode 200）—— 说明"再发给别家没用"完全不成立。
 *
 * 现在按实际原因分两路措辞，并把"试了几家/共几家"讲出来，让用户知道该调什么。
 *
 * @param {object} [info] {budgetExhausted, tried, total, budgetMs}
 */
/**
 * 这次发往上游的请求里**是否带图片**（只看本轮 body，不做历史推断）。
 *
 * 与 {@link imageBlockStats} 的区别：那个函数服务路由（要区分"本轮/历史"），
 * 这个只回答"失败要不要按'可能不收图'来措辞"，因此复用它的块判定即可 ——
 * 但注意 body 可能已经在 `bodyForProvider` 里被映射过，这里按原样扫一遍最稳。
 */
function hasImageRequest(body) {
  try {
    return imageBlockStats(body).total > 0;
  } catch {
    return false;
  }
}

/**
 * 上游回了 5xx 但**响应体是空的**时的可诊断文案（2026-12-03，借鉴 OFM 的
 * `emptyBodyFailure`）。
 *
 * 为什么需要：空 body 的 5xx 是最没有信息量的失败形态 —— 日志里只有
 * `upstream x HTTP 502: `（冒号后面什么都没有），客户端拿到的是泛化的
 * "all providers are unavailable"。用户由此只能猜，而实际成因集中在三类，
 * 每一类的处置都不同：
 *   ① 中转/网关自己挂了（它前面那层 5xx，body 被吞）：重试或换家；
 *   ② 该家不支持这次请求的**内容形态**——最常见的是**图片**：很多中转在前面
 *      收下了 `image_url`，转发给后端纯文本模型时才炸，且炸在自己内部、body 为空；
 *   ③ 该家对**这个模型**根本不通（模型名写错/下架），前置路由层直接 502。
 *
 * ⚠ 措辞里**不能**出现 `insufficient_quota` / `rate limit` / `unauthorized` 这类
 *   关键词：这段文本会进入 `classifyAccountFailure` 与若干正则的判定路径
 *   （额度误判成限流、限流误判成欠费都是踩过的坑），凭空造出来的措辞会把
 *   一个"上游挂了"变成"账户欠费"。
 *
 * @param {number} status 上游 HTTP 状态码
 * @param {boolean} imageContent 本次请求是否含图片
 */
function emptyBodyFailure(status, imageContent) {
  const code = Number(status) || 0;
  const bits = [`the upstream answered HTTP ${code} with an empty body`];
  if (imageContent) {
    bits.push('this request carried image content, and the model behind the upstream may not accept '
      + 'vision input — the gateway accepted it and the upstream failed after forwarding '
      + '(map this model to a vision-capable upstream id, or remove the images)');
  }
  if (code === 502 || code === 503 || code === 504) {
    bits.push('that usually means the upstream (or the reverse proxy in front of it) is down, '
      + 'overloaded, or timing out before it could produce any bytes');
  } else if (code >= 500) {
    bits.push('that usually means the upstream crashed or its router rejected the request '
      + 'before it reached the model (check the model id / upstream protocol in the provider settings)');
  }
  bits.push('a retry, or another provider for the same model, will often succeed — '
    + 'the gateway itself saw no error body to quote');
  return bits.join(' — ');
}

function stopFailoverMessage(providerId, model, upstreamStatus, info) {
  // wireUnsupported（2026-11-12，agentrouter 事故）：上游明说"这个模型在这条线协议上不收
  // tools+推理"。这句话若被翻译成"你的请求参数可能有问题"，用户会去翻自己的请求体 ——
  // 而真正的处置是**改供应商配置里该模型的「上游协议」**。措辞必须指过去。
  const wireHint = info && info.wireUnsupported ? String(info.wireHint || 'openai-responses') : '';
  // 空 body 的 5xx（2026-12-03）：见 emptyBodyFailure 的说明。放在最前面判定：
  // 它比下面那句泛化的"请求参数可能有问题"精确得多，且此时**确实没有**上游原文可引用。
  const emptyBody = !!(info && info.emptyBody && upstreamStatus >= 500);
  const hint = emptyBody
    ? emptyBodyFailure(upstreamStatus, !!info.imageContent)
    : wireHint
    ? `this provider does not accept tools + reasoning on the current endpoint for this model — `
      + `set this model's upstream protocol to ${wireHint} in the provider settings `
      + `(or disable reasoning), then retry`
    : upstreamStatus === 404
      ? 'the provider does not offer this model'
      : 'the request itself may be invalid (parameters / size / context length) — check the gateway log for the upstream detail';
  const bits = [`upstream provider "${providerId}" rejected model "${model}" with HTTP ${upstreamStatus}`, hint];
  if (info && info.budgetExhausted) {
    const secs = Math.round(Number(info.budgetMs || 0) / 1000);
    const tried = Number(info.tried || 0);
    const total = Number(info.total || 0);
    bits.push(`⚠ this request was cut short by the ${secs}s total budget after trying ${tried} of ${total} providers`
      + ' — the remaining providers were never attempted, so a retry may well succeed'
      + ' (raise requestBudgetMs in the gateway config, or lower the slow providers\' timeoutMs)');
  } else {
    bits.push('every configured provider was attempted and failed');
  }
  bits.push('See the gateway log for details.');
  return bits.join(' — ');
}

/* ---------------- 内容拦截诊断 dump（审计修复 P3，本次） ----------------
 * 旧版：内容拦截时**无条件**写 logs/dump/blocked-<Date.now()>.json（永不清理 → 无界增长），
 * 且摘要里 longTokens.head 记录原始长串的**前 20 字符**（可能是真密钥前缀）。
 * 现在：① 缺省不落盘，只有 DSH_GATEWAY_DUMP_BLOCKED=1 或 DSH_GATEWAY_DUMP_DIR=<dir> 才写；
 *       ② 目录内只保留最近 DUMP_KEEP_FILES 个 blocked-*.json，超出删最旧；
 *       ③ longTokens 只记 {len, kind}，不记任何原文前缀。
 */
const DUMP_KEEP_FILES = 20;

/** 内容拦截 dump 目录；未显式开启时返回 null（缺省不落盘）。 */
function blockedDumpDir() {
  const explicit = String(process.env.DSH_GATEWAY_DUMP_DIR || '').trim();
  if (explicit) return explicit;
  if (process.env.DSH_GATEWAY_DUMP_BLOCKED === '1') return path.join(path.dirname(LOG_PATH), 'dump');
  return null;
}

/** 长串类型（诊断用；绝不记录原文）。 */
function longTokenKind(s) {
  if (/^[0-9a-f]+$/i.test(s)) return 'hex';
  if (/^[0-9]+$/.test(s)) return 'digits';
  if (/^[A-Za-z0-9_-]+$/.test(s)) return s.includes('-') ? 'slug' : 'alnum';
  return 'opaque';
}

/** 保留策略：目录内按 mtime（同秒用文件名兜底）保留最近 keep 个匹配文件，其余删除。 */
function pruneDumpDir(dir, nameRe, keep) {
  try {
    const rows = fs.readdirSync(dir)
      .filter((f) => nameRe.test(f))
      .map((f) => {
        const p = path.join(dir, f);
        let mtime = 0;
        try { mtime = fs.statSync(p).mtimeMs; } catch { /* 忽略：并发删除等 */ }
        return { p, f, mtime };
      })
      .sort((a, b) => (b.mtime - a.mtime) || (a.f < b.f ? 1 : -1));
    for (const r of rows.slice(keep)) {
      try { fs.unlinkSync(r.p); } catch { /* 忽略 */ }
    }
  } catch { /* 目录不存在/无权限：不影响服务 */ }
}

function writeBlockedDump(provider, status, body) {
  const dir = blockedDumpDir();
  if (!dir) return;                                  // 缺省不落盘（旧版无条件写，导致 logs/dump 无界增长）
  try {
    fs.mkdirSync(dir, { recursive: true });
    const digest = {
      at: localStamp(), provider: provider.id, status,
      model: body && body.model, stream: !!(body && body.stream),
      reasoning_effort: body && body.reasoning_effort,
      thinking: body && body.thinking,
      hasTools: Array.isArray(body && body.tools) ? body.tools.length : 0,
      msgCount: Array.isArray(body && body.messages) ? body.messages.length : 0,
      totalChars: Array.isArray(body && body.messages)
        ? body.messages.reduce((n, m) => n + (typeof m.content === 'string' ? m.content.length : 0), 0)
        : 0,
      longTokens: Array.isArray(body && body.messages)
        ? body.messages.flatMap((m) => {
            const t = typeof m.content === 'string' ? m.content : '';
            // 找出 ≥32 位连续非空白字符段（疑似 hash/key/随机串）
            const re = /[^\s，。；：！？、,.;:!?'"()\[\]{}<>\/\\|=+*^$#@~`]{32,}/g;
            const hits = [];
            let mm; let cnt = 0;
            // 只记长度与类型：旧版记 head=原文前 20 字符（可能是真密钥前缀）
            while ((mm = re.exec(t)) && cnt < 8) { hits.push({ len: mm[0].length, kind: longTokenKind(mm[0]) }); cnt++; }
            return hits;
          }).slice(0, 20)
        : [],
    };
    const tag = String(provider.id).replace(/[^A-Za-z0-9_.-]/g, '_');   // 防 provider id 里的路径字符
    const f = path.join(dir, `blocked-${Date.now()}-${tag}.json`);
    fs.writeFileSync(f, JSON.stringify(digest, null, 2), 'utf8');
    log(`[dump] 被拦请求摘要 -> ${f}`);
    pruneDumpDir(dir, /^blocked-.*\.json$/i, DUMP_KEEP_FILES);
  } catch (_) { /* dump 失败不影响服务 */ }
}

/** Forward to one provider.
 *  返回值契约（审计修复 P1，本次）：
 *    true             → 响应已写回客户端
 *    false            → 本次失败但**可以**继续 failover（网络错/5xx/401/403/429/内容拦截）
 *    {stop:{status,upstreamStatus}} → 确定性 4xx：**立即终止**该模型的 failover 循环，由调用方
 *                        按 status 回复客户端（旧版把 400/404 也当"可切换"，同一个错误请求被
 *                        原样重发给每一家供应商 = N 倍计费 + N 倍风控）。
 */
/* ================= 用量记录（2026-10-12，使用记录页的数据基础） =================
 *
 * 背景：引擎**一直**在解析 token（45 处，为了翻译给客户端），但**用完即弃** ——
 * `[call]` 日志只有 model/provider/状态/耗时，`[decode]` 只有输出 token 数。
 * 于是"每日调用统计 / 按供应商统计 / 缓存命中率"一个都算不出来。
 *
 * 现在每次调用收尾追加一行 JSONL 到 `<logs>/usage/YYYY-MM-DD.jsonl`，按天分文件。
 * 刻意**只记 token、不记费用**（用户选择：不算钱，省掉价格表的维护）。
 *
 * 两条硬约束：
 *   ① **绝不能影响转发**：任何异常都被吞掉（统计是旁路，不是关键路径）；
 *   ② 只记**结构化的数字**，不记请求/响应正文（体积可控，也不碰隐私）。
 */
// ── 保留天数必须覆盖界面能选的最长期（2026-10-25 审计）──
//
// 旧值 30，而 `renderer/js/usage.js:226` 的天数按钮是 `[1, 7, 30, 90]`：
// 用户点「90 天」，`src/usage.js` 老老实实按 90 天算 cutoff，但磁盘上超过 30 天的
// 日文件早就被这里删掉了 —— 于是面板显示 90 天的数字，实际只统计到 30 天，
// 而且**界面上没有任何提示**。这与 R10 修掉的 `dumpWorkbuddy11128` 死代码同族：
// 功能承诺了一个范围，实现只给了一半。
//
// 取 90 对齐界面最长期；想更久就设环境变量（同时会超出现有界面能力，
// 属"先存着以后用"，不是错误）。**下调要谨慎**：一旦删掉，历史就是真的没了。
const USAGE_KEEP_DAYS = (() => {
  const n = Number(process.env.DSH_GATEWAY_USAGE_KEEP_DAYS);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 90;
})();

function usageDir() {
  return process.env.DSH_GATEWAY_USAGE_DIR || path.join(path.dirname(LOG_PATH), 'usage');
}

/** 当天的用量文件路径（本地日期，与用户看的"每天"一致） */
function usageFileFor(ts) {
  const d = new Date(ts);
  const day = d.getFullYear() + '-'
    + String(d.getMonth() + 1).padStart(2, '0') + '-'
    + String(d.getDate()).padStart(2, '0');
  return path.join(usageDir(), day + '.jsonl');
}

/** 清理超过保留期的用量文件。按**文件名里的日期**判断，不依赖 mtime。 */
function pruneUsageFiles() {
  try {
    const cutoff = Date.now() - USAGE_KEEP_DAYS * 86400_000;
    for (const f of fs.readdirSync(usageDir())) {
      const m = /^(\d{4})-(\d{2})-(\d{2})\.jsonl$/.exec(f);
      if (!m) continue;
      const t = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).getTime();
      if (t < cutoff) { try { fs.unlinkSync(path.join(usageDir(), f)); } catch { /* 忽略 */ } }
    }
  } catch { /* 目录不存在等：忽略 */ }
}

let usagePrunedAt = 0;

/**
 * 记一次调用。**失败绝不影响服务** —— 整个函数体在 try 里。
 * @param {object} rec {ts, model, provider, endpoint, status, stream, durMs, ttfbMs,
 *                      inTok, outTok, cacheRead, cacheWrite}
 */
function recordUsage(rec) {
  try {
    if (!rec || !rec.model) return;
    const ts = rec.ts || Date.now();
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    fs.mkdirSync(usageDir(), { recursive: true });
    // ── 输入 token 的语义归一化 ──（2026-10-13 审计）
    //
    // 各协议的 input 口径**不一样**，而且**不能无条件相减**：
    //   · OpenAI chat 的 `prompt_tokens`、Responses 的 `input_tokens` **包含**缓存命中
    //     （`*.details.cached_tokens` 是它的子集）→ 要减去才是"非缓存输入"
    //   · Anthropic 的 `input_tokens` **不含**缓存读/写 → 再减一次会变成 0
    //     （实测踩到：直通 anthropic 路径 input_tokens:100 / cache_read:900 → 落盘 inTok=0）
    //
    // 所以由**调用方**声明它给的数是哪种语义（`inTokIncludesCache`），算术只在
    // 这里做一次。落盘口径统一为 Anthropic 语义（inTok = 非缓存输入），于是聚合端恒有：
    //       总输入 = inTok + cacheRead + cacheWrite
    const cacheRead = Math.max(0, Math.round(num(rec.cacheRead)));
    const rawIn = Math.max(0, Math.round(num(rec.inTok)));
    const inTok = rec.inTokIncludesCache ? Math.max(0, rawIn - cacheRead) : rawIn;
    // 字段顺序固定，便于人工 grep；缺省补 0，前端不用到处判 undefined
    const row = {
      ts,
      model: String(rec.model),
      provider: String(rec.provider || ''),
      endpoint: String(rec.endpoint || ''),
      status: String(rec.status || ''),
      stream: rec.stream ? 1 : 0,
      durMs: Math.max(0, Math.round(rec.durMs || 0)),
      ttfbMs: Math.max(0, Math.round(rec.ttfbMs || 0)),
      inTok,
      outTok: Math.max(0, Math.round(num(rec.outTok))),
      cacheRead,
      cacheWrite: Math.max(0, Math.round(num(rec.cacheWrite))),
    };
    fs.appendFileSync(usageFileFor(ts), JSON.stringify(row) + '\n', 'utf8');
    // 每天最多清一次（readdir 不该每请求都跑）
    if (Date.now() - usagePrunedAt > 86400_000) { usagePrunedAt = Date.now(); pruneUsageFiles(); }
  } catch { /* 旁路：统计失败不影响转发 */ }
}

/**
 * 把一个 `usage` 对象**逐字段**合并进 `out`（后出现的非缺省字段覆盖先出现的）。
 *
 * 为什么逐字段而不是"取最后一个对象"：anthropic 流式的 `input_tokens` 在**首帧**
 * message_start、`output_tokens` 在**尾帧** message_delta —— 只取最后一个对象会把
 * 输入 token 和缓存读**全丢成 0**（单元测试当场抓到）。
 * 判据用"键是否存在"而不是"值是否非 0"：上游明确回 0 时要如实采信。
 */
function mergeUsageObject(u, out, flags) {
  if (!u || typeof u !== 'object') return;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  if ('input_tokens' in u) out.inTok = num(u.input_tokens);
  if ('output_tokens' in u) out.outTok = num(u.output_tokens);
  if ('cache_read_input_tokens' in u) { out.cacheRead = num(u.cache_read_input_tokens); flags.sawAnthropicCache = true; }
  if ('cache_creation_input_tokens' in u) { out.cacheWrite = num(u.cache_creation_input_tokens); flags.sawAnthropicCache = true; }
  // OpenAI chat 形状
  if ('prompt_tokens' in u) { out.inTok = num(u.prompt_tokens); flags.sawPrompt = true; }
  if ('completion_tokens' in u) out.outTok = num(u.completion_tokens);
  const d = u.prompt_tokens_details || u.input_tokens_details;
  if (d && typeof d === 'object' && 'cached_tokens' in d) {
    out.cacheRead = num(d.cached_tokens);
    if (u.input_tokens_details) flags.sawInputDetails = true;
  }
  if ('cache_write_tokens' in u) out.cacheWrite = num(u.cache_write_tokens);
}

/**
 * 从**响应尾部窗口**里取用量（直通路径的兜底口径）。
 *
 * 为什么从尾部取：SSE 的 usage 出现在**收尾帧**（anthropic 的 `message_delta`、
 * chat 的 `choices:[] + usage`），而直通路径本来就是字节透明的、不解析整个响应 ——
 * 但为了截断检测已经在滚一个 8KB 尾部窗口（见 `tail`），**顺带解析它零额外成本**。
 *
 * 取**最后一次**出现的 usage：流式里可能有多帧带 usage（前面增量、最后总计）。
 * 两种协议形状都认。
 */
function usageFromTail(text) {
  const out = { inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0, inTokIncludesCache: false };
  if (!text) return out;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  // 这个 inTok 是"含缓存"还是"不含缓存"？
  //
  // ⚠ 按**形状**判定即可，不必知道上游协议：
  //   · 出现 `prompt_tokens`（OpenAI chat）→ 含缓存
  //   · 出现 `input_tokens_details`（Responses）→ 含缓存
  //   · 出现 `cache_read_input_tokens` / `cache_creation_input_tokens`（Anthropic）→ **不含**
  // 剩下的歧义情况（裸 `input_tokens` 且无缓存字段）**无所谓**：
  // 那时 cacheRead 必为 0，"减不减"结果一样。
  let sawPrompt = false;
  let sawInputDetails = false;
  let sawAnthropicCache = false;
  let idx = 0;
  let seen = 0;
  for (;;) {
    const at = text.indexOf('"usage"', idx);
    if (at < 0) break;
    const open = text.indexOf('{', at);
    if (open < 0) break;
    // 花括号配对取出这个对象（一层深度计数，够用且便宜）
    let depth = 0; let end = -1;
    for (let i = open; i < text.length; i++) {
      const c = text[i];
      if (c === '{') depth++;
      else if (c === '}') { depth--; if (depth === 0) { end = i; break; } }
    }
    if (end < 0) break;                       // 尾部被截断：这一帧不完整，放弃
    idx = end + 1;
    let u = null;
    try { u = JSON.parse(text.slice(open, end + 1)); } catch { continue; }
    if (!u || typeof u !== 'object') continue;
    seen++;
    // ⚠ 逐字段合并（不是"取最后一个 usage 对象"）：anthropic 的 input_tokens 在首帧、
    // output_tokens 在尾帧，只取最后一个会把输入与缓存读全丢成 0（单元测试当场抓到）。
    // 具体合并规则见 mergeUsageObject（与增量累加器共用同一份实现）。
    {
      const flags = { sawPrompt, sawInputDetails, sawAnthropicCache };
      mergeUsageObject(u, out, flags);
      sawPrompt = flags.sawPrompt;
      sawInputDetails = flags.sawInputDetails;
      sawAnthropicCache = flags.sawAnthropicCache;
    }
  }
  // 判定"这个 inTok 含不含缓存"，交给 recordUsage 做那一次减法。
  // Anthropic 的缓存字段一旦出现就说明是 Anthropic 语义（不含）—— 优先级最高，
  // 因为有的中转会同时挂 prompt_tokens_details 与 cache_read_input_tokens。
  out.inTokIncludesCache = (sawPrompt || sawInputDetails) && !sawAnthropicCache;
  return seen ? out : out;
}

async function forward(provider, upstreamPath, upstreamHeaders, body, res, opts) {
  noteToolFingerprint(provider.id, body);
  const responsesMode = !!(opts && opts.responses);
  // raw 模式（Responses 资源子路由 GET/DELETE/cancel）：无请求体、不做协议翻译、方法可变，
  // 只把上游响应原样流回。有 body 的转发一律走 POST + 翻译路径。
  const rawMode = !!(opts && opts.raw);
  const method = (opts && opts.method) || 'POST';
  // 2026-09-17 修复：SSE「首事件即错误」的偷看块在 **try 块之外**，块内的 `isAnthropicPath`
  // 在那里不可见——引用它会抛 ReferenceError 并被偷看逻辑的 catch 吞掉，等于让该防线静默失效
  //（测试实测：`upstream p1 首事件偷看失败：isAnthropicPath is not defined`）。
  // 因此这里在外层也留一个同义常量，专供 try 块之外的判定使用。
  const isAnthropicWire = upstreamPath === '/messages';
  // 本函数内所有熔断调用都带**同一个**模型作用域（规则 2：模型级冷却）。
  // ⚠ 必须折回**逻辑模型名**：路由筛候选用的是逻辑名（e.as === model），
  // 记在上游 ID（如 qwen3.8-flash-next-262k）上的冷却永远不会被路由命中 ——
  // 表现为"冷却记了但完全没用"，日志里还看不出哪里不对。
  const bModel = logicalModelOf(provider, body && body.model);
  // 审计修复（P2，本次）：发请求前先占用熔断半开探测名额（唯一的状态转换点）。抢不到
  //（冷却未到点 / 已有探测在途）→ 本次不发任何上游请求，直接交给下一家。
  if (!breakerAcquire(provider.id, bModel)) {
    log(`skip ${provider.id} (breaker: cooldown or half-open probe already in flight)`);
    return false;
  }
  const timeoutMs = effectiveTimeoutMs(provider, body && body.model, opts);
  // 死家前置预检（2026-10-13，详见 upstreamSuspect 上方注释）：可疑的家先在 TCP 层确认连得上，
  // 连不上就**一个 HTTP 请求都不发** —— 否则要白等到整个 HTTP 超时才判定失败（用户实测 60 秒）。
  if (upstreamSuspect(provider, bModel)) {
    const pre = await upstreamPreflight(provider);
    if (!pre.ok) {
      log(`upstream ${provider.id} 预检连不通（${pre.detail}）→ 不发请求，直接记为网络失败并换下一家`
        + `（省掉本次最多 ${timeoutMs}ms 的上游等待）`);
      catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
      breakerRecordFail(provider.id, 0, 0, false, bModel);
      return rawMode ? { retryable: 0 } : false;
    }
    log(`upstream ${provider.id} 预检通过（${pre.detail}），继续转发`);
  }
  const startedAt = Date.now();   // 网络错"够快才重试"的判定基准
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let upstream;
  let init = null;   // 首次请求的 fetch init（网络错原地重试用；见下方 catch）
  let firstDetail = null;   // 首次响应体（若已读取，后续分支复用，避免 body 二次消费报错）
  // ⚠ 实际发出去的请求体（序列化后的字符串）。
  // 为什么要单独存：`outBody` 声明在**另一个块**里（`if (!rawMode)` 内部），
  // 在下面的 4xx 分类块里**不可见** —— 2026-10-11 加"指纹自动仿真重试"时直接引用它，
  // 抛 `ReferenceError: outBody is not defined`，而异常被上层吞掉，
  // 表现为"分支进了、什么都没发生、客户端拿到 400"（排查花了很久）。
  // 教训：**行号在前 ≠ 作用域可见**；跨块复用必须提到共同的祖先作用域。
  let lastSentBody = null;
  // 同上一条教训的**第二次犯**：有界恢复需要"上游实际收到的 body"来做续写补发，
  // 但 `outBody` 声明在下面的 try 块里，矩阵分支（try 外）根本看不见 ——
  // 2026-12-03 首次实现时直接引用它，`ReferenceError: outBody is not defined`
  // 被 routeRequest 兜底 catch 包成 400「invalid JSON body」，客户端一个字节都没收到。
  // 所以这里先提到共同祖先作用域，在序列化处赋值。
  let outBodyForRecovery = null;
  let needAggregate = false;   // 上游被强制流式、客户端要非流式 → 成功路径需聚合（见 applyOpenAIQuirks）
  try {
    // baseURL 允许“带 /v1”或“不带 /v1”两种写法（OpenAI SDK 惯例 / 用户习惯）：
    // upstreamBase() 统一规范化，upstreamPath 始终是相对 /v1 的路径（如 /chat/completions、/messages）
    // 注：Anthropic 协议（T5）下 upstreamHeaders 由 upstreamRequestHeaders(..., anthropic=true) 构造，
    // 含 x-api-key + anthropic-version、无 authorization Bearer；展开覆盖时不会被注入 Bearer。
    // R14：translateBody（role 兼容/推理翻译）是 OpenAI 协议专用——Anthropic 路径
    // 误用会破坏协议语义（如 thinking:{type:'disabled'} 被换成 reasoning_effort 字段，
    // 导致"关闭推理"失效——上游收到非 Anthropic 字段而按默认开推理处理）。
    // Anthropic 请求的 R9 打码已在 handleMessages 完成，这里原样透传。
    const isAnthropicPath = upstreamPath === '/messages';
    let outBody = rawMode ? null
      : (isAnthropicPath
        ? body
        : (responsesMode ? translateResponsesBody(body, provider) : translateBody(body, provider)));   // R5：role 兼容 + 推理档位翻译（Responses 走对应实现）
    // 直通路径也要应用供应商 quirks（2026-09-16 实测：stringify-tool-choice 只在翻译路径生效，
    // OpenAI 客户端把 tool_choice 对象透传 → 上游 11101 拒绝）
    // D7（审计修复）：旧门控 `&& !responsesMode` 让 /v1/responses 的 quirks **全部失效**
    //（stringify-tool-choice 失效 → 上游 400；实测该 quirk 就是为这个 400 加的）。
    // 现在纳入 Responses：其中 force-stream 需要 Responses 形状的聚合，暂不在该路径启用
    //（由 applyOpenAIQuirks 内部跳过），避免回错响应形状。
    if (!rawMode && !isAnthropicPath) {
      const q = applyOpenAIQuirks(outBody, provider, { responses: responsesMode });
      outBody = q.body;
      needAggregate = q.needAggregate;
    }
    // 2026-09-17 优化（P2）：该家已"学会"需要 thinking 回传 → **首次请求就补齐**，
    // 不再先打一次注定失败的 400/500（实测当天 13 次白打上游，失败调用通常照样计费）。
    if (!rawMode && isAnthropicPath && thinkingPassbackProviders.has(provider.id)) {
      const pre = withThinkingPlaceholders(outBody);
      if (pre) {
        outBody = pre.body;
        log(`upstream ${provider.id}（已学习）预先补齐 ${pre.repaired} 处空占位 thinking 块，省掉一次失败往返`);
      }
    }
    // 2026-09-17：该家不支持 extended thinking（已学习，或显式 quirks: ["drop-thinking"]）
    // → 首次请求就去掉顶层 thinking 参数，不再白失败一轮
    if (!rawMode && isAnthropicPath && shouldDropThinking(provider)) {
      const stripped = stripThinkingParam(outBody);
      if (stripped) {
        outBody = stripped.body;
        // 2026-10-29（用户报"调用 amd 时一直报错"）：这行原来**每个请求都打一次**，
        // 措辞又长得像报错，于是正常的配置行为被读成"持续失败"。
        // 事实：AMD 的 DeepSeek-V4.1-Flash 对顶层 thinking 直接回
        //   400 `"thinking" is not supported for this model`
        // 所以剥掉是**必须且预期**的；它既不是错误，也不该每轮刷一次。
        // 现在每个供应商只记一行（进程内），并明确写出"预期行为"。
        if (!thinkingDropLogged.has(provider.id)) {
          thinkingDropLogged.add(provider.id);
          log(`upstream ${provider.id} 不支持 extended thinking（配置已声明 drop-thinking）`
            + ' → 已剥掉顶层 thinking 参数后发送（预期行为，本供应商只在首次命中时记这一行）');
        }
      }
    }
    // ── 转发前的最后一道整形（两个能力，都是"网关才做得了"的事）──
    // ① 工具调用配对修复：残缺的调用记录（用户中途点停止/客户端崩溃）留在历史里，
    //    上游会 400 invalid_request_error 并让**该会话此后每一轮都失败**。三种协议共用一处修复。
    // ② Anthropic 缓存断点：实测同一段前缀，不打 0% 命中、打好 99.79%（缓存读 0.1x vs 未缓存 1x）。
    if (!rawMode && outBody) {
      const proto = isAnthropicPath ? 'messages' : (responsesMode ? 'responses' : 'chat');
      const fixed = repairToolPairing(outBody, proto);
      if (fixed) {
        outBody = fixed.body;
        log(`工具调用配对修复（${proto}）：补 ${fixed.added} 处缺结果、剔除 ${fixed.dropped} 处孤儿`
          + '（残缺记录会让上游 400 并永久污染该会话）');
      }
      if (isAnthropicPath) {
        // ⚠ 只传 provider：forward() 拿不到 cfg（见 CACHE_BREAKPOINT_MODE 的注释）
        const bp = placeAnthropicCacheBreakpoints(outBody, provider);
        if (bp) {
          outBody = bp.body;
          log(`Anthropic 缓存断点：放置 ${bp.placed} 处（缓存读 ×0.1 vs 未缓存输入 ×1）`);
        }
      }
      // ③b Codex 订阅后端的请求体要求。
      //
      // 实测（2026-10-09）：不带 `store:false` 会被直接拒 ——
      //   HTTP 400 {"detail":"Store must be set to false"}
      // 订阅后端的会话存储由它自己管，不接受调用方指定。这是**上游的硬要求**，
      // 所以在这里统一强制，而不是指望用户在每家配置里手写。
      if (isCodexProvider(provider)) {
        if (outBody.store !== false) {
          outBody = { ...outBody, store: false };
        }
        // 同一类硬要求：`stream` 必须为 true（订阅后端只走 SSE）。
        // 客户端要非流式时由引擎自己聚合（wantsStream=false 的聚合路径已具备）。
        if (outBody.stream !== true) {
          outBody = { ...outBody, stream: true };
        }
      }
      // ③ OpenCode 免费车道：三件只有网关才知道怎么做的事。
      // 用**标记头**判断车道，而不是再穿一个 cfg 进来（上游请求头里已经有 x-opencode-client）。
      if (upstreamHeaders && upstreamHeaders['x-opencode-client']) {
        // ① 会话/请求 id 必须由**对话内容**派生（静态头做不到），且同一对话跨轮稳定 ——
        //    上游按会话计费，每请求新铸一个会直接把额度打光并 429。
        //    ⚠ 抽成辅助函数：翻译路径（forwardAnthropicViaOpenAI）也必须调 —— 见该函数的注释。
        applyOpencodeLaneHeaders(upstreamHeaders, outBody, provider.id);
        // ①b 免费档**只接受流式**：`stream:false` 恒 403 FreeTierError（2026-10-19 受控实测：
        //     同一份头与工具，只把 stream 改成 false → 403；改回 true → 200）。
        //     客户端要非流式时由引擎自己把上游 SSE 收完再回一条完整 JSON ——
        //     直通路径的聚合开关就是下方 init 之后的 needAggregate（applyOpenAIQuirks 的
        //     `force-stream` 走的是同一条路），所以这里只需把 body 改对流式并置开关。
        //     ⚠ Responses 模式不在此列：它的流式聚合会产出 chat.completion 形状（错），
        //       沿用 applyOpenAIQuirks 里那条既有护栏（D7），不在这条路径强制。
        if (!responsesMode && outBody && typeof outBody === 'object' && outBody.stream !== true) {
          const wasStream = outBody.stream === true;
          outBody = { ...outBody, stream: true };
          if (!wasStream) needAggregate = true;
          log('OpenCode 免费档：该车道只接受流式 → 已把请求改为 stream:true'
            + (wasStream ? '' : '（客户端要的是非流式，网关收完 SSE 后聚合回单条 JSON 交付）'));
        }
        // ② 免费档的工具指纹门：缺 bash/glob/grep/read 直接 403 FreeTierError。
        //    ⚠ 形状必须按**上游实际收到的协议**给，而不是按客户端路径 ——
        //    矩阵翻译之后 body 已经是上游的形状了（实测踩到：Anthropic 客户端 → Responses 上游时
        //    按 chat 形状推 tools，上游 422）。
        const fpStyle = (opts && opts.matrix && opts.matrix.upstreamWire)
          ? (opts.matrix.upstreamWire === 'openai-responses' ? 'responses'
            : (opts.matrix.upstreamWire === 'anthropic-messages' ? 'messages' : 'chat'))
          : proto;
        const fp = ensureFingerprintTools(outBody, fpStyle);
        if (fp) {
          outBody = fp.body;
          log(`OpenCode 免费档工具指纹：补声明 ${fp.added.join('/')}`
            + '（缺了上游会 403 FreeTierError；它们只是指纹占位，本网关并不提供这些工具，'
            + '模型若真的调用会失败——这正是网关只能"补声明"、无法像进程内插件那样拿真实工具顶替的局限）');
        }
      }
    }
    // ── 工具裁剪（2026-10-20）──────────────────────────────────────────────
    // 必须在 JSON.stringify 与节点预算检查**之前**：裁剪后的 body 才是真正发出去、
    // 也才是被量节点数的那一份。现场见 trimToolsForUpstream 的注释
    //（客户端 366 个工具 → commandcode 节点超限 / opencode 免费档 403。
    //  ⚠ 别再把 workbuddy 的 11128 算在工具头上：实测 366 工具 1.5MB 仍 200，
    //  11128 是 system 身份句指纹，见 trimToolsForUpstream 顶部的归因更正）。
    if (!rawMode) {
      const trimmed = trimToolsForUpstream(outBody);
      if (trimmed) {
        outBody = trimmed.body;
        log(`工具裁剪：${trimmed.total} → ${trimmed.kept} 个（保留内置 ${trimmed.builtins} + MCP ${trimmed.mcp}）`
          + `｜原因：客户端声明的工具数超过网关上限 ${ACTIVE_MAX_TOOLS}，原样发送会让上游拒绝`
          + `（顶层 maxTools=0 可关闭此裁剪）`);
      }
    }
    // ── 工具输出压缩（2026-12-03，见 TOOL_SAVER 顶部的说明）──────────────────
    // 位置很关键：必须在 `JSON.stringify` **之前**、在工具裁剪与配对修复**之后** ——
    // ① 之后：配对修复可能刚把孤儿结果补成合法形状，先压会把它们漏掉；
    // ② 之前：压完的才是真正发出去、也才被量节点数的那一份。
    // 只压**工具结果**，且 `is_error` 的结果一律跳过（那是用户唯一的排查线索）。
    if (!rawMode && outBody && TOOL_SAVER.enabled(LOADED_CFG)) {
      // 上游实际收到的协议：矩阵翻译后 body 已经是上游形状，不能按客户端路径推
      const upWire = (opts && opts.matrix && opts.matrix.upstreamWire)
        ? opts.matrix.upstreamWire
        : (isAnthropicPath ? 'anthropic-messages' : (responsesMode ? 'openai-responses' : 'openai-chat'));
      const wireKind = upWire === 'openai-responses' ? 'responses'
        : (upWire === 'anthropic-messages' ? 'messages' : 'chat');
      const { stats } = TOOL_SAVER.compressRequest(outBody, wireKind);
      if (stats.saved > 0) {
        const pct = stats.bytesBefore > 0 ? Math.round((stats.saved / stats.bytesBefore) * 100) : 0;
        const byFilter = stats.hits.reduce((m, h) => { m[h.filter] = (m[h.filter] || 0) + 1; return m; }, {});
        log(`工具输出压缩：${stats.bytesBefore} → ${stats.bytesAfter} 字节（省 ${stats.saved}，${pct}%）`
          + `｜上游协议 ${upWire}｜命中 ${stats.hits.length} 处（`
          + Object.entries(byFilter).map(([k, v]) => `${k}×${v}`).join(' ') + '）'
          + `｜关闭方式：DSH_GATEWAY_TOKEN_SAVER=0`);
      }
    }
    // ── ④ Freebuff 免费车道（2026-12-04）──────────────────────────────────
    //
    // 这条车道和 OpenCode 相似但要"接管整份请求"：上游按官方 CLI 的**精确头集合**做
    // 客户端指纹校验（多一个 `sec-fetch-mode`、少一个 `x-freebuff-client-version` 都会
    // 403 `free_mode_cli_required`），所以头不是"补充"而是整份替换；body 里还要塞
    // `codebuff_metadata`（缺 `cost_mode:"free"` 会按付费计费直接 402 欠费）。
    // 详见 freebuffDecorateRequest 与它上面那段说明。
    //
    // ⚠ 放在最后：前面所有整形（翻译/配对修复/工具裁剪）产出的才是真正要发的那份体，
    //   免费车的 model 改写与元数据注入必须在它们之后。
    // ⚠ 失败要按"这家不可用"处理并交还半开名额，否则会被挡到 BREAKER_STALE_MS。
    if (isFreebuffProvider(provider) && !rawMode && outBody && !isAnthropicPath) {
      const clientWantsStream = !!(body && typeof body === 'object' && body.stream === true);
      try {
        const decorated = await freebuffDecorateRequest(provider, upstreamPath, outBody);
        outBody = decorated.body;
        upstreamHeaders = decorated.headers;
        // 免费车只接受流式：客户端要非流式时由引擎收完 SSE 再聚合回单条 JSON。
        if (outBody && outBody.stream === true && !clientWantsStream) needAggregate = true;
      } catch (e) {
        log(`freebuff ${provider.id} 会话准备失败：${maskSecrets(String((e && e.message) || e))}`
          + '（本次调用跳过这家，不记熔断）');
        clearTimeout(timer);
        breakerReleaseSlot(provider.id, bModel);
        return false;
      }
    }
    // raw 模式不带 body：显式传 undefined，避免 fetch 在没有 content-length 时挂起等待请求体
    init = { method, headers: upstreamHeaders, signal: controller.signal };
    if (!rawMode) { lastSentBody = JSON.stringify(outBody); init.body = lastSentBody; }
    // 免费车道：所有"重发"都必须带上同一个 dispatcher（抹 sec-fetch-mode），否则指纹校验
    // 会在重试那一次被 403 —— 而重试往往正是为了绕开别的问题，等于白重试。
    if (isFreebuffProvider(provider)) {
      const fbDispatch = await freebuffExactDispatcher();
      if (fbDispatch) init.dispatcher = fbDispatch;
    }
    // 有界恢复的续写补发要用"真正发出去的那份体"（含工具裁剪/压缩/配对修复的结果）。
    outBodyForRecovery = rawMode ? null : outBody;

    // ── 请求体过大 → 本次调用跳过这家（2026-10-16）──────────────────────────
    //
    // 判据与动机见 `exceedsJsonNodeBudget` 上方注释。要点：
    //   · 只看**本次**的请求体，不留任何跨请求状态 —— 下次请求小了，这家立刻照常可用；
    //   · 这家**不算失败**：不记熔断、不冷却账户、不写用量；
    //   · 省掉一次注定 400 的往返（实测每次白等约 3.3 秒）。
    //
    // ⚠⚠ 必须量 `outBody`（= 真正 `JSON.stringify` 发出去的那份），不能量函数入参 `body`。
    //   本函数在 fetch 之前会对 body 做一长串变换（translateBody / 剥参数 / 补指纹 …
    //   见上方那些 `outBody = …`），入参与最终产物**不是同一份**。而 32768 卡的是
    //   **上游真正解析的 JSON** —— 量错对象会让判据完全失效（要么全跳、要么全不跳）。
    //   这正是初版把判定放在函数开头时的问题。
    //
    // ⚠ 结算方式沿用本文件既有约定：本函数开头**已经** `breakerAcquire` 过，所以"跳过"
    //   必须 `breakerReleaseSlot` 交还半开名额，否则该家会被挡到 BREAKER_STALE_MS(180s)
    //   —— 正是本文件多处修复记录反复强调的那个坑。
    //
    // ⚠ `providerChecksJsonNodes` 前置判断是**性能**考虑：该家若没配 `jsonNodeLimit`
    //   （默认，绝大多数家如此），就不必白跑一次全量遍历。
    if (providerChecksJsonNodes(provider) && exceedsJsonNodeBudget(outBody, provider, 'passthrough')) {
      log(`skip ${provider.id} (请求体过大：超过该家节点上限约 ${providerJsonNodeLimitForLog(provider)}，`
        + `本次调用跳过，不记失败) → 交给下一家`);
      clearTimeout(timer);
      breakerReleaseSlot(provider.id, bModel);
      return false;
    }

    upstream = await fetch(upstreamUrlFor(provider, upstreamPath), init);
    clearTimeout(timer);
    // 免费车道的会话类错误（410 过期 / 428 排队等待室 / 409 被别的会话接管 / 403 第三方判定）
    // 都说明上游那边当前没有可用会话：把 lane 上的会话作废，下一条请求重新走 admission。
    // 不在这里自动重发 —— 官方 CLI 对 428 的语义也是"结束本次会话，下一条消息重开"，
    // 而在等待室状态下重发只会再拿一个 428，白白多等一次上游超时。
    if (isFreebuffProvider(provider) && !rawMode && upstream && [403, 409, 410, 428].includes(upstream.status)) {
      const lane = freebuffLanes.get(String(provider.id || 'freebuff'));
      if (lane) lane.session = null;
      log(`freebuff ${provider.id} 上游 HTTP ${upstream.status}：本地会话已作废，下次请求重新开会话`);
    }
    // R9c 自适应降敏：上游内容拦截（sensitive words / content-blocked）时，用降敏后的
    // 消息体**重试一次**（换新连接；历史里的 32+ 位技术串占位符化后不再命中平台
    // "疑似密钥"过滤）。重试成功则继续走正常流式转发；仍失败则按原逻辑处理。
    if (!rawMode && !upstream.ok) {
      firstDetail = await readTextWithTimeout(upstream, 5000, 500);
      if (CONTENT_BLOCK_RE.test(firstDetail)) {
        const deBody = responsesMode ? desensitizeResponsesBody(outBody) : desensitizeBodyMessages(outBody);
        if (deBody !== outBody) {
          log(`upstream ${provider.id} 内容拦截，已降敏重试一次…`);
          const c2 = new AbortController();
          const t2 = setTimeout(() => c2.abort(), timeoutMs);
          try {
            upstream = await fetch(upstreamUrlFor(provider, upstreamPath), {
              method: 'POST',
              headers: upstreamHeaders,
              body: JSON.stringify(deBody),
              signal: c2.signal,
              dispatcher: init.dispatcher,
            });
          } finally {
            // 重试 fetch 抛错时旧版跳过 clearTimeout → 悬挂 60s 定时器（本次一并清理）
            clearTimeout(t2);
          }
          firstDetail = null;   // 换了新响应，detail 需重读
        }
      } else if (isAnthropicPath && THINKING_UNSUPPORTED_RE.test(firstDetail) && stripThinkingParam(body)) {
        // 上游明确说"不支持 thinking"（与实际形态相反的另一种 thinking 规则）→ 去掉顶层参数重试一次。
        // 与"必须回传 thinking"的补位重试对称：命中即记住该家，后续请求首次就剥掉。
        const originalStatus = upstream.status;
        const revived = await retryWithoutThinking(provider, upstreamPath, upstreamHeaders, body, timeoutMs);
        if (revived) {
          log(`upstream ${provider.id} 不支持 thinking（HTTP ${originalStatus}）`
            + ` → 去掉顶层 thinking 参数后重试（HTTP ${revived.status}，已记住该家）`);
          upstream = revived;
          firstDetail = null;
        }
      } else if (isAnthropicPath
        && (THINKING_PASSBACK_RE.test(firstDetail) || THINKING_REJECTED_GENERIC_RE.test(firstDetail))) {
        // Anthropic 协议专属：上游要求"带 tool_use 的 assistant 轮必须回传 thinking 块"。
        // 客户端没开 allowEmptySignature 时会把无签名的 thinking 降级成 text → 上游只看到
        // text+tool_use → 报错。这里补空占位块重试一次（实测上游只做结构检查，空占位即可通过）。
        // 两种上游措辞：明确点名 thinking 的 400；以及 agentrouter 的笼统 500
        // "Upstream rejected the request as invalid"（同一规则，实测补位后即 200）。
        // 笼统措辞下**只有确实存在可补位轮次时才重试**（fix 非空），避免无谓重发。
        const fix = withThinkingPlaceholders(body);
        if (fix) {
          thinkingPassbackProviders.add(provider.id);   // 学习：后续请求首次就带上（见文件顶部说明）
          log(`upstream ${provider.id} 要求 thinking 回传（HTTP ${upstream.status}）`
            + ` → 补齐 ${fix.repaired} 处空占位 thinking 块后重试一次（已记住该家需求）`);
          const c3 = new AbortController();
          const t3 = setTimeout(() => c3.abort(), timeoutMs);
          try {
            const retried = await fetch(upstreamUrlFor(provider, upstreamPath), {
              method: 'POST',
              headers: upstreamHeaders,
              body: JSON.stringify(fix.body),
              signal: c3.signal,
              dispatcher: init.dispatcher,
            });
            upstream = retried;
            firstDetail = null;   // 换了新响应，detail 需重读
          } catch (e) {
            // 重试本身失败：保留原始 4xx 响应与已读到的 detail，走下面的既有判定
            log(`upstream ${provider.id} thinking 占位重试失败: ${e.message}`);
          } finally {
            clearTimeout(t3);
          }
        }
      }
    }
  } catch (e) {
    clearTimeout(timer);
    // 2026-09-16 修复（日志可诊断性）：undici 的网络层错误 message 恒为 "fetch failed"，
    // 真正的原因在 e.cause（ECONNRESET / ENOTFOUND / UND_ERR_SOCKET / 代理连接失败…）。
    // 旧实现只记 e.message → 一整天 170 条 "fetch failed" 完全无法定位（实测根因是本机
    // Clash TUN 的 TLS 被重置，日志里看不出来）。现在把 cause 链一并落盘。
    const causeText = describeFetchError(e);
    // 2026-09-16 修复（瞬时网络错重试）：实测 clash/代理节点抖动会让**单次**请求
    // ECONNRESET（5s 内失败），而同一家下一次就好。旧实现首次失败即 90s 熔断 ——
    // 单候选模型（如 deepseek-v4.1-flash → chiyi-ds）会因此整段不可用 1.5 分钟。
    // 现在：**仅对"快速失败的网络层错误"重试一次**（本地超时中止不重试，否则白白翻倍等待）。
    const elapsed = Date.now() - startedAt;
    const upstreamUrl = upstreamUrlFor(provider, upstreamPath);
    // 规则 1：代理路径失败 → 若直连可达就把该 host 切成直连，**然后**再走下面的原地重试
    //（那一次就会走直连；否则重试还是撞同一个坏代理，白白多等一轮）。
    // 自己的超时（abort）不触发切换：那类是"这家**对这个模型**慢"，不是代理的问题。
    if (!describeAbortIfOurs(e, { signal: controller.signal, timeoutMs, elapsedMs: elapsed })) {
      // 出口轮换**优先于**切直连：直连用的往往正是刚被上游标记的那个出口 IP，
      // 换一个出口比切直连更有希望（见 rotateOutlet 上方注释）。
      let rotated = false;
      try { rotated = rotateOutlet(provider, causeText); } catch (_) { /* 轮换绝不连累转发 */ }
      if (!rotated) {
        try { await switchHostToDirect(provider); } catch (_) { /* 切换绝不连累转发 */ }
      }
    }
    if (isTransientNetError(e) && elapsed < NET_RETRY_MAX_ELAPSED_MS) {
      log(`upstream ${provider.id} 网络错误（${causeText}，${elapsed}ms）→ 原地重试一次`);
      const c2 = new AbortController();
      const t2 = setTimeout(() => c2.abort(), effectiveTimeoutMs(provider, body && body.model, opts));
      try {
        const retried = await fetch(upstreamUrl, {
          ...init,
          signal: c2.signal,
        });
        upstream = retried;
        log(`upstream ${provider.id} 重试成功（网络抖动已恢复）`);
      } catch (e2) {
        log(`upstream ${provider.id} 重试仍失败：${describeFetchError(e2)}`);
      } finally {
        clearTimeout(t2);
      }
    }
    if (!upstream) {
      // R3 防封：失败冷却而非立即删缓存（防每个请求都重试上游形成风暴）
      catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
      // 区分"我们超时放弃"与"上游/代理把连接掐了" —— 两者的 message 同形
      //（都是 This operation was aborted），处置却完全相反：前者要调阈值，后者不用。
      // 先算 abortInfo 再记熔断：第 4 个参数（timedOutByUs）驱动探测超时阶梯 ——
      // "被短阈值掐掉"的探测下一次要放行完整超时，慢家才恢复得回来。
      const abortInfo = describeAbortIfOurs(e, { signal: controller.signal, timeoutMs, elapsedMs: Date.now() - startedAt });
      breakerRecordFail(provider.id, 0, 0, !!abortInfo, bModel);   // V2：网络错误 → 短熔断
      const why = abortInfo
        ? `上游无响应，${abortInfo.text}`
        : `${e.message}${causeText ? ' (' + causeText + ')' : ''}${proxyHintFor(upstreamUrl, causeText)}`;
      log(`upstream ${provider.id} request error: ${why}`);
      return rawMode ? { retryable: 0 } : false;
    }
  }
  clearTimeout(timer);
  // ⚠ 带标签的块：下面的"指纹被拒 → 自动仿真重试"若**重试成功**，必须 `break` 出去、
  // 按正常 2xx 继续走 —— 否则会拿新响应的 200 继续跑完这一整块 4xx 判定，
  // 最后落到"确定性 4xx"（200 不在 DETERMINISTIC_4XX_STATUS 里 → 兜底 400）把请求打死。
  // 实测踩到：重试明明成功了（日志写着"HTTP 200"），客户端却拿到 400。
  upstreamErrBlock: if (!upstream.ok) {
    // surface upstream error body if small（复用 firstDetail：body 只能读一次，
    // 之前 text() 已消费时再读会抛 "body already consumed" 丢失详情）
    let detail = firstDetail;
    if (detail === null) {
      detail = await readTextWithTimeout(upstream, 5000, 500);
    }
    log(`upstream ${provider.id} HTTP ${upstream.status}: ${maskSecrets(detail)}`);   // V1：日志脱敏
    // ── 空 body 的 5xx（2026-12-03，借鉴 OFM 的 emptyBodyFailure）──────────────────
    //
    // 现场：上游回 5xx 且 `detail` 是空串时，日志只有 `upstream x HTTP 502: `（冒号后为空），
    // failover 走完后客户端拿到泛化的 "all providers are unavailable" —— 用户无从判断是
    // "中转挂了"、"该家不支持带图请求"、还是"模型名不对"。判据收得很窄：**只认 5xx + 空 body**，
    // 非 5xx 的空 body 不动（那仍走原来的确定性 4xx / 通配分支，语义不变）。
    //
    // 打标记而不在这里 return：5xx 本来就该继续 failover（下一家可能没事），
    // 只是把"这次是空体"记进 failureSink，供账户池与最终文案使用。
    const blankFailure = upstream.status >= 500 && String(detail || '').trim() === '';
    if (blankFailure) {
      log(`upstream ${provider.id} HTTP ${upstream.status} 响应体为空 → 继续 failover`
        + `（${emptyBodyFailure(upstream.status, hasImageRequest(body))}）`);
      if (opts && opts.failureSink) {
        opts.failureSink.emptyBody = true;
        opts.failureSink.status = upstream.status;
        opts.failureSink.detail = '';
      }
      // 还要告诉**最外层**（handleCompletion）：它需要把"空体 5xx"写进最终的 503 文案。
      // failureSink 是 forwardWithAccounts 每账户新建的局部对象，出不了这一层。
      if (opts && opts.emptyBodyTracker) opts.emptyBodyTracker.status = upstream.status;
    }
    // ── 瞬时 429「上游忙」原地重试一次（2026-10-14）────────────────────────────
    //
    // 现场（用户报「ling-3.1-flash 调用不成功」）：commandcode 的免费模型
    // `inclusionai/ling-3.1-flash:free` 回
    //   `429 {"error":{"message":"Upstream model provider is temporarily unavailable.
    //                       Please try again in a moment.","type":"rate_limit_error"}}`
    // 它**不是**对"我们"的限流，而是上游自己那一刻没接住 —— **上游在正文里明说"稍后重试"**。
    //
    // 实测（间隔 6 秒、三种请求形态各 3 次）：该模型只有约 1/3 成功率、随机 200/429，
    // 而同家 deepseek 一直 200。也就是说：**多试一次就有很大概率成功**，
    // 而旧实现一次 429 就记一次模型级失败 → 3 次即开闸冷却 → 用户整轮任务失败/要等冷却。
    // 关键在于：半开探测**只放行一次**，撞上 2/3 的失败率很容易再次开闸，于是这个模型
    // 在用户看来"永远不可用"。
    //
    // 判据收得很窄（只认"上游自己忙"这一类，且**只在 429**）：
    //   · 必须 429；
    //   · 正文含 temporarily unavailable / try again / overloaded / 上游忙 之类；
    //   · **不含**账户侧的额度字样（insufficient_quota / balance / credit 等）——
    //     那类换一次也没用，且 sensenova 那条路径要单独判成短期限流（见 TRANSIENT_QUOTA_429_RE）。
    // 与网络错保持一致：只重试一次。用带标签的块 + `continue` 重发**同一个上游请求**
    // （不能递归 `forward()` —— 那会在 L5482 再走一次 `breakerAcquire`，重复占用半开名额）。
    if (upstream.status === 429
        && UPSTREAM_BUSY_429_RE.test(String(detail || ''))
        && !/insufficient[_a-z]*quota|balance|credit|欠费|余额|额度/i.test(String(detail || ''))
        && !(opts && opts.retried429)) {
      // ⚠ 2026-10-15（amd 并发上限实测）：等待时长必须**尊重上游的 Retry-After**。
      // 旧实现固定等 400ms，而 amd 对 `concurrency limit (16)` 明确回 `Retry-After: 1`（秒）——
      // 等 400ms 必然再撞同一个并发上限，于是日志里满屏"429 原地重试仍失败"，
      // 重试完全没起到作用。现在：取 max(固定值, Retry-After)，并设上限避免被超长值拖死。
      const raMs = retryAfterMs(upstream);
      const waitMs = Math.min(Math.max(INLINE_429_RETRY_DELAY_MS, raMs), INLINE_429_RETRY_MAX_WAIT_MS);
      log(`upstream ${provider.id} 429 判定为"上游自己忙"（正文请求稍后重试）→ 原地重试一次`
        + `（等待 ${fmtMs(waitMs)}${raMs > 0 ? `，遵循上游 Retry-After ${fmtMs(raMs)}` : ''}）`);
      if (opts) opts.retried429 = true;
      await new Promise((r) => setTimeout(r, waitMs));
      // 重发（与首次同路径、同 headers/body）
      try {
        const c3 = new AbortController();
        const t3 = setTimeout(() => c3.abort(), effectiveTimeoutMs(provider, body && body.model, opts));
        try {
          const retried = await fetch(upstreamUrlFor(provider, upstreamPath), {
            ...init,
            signal: c3.signal,
          });
          upstream = retried;
          firstDetail = null;          // 新响应的 body 要重新读
          if (retried.ok) {
            log(`upstream ${provider.id} 429 原地重试成功`);
          } else {
            const d2 = await readTextWithTimeout(retried, 5000, 500);
            firstDetail = d2;
            detail = d2;
            log(`upstream ${provider.id} 429 原地重试仍失败：HTTP ${retried.status} ${maskSecrets(d2)}`);
          }
        } finally { clearTimeout(t3); }
      } catch (e3) {
        log(`upstream ${provider.id} 429 原地重试异常：${describeFetchError(e3)}`);
      }
      if (upstream.ok) break upstreamErrBlock;   // 重试成功 → 按正常 2xx 继续走
    }
    // 账户池（2026-09-16）：把状态码与错误体回传给包装函数，由它判定"该换账户还是换供应商"
    if (opts && opts.failureSink) {
      opts.failureSink.status = upstream.status;
      opts.failureSink.detail = detail;
      // 429 的 Retry-After 也带回去 —— 账户池要按它冷却（真实客户端会遵循）
      opts.failureSink.retryMs = retryAfterMs(upstream);
    }
    // 账户池场景（opts.accountScoped）：额度耗尽 / 会话失效 / 限流属于**账户**问题，不是供应商问题 ——
    // 直接交回账户池换账户，**不计供应商熔断**（否则第一次额度耗尽就会把整家熔断 30 分钟，
    // 换账户的重试会被 breakerAcquire 挡在门外 → 客户端拿到 503，账户池形同虚设）。
    // ⚠⚠ 2026-10-11：**指纹判定必须排在最前**，在 `accountScoped`（账户池）块之前。
    //
    // 实测踩坑：先把它放在后面（`!contentBlocked` 之前），**当场没生效** ——
    // 因为 401 会被 `classifyAccountFailure()` 判成 `'session'`（裸 401/403 = 账户级），
    // 账户池分支先 return 了，请求根本走不到指纹判定。
    //
    // 这与本文件另一处注释里早就写明的规则一致：
    //   "指纹类拒绝必须排在'供应商账号/额度'判定**之前**：它长得像 403，
    //    但处置完全相反 —— 不是这个账号有问题，而是'你这个客户端不被允许'。"
    // 那个块遵守了，这个块漏了 —— 本轮第 9 处"同一规则两处实现、改一处漏一处"。
    if (CLIENT_FINGERPRINT_RE.test(String(detail || ''))) {
      //
      // 实测（agentrouter）：它拦的是**请求头指纹**，不是 TLS ——
      //   默认 Node / Chrome / curl / python → 401 `unauthorized client detected`
      //   Claude Code 头 / Codex 头          → **200 通过**
      // 而本引擎早就有这些仿真档，只是旧实现从没替用户试一次，
      // 还写了一句"本程序无法伪装 TLS/HTTP 客户端指纹，这是已知上限" —— 对这类家是**错的**。
      //
      // 与 `retryWithoutThinking` 同一套学习模式：**先学习、再重试**；
      // 重试成功 → 本次请求照常走完，且该家被记住（后续首次就带仿真，不再白挨 401）。
      // 重试仍失败 → 落到下面的熔断（行为与旧版一致，没有变得更差）。
      const alreadySimulated = !!providerClientProfile(provider);
      let revived = null;
      if (!alreadySimulated && !rawMode && lastSentBody) {
        try {
          // 用**实际发出去的那份 body**（字符串）原样重发 —— 指纹拒绝与请求体无关
          revived = await retryWithClientSimulation(
            provider, upstreamPath, upstreamHeaders, lastSentBody, timeoutMs, { method },
          );
        } catch (e) {
          log(`upstream ${provider.id} 客户端仿真重试异常：${(e && e.message) || e}`);
        }
      }
      if (revived && revived.ok) {
        log(`upstream ${provider.id} 客户端指纹被拒（HTTP ${upstream.status}）`
          + ` → 换 Claude Code 身份仿真重试成功（HTTP ${revived.status}，已记住该家需要仿真）`);
        upstream = revived;
        firstDetail = null;
        detail = null;
        break upstreamErrBlock;   // 已拿到 2xx → 跳出 4xx 判定，按正常响应继续
      } else {
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"客户端指纹被拒" → 熔断该家并停止重试。`
          + (alreadySimulated
            ? '该家**已带身份仿真**仍被拒 → 说明是 TLS 层指纹或更严风控，本程序无法伪装。'
            : `带 Claude Code 仿真重试仍失败（${revived ? 'HTTP ' + revived.status : '连接错误'}）→ 同样无解。`)
          + '这类拒绝与账号无关（换 Key 没用）。');
        catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
        breakerRecordFail(provider.id, 403, 0, false, bModel);
        return rawMode ? { retryable: upstream.status } : false;
      }
    }
    if (opts && opts.accountScoped) {
      // ⚠ 先摘掉**与账号无关**的拒绝，再判"是不是账户级失败"。
      // 否则一个"地区受限"的模型会被 `classifyAccountFailure(403, 地区文案)` 判成 `session`
      //（裸 401/403 → session 是该函数的既定规则），把该家**所有 Key** 逐个标记冷却 1 小时。
      // 连坐效果与"熔断整家"等价：实测随后请求同家另一个完全正常的模型，路由阶段就是
      // `provider p1: 2 个账户全部冷却中 → 交给下一家` —— 一个模型坏掉 = 这家对所有模型静默停用。
      //
      // 2026-10-14 新增（commandcode 实测）：「**这家有这模型，但不在这个端点上**」要**单独**成支，
      // 因为它的处置与"不提供该模型"虽然相同（继续 failover、不熔断、不冷却账户），
      // 但**给用户的提示完全不同** —— 用户需要知道该改 baseURL 路径，而不是删掉模型映射。
      // 「该模型不支持这个**线协议**」（2026-10-19，OpenCode 免费档实测）
      //
      // 现场：opencode 家没声明 protocol，Anthropic 客户端（DSH / Claude Code）的请求被
      // 原样透传到 `/zen/v1/messages`，上游回
      //   `400 {"type":"error","error":{"type":"ModelProtocolUnsupported","message":"Model does not support this protocol"}}`
      // 免费档模型**只支持 /chat/completions**（同一模型同一份头，chat 面 200、messages 面 400）。
      //
      // 处置与"模型不在这个端点上"相同（继续 failover、不熔断、不冷却账户），
      // 但**提示完全不同**：用户该做的是给这家声明线协议，而不是删模型映射或改 baseURL。
      // 不给提示的话，现场日志只有一句 400，排查方向完全是错的。
      // 「免费档的车道条件没满足」（2026-10-19，OpenCode 免费档实测）
      //
      // `403 FreeTierError: OpenCode's free tier can only be used from within OpenCode`
      // 是这条车道**最常见也最误导人**的失败：日志只有一句 403，看起来像"被风控封了"，
      // 而实测它完全由**四个可满足的条件**决定（受控对照逐项验证过）：
      //   ① 端点必须是 /zen/v1/chat/completions（Anthropic 的 /messages 面不支持免费档）
      //   ② 凭据必须是字面量 `Bearer public`（用真 key → 401/403）
      //   ③ User-Agent 必须是 `opencode/<≥1.18.0>`（太旧 → 426）
      //   ④ body 必须 stream:true，且 tools 里同时有 bash 与 read
      // 所以这里给出**可执行的修复方向**，而不是让用户去猜是不是被封了。
      // 「上游说这个 **IP** 被标记了」（2026-10-20 实测，opencode 免费档）
      //
      // 原文：`free models aren't available from your current network because we've detected
      //       abusive traffic from this IP address... If you're on a VPN or proxy, turn it off`
      // 它**不是**"这家坏了"，也不是"你的请求有问题" —— 是**我们的出口 IP 被标记**。
      // 所以处置必须是「**换出口**」，而不是长熔断整家（那会让这家在 IP 恢复前一直不可用），
      // 也不是换账户（同一个 IP，换账户毫无意义）。
      //
      // ⚠ 必须在 FreeTierError 分支**之前**判定：两句话都出现在免费车道的 403 里，
      //   而只有这一句指向"换出口才有用"。
      if (IP_BURNED_RE.test(String(detail || ''))) {
        const rotated = rotateOutlet(provider, String(detail || '').slice(0, 80));
        log(`upstream ${provider.id} HTTP ${upstream.status} 上游判定**本机出口 IP 被标记**`
          + `（abusive traffic / current network）`
          + (rotated ? ' → 已轮换出口，下一次请求会从新 IP 出去' : ' → 但只配了一个出口，无可轮换（见配置 proxy.outlets）')
          + '；继续 failover（不熔断该家、不冷却账户——问题在出口，不在账号）');
        if (opts.failureSink) opts.failureSink.modelScopeOnly = true;
        breakerReleaseSlot(provider.id, bModel);
        return rawMode ? { retryable: upstream.status } : false;
      }
      if (/FreeTierError/i.test(String(detail || ''))) {
        log(`upstream ${provider.id} HTTP ${upstream.status} FreeTierError —— 这条免费车道的四个条件需全部满足：`
          + `① 端点用 /zen/v1/chat/completions（不要 /messages）；`
          + `② 该家 apiKey 必须是字面量 "public"；`
          + `③ User-Agent 必须是 opencode/1.18.0 以上；`
          + `④ stream:true 且 tools 含 bash+read（③④ 网关会自动补）。`
          + `→ 请先检查 ①②，其余交给网关`);
        if (opts.failureSink) opts.failureSink.modelScopeOnly = true;
        breakerReleaseSlot(provider.id, bModel);
        breakerRecordFail(provider.id, upstream.status, 0, false, bModel);
        return rawMode ? { retryable: upstream.status } : false;
      }
      if (/ModelProtocolUnsupported/i.test(String(detail || ''))) {
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"该模型不支持这个线协议"`
          + `（请求本身没问题，是这条车道只接受另一种协议）→ 继续 failover（不熔断该家、不冷却账户）；`
          + `**请在供应商设置里为该家声明 protocol**（例如 OpenCode 免费档用 "openai-chat"），`
          + `网关会把其它协议的客户端请求自动翻译过去`);
        if (opts.failureSink) opts.failureSink.modelScopeOnly = true;
        breakerReleaseSlot(provider.id, bModel);
        // 记一次模型级失败：协议声明错是**持续**状态，不是抖动；不记的话每条请求都会先白打一发。
        breakerRecordFail(provider.id, upstream.status, 0, false, bModel);
        return rawMode ? { retryable: upstream.status } : false;
      }
      if (isModelWireUnsupported(detail)) {
        // 上游明说"这个模型**在这条线协议上**不支持带 tools"（agentrouter 三款 GPT 实测）。
        // 处置与"模型不在这个端点上"同构：请求本身没问题，继续 failover、不熔断该家，
        // 但**必须在日志里说清怎么改** —— 这条 400 的措辞里 already 带着答案，
        // 旧实现只打一句"确定性 4xx"，用户根本不知道该动 `api` 字段。
        const hint = suggestedEndpointHint(detail);
        // ⚠ 给用户看的是**配置里该填的枚举值**，不是上游说的 URL 路径（审计 M5，见 wireHintApiValue）
        const apiValue = wireHintApiValue(detail);
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"该模型不支持这条线协议"（请求本身没问题：`
          + `上游/该家把 tools 与 reasoning 一起发给了一个不收的端点）→ 继续 failover（不熔断该家、不冷却账户）；`
          + `**请在供应商设置里把该模型的「上游协议」(api) 改成 ${apiValue}`
          + (hint ? `（上游原话提到的路径是 ${hint}，但这里要填的是枚举值 ${apiValue}）` : '')
          + `**，或退一步把 reasoning 关掉（reasoning_effort: 'none'）`);
        if (opts.failureSink) opts.failureSink.modelScopeOnly = true;
        breakerReleaseSlot(provider.id, bModel);
        // 记一次模型级失败：线协议声明错是**持续**状态，不记的话每条请求都先白打一发
        //（实测 agentrouter 每次白等 4~6 秒再 failover）。
        // configClass：这是配置写错、不是故障 —— 用 10 秒固定短冷却，并让 503 文案能说清原因（M15）。
        breakerRecordFail(provider.id, upstream.status, 0, false, bModel, detail, {
          configClass: true,
          configHint: `该模型在这条线协议上不接受 tools + reasoning，请把该模型的「上游协议」(api) 改成 ${apiValue}`,
        });
        // wireHint 带出去：单候选 / 全部候选都失败时，客户端看到的是最后这条确定性 4xx，
        // 那里必须同样说清"该把上游协议改成什么"，否则用户只拿到一句 upstream HTTP 400。
        return rawMode ? { retryable: upstream.status } : { deterministic4xx: {
          status: upstream.status, upstreamStatus: upstream.status, wireUnsupported: true, wireHint: apiValue,
        } };
      }
      if (isEndpointMismatchByProvider(upstream.status, detail)) {
        const hint = suggestedEndpointHint(detail);
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"模型不在这个端点上"（请求本身没问题，`
          + `是本供应商的 baseURL 指到了不对的路由）→ 继续 failover（不熔断该家、不冷却账户）`
          + (hint ? `；**上游建议改用 ${hint}**，请在供应商设置里把地址改成对应路径` : ''));
        if (opts.failureSink) opts.failureSink.modelScopeOnly = true;
        breakerReleaseSlot(provider.id, bModel);
        // ⚠ 但要**记一次模型级失败**：baseURL 写错是**持续**状态，不是一次性抖动。
        // 只交还名额的话，每一条请求都会再来打一次这个必然 400 的端点 ——
        // 实测 2026-10-14：commandcode priority=1，每次都排第一个，于是**每一轮**都先在这
        // 浪费 25 秒（dur=25064ms）再 failover。记模型级失败后，攒够阈值就冷却这个
        // （该家 × 该模型）组合；用户改好 baseURL 后半开探测会自愈。
        breakerRecordFail(provider.id, upstream.status, 0, false, bModel);
        return rawMode ? { retryable: upstream.status } : false;
      }
      if (isModelUnavailableByProvider(upstream.status, detail)) {
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"这家不提供该模型"（含地区/套餐受限）`
          + ' → 继续 failover（**不熔断该家、不冷却账户**；该家对别的模型仍然正常。'
          + '若长期如此，请从配置的 models 里移除该映射）');
        // ⚠ 必须**显式告诉账户池**"这不是账户问题"。
        // 光在这里 return 是不够的：调用方 forwardWithAccounts 拿到 false 之后会**自己**再跑一遍
        // `classifyAccountFailure(sink.status, sink.detail)` —— 那个函数看到裸 403 仍会判成
        // `session`，照样 markAccountFailure。实测日志：这里刚打完"不冷却账户"，
        // 紧接着就是 `account acctgeo#key1 标记为 session（冷却 3600s）`，
        // 然后 2 个 Key 全冷却 → healthy-model 直接被"全部冷却中"挡掉。
        noteModelNotOffered(provider, body && body.model);   // 2026-10-29：排到最后，别再每轮白试
        if (opts.failureSink) opts.failureSink.modelScopeOnly = true;
        // "这家不提供该模型"不是"该家正常应答过"→ 只交还名额，不清失败计数（breakerReleaseSlot）
        breakerReleaseSlot(provider.id, bModel);
        return rawMode ? { retryable: upstream.status } : false;
      }
      const acctRule = accountFailureRule(upstream.status, detail);
      const acctKind = acctRule ? acctRule.kind : null;
      if (acctKind) {
        // 日志带上**命中的规则 id**：只说"账户级失败（session）"时，同一个 kind 可能来自
        // 三条规则（裸 401/403、session 措辞、内容拦截排除后），排障时分不清是哪一条。
        // ⚠ 格式刻意保持 `（kind）` 这个完整括号 —— 既有回归用例按 `判定为账户级失败（rate）`
        // 匹配日志，往里塞东西就等于悄悄改了别人的契约。
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为账户级失败（${acctKind}）｜命中规则 ${acctRule.id} → 交回账户池处理（但**仍计该模型一次失败**）`);
        // D1（审计修复）：账户级失败说明"这家上游是健康的、只是这个账户不行"，因此必须把刚占用的
        // 半开探测名额交还。旧实现直接 return 不释放 → 该家永久卡在 half-open
        //（breakerIsOpen 恒真）再也不会被选中，直到进程重启。
        //
        // ⚠ 2026-10-14 修正（用户报"deepseek-v4.1-flash 多次报错终止任务"）：
        // 这里原来调 breakerRecordSuccess —— 那不只是"交还名额"，还会 **fails 清零 + lastOkAt 置现在**。
        // 与断网/超时路径（记模型级失败）交替出现时，计数被反复清零 → **永远攒不到阈值**。
        // 现场证据：amd 当天 7 次失败（4×429 + 3×超时）、0 次成功、**0 次熔断**，
        // 而每个请求都要先白等它 12 秒超时；同时 lastOkAt 被刷新 → 死家预检也不再触发。
        // 现在的分工：释放名额（不动 lastOkAt）+ **rate 类照记一次模型级失败**。
        //
        // ⚠⚠ 2026-10-14 二次修正（多账户池回归）：这里**不能**碰 `failureSink.modelScopeOnly`
        // （那是"这家不提供该模型"分支的语义，会告诉账户池"别按账户失败处理"→ 账户轮换失效，
        // 实测 wb-pool3 用例 503）。也**不能**记供应商级失败：`credit`/`rate` 都是"这一把 Key
        // 的事实"，账户池马上要换下一把；此时整家熔断会让多账户白配（nvidia 4 把 Key 全废的旧坑）。
        //
        // 只记 **模型级** 的 rate（429 并发超限）：实测 amd「Model 'X' is at its concurrency
        // limit (16)」4 次/天、单账户形态，账户池换不了 Key，就该让这个模型冷却一会儿。
        breakerReleaseSlot(provider.id, bModel);
        if (acctKind === 'rate') {
          breakerRecordFail(provider.id, upstream.status, retryAfterMs(upstream), false, bModel);
        }
        return rawMode ? { retryable: upstream.status } : false;
      }
    }
    const contentBlocked = CONTENT_BLOCK_RE.test(detail);
    // R8：上游内容拦截时，把触发请求的"结构摘要"落盘（不含明文 key、不含原文前缀），
    // 用于定位是什么特征触发了上游过滤（sensitive words / content-blocked）。
    // 审计修复（P3，本次）：受 env 开关控制（缺省不落盘）+ 目录保留上限，见 writeBlockedDump。
    if (contentBlocked && !rawMode) writeBlockedDump(provider, upstream.status, body);
    // ⚠ 下面两条必须排在"通配 4xx/5xx → 熔断该家"之前。全文件有**三处**这样的通配分支
    //（这个函数、forwardAnthropicViaOpenAI、以及"全部账户不可用"的收尾），三处都要判，
    // 否则同一个 403 走不同路径会有不同后果 —— 这正是 2026-09-30 模型全量测试里
    // "地区受限的模型把整家 13 个正常模型一起封掉"的成因。
    // 2026-10-14 新增（commandcode 实测）：端点不匹配要**先于**它单独成支 ——
    // 措辞 `is not supported on this endpoint` 与"模型不存在"两条正则都不相交，
    // 旧实现因此漏判、终止了整轮 failover（用户侧 400 终止任务）。
    if (isEndpointMismatchByProvider(upstream.status, detail)) {
      const hint = suggestedEndpointHint(detail);
      log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"模型不在这个端点上"（请求本身没问题，`
        + `是本供应商的 baseURL 指到了不对的路由）→ 继续 failover（不熔断该家）`
        + (hint ? `；**上游建议改用 ${hint}**，请改供应商设置里的地址` : ''));
      breakerReleaseSlot(provider.id, bModel);
      // 同上：持续性配置错误 → 记一次**模型级**失败，攒够阈值冷却（该家 × 该模型），避免每轮都白打。
      breakerRecordFail(provider.id, upstream.status, 0, false, bModel);
      return rawMode ? { retryable: upstream.status } : false;
    }
    if (isModelUnavailableByProvider(upstream.status, detail)) {
      log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"这家不提供该模型"（含地区/套餐受限）`
        + ' → 继续 failover（**不熔断该家**；该家对别的模型仍然正常。若长期如此，请从配置的 models 里移除该映射）');
      noteModelNotOffered(provider, body && body.model);
      // ⚠ 必须交还半开探测名额 —— 与上方"账户级失败"、下方"确定性 4xx"同一个理由：
      // 这家上游**能正常应答**（只是没有这个模型），连接性是健康的。
      //
      // 漏掉它的后果实测（2026-10-09，`.audit\a1-breaker-halfopen.js`）：
      // 上游先 500 三次 → 熔断开闸；冷却到点后放行一次半开探测，这次探测恰好命中
      // "这家不提供该模型" → 直接 return 不结算 → 名额被永久占用，`breakerIsOpen()`
      // 对未超期的 half-open 恒为真 → **该家所有模型在 180s 内全部 503**
      //（实测请求同家另一个完全正常的模型 m2 也拿到
      // `all providers for model "m2" are temporarily in breaker cooldown`，
      //  而上游命中 0 次；对照组把这次换成 422（会走结算）时 m2 = 200）。
      // 这正是上方 :4377 注释所警告的"连坐"。
      breakerReleaseSlot(provider.id, bModel);
      return rawMode ? { retryable: upstream.status } : false;
    }
    if (CLIENT_FINGERPRINT_RE.test(String(detail || ''))) {
      // ⚠ 本函数里指纹判定出现在**三处**（同一 regex 判三遍）—— 这是历史遗留。
      // 真正生效的是**最前面那处**（在 accountScoped 之前），它命中就 return 了；
      // 走到这里只可能是 `detail` 在上面被清空后又被重新读取。
      // 2026-10-11 加"自动仿真重试"时我先把逻辑加在**最后**那处 —— 当场没生效；
      // 这是本轮第 9 处"同一判定多处实现"。逻辑已统一到最前面那处，这里只留兜底。
      log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"客户端指纹被拒"（兜底分支）→ 熔断该家`);
      catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
      breakerRecordFail(provider.id, 403, 0, false, bModel);
      return rawMode ? { retryable: upstream.status } : false;
    }
    if (upstream.status === 401 || upstream.status === 403 || upstream.status === 429 || upstream.status >= 500) {
      // likely stale/misconfigured key, rate-limited, or dead endpoint —— 冷却缓存，防风暴（R3）
      // R25：429（限流）计入熔断——不熔断会加剧限流；短熔断（90s）已足够退避
      catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
      // 429 时把服务端的 Retry-After 传下去（真实客户端会遵循它）
      // 传 detail：让 breakerRecordFail 能识别"这个模型被下架了"的 403（只冷却该模型，
      // 不把整家连坐 30 分钟 —— 实测 commandcode 退役 ling 免费档时误伤了 deepseek/glm）。
      breakerRecordFail(provider.id, upstream.status, upstream.status === 429 ? retryAfterMs(upstream) : 0, false, bModel, detail);   // V2：按状态码分级熔断（401/403 → 30 分钟）
      // raw 模式（资源子路由）：这不是"资源不存在"而是"这家上游暂时不可用"，
      // 把状态码带回去让调用方回 502，避免误导客户端以为 response 已被删除
      return rawMode ? { retryable: upstream.status } : false;
    }
    // 审计修复（P1，本次）：确定性 4xx（401/403/429 之外的 4xx）**立即终止该模型的 failover**。
    // 旧版把 400/404 也归入"可切换"分支（有意为之的注释），结果是同一个"请求本身有错"的 body
    // 被原样重发给每一家供应商（N 倍计费 + N 倍风控画像），客户端最终拿到可重试的 503
    //（误导用户/客户端反复重试同一个必然失败的请求）。
    // 保留的例外：上游**内容拦截**（sensitive words / content_blocked）——换一家供应商 +
    // R9c 降敏重试可能成功，继续 failover（见上方的降敏重试）。
    // 这两种 4xx 都说明上游**能正常应答**（策略性拒绝，连接性是健康的）→ 释放熔断半开探测
    // 名额；否则"确定性 4xx 不记失败"会让半开名额永远被占（熔断卡死）。
    //
    // ⚠ 2026-10-14：这里原调 breakerRecordSuccess，会**清零 fails**。而紧接着下面的
    // PROVIDER_SIDE_4XX_RE 分支要记一次失败（临时额度类落模型级、攒够 3 次才冷却）。
    // 清零与记录交替 → 计数永远停在 1，**永远开不了闸**（审计实测：25 次请求 0 次熔断，
    // 而日志每次都写"冷却该家"）。改成 breakerReleaseSlot：只交还半开名额，
    // 不动失败计数与 lastOkAt —— "这不是该家的错"≠"它刚才正常应答过"。
    breakerReleaseSlot(provider.id, bModel);
    if (!contentBlocked) {
      // 404 的处置（2026-10-13 修）：
      //  · 上游**不实现该路由**（某些供应商没有 /responses，返回通用 404/空体）：换下一家有意义；
      //  · 上游**说这个模型不存在/不支持**：这也是**供应商侧**事实，同样要换下一家。
      //
      // ⚠ 旧实现把后者当"确定性错误"**终止 failover**（理由写的是"重发给每一家只是 N 倍计费"）。
      // 那个理由**只在"模型全局不存在"时成立** —— 而配置里同一逻辑模型常常声明了多家，
      // 其中一家配置过期/写错是**常态**，正是 failover 存在的意义。
      // 实测事故（cline 桌面版，2026-10-13）：配置里 deepseek-v4-pro 声明了 sensenova 与
      // opencode-go 两家，sensenova 回 404，网关**直接终止**，客户端拿到
      // "the provider does not offer this model" 而整轮任务失败 —— 而 opencode-go 本可服务。
      //
      // 这与 400 那条路径（2026-09-23 已修，见下方 MODEL_UNSUPPORTED_BY_PROVIDER_RE 处）
      // 是**同一个教训**：别把供应商侧问题当成请求侧问题。404 侧此前漏了。
      // 代价：配置过期的供应商每次会白打一个 404（快、不耗额度），远小于整轮失败。
      if (upstream.status === 404) {
        const routeMissing = ROUTE_MISSING_RE.test(detail);
        // raw 模式（Responses 资源子路由 GET/DELETE/cancel）没有"模型"概念：
        // 404 就是"这个资源/路由不存在"，保持原有契约不变。
        if (rawMode) return { notFound: true, routeMissing };
        if (MODEL_MISSING_RE.test(detail)) {
          log(`upstream ${provider.id} HTTP 404 判定为"这家不提供该模型"（模型不存在/不支持）`
            + ' → 继续 failover（不熔断该家、不冷却账户；该家对别的模型仍然正常。'
            + '若长期如此，请从配置的 models 里移除该映射，或把它排到后面的优先级）');
          noteModelNotOffered(provider, body && body.model);   // 2026-10-29：排到最后，别再每轮白试
          // 刻意**不调 breakerRecordFail**：该家对别的模型完全正常，记失败会连坐整家。
          // 半开名额已在上方交还（见本段开头的 breakerRecordSuccess）。
          return false;
        }
        log(`upstream ${provider.id} HTTP 404（未见"模型不存在"特征，按路由不存在处理）→ 继续 failover`);
        return false;
      }
      // 2026-09-15 实测修复：**供应商侧 4xx（账号/额度/权限/套餐）不属于"请求本身有错"**——
      // 实测 b.ai 余额为 0 时回 HTTP 400 `credit insufficient balance: balance=0`，旧实现
      // 把它当确定性错误终止 failover，用户明明还有可用的 chiyi-ds 却直接失败（且客户端被告知
      // "请求无效"，排查方向全错）。现在按"这家暂时不能服务"处理：冷却 + 熔断 + 继续换下一家，
      // 与 401/403 同类（余额/欠费类状态在充值前不会自愈 → 长熔断，避免反复打点）。
      if (PROVIDER_SIDE_4XX_RE.test(detail)) {
        const persistent = PERSISTENT_ACCOUNT_RE.test(detail);
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"供应商账号/额度/权限"类错误`
          + `（${persistent ? '长期状态 → 冷却整家' : '临时状态 → 仅冷却该模型'}）并继续 failover`);
        catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
        // ⚠ 2026-10-14 修正（审计实测：25 次请求 → 0 次熔断，日志却每次说"冷却该家"）：
        // 旧写法是 `persistent ? 403 : 0`。**`0` 是"网络层失败"的哨兵值**，被
        // isProviderWideFailure 判成"整家级"，却没有 immediate（401/403 那种一次就开闸的），
        // 于是每次只把 fails 加到 1 —— 而上面几行刚调过 breakerRecordSuccess（清零），
        // 计数永远停在 1 → **永远开不了闸**，而日志每次都宣称"冷却该家"。行为与日志相反。
        // 现在按规则 2 的分工：长期（充值前不会自愈）→ 403 整家长熔断；
        // 临时（如 `insufficient resources`）→ 传真实 4xx，落模型级、攒够 3 次冷却该模型。
        breakerRecordFail(provider.id, persistent ? 403 : upstream.status, 0, false, bModel);
        return rawMode ? { retryable: upstream.status } : false;
      }
      // ⚠ 指纹类拒绝必须排在"供应商账号/额度"判定**之前**：它长得像 403（也会被
      // PROVIDER_SIDE_4XX_RE 或裸 403 规则吃掉），但处置完全相反 —— 不是这个账号有问题，
      // 而是"你这个客户端不被允许"。换 Key 没用，重试没用，继续打只会加剧风控。
      // 实测事故：cline 对一个**地区受限的模型**回 403 "is not available in your region"，
      // 旧实现把它当供应商级 403 → **整家熔断 30 分钟**，把该家另外 13 个完全正常的模型
      // 一起封掉（模型全量测试里 4 个 nvidia/nex 模型瞬间失败就是这个原因）。
      // 现在：地区/套餐受限 → 归入"这家没有该模型"（不熔断该家）；
      //       真正的客户端指纹拒绝 → 长熔断该家并明确告知用户原因。
      if (CLIENT_FINGERPRINT_RE.test(detail)) {
        // ⚠ 这里是**第二处**指纹判定（本函数里同一 regex 判了两遍）。
        // 上面那处（`!contentBlocked` 之前）会先命中并 return，所以这一处对本情形是**死代码**；
        // 2026-10-11 加"自动仿真重试"时我先把逻辑加在了这里 —— **当场没生效**，
        // 因为请求根本走不到这行。逻辑已移到上面那处，这里只保留兜底（行为与旧版一致）。
        // 这是本轮第 8 处"同一判定两处实现"；同一个函数内也会发生。
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"客户端指纹被拒"（兜底分支）→ 熔断该家`);
        catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
        breakerRecordFail(provider.id, 403, 0, false, bModel);
        return rawMode ? { retryable: upstream.status } : false;
      }
      // 2026-09-23 修复：**这家没有这个模型**不是"请求本身有错" —— 换下一家有意义，
      // 必须继续 failover（旧实现归入下面的"确定性 4xx"而终止，用户拿到 400 而非可用的下一家）。
      // 实测事故：amd 回 400 "Requested model DeepSeek-V4.1-Flash not supported"，
      // 而同一逻辑模型在 workbuddy/cline 上都可用，用户却直接拿到 400。
      // 刻意**不调 breakerRecordFail**：熔断器是按供应商粒度，该家对别的模型完全正常，
      // 记失败会连坐整家（正是上方 :2536 注释所警告的情形）。半开名额已在上方交还。
      // 2026-09-30 扩充：**地区/套餐受限**（"is not available in your region"/"for your plan"）
      // 也属这一类 —— 它同样是**模型级**事实，不该连坐整家。
      if (isModelUnavailableByProvider(upstream.status, detail)) {
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"这家不提供该模型"`
          + `（含地区/套餐受限）→ 继续 failover（不熔断该家；若长期如此，请从配置的 models 里移除该映射）`);
        noteModelNotOffered(provider, body && body.model);   // 2026-10-29：排到最后，别再每轮白试
        return rawMode ? { retryable: upstream.status } : false;
      }
      // 2026-10-08 新增：**上游自己坏了**，但被包在 4xx 里回给我们 → 同样要继续 failover。
      //
      // `bad_response_status_code` 是 new-api / one-api 系的错误码，语义是
      // "**我转发出去的那个上游**返回了坏状态码" —— 这是**供应商侧**故障，
      // 换一家重试完全有意义；而下面的"确定性 4xx 一律终止 failover"会把它当成
      // "你的请求有问题"，于是优先级更高但坏掉的那家**直接把请求打死**。
      //
      // 实测（本机真实配置）：h-e.top（priority 1）对 `glm-5.3-flash` 回这个 400，
      // 而 opencode-go（priority 3）明明能服务该模型，却根本没被尝试 —— 用户拿到 400。
      // 这与 :3915 那条"这家没有这个模型"是同一类错误：**把供应商侧问题误判成请求侧问题**。
      // 同样刻意不调 breakerRecordFail（可能是该模型个例，不该连坐整家）。
      if (UPSTREAM_BROKEN_4XX_RE.test(detail)) {
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"上游侧故障被包成 4xx"`
          + `（${maskSecrets(String(detail || '')).slice(0, 80)}）→ 继续 failover（不熔断该家）`);
        return rawMode ? { retryable: upstream.status } : false;
      }
      // WorkBuddy 的 `11128` —— **同一个错误码有四种完全不同的成因**（2026-10-21 修订）。
      //
      // 旧实现只认一种：「≈2% 随机渠道风控，换下一发就行」，于是**永远重发同一份旧凭据**。
      // 实测事故：09:48–09:51 连续 6 次 11128，而 09:55 之后同样请求全成功 ——
      // 两者之间唯一变化是**网关重启**（= 内存里的凭据缓存被清掉）。
      //
      // 四种成因：
      //   ① **accessToken 已不认**：桌面 App 升级/轮换凭据后缓存里还是旧的，
      //      且 `expiresAtMs` 未到 → 不触发刷新 → 一直 11128。**2026-10-20 那次事故是这个**。
      //   ② **缺 X-Conversation-\* 三头**：上游 msg 是 "conversation id missing"（issue #139）。
      //      现在 workbuddyHeaders 已统一补上，不会再走到这里。
      //   ③ **`role: "developer"`**：上游只认 `system`（参照实现标为 load-bearing；translateBody 已处理）。
      //      translateBody 的 "role 兼容" 一节早已改写，无需重复实现。
      //   ④ **系统提示词指纹**（2026-10-20 傍晚起，见 WB_CHANNEL_IDENTITY_RE 上方注释）：
      //      system 里出现 "You are an AI agent powered by DeepSeek Harness." 即被拒，
      //      与凭据、头、出口 IP、请求体量全都无关。本版由 translateBody 的渠道身份改写消除。
      //      ⚠ 若这里**仍然**收到 11128，说明上游换了新指纹 → 开 `DSH_GATEWAY_DUMP_WB11128=1`
      //      转储现场，再照 WB_CHANNEL_IDENTITY_RE 的实测表逐项做受控实验。
      //
      // 因此处置仍是：**作废该家凭据缓存**（让下一次尝试重新读桌面 auth 文件）+ 继续 failover。
      // 这样即使真的是①，下一轮候选/下一次请求也能自愈 —— 不必再靠"重启网关"。
      //
      // ⚠ 仍**不调 breakerRecordFail**：11128 不代表"这家坏了"（下一秒就可能好），
      //   按供应商粒度记失败会连坐整家。半开名额已在上方交还。
      // ⚠ 也不记账户级冷却：多账户轮换时会把所有 Key 逐个拖黑，反而更糟。
      if (WORKBUDDY_CHANNEL_BLOCK_RE.test(detail)) {
        // 现场转储（2026-10-25 审计修复）：这一行原先**不存在** ——
        // `dumpWorkbuddy11128` 自 a661323 引入起从未被调用过，是死代码，
        // 而注释/日志/README 三处都在承诺"开 DSH_GATEWAY_DUMP_WB11128=1 就能转储比对"。
        // 后果：11128 复发时用户照 README 打开开关，一个字节都不会落盘，
        // 排错路径直接断掉 —— 偏偏这是本项目唯一还在"猫鼠游戏"里的功能。
        // 函数自己判 env，未开启时立即 return，无额外开销。
        dumpWorkbuddy11128(provider, lastSentBody, detail);
        const missingConv = /conversation\s+id\s+missing/i.test(String(detail || ''));
        const dropped = String(provider.auth || '').toLowerCase() === 'workbuddy'
          ? invalidateWorkBuddyCredential(provider.id) : 0;
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为 WorkBuddy 渠道校验拒绝（11128）`
          + (missingConv
            ? '：上游明确说 **conversation id missing** → 缺 X-Conversation-* 三头（本版已自动补，若仍出现请反馈）'
            : `：已作废该家 ${dropped} 条凭据缓存，下一次尝试会重新读取桌面 auth 文件`
              + '（若身份改写已开启仍反复出现，多半是上游换了提示词指纹 → DSH_GATEWAY_DUMP_WB11128=1 转储比对）')
          + ' → 继续 failover，不终止客户端任务');
        return rawMode ? { retryable: upstream.status } : false;
      }
      // 2026-10-14 新增（实测：opencode-go 的 `400 {"model":"deepseek-v4.1-flash"}`）：
      // 上游回了一个**不带任何错误说明**的 4xx —— 那说明不了"请求有问题"，
      // 只说明"这一发没成"。终止 failover 会让整轮任务死在一个上游的瞬时抽风上。
      // 详见 isOpaqueProvider4xx 的定义处。
      if (isOpaqueProvider4xx(upstream.status, detail)) {
        log(`upstream ${provider.id} HTTP ${upstream.status} 响应体没有任何错误说明`
          + `（${maskSecrets(String(detail || '')).slice(0, 60) || '空体'}）→ 判定为"这一发没成、请求本身没问题"`
          + ' → 继续 failover（不熔断该家、不冷却账户）');
        // ⚠ 审计 s14（中）：这里原来调 `breakerRecordSuccess` —— 等于把一次 4xx 记成**成功**。
        // 后果：一个只会回"空体 400"的坏上游永远不会被熔断（fails 每次被清零），
        // 而且半开探测会被当作成功关闭。语义上这既不是成功也不是故障，
        // 只该**交还**半开名额（与上面「不支持该线协议」同一处置）。
        breakerReleaseSlot(provider.id, bModel);
        return rawMode ? { retryable: upstream.status } : false;
      }
      // 「该模型不支持这条线协议」（2026-11-12，agentrouter 三款 GPT 实测）。
      //
      // ⚠ 这一支必须**也**落在通用 4xx 段，不能只写在上面的 `opts.accountScoped` 块里。
      //   实测（tests/gateway.test.js 的 agentrouter 用例）：/v1/chat/completions 直通时
      //   `accountScoped` 为 false，那条分支根本不会被评估，请求直接落到下面的
      //   「确定性 4xx → 记为候选失败」，用户只看到一句 400 —— 与本次要修的问题一模一样。
      //   两条路径（账户池 / 非账户池）都得给同一句可执行的提示，否则修了这条漏那条。
      if (isModelWireUnsupported(detail)) {
        const hint = suggestedEndpointHint(detail);
        // ⚠ 给用户看的是**配置里该填的枚举值**，不是上游说的 URL 路径（审计 M5）
        const apiValue = wireHintApiValue(detail);
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"该模型不支持这条线协议"（请求本身没问题：`
          + `上游/该家把 tools 与 reasoning 一起发给了一个不收的端点）→ 继续 failover（不熔断该家、不冷却账户）；`
          + `**请在供应商设置里把该模型的「上游协议」(api) 改成 ${apiValue}`
          + (hint ? `（上游原话提到的路径是 ${hint}，但这里要填的是枚举值 ${apiValue}）` : '')
          + `**，或退一步把 reasoning 关掉（reasoning_effort: 'none'）`);
        if (opts && opts.failureSink) opts.failureSink.modelScopeOnly = true;
        breakerReleaseSlot(provider.id, bModel);
        // configClass：配置写错、不是故障 —— 10 秒固定短冷却 + 503 文案带原因（审计 M15）
        breakerRecordFail(provider.id, upstream.status, 0, false, bModel, detail, {
          configClass: true,
          configHint: `该模型在这条线协议上不接受 tools + reasoning，请把该模型的「上游协议」(api) 改成 ${apiValue}`,
        });
        return rawMode ? { retryable: upstream.status } : { deterministic4xx: {
          status: upstream.status, upstreamStatus: upstream.status, wireUnsupported: true, wireHint: apiValue,
        } };
      }
      const status = DETERMINISTIC_4XX_STATUS[upstream.status] || 400;
      // ⚠ rawMode（Responses 子资源路由：GET/DELETE/cancel）保持**原语义**不变：
      // 那里换家没有意义（"这个 response id 在别家不存在"），调用方按资源语境回错误。
      if (rawMode) {
        log(`upstream ${provider.id} 确定性 4xx HTTP ${upstream.status} → 终止 failover（回 ${status}，不回显上游原文）`);
        return { stop: { status, upstreamStatus: upstream.status } };
      }
      log(`upstream ${provider.id} 确定性 4xx HTTP ${upstream.status} → 记为候选失败，**继续 failover**（回 ${status}，不回显上游原文）`);
      // 2026-10-15（用户明确要求）：**不再 terminate**，而是记下"最后那个确定性 4xx"并继续走完候选。
      //
      // 旧行为（"确定性 4xx 一律终止 failover"）的代价在实测里非常具体：commandcode 偶尔回
      //   HTTP 400 {"error":{"message":"{\"message\":\"invalid request error trace_id: …\"}"}}
      // 而它**不是**请求侧问题 —— 同一家同一模型前后各一次都 200（实测 14:54:10 成功 →
      // 14:54:25 这个 400 → 14:54:19 又成功）。旧实现就地 return 终止 → 用户整轮任务拿到 400 而死，
      // 而 amd / x666 / cline / nvidia / muyuan.do 这些候选**一次都没被尝试**。
      //
      // 用户要求：任何一家失败都必须继续按优先级往下走，"最终由 commandcode 兜底"。
      // 因此这里改成：记住这次失败（含状态码），继续 for 循环；只有**全部候选都失败**时，
      // 调用方才把记下的确定性 4xx（优先于泛化的 503 "all providers unavailable"）回给客户端 ——
      // 这样既保住了"N 倍计费"的顾虑，又不会让优先级高的一家的抽风打死整轮任务。
      breakerReleaseSlot(provider.id, bModel);   // 上游连接性是健康的 → 交还半开名额（不清失败计数）
      return { deterministic4xx: { status, upstreamStatus: upstream.status } };
    }
    log(`upstream ${provider.id} HTTP ${upstream.status} 判定为内容拦截 → 继续 failover（换供应商/降敏）`);
    return false;
  }
  // D2（审计修复）：成功清零**移到 SSE 首事件偷看之后**。
  // 旧实现在此处（2xx 即清零）就删掉熔断条目，而"200 + 首事件是错误"的判定在其后 ——
  // 于是那条路径上的 breakerRecordFail 用 breaker.get(id) || {fails:0} 取到**全新**条目，
  // fails 恒为 1、state 恒为 'closed' → `fails >= 3` 永不成立 → **熔断器完全失效**。
  // 对恒回 200 + event:error 的上游（实测 api.chiyi.cc 形态），每个请求都白打一轮上游
  //（延迟 + 计费），设计意图（连续 3 次即退避保护账号）完全落空。
  let bodyStream = upstream.body;
  let ctype = String(upstream.headers.get('content-type') || 'application/json');
  // ⚠ 截断检测的状态必须声明在**函数作用域**，不能放进下面的 `if (bodyStream) { … }` 块。
  //
  // 第一版就写在了块内（`const`/`let` 是块级作用域），而收尾时在**块外**引用
  // `isSseStream` / `tailHasTerminal` —— 直接 ReferenceError，`forward()` 抛异常、
  // 客户端拿不到任何响应，表现为**整条直通路径挂起**
  //（实测：上游 SSE 全部发完并 end()，客户端一个字节都收不到）。
  //
  // 教训：这段逻辑跨"读循环"与"收尾"两处使用，状态就必须活在两者共同的祖先作用域里。
  const TAIL_MAX = 8192;
  let tail = '';
  let truncated = false;
  // ── loop_guard（2026-10-25，吸收自 magpie `loop_guard.go`）──
  // 直通路径是字节透明的（不解析整条流），所以这里要单独做一件事：从 SSE 帧里
  // **只取正文增量**喂给守卫。不做通用 JSON 解析，而是按三种协议的固定片段定位，
  // 理由是这条路径上每帧都要跑一次，能用 indexOf 就不用 JSON.parse
  //（magpie 也是同口径：没有 `delta`/`candidates` 字节的事件**直接跳过不解析**）。
  const loopGuard = ACTIVE_LOOP_GUARD ? makeLoopGuard() : null;
  let loopText = '';
  let loopSseBuf = '';
  /** 从一段 SSE 文本里抽取正文增量（三协议），喂给守卫；命中返回文案。 */
  const feedLoopGuard = (chunk) => {
    if (!loopGuard) return null;
    loopSseBuf += chunk;
    // 只保留最后不完整的一段，避免缓冲无界增长
    let nl = loopSseBuf.lastIndexOf('\n');
    if (nl < 0) { if (loopSseBuf.length > 1 << 20) loopSseBuf = ''; return null; }
    const ready = loopSseBuf.slice(0, nl + 1);
    loopSseBuf = loopSseBuf.slice(nl + 1);
    for (const line of ready.split('\n')) {
      if (!line.startsWith('data:')) continue;
      const payload = line.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      // 便宜的预筛：这一帧里没有正文关键字就整帧跳过（绝大多数帧是元数据帧）
      if (payload.indexOf('delta') < 0 && payload.indexOf('"parts"') < 0) continue;
      let json = null;
      try { json = JSON.parse(payload); } catch { continue; }
      const words = loopGuardWordsOf(json);
      if (!words) continue;
      const t = loopGuard.feed(words);
      if (t) return t;
    }
    return null;
  };
  const TERMINAL_RES = [
    // anthropic：`message_stop` 是显式结束帧；但**不少中转省略它**，
    // 只给 `message_delta` 里的 `stop_reason` —— 那也是"上游说完了"。
    // 第一版只认 message_stop，实测把这种**正常**收尾判成截断（审计复现：
    // anthropic 上游发 message_start+delta+message_delta(stop_reason) 就结束 → 误报 error）。
    /"type"\s*:\s*"message_stop"/,
    /"stop_reason"\s*:\s*"(end_turn|max_tokens|stop_sequence|tool_use)"/,
    /\[DONE\]/,                              // openai chat
    /"type"\s*:\s*"response\.(completed|failed|incomplete)"/,   // openai responses
    /"finish_reason"\s*:\s*"(stop|length|tool_calls|content_filter|function_call)"/,   // chat 兜底
  ];
  const tailHasTerminal = () => TERMINAL_RES.some((re) => re.test(tail));
  // 客户端的线协议：矩阵路径看 clientWire；直通路径看上游路径本身
  //（同协议透传 ⟹ 客户端与上游同一 wire）。
  const clientWire = (opts && opts.matrix && opts.matrix.clientWire)
    || (isAnthropicWire ? 'anthropic-messages' : (responsesMode ? 'openai-responses' : 'openai-chat'));
  // 只有 SSE 响应才谈得上"缺终止标记"：非流式响应的 complete 语义由 HTTP 层保证。
  // 用函数而不是常量 —— `ctype` 会被后面的内容嗅探改写（实测有上游用
  // application/json 回完整的 SSE 帧序列），收尾时要读**改写后**的值。
  const isSseStream = () => String(ctype || '').includes('event-stream');
  // —— SSE「首事件就是错误」识别（2026-09-15 实测事故）——
  // 部分上游（实测 api.chiyi.cc）对失败的请求回 **HTTP 200 + text/event-stream**，流里第一件事
  // 就是 `event: error` + `data: {"error":{"message":"Service temporarily unavailable",...}}`。
  // 旧实现按"成功"直接透传：日志记 status=ok（说谎）、不计熔断、不 failover，客户端拿到的是
  // **上游的错误原文**（用户看到的那句就是这个）。
  // 现在：写响应头之前先偷看首个 SSE 事件——若它是 error，就当作该供应商失败（冷却+熔断+换下一家）。
  // 关键点：此时**还没向客户端写任何字节**，所以 failover 是安全的（客户端最终收到的是
  // 下一家的正常流，或全部失败时网关自己的 503 文案）。
  // 形状判定（③）：Content-Type 会说谎 —— 实测有上游在高负载下用 **200 + application/json**
  // 返回完整的 SSE 帧序列。旧实现只信 header，于是把整条流当 JSON 读、解析失败、整轮报废；
  // 更糟的是那个错误对象还带 status:200，会让可用性探测把**完全可用的模型**判成不可路由。
  // 现在：客户端要流式、header 却说 JSON 时，先偷看首块按**响应体形状**定夺。
  const ctypeSaysSse = /event-stream/i.test(ctype);
  const wantsStream = !!(body && typeof body === 'object' && body.stream === true);
  const mayLieAboutJson = !ctypeSaysSse && /json/i.test(ctype)
    // ⚠ Codex 订阅后端**无论客户端要不要流式都返回 SSE**，而 Content-Type 谎报
    // `application/json`（实测 2026-10-09）。所以对它必须**无条件**嗅探 ——
    // 旧条件只看 `wantsStream`，于是"客户端要非流式"时跳过嗅探、走 JSON 分支，
    // 把整条 SSE 当 JSON 解析 → 回 502「上游返回的不是 JSON」（实测复现）。
    && (wantsStream || isCodexProvider(provider));
  let pendingHead = null;   // 偷看得到的首事件字节（未判失败时原样补发给客户端）
  if (bodyStream && (ctypeSaysSse || mayLieAboutJson)) {
    try {
      const peekReader = bodyStream.getReader();
      const chunks = [];
      let total = 0;
      // 审计 s14（高）：偷看首事件原来是无超时的 `read()` —— 上游回了 200 然后**再不吐一个字节**
      // （挂住/被墙/半开连接）时，这里永久等下去，客户端一个响应头都拿不到，日志也没有任何行。
      // 偷看本该在毫秒级完成，给一个远小于流空闲阈值的上限（30s）就够了；超时按"流已损坏"处理，
      // 走下面的 catch → 取消 body 并换下一家（此时尚未向客户端写任何字节，failover 安全）。
      const peekIdleMs = Math.min(STREAM_IDLE_MS, 30_000);
      while (total < 8192) {
        // eslint-disable-next-line no-await-in-loop
        const { done, value } = await readWithIdle(peekReader, peekIdleMs);
        if (done) break;
        const buf = Buffer.from(value);
        chunks.push(buf);
        total += buf.length;
        const txt = Buffer.concat(chunks).toString('utf8');
        if (/\n\n|\r\n\r\n/.test(txt)) break;   // 首个事件已完整
      }
      const head = Buffer.concat(chunks).toString('utf8');
      pendingHead = Buffer.concat(chunks);
      // header 与响应体形状不一致时，以**形状**为准（③，见上方说明）。
      // 已读字节原样保留在 pendingHead 里，稍后补发 —— 实时性不受影响。
      if (!ctypeSaysSse && shapeOfHead(head) === 'sse') {
        log(`upstream ${provider.id} 的 Content-Type 是「${ctype}」但响应体形状是 SSE`
          + ' → 按流式处理（旧实现会把整轮当 JSON 解析而报废）');
        ctype = 'text/event-stream';
      }
      const hasRealEvent = /event:\s*(message_start|content_block_start|content_block_delta|response\.created|response\.in_progress|response\.output_item)/i.test(head)
        || /"type"\s*:\s*"(message_start|content_block_start|response\.created)"/.test(head);
      const looksError = !hasRealEvent && (/event:\s*error/i.test(head) || /"type"\s*:\s*"error"/.test(head.slice(0, 2048)));
      if (looksError) {
        // ① 上游说"不支持 thinking"（实测 amd/GLM-5.3-Flash：HTTP 200 + SSE 首事件 error）
        //    → 去掉顶层 thinking 参数重试一次。此刻尚未向客户端写任何字节，重试是安全的。
        let revived = null;
        if (isAnthropicWire && THINKING_UNSUPPORTED_RE.test(head) && stripThinkingParam(body)) {
          try { await peekReader.cancel(); } catch { /* 忽略 */ }
          revived = await retryWithoutThinking(provider, upstreamPath, upstreamHeaders, body, timeoutMs);
          if (revived && revived.ok) {
            log(`upstream ${provider.id} 不支持 thinking（HTTP 200 + SSE 首事件错误）`
              + ' → 去掉顶层 thinking 参数后重试成功（已记住该家）');
            upstream = revived;
            bodyStream = revived.body;
            ctype = String(revived.headers.get('content-type') || 'application/json');
            pendingHead = null;
          } else if (revived) {
            log(`upstream ${provider.id} 去 thinking 重试仍非 2xx：HTTP ${revived.status}`);
          }
        }
        // ② 重试无效 → 按既有规则判该家失败并换下一家
        if (!(revived && revived.ok)) {
          const detail = head.replace(/\s+/g, ' ').slice(0, 200);
          log(`upstream ${provider.id} HTTP 200 但 SSE 首事件是错误 → 判定该家失败并换下一家：${maskSecrets(detail)}`);
          catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
          breakerRecordFail(provider.id, 0, 0, false, bModel);   // 短熔断（连续 3 次 / 或半开探测失败）
          try { await peekReader.cancel(); } catch { /* 忽略 */ }
          return rawMode ? { retryable: 0 } : false;
        }
      }
      peekReader.releaseLock();   // 未判失败：把流交回下面的正常消费路径
    } catch (peekErr) {
      // ⚠ 偷看抛错 = **上游流本身坏了**，不能"按正常流继续"。
      //
      // `getReader()` / `read()` 只会在两种情况下抛：流被锁住，或流已 errored。
      // 两种都意味着这个 body 已经**用不了**了 —— 继续往下走，正常消费路径会在
      // 更靠后的位置再炸一次，而那时可能已经 `writeHead(200)`，
      // 于是异常冒到 `routeRequest` 的兜底 catch、被包装成 400 却一个字节也写不出去
      // → **客户端 0 字节、连接不关**（审计 2026-10-09 D5 实测：
      //   客户端 4s 内既没收到响应头也没收到错误，socket 一直开着）。
      //
      // 此刻**还没向客户端写过任何字节**，所以"换下一家"是安全且正确的选择 ——
      // 与下方"上游响应头之前出错就 failover"的处理一致。
      log(`upstream ${provider.id} 首事件偷看失败（流已损坏，换下一家）：${peekErr && peekErr.message}`);
      pendingHead = null;
      try { peekReader.releaseLock(); } catch { /* 已释放/已取消 → 忽略 */ }
      try { await bodyStream.cancel(); } catch { /* 忽略 */ }
      return rawMode ? { retryable: 0 } : false;
    }
  }
  // D2（审计修复）：到这里才确认"上游确实给出了正常事件"（用了流式则已通过首事件偷看），
  // 此时清零熔断计数才是诚实的；提前到 2xx 处会让"200 + 错误 SSE"永远无法熔断。
  breakerRecordSuccess(provider.id, bModel);
  // ── 协议矩阵：上游线协议 ≠ 客户端协议 → 翻译后再写给客户端 ──
  // 位置是刻意的：**晚于**首事件偷看（那时才确认上游给的是正常流，否则会把"上游 200 +
  // 错误 SSE"翻译成一条客户端看不懂的成功响应），**早于**任何 res.writeHead
  //（响应头一写，形状就改不了了）。
  // 同协议时 mx 为空或两值相等 → 完全走原来的透传路径，一个字节都不多绕。
  {
    const mx = opts && opts.matrix;
    if (mx && mx.upstreamWire && mx.upstreamWire !== mx.clientWire) {
      log(`[matrix] ${mx.model}: 客户端 ${mx.clientWire} ← 上游 ${mx.upstreamWire}（翻译${mx.clientStream ? '流式' : '非流式'}）`);
      // 用量记账（2026-10-13 审计补）：矩阵路径此前**完全不记**，
      // 而它正是 DSH 最常见的链路（anthropic 客户端 → chat 上游）——
      // 实测 `_scratch/audit-usage-coverage.cjs`：直通 1 条、矩阵 0 条。
      // 用 sink 回传而不是直接在这里记：用量要等响应翻完才知道。
      const mxUsage = {};
      // 有界恢复所需的上下文：**上游实际收到的** body（已过 TOOL_SAVER 压缩）与同一组请求头。
      // 只给流式矩阵路径用；非流式/直通路径不在本函数考虑范围内（它们没有"流中途补发"的概念）。
      const recWire = mx.upstreamWire === 'openai-responses' ? 'responses'
        : (mx.upstreamWire === 'anthropic-messages' ? 'messages' : 'chat');
      const recovery = (!outBodyForRecovery || typeof outBodyForRecovery !== 'object') ? null : {
        body: outBodyForRecovery,
        proto: recWire,
        url: upstreamUrlFor(provider, upstreamPath),
        headers: upstreamHeaders,
        // 免费车道续写补发同样要带 dispatcher，否则中途续写那一次会被指纹校验 403
        dispatcher: init.dispatcher,
        signal: controller.signal,
      };
      const mxRet = await forwardMatrixResponse({ res, upstream, bodyStream, ctype, pendingHead, mx, usageSink: mxUsage, recovery });
      // 审计 s18（中）：`broken`（上游流中途炸／超时而我们已 destroy 客户端）与 `truncated`
      // （上游腰斩、就地回了 502）以前都落成 status=ok —— 事故在用量报表里完全看不见。
      // 记账口径分开表示，便于事后区分"上游断了"与"上游答完了"。
      if (mxRet && (mxRet.broken || mxRet.truncated)) {
        log(`[matrix] ${mx.model}: 上游流${mxRet.broken ? '中断（broken）' : '被腰斩（truncated）'}，按失败记账`);
        // 上游把流切断是这家的问题 → 记一次模型级失败（半开名额已在成功分支交还过，这里只加计数）。
        try { breakerRecordFail(provider.id, 0, 0, false, bModel); } catch { /* 记账不该影响转发 */ }
      }
      try {
        recordUsage({
          ts: startedAt,
          // 同上（直通路径）：折回逻辑名，避免同一模型因上游 ID 不同被拆成多行。
          // 矩阵路径的 `mx.model` 是上游 ID，所以这里也统一走 logicalModelOf。
          model: logicalModelOf(provider, mx.model || (body && body.model)) || '',
          provider: provider.id,
          endpoint: upstreamPath,
          status: mxRet === false ? 'fail'
            : (mxRet && mxRet.stop ? 'fail:' + (mxRet.stop.status || '')
              : (mxRet && mxRet.broken ? 'fail:broken'
                : (mxRet && mxRet.truncated ? 'fail:truncated' : 'ok'))),
          stream: !!mx.clientStream,
          durMs: Date.now() - startedAt,
          ttfbMs: 0,
          inTok: mxUsage.inTok, outTok: mxUsage.outTok,
          cacheRead: mxUsage.cacheRead, cacheWrite: mxUsage.cacheWrite,
          // ⚠ 这个标记必须转发！漏了它 → 上面的减法不执行 →
          // 含缓存的 inTok 与 cacheRead 一起落盘 → 聚合端总输入重复计数。
          //（实测：responses 矩阵路径 inTok=1000 + cacheRead=900 → 总输入 1900，虚高 90%。）
          inTokIncludesCache: !!mxUsage.inTokIncludesCache,
        });
      } catch (e) {
        // ⚠ 不要静默！第一版这里写的是 `catch {}`，于是"矩阵记账没生效"完全无声，
        // 只能靠覆盖度测试猜。本次审计的教训：旁路失败要留痕（但不影响转发）。
        log(`usage: 矩阵路径记账失败（不影响转发）：${(e && e.message) || e}`);
      }
      return mxRet;
    }
  }
  // 上游被强制流式、而客户端要非流式 → 聚合后回单条 JSON（2026-09-16：直通路径补齐 quirk 语义）
  if (needAggregate && bodyStream && /event-stream/i.test(ctype)) {
    const completion = await aggregateOpenAIStream(upstream, pendingHead);
    if (res.destroyed || res.writableEnded) return false;
    // ⚠ 上游被腰斩 → 就地回 502，**不要**把半截内容包装成 `finish_reason:"stop"` 交付，
    // 也不要返回 falsy 触发 failover（那会把 502 变成误导性的
    // `all providers … are unavailable`）。客户端此时还没收到任何东西。
    if (completion && completion.truncated) {
      json(res, 502, { error: { message: completion.reason, type: 'upstream_truncated' } });
      return true;
    }
    json(res, 200, completion);
    return true;
  }
  // ── 直通路径的"上游 200 但不是我们要的东西"检测 ──
  // 真实高频形态：上游前面挂了反代/CDN，它自己出错时回 **200 + text/html 错误页**。
  // 直通路径不解析响应体，于是旧实现把这页 HTML 原样配 200 发给客户端 ——
  // 客户端拿到"成功"却解析失败，而网关日志一片干净。
  //
  // ⚠⚠ 判据**必须只认 text/html**，不能写成"content-type 不是 JSON 就算错"。
  // 实测踩到（2026-10-08，本轮修复引入又修掉）：`agentrouter` 是**合法供应商**，
  // 它的正常响应就是 `200 + text/plain; charset=utf-8`，body 完全合法的 JSON ——
  // 按"不是 JSON 就拦"会把一家**本来能用**的供应商打成 502，
  // 比原来那个"HTML 被透传"的问题严重得多（后者至少客户端能看出不对）。
  // 反代/CDN 的错误页无一例外用 text/html，所以只认它既够用又不误伤。
  if (!wantsStream && upstream.status === 200 && !ctypeSaysSse && /text\/html|application\/xhtml/i.test(ctype)) {
    log(`upstream ${provider.id} 返回 200 但 content-type=${ctype}（客户端要 JSON）→ 判定为上游/反代错误页，不再透传`);
    try { await upstream.body?.cancel(); } catch { /* 忽略 */ }
    return {
      stop: {
        status: 502,
        upstreamStatus: upstream.status,
        reason: `上游返回 200 但内容是 HTML（Content-Type: ${ctype}）—— 通常是上游前面有反代/网关插了错误页`,
      },
    };
  }
  // success: stream through
  // 2026-10-15（用户规则：任何一家失败都要继续往下走）：**惰性写响应头**。
  //
  // 旧实现无条件先 writeHead —— 一旦写出 `res.headersSent` 即为真，调用方的
  // `if (res.headersSent) return` 守卫就把 failover 彻底挡死。于是"上游接了连接、
  // 回了 200 头，然后一个字节都不发就断开"这种形态（实测 commandcode 42 秒后被掐断、
  // 已产出 0 字符）只能就地报错，其余候选一次都不试。
  // 现在把写头推迟到"真的要有正文写出去"的那一刻；若到死都没有正文，就一个字节都不写，
  // 由下面的 `if (!headWritten)` 分支交回 failover。
  let headWritten = false;
  const writeHeadOnce = () => {
    if (headWritten) return;
    headWritten = true;
    res.writeHead(upstream.status, {
      'content-type': ctype,
      'cache-control': 'no-cache',
      'access-control-allow-origin': '*',
    });
  };
  // ④ 解码速度计量：只统计"真正流出正文"的那段时间（reasoning token 剔除，见上方说明）。
  // 内存上界 8KB，不随流长度增长；失败绝不影响转发。
  // ⚠ 必须建在 pendingHead 补发**之前**：偷看过的首事件是直接写给客户端的，
  // 不经过下面的读循环 —— 少喂这一口，"首字"就会被算到第二个 chunk 上，
  // 窗口变成 ~0ms，速度永远测不出来（测试 T=decodemeter 抓到的）。
  const meter = makeDecodeMeter();
  if (pendingHead && pendingHead.length) {
    // 偷看过的首事件原样补发（客户端不该察觉这一步）
    try { feedDecodeMeter(meter, pendingHead.toString('utf8')); } catch { /* 计量失败绝不影响转发 */ }
    // 截断检测的尾部窗口也要吃进这一口 —— 否则"整个流只有首事件"这种
    // 极短响应（偷看把全部字节都读进 pendingHead）会被误判成截断。
    try { tail = (tail + pendingHead.toString('utf8')).slice(-TAIL_MAX); } catch { /* 忽略 */ }
    // ── loop_guard 也必须吃这一口（2026-10-25 实测踩到）──
    // 上游把一个**很短的流**整条塞进一个 TCP 分片时，"偷看首事件"会把**全部字节**读进
    // pendingHead，紧接着在下面对客户端一次性写出，随后 `reader.read()` 直接 `done` ——
    // 读循环里的守卫**一次都不会被调用**。实测：300 个 "Now.\n" 的 SSE 整条 21KB 一次到达，
    // 守卫全程没跑，客户端照样收满 300 帧（"我以为装了守卫"）。
    // 因此这里必须在写出之前补喂一次；命中时照样把 pendingHead 原样写出去（字节透明），
    // 只把 loopText 立起来，交给下面的收尾分支补错误事件。
    if (loopGuard && !loopText) {
      const t = feedLoopGuard(pendingHead.toString('utf8'));
      if (t) {
        loopText = t;
        guardStats.loopGuard += 1;
        log(`[loop] 直通路径（${provider.id}）：答复陷进重复（整条流在首个分片内就已判出）→ 主动切断：${t}`);
      }
    }
    if (opts && typeof opts.onSniff === 'function') {
      try { opts.onSniff(pendingHead.toString('utf8')); } catch { /* 忽略 */ }
    }
    try { writeHeadOnce(); res.write(pendingHead); } catch { /* 客户端可能已断开，下面循环会兜住 */ }
  }
  if (bodyStream) {
    const reader = bodyStream.getReader();
    // ⚠ 直通路径的**截断检测**（2026-10-09 第三次审计补）。
    //
    // 同协议（客户端 anthropic ← 上游 anthropic，或 chat ← chat）时矩阵为空，
    // 走这条"一个字节都不多绕"的透传路径。它此前**只转发、不判断上游有没有说完** ——
    // 于是上游被干净腰斩（代理掉线、对端 close 而不 reset，`reader.read()` 返回
    // `done:true` 且**不抛异常**）时，照样 `res.end()` 收尾：
    // 客户端拿到 200 + 半截内容，以为模型答完了。**这正是用户报的"任务静默终止"。**
    //
    // 实测（审计复现）：上游 anthropic-messages 只发 message_start + 一个
    // content_block_delta 就断开 → 客户端 anthropic 拿到 200 + 半截内容，无任何错误。
    //
    // 这里不解析协议（那会把这个"零开销透传"的路径变成第二个翻译器），
    // 只用**尾部标记**判断 —— 各家协议都有唯一的终止标记，扫最后几 KB 字节即可：
    //   · anthropic-messages : `message_stop`
    //   · openai-chat        : `[DONE]`
    //   · openai-responses   : `response.completed` / `response.failed`
    // 只在**流式**响应上做（非流式有 content-length，短读会被 HTTP 层发现）。
    // 成本：一个 8KB 的滚动尾巴，与既有的 decode meter / sniff 同级。
    // ⚠ 状态（tail / truncated / TERMINAL_RES / clientWire）已声明在**函数作用域**
    // —— 收尾阶段在块外也要用，放块内会 ReferenceError（见上面的教训注释）。
    // R7 强壮性：读流加"空闲超时"——上游已连接但长时间不吐数据（挂起/代理卡死）时
    // 主动断开，避免 dsh 客户端无限等待后重连（表现为"经常重连模型请求"）。
    const IDLE_READ_MS = 90_000;
    let lastRead = Date.now();
    let idleTimer = setInterval(() => {
      if (Date.now() - lastRead > IDLE_READ_MS) {
        log('upstream stream idle timeout (' + IDLE_READ_MS + 'ms)，断开。');
        clearInterval(idleTimer);
        try { reader.cancel(); } catch { }
        try { res.destroy(); } catch { }
      }
    }, 5000);
    // 审计修复（P1-3）：客户端断开必须**立即取消上游流**。旧版只 try/catch 包 res.write，
    // 但客户端 socket 销毁后 write 既不抛错也不发 error（只返回 false）——catch 是死代码，
    // 循环会一直读到上游结束：用户点"停止"后上游继续生成（重复计费/占额度），
    // 而且最终 return true → 日志与统计记成 status=ok。
    let clientGone = false;
    // Responses 亲和性：从响应字节里嗅探 response.id（JSON 与 SSE 都含 "id":"resp_…"），
    // 只嗅探头部有限字节，取到即停（回调返回 true）。绝不影响转发本身。
    let sniff = (opts && typeof opts.onSniff === 'function') ? { fn: opts.onSniff, text: '' } : null;
    const SNIFF_MAX = 8192;
    const onClientClose = () => {
      if (clientGone) return;
      clientGone = true;
      // 2026-10-14（可观测性）：旧文案只说"取消了上游流"，从这行看不出**是谁**断的、
      // 断了之后这次调用会被记成什么。补上"不记 ok"，让 `stream-broken status=fail`
      // 这行在日志里能自洽（排查"任务莫名终止"时不必再猜）。
      log('client closed connection, cancelling upstream stream（客户端先走了 → 本次不记 ok）');
      try { reader.cancel(); } catch { /* 忽略 */ }
      clearInterval(idleTimer);
    };
    try { res.once('close', onClientClose); } catch { /* 忽略 */ }
    try {
      while (true) {
        if (clientGone || res.destroyed || res.writableEnded) {
          try { await reader.cancel(); } catch { /* 忽略 */ }
          return false;   // 客户端已走：不能记 ok，也不必 failover（调用方有 headersSent 守卫）
        }
        const { done, value } = await reader.read();
        if (done) break;
        lastRead = Date.now();
        try { feedDecodeMeter(meter, Buffer.from(value).toString('utf8')); } catch { /* 计量失败绝不影响转发 */ }
        // 尾部窗口（截断检测用）：只留最后 TAIL_MAX 字节，不随流长度增长
        try {
          tail = (tail + Buffer.from(value).toString('utf8')).slice(-TAIL_MAX);
        } catch { /* 忽略 */ }
        if (sniff) {
          try {
            sniff.text += Buffer.from(value).toString('utf8');
            if (sniff.fn(sniff.text) === true || sniff.text.length >= SNIFF_MAX) sniff = null;
          } catch { sniff = null; }   // 嗅探失败绝不影响转发
        }
        // loop_guard：必须在下面的 res.write **之前**判 —— 这一片一旦写出去，
        // "切断"就只能靠客户端重试了，而这一片往往正是第 257 个重复单元。
        // 命中后先把已读的这一片仍写出去（客户端看到的内容与上游发的完全一致），再跳出循环收尾。
        if (loopGuard && !loopText) {
          const t = feedLoopGuard(Buffer.from(value).toString('utf8'));
          if (t) {
            loopText = t;
            guardStats.loopGuard += 1;
            log(`[loop] 直通路径（${provider.id}）：答复陷进重复 → 主动切断`
              + `（已转发 ${tail.length} 字节尾部窗口）：${t}`);
          }
        }
        // 客户端可能随时断开（点停止/超时/关页）：write 抛 EPIPE 必须捕获，
        // 否则未处理异常会经 async 回调炸掉整个网关进程（C1）
        try {
          // D10（审计修复）：write 返回 false = 下游内部缓冲已满（慢客户端 + 快上游）。
          // 旧实现丢弃返回值继续读上游 → 缓冲无上限增长（网关内存暴涨直至 OOM）。
          // 现在等待 drain 或客户端断开后再继续读，把背压如实传回上游。
          writeHeadOnce();   // 惰性写头：到这一刻（真有正文要写）才写出去
          if (res.write(Buffer.from(value)) === false) {
            await new Promise((resolve) => {
              const done = () => { res.off('drain', done); res.off('close', done); resolve(); };
              res.once('drain', done);
              res.once('close', done);
            });
          }
        } catch (writeErr) {
          log(`client disconnected during stream: ${writeErr.message}`);
          try { await reader.cancel(); } catch { }
          res.destroy();
          clearInterval(idleTimer);
          return false;
        }
        // 循环守卫已命中：这一片已经照原样写给客户端了，但没必要再读上游 ——
        // 继续读只会把更多重复内容灌进客户端（还按 token 计费）。取消 reader 让上游尽快放手。
        if (loopText) { try { await reader.cancel(); } catch { } break; }
      }
    } catch (readErr) {
      // 上游流异常：断开客户端，避免悬挂
      log(`upstream stream error: ${readErr.message}`);
      try { res.destroy(); } catch { }
      return false;
    } finally {
      clearInterval(idleTimer);
      try { res.removeListener('close', onClientClose); } catch { /* 忽略 */ }
      try { reader.releaseLock(); } catch { }
    }
    // 2026-10-14（可观测性）：把"为什么没算成功"写出来。旧实现只 return false，
    // 调用方随即打出一行 `[call] … stream-broken status=fail`，**日志里完全看不出原因** ——
    // 排查用户报的"调用 deepseek-v4.1-flash 多次报错终止任务"时，这一行是关键分歧点：
    // 到底是客户端先走了（用户点停止/超时），还是上游断的？没有这句就只能猜。
    //
    // ⚠⚠ 这里的 `if (clientGone)` 守卫是**生死线**，绝不能去掉。
    // 读循环里 `done:true`（上游正常发完）也会落到这一行；一旦无条件 return false，
    // 正常流就永远走不到下面的截断检测、`res.end()`、`recordUsage`，
    // 调用方 `handleMessages` 拿到 false 又撞上 `res.headersSent` → 整条直通流式路径挂死、
    // 日志全是 `stream-broken status=fail`、用量一条不记。（2026-10-14 本轮真的踩了这个坑：
    // 加可观测性日志时把 return 拆出来，忘了保留守卫，子代理端到端复现"响应悬挂"才发现。）
    if (clientGone) {
      log('stream-broken：客户端在收尾阶段已断开（不记 ok；上游读取已取消）');
      return false;   // 收尾阶段才发现断开 → 同样不记成功
    }
    // ④ 解码速度：无可测窗口时**不打印**（宁可留空，也不给一个假数字 —— 曾有一条实际
    // ~40 tok/s 的车道被"整段耗时 ÷ 正文落地耗时"报成 2941 tok/s）。
    meter.endAt = Date.now();
    const dec = readDecodeMeter(meter, startedAt);
    if (dec) log(`[decode] ${(body && body.model) || '(no model)'} via=${provider.id} ${decodeMeterText(dec)}`);
  }
  if (res.destroyed || res.writableEnded) return false;
  // 2026-10-15（用户规则）：**一个字节正文都没写出去**时不该就地判死，应换下一家。
  // 现场：上游回了 200 头就断开（零 SSE 帧），旧实现会写一个 error 事件收尾 → 用户拿到
  // "上游响应被中断"，而其余候选一次都没试。零交付意味着客户端还什么都没收到，
  // 换一家重发是安全且正确的（惰性写头保证了此时 headersSent 仍为假）。
  if (!headWritten) {
    log(`直通路径：上游 ${provider.id} 未发送任何正文就被断开`
      + '（响应头已回但零 SSE 帧）→ **尚未向客户端写入任何内容**，交回 failover 让下一家接手');
    try { if (opts && typeof opts.onFirstEmpty === 'function') opts.onFirstEmpty(); } catch { /* 忽略 */ }
    return false;
  }
  // ── loop_guard 命中：我们**主动**切断的，文案必须与"上游腰斩"分开 ──
  // 两者都让 `truncated = true`（客户端拿到的都是不完整回复），但原因天差地别：
  // 说成"上游被中断"会让用户去查网络，而真相是模型在重复、重试或换模型才对。
  // 位置在"零交付"检查**之后**：真的一个字节都没发出去时仍应 failover（那条路更优）。
  if (loopText) {
    log(`直通路径：已按循环守卫切断（${provider.id}）→ 明确告知客户端"模型在重复"`);
    try {
      if (clientWire === 'anthropic-messages') {
        res.write('event: error\ndata: ' + JSON.stringify({ type: 'error', error: { type: 'api_error', message: loopText } }) + '\n\n');
        res.write('event: message_stop\ndata: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n');
      } else if (clientWire === 'openai-responses') {
        res.write('event: response.failed\ndata: ' + JSON.stringify({
          type: 'response.failed',
          response: { id: 'resp_loop', object: 'response', status: 'failed', error: { code: 'loop_detected', message: loopText } },
        }) + '\n\n');
      } else {
        res.write('data: ' + JSON.stringify({ error: { message: loopText, type: 'loop_detected' } }) + '\n\n');
        res.write('data: [DONE]\n\n');
      }
    } catch { /* 客户端已断开 */ }
    truncated = true;
  }
  // ⚠ 上游被干净腰斩 → 明确告知客户端，别让它以为答完了（见上面 tail 的说明）。
  // 响应头与部分内容**已经发出**，所以不能改状态码，只能补一个协议内的错误事件。
  // `!loopText`：上面已经按"模型在重复"收过尾了，再补一条"上游被中断"会自相矛盾。
  if (!loopText && isSseStream() && !tailHasTerminal()) {
    log(`直通路径：上游流被截断（${provider.id}）：尾部未出现任何终止标记`
      + `（message_stop / [DONE] / response.completed）—— 已转发 ${tail.length} 字节尾部窗口；`
      + '明确告知客户端"回复不完整"');
    try {
      if (clientWire === 'anthropic-messages') {
        res.write('event: error\ndata: ' + JSON.stringify({
          type: 'error',
          error: { type: 'api_error', message: '上游响应被中断（未收到结束信号）—— 这条回复不完整，请重试' },
        }) + '\n\n');
        res.write('event: message_stop\ndata: ' + JSON.stringify({ type: 'message_stop' }) + '\n\n');
      } else if (clientWire === 'openai-responses') {
        res.write('event: response.failed\ndata: ' + JSON.stringify({
          type: 'response.failed',
          response: { id: 'resp_truncated', object: 'response', status: 'failed', error: { code: 'upstream_truncated', message: '上游响应被中断（未收到结束信号）—— 这条回复不完整，请重试' } },
        }) + '\n\n');
      } else {
        res.write('data: ' + JSON.stringify({ error: { message: '上游响应被中断（未收到结束信号）—— 这条回复不完整，请重试', type: 'upstream_truncated' } }) + '\n\n');
        res.write('data: [DONE]\n\n');
      }
    } catch { /* 客户端已断开 */ }
    truncated = true;
  }
  try {
    res.end();
  } catch { }
  // 用量落盘（2026-10-12）：直通路径是字节透明的、不解析整个响应，
  // 但为了截断检测已经滚了 8KB 尾部窗口 —— 顺带把 usage 取出来记账，零额外成本。
  // 放在 `res.end()` **之后**：记账不能挡在客户端前面。
  try {
    // 审计 s13（高）：优先用**逐块增量累加**的用量（覆盖整条流、与尾部窗口大小无关）；
    // 尾部窗口只在累加器一次都没命中时兜底（例如上游把 usage 塞在非标准位置）。
    const u = (meter && meter.usageSeen)
      ? { ...meter.usageAcc, inTokIncludesCache: (meter.usageFlags.sawPrompt || meter.usageFlags.sawInputDetails) && !meter.usageFlags.sawAnthropicCache }
      : usageFromTail(tail);
    recordUsage({
      ts: startedAt,
      // 2026-10-16 修复：记账必须折回**逻辑模型名**，否则使用记录里同一个模型会被拆成好几行。
      // 实测（10-15 的 2365 条记录）：
      //   commandcode 的 up=`deepseek/deepseek-v4.1-flash`、amd 的 up=`DeepSeek-V4.1-Flash`、
      //   x666 的 up=`deepseek-v4.1-flash` —— 三家的**上游 ID 各不相同**，但 as 都是
      //   `deepseek-v4.1-flash`。旧实现直接记 `body.model`（上游 ID），于是"模型分布"里
      //   出现 605 / 149 / 113 三行，看起来像三个模型。
      // 为什么在**记账前**折而不是在展示端折：同一条链路上模型级熔断（breakerAcquire 的 bModel）
      //   与路由筛选用的都是逻辑名，记账再记上游名就成了第三套口径 —— 本项目已多次吃过
      //   "同一逻辑多处实现 → 悄悄漂移"的亏。落盘即归一，消费端不必再懂映射。
      model: logicalModelOf(provider, body && body.model) || '',
      provider: provider.id,
      endpoint: upstreamPath,
      status: truncated ? 'truncated' : 'ok',
      stream: isSseStream(),
      durMs: Date.now() - startedAt,
      ttfbMs: meter && meter.firstByteAt ? meter.firstByteAt - startedAt : 0,
      inTok: u.inTok, outTok: u.outTok, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite,
      // 由 usageFromTail 按形状判定（Anthropic 的 input_tokens 不含缓存；chat/Responses 含）
      inTokIncludesCache: u.inTokIncludesCache,
    });
  } catch { /* 旁路：统计失败不影响转发 */ }
  return truncated ? 'truncated' : true;
}

/* ================= 协议翻译：Anthropic ↔ OpenAI（2026-09-16） =================
 * 用途：客户端（dsh，clientProfile=claude）说 Anthropic 协议，而部分上游只会 OpenAI chat
 *（WorkBuddy 的 /v2/chat/completions；sensenova 也是——它此前每次 401，正是因为网关把
 * /v1/messages 原样转给了只认 OpenAI 路径的上游）。
 * 声明方式：供应商配置 `"protocol": "openai-chat"` —— 只影响该供应商，其它家不变。
 */

/** Anthropic content 块数组 → OpenAI content 部分（text / image_url） */
function anthropicPartsToOpenAI(content) {
  const parts = [];
  for (const b of Array.isArray(content) ? content : []) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') parts.push({ type: 'text', text: b.text });
    else if (b.type === 'image' && b.source && typeof b.source === 'object') {
      const src = b.source;
      const url = src.type === 'base64'
        ? `data:${src.media_type || 'image/png'};base64,${src.data || ''}`
        : (typeof src.url === 'string' ? src.url : '');
      if (url) parts.push({ type: 'image_url', image_url: { url } });
    }
  }
  return parts;
}

/** tool_result 的 content（字符串 / 块数组）→ 纯文本 */
function toolResultText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    // 第二轮审计修复：非文本块旧实现映射成空串 → 工具返回图片时模型只看到"空结果"，
    // 会误判工具失败或反复重试。用占位符保留"有内容但不是文本"这一信息。
    return content.map((b) => {
      if (!b || typeof b !== 'object') return '';
      if (b.type === 'text' && typeof b.text === 'string') return b.text;
      if (b.type === 'image') return '[image]';
      return '';
    }).join('');
  }
  return '';
}

/**
 * 解析 tool_calls 分片应落入的槽位（第二轮审计修复）。
 *
 * 背景：OpenAI 规范要求**每个**分片都带 `index`，但自建/中转上游常只在首个分片带 `id`、
 * 后续参数分片既无 index 也无 id。旧实现是 `Number.isInteger(call.index) ? call.index : 0`，
 * 把这类分片**一律归到槽位 0**：多个工具调用会挤进同一条（id/name 被后来者覆盖、arguments
 * 拼成非法 JSON），聚合路径解析失败后还会退化成空 input，客户端拿到参数错乱的 tool_use。
 *
 * 规则（按可靠性排序）：
 *   ① `index` 是整数（或纯数字字符串）→ 直接用它，并记为"上次槽位"；
 *   ② 分片带非空 `id` → 视为**新调用**，分配下一个未占用槽位；
 *   ③ 两者都没有 → 视为**上一个槽位的续片**（首个分片之前则用 0）。
 *
 * @param {object} call - 单个 tool_calls 分片。
 * @param {Map<number, object>} toolCalls - 已建立的槽位表。
 * @param {{ last: number }} state - 跨分片状态（记录上次落位的槽位）。
 * @returns {number} 槽位下标。
 */
function toolCallSlot(call, toolCalls, state) {
  const raw = call && call.index;
  const n = typeof raw === 'number'
    ? raw
    : (typeof raw === 'string' && /^\d+$/.test(raw.trim()) ? Number(raw.trim()) : NaN);
  if (Number.isInteger(n) && n >= 0) { state.last = n; return n; }
  const id = call && typeof call.id === 'string' ? call.id : '';
  if (id) {
    // 第三轮审计修复：**先按 id 归并**。只判断"有没有 id"是不够的 —— 上游在**续片**里
    // 重复发同一个非空 id 时（规范只要求首片带 id，但并非所有上游都遵守），旧逻辑会
    // 把它当成"新调用"而分配新槽位，同一次调用的 arguments 被切进多个槽：
    // 聚合路径产出多条 id 相同、参数各半截的 tool_calls（JSON.parse 必失败），
    // 流式路径还会给空名槽开出 `unknown tool ""`。按 id 归并即可让续片回到自己的槽位。
    for (const [k, e] of toolCalls) {
      if (e && e.id === id) { state.last = k; return k; }
    }
    let next = 0;
    for (const k of toolCalls.keys()) { if (k >= next) next = k + 1; }
    state.last = next;
    return next;
  }
  return Number.isInteger(state.last) ? state.last : 0;
}

/**
 * Anthropic Messages 请求体 → OpenAI chat/completions 请求体。
 * 覆盖：system、多模态 content、tool_use/tool_result ↔ tool_calls/role:tool、tools、tool_choice、
 * stop_sequences、thinking(budget)→reasoning_effort（再交由 translateBody 按家映射档位）。
 */
function anthropicToOpenAIRequest(body, provider) {
  const messages = [];
  // 2026-09-16 防御：历史里若存在**名字为空的 tool_use**（修复前产生的坏数据、或上游协议异常），
  // 原样回传会让上游 400（`tool_calls[].function.name` 非法）→ 之后每一轮都被打死。
  // 这里把这类 tool_use 连同它对应的 tool_result 一起丢弃（保留其余历史），并记一条日志。
  const droppedToolIds = new Set();
  let droppedCount = 0;
  const sysText = typeof body.system === 'string'
    ? body.system
    : (Array.isArray(body.system) ? body.system.map((b) => (b && b.type === 'text' ? b.text : '')).join('') : '');
  if (sysText.trim()) messages.push({ role: 'system', content: sysText });

  for (const msg of Array.isArray(body.messages) ? body.messages : []) {
    if (!msg || typeof msg !== 'object') continue;
    const role = msg.role === 'assistant' ? 'assistant' : 'user';
    const content = msg.content;
    if (typeof content === 'string') { messages.push({ role, content }); continue; }
    if (!Array.isArray(content)) continue;

    if (role === 'assistant') {
      const text = content.filter((b) => b && b.type === 'text').map((b) => b.text).join('');
      const calls = [];
      for (const b of content) {
        if (!b || b.type !== 'tool_use') continue;
        const name = String(b.name || '').trim();
        if (!name) {   // 空名工具调用：丢弃（连它的 tool_result 一起），否则整轮 400
          if (b.id) droppedToolIds.add(String(b.id));
          droppedCount++;
          continue;
        }
        calls.push({
          id: String(b.id || 'call_' + Math.random().toString(36).slice(2, 10)),
          type: 'function',
          function: { name, arguments: JSON.stringify(b.input === undefined ? {} : b.input) },
        });
      }
      const out = { role: 'assistant', content: text === '' && calls.length ? null : text };
      if (calls.length) out.tool_calls = calls;
      if (calls.length || text !== '') messages.push(out);
      continue;
    }
    // user：tool_result 必须拆成独立的 role:'tool' 消息（顺序要紧：紧跟发起调用的 assistant 轮）
    for (const b of content) {
      if (b && b.type === 'tool_result') {
        if (droppedToolIds.has(String(b.tool_use_id || ''))) continue;   // 对应的 tool_use 已被丢弃 → 不留孤儿子消息
        // 第二轮审计修复：保留 is_error 语义。OpenAI 的 role:'tool' 没有该字段，旧实现直接
        // 丢掉 → 模型可能把**失败的工具调用当成成功**（然后基于错误结果继续推理）。
        // 约定俗成的降级做法是把错误标记前置到 content 里。
        const text = toolResultText(b.content);
        messages.push({
          role: 'tool',
          tool_call_id: String(b.tool_use_id || ''),
          content: b.is_error ? '[tool_error] ' + (text || '(no output)') : text,
        });
      }
    }
    const parts = anthropicPartsToOpenAI(content);
    if (parts.length) {
      messages.push({ role: 'user', content: parts.length === 1 && parts[0].type === 'text' ? parts[0].text : parts });
    }
  }

  const out = {
    model: body.model,
    messages,
  };
  // 第二轮审计修复：Anthropic 协议规定 max_tokens 必填，但网关只校验 model；
  // 客户端漏传时 `max_tokens: undefined` 会被 JSON.stringify **整个丢掉该键**，
  // 而部分 OpenAI 上游对缺键直接 400。给一个保守兜底（4096），仅缺失时生效。
  const maxTokens = Number(body.max_tokens);
  out.max_tokens = Number.isFinite(maxTokens) && maxTokens > 0 ? maxTokens : 4096;
  if (droppedCount) {
    // 去重（2026-09-17）：同一段坏历史会在**每个请求**上重复命中（实测 165 行/天，淹没有效日志）。
    // 丢弃行为不受影响，只是告警改成"首次 + 每 100 次汇总一行"。
    emptyToolUseDropHits += 1;
    if (emptyToolUseDropHits === 1 || emptyToolUseDropHits % 100 === 0) {
      log(`翻译告警：历史里有 ${droppedCount} 个**名字为空**的 tool_use（及其 tool_result）已丢弃——`
        + `否则回传给上游会 400（该轮可能由此前版本的空名 bug 产生）；本进程累计命中 ${emptyToolUseDropHits} 次请求`
        + `${emptyToolUseDropHits === 1 ? '' : '（同类告警已静默，每 100 次汇总一行）'}`);
    }
  }
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools.map((t) => ({
      type: 'function',
      function: {
        name: String(t && t.name || ''),
        ...(t && t.description ? { description: String(t.description) } : {}),
        parameters: (t && t.input_schema) || { type: 'object', properties: {} },
      },
    }));
  }
  if (body.tool_choice && typeof body.tool_choice === 'object') {
    const tc = body.tool_choice;
    if (tc.type === 'auto') out.tool_choice = 'auto';
    else if (tc.type === 'any') out.tool_choice = 'required';
    else if (tc.type === 'none') out.tool_choice = 'none';
    else if (tc.type === 'tool' && tc.name) out.tool_choice = { type: 'function', function: { name: String(tc.name) } };
  }
  if (typeof body.temperature === 'number') out.temperature = body.temperature;
  if (typeof body.top_p === 'number') out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences;
  // thinking(budget_tokens) → reasoning_effort 粗映射；再由 translateBody 按 provider.reasoningEffortMap 归一
  const th = body.thinking;
  if (th && typeof th === 'object' && th.type !== 'disabled') {
    const budget = Number(th.budget_tokens) || 0;
    // 第二轮审计修复：budget 缺失/为 0 时旧实现落到 'low'，把"未指定预算"显式降成**最低档**
    // （配了 reasoningEffortMap 的家会真的把这个档位发出去，而不是让上游用默认）。
    // 语义上"未指定"就该不下发该字段 —— 只有真给了正数预算才映射档位。
    if (budget > 0) {
      out.reasoning_effort = budget >= 16384 ? 'max' : budget >= 8192 ? 'high' : budget >= 2048 ? 'medium' : 'low';
    }
  }
  return out;
}

/** Anthropic stop_reason 映射（OpenAI finish_reason → Anthropic） */
function stopReasonFromFinish(finish) {
  switch (String(finish || '').toLowerCase()) {
    case 'tool_calls': case 'function_call': return 'tool_use';
    case 'length': return 'max_tokens';
    case 'content_filter': return 'refusal';
    default: return 'end_turn';
  }
}

/** 粗略 token 估算（上游不给 usage 时兜底：约 4 字符/token）——好过报 0 让客户端以为上下文为空 */
const estimateTokens = (s) => Math.max(1, Math.ceil(String(s || '').length / 4));

/* ==================================================================================
 * 协议矩阵：**任意客户端协议 × 任意上游协议**
 *
 * 用户要求（2026-10-08）：*"不论上游模型是什么协议，llm-gateway 对外需要同时提供
 * openai 和 Anthropic 协议，同时 openai 还得支持 responses"*。
 *
 * 现状实测（`out/_matrix.cjs` 用假上游逐格探过）—— 9 格里 5 格是坏的，
 * 而且**不是报错，是返回 200 带着错的响应体形状**：
 *
 *     上游 \ 客户端      chat            anthropic        responses
 *     openai-chat       ✅              ✅               ❌ 返回 chat 形状
 *     anthropic-msgs    ❌ 返回 message  ✅               ❌
 *     openai-responses  ❌              ❌               ✅
 *
 * 静默错形状比报错更难查：客户端拿到 200，解析时才炸。
 *
 * ## 架构：以 **OpenAI chat** 为轴做双向归一
 *
 * 不写 6 对互相翻译（那是 12 个函数且组合爆炸），而是：
 *   请求：  client 体 --decode--> **canonical(chat)** --encode--> 上游体
 *   响应：  上游体 --decode--> **canonical(chat)** --encode--> 客户端体
 *   流式：  上游帧 --decode--> **canonical 事件** --encode--> 客户端帧
 *
 * 这样只需要：请求 3 个 encode + 3 个 decode（chat 侧是恒等，实际 4 个函数）、
 * 响应同理、流式 3 个解码器 + 3 个编码器 —— **共 ~14 个函数覆盖全部 9 格**，
 * 而且"两次翻译"的格子（如 responses 客户端 → anthropic 上游）自动由串联得到。
 *
 * 为什么轴选 chat 而不是 Anthropic：chat 的形状最通用（tools 自带 JSON Schema、
 * 工具调用与结果都在 messages 里），Anthropic 与 Responses 都能无损落到它上面。
 * 现有的 `anthropicToOpenAIRequest` / `openaiToAnthropicMessage` 正好就是轴的两侧，
 * 直接复用，一点不浪费。
 * ================================================================================== */

/** 线协议名的归一化（配置里可能写别名）。 */
function wireOfName(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s) return null;
  if (s === 'openai-chat' || s === 'openai-completions' || s === 'openai' || s === 'chat') return 'openai-chat';
  if (s === 'anthropic' || s === 'anthropic-messages' || s === 'messages') return 'anthropic-messages';
  if (s === 'openai-responses' || s === 'responses') return 'openai-responses';
  return null;
}

/**
 * 客户端请求路径 → 线协议。
 *
 * ⚠ 2026-10-25 第八轮审计：本函数**曾是一段死代码**（全文件只有定义、0 调用点）——
 * 真正决定 clientWire 的是两处调用方各自显式写的表达式：
 *   · `handleCompletion` (`:11857`)：`responsesMode ? 'openai-responses' : 'openai-chat'`
 *   · `handleMessages`   (`:12300`)：常量 `'anthropic-messages'`
 * 而它们的分派依据是 `routeRequest` 里按**路径**做的 if 分支，不是这个函数。
 * 留着一个"看起来该被调用、实际没人调用"的映射，只会让人误以为改这里能改路由
 * —— 那正是最坏的一种误导。**已删除**，路由语义直接看上面两处调用点。
 */

/**
 * 该模型这次该用哪条上游线协议。
 * 优先级：**模型条目的 `api`** → `provider.protocol` → null（null = 跟随客户端，纯透传）。
 *
 * 为什么必须支持**逐模型**：同一个供应商的模型可能分属不同协议 —— 实测 opencode-go
 * 的 37 个模型里 29 个走 chat、2 个走 anthropic、4 个走 responses。只有供应商级
 * `protocol` 时，37 个只能挑一种，另外两种必然 400。
 */
function resolveUpstreamWire(provider, logical, hasImage) {
  const e = upstreamEntryFor(provider, logical, hasImage);
  const fromModel = e ? wireOfName(e.api) : null;
  if (fromModel) return fromModel;
  return wireOfName(providerProtocol(provider));
}

/* ---------------- 请求侧：canonical(=OpenAI chat) ↔ 另外两种协议 ---------------- */

/** Responses `input` 项 → chat messages。 */
function responsesInputToChatMessages(input) {
  const out = [];
  // ⚠ 三种形态都要接住：字符串 / 数组 / **单个对象**。
  // 旧实现只认前两种（`Array.isArray(input) ? input : []`），于是 `input` 是单个对象时
  // 整段用户输入被丢光 —— 实测（2026-10-08 审计复现）：上游收到 `messages: []`，
  // 客户端却拿到 **HTTP 200**，模型对空输入作答。这种"200 + 默默答错"最难排查。
  const items = typeof input === 'string' ? [{ type: 'message', role: 'user', content: input }]
    : Array.isArray(input) ? input
      : (input && typeof input === 'object' ? [input] : []);
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    if (it.type === 'function_call') {
      out.push({
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: String(it.call_id || it.id || 'call_' + Math.random().toString(36).slice(2, 10)),
          type: 'function',
          function: { name: String(it.name || ''), arguments: String(it.arguments == null ? '{}' : it.arguments) },
        }],
      });
      continue;
    }
    if (it.type === 'function_call_output') {
      out.push({
        role: 'tool',
        tool_call_id: String(it.call_id || ''),
        content: typeof it.output === 'string' ? it.output : JSON.stringify(it.output == null ? '' : it.output),
      });
      continue;
    }
    if (it.type === 'reasoning') continue;   // 推理项不回灌给上游（各家自己会重算）
    // message / 其它：把 content 块拍平成文本（图片按 OpenAI 的 image_url 块保留）
    const role = it.role === 'assistant' ? 'assistant' : (it.role === 'system' || it.role === 'developer' ? 'system' : 'user');
    let text = '';
    const parts = [];
    if (typeof it.content === 'string') text = it.content;
    else if (Array.isArray(it.content)) {
      for (const b of it.content) {
        if (!b || typeof b !== 'object') continue;
        if (typeof b.text === 'string') { text += b.text; parts.push({ type: 'text', text: b.text }); continue; }
        // ⚠ 图片**必须原样映射成 image_url**，不能塞一个字面量占位符。
        // 旧实现在这里 `return '[image]'` —— 等于把图换成四个字母：模型再也看不到图，
        // 而 imageBlockStats 仍按图片计数（"带图请求只发给声明了 vision 的家"那套逻辑
        // 照常生效），于是路由到支持图片的家、却发过去一句 "[image]"，两头都不对。
        // 同项目的 anthropicPartsToOpenAI 对同义块是正确产出 image_url 的，这里补齐。
        if (b.type === 'input_image' || b.type === 'image_url') {
          const url = typeof b.image_url === 'string' ? b.image_url
            : (b.image_url && b.image_url.url) || b.image_url || '';
          if (url) parts.push({ type: 'image_url', image_url: { url: String(url) } });
          continue;
        }
      }
    }
    out.push({ role, content: parts.some((p) => p.type === 'image_url') ? parts : text });
  }
  return out;
}

/** Responses 请求体 → canonical(chat) 请求体。 */
function responsesToChatRequest(body) {
  const b = body && typeof body === 'object' ? body : {};
  const messages = responsesInputToChatMessages(b.input);
  if (typeof b.instructions === 'string' && b.instructions.trim()) {
    messages.unshift({ role: 'system', content: b.instructions });
  }
  const out = { model: b.model, messages, stream: !!b.stream };
  // ⚠ 两者的 tools 形状不同：Responses 是**扁平**的 {type,name,description,parameters}，
  //   chat 是嵌套的 {type,function:{name,description,parameters}}。实测踩过：直接把
  //   Responses 的 tools 塞进 chat 请求，上游把 function 当成 undefined → 400。
  if (Array.isArray(b.tools) && b.tools.length) {
    out.tools = b.tools.map((t) => {
      if (!t || typeof t !== 'object') return null;
      if (t.function && typeof t.function === 'object') return t;   // 已经是 chat 形状
      // 审计 s15（中）：Responses 的**内置工具**（web_search / file_search / code_interpreter…）
      // 没有 name 字段，旧实现会造出 `{type:'function', function:{name:''}}` ——
      // 上游一律 400（name 是必填），整条请求报废，而用户根本没用函数工具。
      // chat 上游没有内置工具的概念，只能丢弃，但必须在日志里说清楚丢了什么。
      if (!t.name) {
        log(`[matrix] Responses 内置工具 ${String(t.type || '?')} 在 chat 上游无对应概念，已丢弃`
          + '（如需该能力请换用支持它的上游）');
        return null;
      }
      return {
        type: 'function',
        function: {
          name: String(t.name),
          description: String(t.description || ''),
          parameters: t.parameters && typeof t.parameters === 'object' ? t.parameters : { type: 'object', properties: {} },
        },
      };
    }).filter(Boolean);
  }
  if (b.tool_choice !== undefined) {
    // Responses 的 tool_choice 是字符串或 {type:'function',name}；chat 要 {type,function:{name}}
    const tc = b.tool_choice;
    out.tool_choice = (tc && typeof tc === 'object' && tc.type === 'function' && tc.name)
      ? { type: 'function', function: { name: String(tc.name) } }
      : tc;
  }
  if (b.max_output_tokens !== undefined) out.max_tokens = b.max_output_tokens;
  if (b.temperature !== undefined) out.temperature = b.temperature;
  if (b.top_p !== undefined) out.top_p = b.top_p;
  if (b.metadata !== undefined) out.metadata = b.metadata;
  if (b.reasoning && typeof b.reasoning === 'object' && b.reasoning.effort) out.reasoning_effort = b.reasoning.effort;
  // 停止序列：三种协议叫法不同，但都得带上 —— 这是**唯一**一格漏掉它的地方
  //（chatToAnthropicRequest 与 chatToResponsesRequest 都处理了，只有这一支漏了）。
  // 漏掉的后果是"用户设了停止词却没生效"，不报错、只是行为不对，最难察觉。
  if (b.stop !== undefined) out.stop = b.stop;
  if (b.seed !== undefined) out.seed = b.seed;
  if (b.presence_penalty !== undefined) out.presence_penalty = b.presence_penalty;
  if (b.frequency_penalty !== undefined) out.frequency_penalty = b.frequency_penalty;
  // ⚠ 这几个是 Responses 的**有状态**字段，chat 上游没有对应概念（它靠客户端把历史重发过来）。
  // 静默丢掉它们会让"多轮只带 previous_response_id、不带 input"变成一次空对话且回 200 ——
  // 与其装作无事发生，不如明确记一条，让用户在日志里看到"这段历史没能带过去"。
  for (const k of ['previous_response_id', 'store', 'include', 'truncation', 'parallel_tool_calls']) {
    if (b[k] !== undefined && b[k] !== null) {
      log(`[matrix] Responses 的有状态字段 ${k} 在 chat 上游无对应概念，已丢弃（如需多轮请把历史放进 input）`);
    }
  }
  return out;
}

/** system/developer 消息的 content → 纯文本（字符串原样；分片数组只取 text 分片）。 */
function systemTextOf(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((p) => p && typeof p === 'object' && typeof p.text === 'string')
    .map((p) => p.text)
    .join('');
}

/** canonical(chat) 请求体 → Anthropic 请求体。 */
function chatToAnthropicRequest(body) {
  const b = body && typeof body === 'object' ? body : {};
  const msgs = Array.isArray(b.messages) ? b.messages : [];
  const systemParts = [];
  const out = [];
  for (const m of msgs) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system' || m.role === 'developer') {
      // 审计 s15（中）：分片数组形态的 system 同样不能丢（见 systemTextOf 处的说明）。
      const sysText = systemTextOf(m.content);
      if (sysText) systemParts.push(sysText);
      continue;
    }
    if (m.role === 'tool') {
      // chat 的 role:tool → Anthropic 的 user + tool_result 块。
      // 审计 s15（高）：**并行工具调用的结果**在 chat 里是连续多条 role:tool ——
      // 一条一个 user 消息会让 Anthropic 收到"连续两条 user"或把 tool_result 拆散，
      // 上游直接 400（Anthropic 要求同一轮的 tool_result 合并在**同一条** user 消息里）。
      // 这里与上一条 user（且以 tool_result 开头）合并。
      const block = {
        type: 'tool_result',
        tool_use_id: String(m.tool_call_id || ''),
        content: typeof m.content === 'string' ? m.content : JSON.stringify(m.content == null ? '' : m.content),
      };
      const prev = out[out.length - 1];
      if (prev && prev.role === 'user' && Array.isArray(prev.content)
          && prev.content.length && prev.content.every((x) => x && x.type === 'tool_result')) {
        prev.content.push(block);
      } else {
        out.push({ role: 'user', content: [block] });
      }
      continue;
    }
    const blocks = [];
    if (typeof m.content === 'string') {
      if (m.content) blocks.push({ type: 'text', text: m.content });
    } else if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type === 'text' && typeof part.text === 'string') blocks.push({ type: 'text', text: part.text });
        else if (part.type === 'image_url' && part.image_url && part.image_url.url) {
          const url = String(part.image_url.url);
          const mm = /^data:([^;]+);base64,(.*)$/.exec(url);
          blocks.push(mm
            ? { type: 'image', source: { type: 'base64', media_type: mm[1], data: mm[2] } }
            : { type: 'image', source: { type: 'url', url } });
        }
      }
    }
    if (Array.isArray(m.tool_calls)) {
      for (const c of m.tool_calls) {
        let input = {};
        try { input = JSON.parse((c.function && c.function.arguments) || '{}'); } catch { input = {}; }
        blocks.push({ type: 'tool_use', id: String(c.id || 'toolu_' + Math.random().toString(36).slice(2, 10)), name: String((c.function && c.function.name) || ''), input });
      }
    }
    // Anthropic 不接受 assistant 轮的空 content 数组
    if (!blocks.length) continue;
    out.push({ role: m.role === 'assistant' ? 'assistant' : 'user', content: blocks });
  }
  const req = {
    model: b.model,
    // ⚠ max_tokens 在 Anthropic 是**必填**；chat 里可缺省 → 给一个保守值而不是让上游 400
    max_tokens: Number(b.max_tokens) > 0 ? Number(b.max_tokens) : 4096,
    messages: out,
    stream: !!b.stream,
  };
  if (systemParts.length) req.system = systemParts.join('\n\n');
  if (Array.isArray(b.tools) && b.tools.length) {
    req.tools = b.tools.map((t) => {
      const fn = (t && t.function) || {};
      return {
        name: String(fn.name || ''),
        description: String(fn.description || ''),
        input_schema: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
      };
    }).filter((t) => t.name);
  }
  if (b.tool_choice !== undefined) {
    const tc = b.tool_choice;
    if (tc === 'auto') req.tool_choice = { type: 'auto' };
    else if (tc === 'required') req.tool_choice = { type: 'any' };
    else if (tc === 'none') req.tool_choice = { type: 'none' };
    else if (tc && typeof tc === 'object' && tc.function && tc.function.name) req.tool_choice = { type: 'tool', name: String(tc.function.name) };
    else if (tc && typeof tc === 'object' && tc.name) req.tool_choice = { type: 'tool', name: String(tc.name) };
  }
  if (b.temperature !== undefined) req.temperature = b.temperature;
  if (b.top_p !== undefined) req.top_p = b.top_p;
  if (Array.isArray(b.stop) && b.stop.length) req.stop_sequences = b.stop.map(String);
  else if (typeof b.stop === 'string' && b.stop) req.stop_sequences = [b.stop];
  return req;
}

/** canonical(chat) 请求体 → Responses 请求体。 */
function chatToResponsesRequest(body) {
  const b = body && typeof body === 'object' ? body : {};
  const input = [];
  let instructions = '';
  for (const m of (Array.isArray(b.messages) ? b.messages : [])) {
    if (!m || typeof m !== 'object') continue;
    if (m.role === 'system' || m.role === 'developer') {
      // 审计 s15（中）：content 是**分片数组**时旧实现整条消息丢弃（只认字符串）。
      // 客户端（含本项目的 Anthropic 侧）常把 system 发成 [{type:'text'},…]，丢掉等于把
      // 人设/约束全删了 —— 不报错、只是模型行为不对，最难察觉。这里把文本分片拼起来。
      const sysText = systemTextOf(m.content);
      if (sysText) instructions = instructions ? instructions + '\n\n' + sysText : sysText;
      continue;
    }
    if (m.role === 'tool') {
      input.push({ type: 'function_call_output', call_id: String(m.tool_call_id || ''), output: typeof m.content === 'string' ? m.content : JSON.stringify(m.content == null ? '' : m.content) });
      continue;
    }
    if (Array.isArray(m.tool_calls)) {
      if (typeof m.content === 'string' && m.content) {
        input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: m.content }] });
      }
      for (const c of m.tool_calls) {
        input.push({
          type: 'function_call',
          call_id: String(c.id || ''),
          name: String((c.function && c.function.name) || ''),
          arguments: String((c.function && c.function.arguments) || '{}'),
        });
      }
      continue;
    }
    const text = typeof m.content === 'string' ? m.content
      : (Array.isArray(m.content) ? m.content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join('') : '');
    // 审计 s15（高）：数组形态的 content 里**图片分片被静默丢弃**（旧实现只取 .text）。
    // 多模态请求经此转换后变成纯文本请求 —— 上游不报错，只是模型看不见图。
    // Responses 的图片块是 `{type:'input_image', image_url}`（相对 chat 的 image_url 块少一层嵌套）。
    const imageParts = [];
    if (Array.isArray(m.content)) {
      for (const part of m.content) {
        if (!part || typeof part !== 'object') continue;
        if (part.type !== 'image_url' && part.type !== 'input_image') continue;
        const url = typeof part.image_url === 'string' ? part.image_url
          : (part.image_url && part.image_url.url) || part.image_url || '';
        if (url) imageParts.push({ type: 'input_image', image_url: String(url) });
      }
    }
    input.push({
      type: 'message',
      role: m.role === 'assistant' ? 'assistant' : 'user',
      content: [
        { type: m.role === 'assistant' ? 'output_text' : 'input_text', text },
        ...imageParts,
      ],
    });
  }
  const out = { model: b.model, input, stream: !!b.stream };
  if (instructions) out.instructions = instructions;
  if (Array.isArray(b.tools) && b.tools.length) {
    // chat 的嵌套形状 → Responses 的**扁平**形状（实测：不拍平上游认不出工具）
    out.tools = b.tools.map((t) => {
      if (t && t.type === 'function' && t.name) return t;   // 已是扁平
      const fn = (t && t.function) || {};
      return {
        type: 'function',
        name: String(fn.name || ''),
        description: String(fn.description || ''),
        parameters: fn.parameters && typeof fn.parameters === 'object' ? fn.parameters : { type: 'object', properties: {} },
      };
    }).filter((t) => t.name);
  }
  if (b.tool_choice !== undefined) {
    const tc = b.tool_choice;
    out.tool_choice = (tc && typeof tc === 'object' && tc.function && tc.function.name)
      ? { type: 'function', name: String(tc.function.name) }
      : tc;
  }
  if (b.max_tokens !== undefined) out.max_output_tokens = b.max_tokens;
  if (b.temperature !== undefined) out.temperature = b.temperature;
  if (b.top_p !== undefined) out.top_p = b.top_p;
  if (b.reasoning_effort) out.reasoning = { effort: b.reasoning_effort };
  // 停止序列（chat 的 `stop` → Responses 的... Responses 规范里没有 stop 字段，
  // 但多数兼容实现认 `stop`；带上它比丢掉更接近用户意图，且不影响不认它的上游）
  if (b.stop !== undefined) out.stop = b.stop;
  if (b.seed !== undefined) out.seed = b.seed;
  return out;
}

/**
 * 把客户端请求体翻译成上游要的形状（**矩阵的请求侧**）。
 * @param {object} body 客户端请求体
 * @param {string} clientWire 客户端协议
 * @param {string} upstreamWire 上游协议
 * @param {object} provider 供应商（多数转换器用不到，留给将来按家微调）
 * @returns {object} 上游请求体（同协议时原样返回）
 */
function translateMatrixRequest(body, clientWire, upstreamWire, provider) {
  if (!upstreamWire || upstreamWire === clientWire) return body;
  // ① 解码：client → canonical(chat)
  let canon;
  if (clientWire === 'openai-chat') canon = body;
  else if (clientWire === 'anthropic-messages') canon = anthropicToOpenAIRequest(body, provider);
  else if (clientWire === 'openai-responses') canon = responsesToChatRequest(body);
  else return body;   // 未知客户端协议：不动
  // ② 编码：canonical(chat) → upstream
  let out;
  if (upstreamWire === 'openai-chat') out = canon;
  else if (upstreamWire === 'anthropic-messages') out = chatToAnthropicRequest(canon);
  else if (upstreamWire === 'openai-responses') out = chatToResponsesRequest(canon);
  else out = canon;
  // ③ ⚠ `stream` 必须按**客户端原始请求**对齐，不能被中间翻译弄丢。
  // 实测踩到：`anthropicToOpenAIRequest` 不复制 stream 字段，于是
  // 「Anthropic 客户端要流式 → Responses 上游」这条路上游收到 stream:false 回了 JSON，
  // 而客户端在等 SSE —— 表现为 **HTTP 200 + 空事件流**（最难看的一种失败：
  // 状态码是好的人却什么都没收到）。各家的翻译函数对 stream 的处理本来就该由这一层统一兜住。
  if (out && typeof out === 'object' && !Array.isArray(out)) {
    out = Object.assign({}, out, { stream: !!body.stream });
  }
  return out;
}

/* ---------------- 响应侧（非流式）：canonical(=OpenAI chat) ↔ 另外两种 ---------------- */

/** chat 的 finish_reason → Anthropic stop_reason（已有 stopReasonFromFinish 的逆） */
function finishFromStopReason(sr) {
  switch (String(sr || '').toLowerCase()) {
    case 'tool_use': return 'tool_calls';
    case 'max_tokens': return 'length';
    case 'refusal': return 'content_filter';
    default: return 'stop';
  }
}

/** Anthropic message → canonical(chat) completion。 */
function anthropicMessageToChatCompletion(json, model) {
  const j = json && typeof json === 'object' ? json : {};
  const blocks = Array.isArray(j.content) ? j.content : [];
  const msg = { role: 'assistant', content: '' };
  let text = '';
  let thinking = '';
  const calls = [];
  for (const b of blocks) {
    if (!b || typeof b !== 'object') continue;
    if (b.type === 'text' && typeof b.text === 'string') text += b.text;
    else if (b.type === 'thinking' && typeof b.thinking === 'string') thinking += b.thinking;
    else if (b.type === 'tool_use') {
      calls.push({
        id: String(b.id || 'call_' + Math.random().toString(36).slice(2, 10)),
        type: 'function',
        function: { name: String(b.name || ''), arguments: JSON.stringify(b.input === undefined ? {} : b.input) },
      });
    }
  }
  msg.content = text;
  if (thinking) msg.reasoning_content = thinking;
  if (calls.length) msg.tool_calls = calls;
  const u = j.usage || {};
  // 审计 s16（高）：Anthropic 的 `input_tokens` **不含**缓存读/写，而 chat 的
  // `prompt_tokens` **含**（cached 是子集）。旧实现照抄 input_tokens，于是
  //   ① 客户端看到的 prompt_tokens 偏小（缓存命中的越长差得越远）；
  //   ② 网关账本的"总输入"少记了整段缓存命中。
  // 这里换算成 OpenAI 语义，并把两桶放进 prompt_tokens_details。
  const cacheRead = Number(u.cache_read_input_tokens) || 0;
  const cacheWrite = Number(u.cache_creation_input_tokens) || 0;
  const inTok = (Number(u.input_tokens) || 0) + cacheRead + cacheWrite;
  const outTok = Number(u.output_tokens) || 0;
  return {
    id: String(j.id || 'chatcmpl-' + Math.random().toString(36).slice(2, 12)),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: msg, finish_reason: finishFromStopReason(j.stop_reason) }],
    usage: {
      prompt_tokens: inTok,
      completion_tokens: outTok,
      total_tokens: inTok + outTok,
      ...(cacheRead || cacheWrite ? {
        prompt_tokens_details: {
          ...(cacheRead ? { cached_tokens: cacheRead } : {}),
          ...(cacheWrite ? { cache_creation_input_tokens: cacheWrite } : {}),
        },
      } : {}),
    },
  };
}

/** Responses 响应 → canonical(chat) completion。 */
function responsesToChatCompletion(json, model) {
  const j = json && typeof json === 'object' ? json : {};
  const out = Array.isArray(j.output) ? j.output : [];
  let text = '';
  let thinking = '';
  const calls = [];
  for (const item of out) {
    if (!item || typeof item !== 'object') continue;
    if (item.type === 'reasoning') {
      const t = (Array.isArray(item.summary) ? item.summary : []).map((s) => (s && s.text) || '').join('');
      if (t) thinking += t;
      continue;
    }
    if (item.type === 'function_call') {
      calls.push({
        id: String(item.call_id || item.id || 'call_' + Math.random().toString(36).slice(2, 10)),
        type: 'function',
        function: { name: String(item.name || ''), arguments: String(item.arguments == null ? '{}' : item.arguments) },
      });
      continue;
    }
    if (Array.isArray(item.content)) {
      for (const c of item.content) {
        if (c && typeof c.text === 'string' && (c.type === 'output_text' || c.type === 'text')) text += c.text;
        else if (c && typeof c.refusal === 'string') text += c.refusal;
      }
    }
  }
  const msg = { role: 'assistant', content: text };
  if (thinking) msg.reasoning_content = thinking;
  if (calls.length) msg.tool_calls = calls;
  const u = j.usage || {};
  const inTok = Number(u.input_tokens) || 0;
  const outTok = Number(u.output_tokens) || 0;
  // Responses 的终态是 status + incomplete_details，不是 finish_reason
  let finish = 'stop';
  if (calls.length) finish = 'tool_calls';
  else if (j.status === 'incomplete') {
    const reason = (j.incomplete_details && j.incomplete_details.reason) || '';
    finish = /max/i.test(String(reason)) ? 'length' : 'stop';
  }
  return {
    id: String(j.id || 'chatcmpl-' + Math.random().toString(36).slice(2, 12)),
    object: 'chat.completion',
    created: Math.floor((Number(j.created_at) || (Date.now() / 1000))),
    model,
    choices: [{ index: 0, message: msg, finish_reason: finish }],
    usage: {
      prompt_tokens: inTok, completion_tokens: outTok,
      total_tokens: Number(u.total_tokens) || (inTok + outTok),
      // ⚠ 审计 s16（低）：缓存命中量必须一起翻译，否则 chat 客户端看到的命中率恒为 0%
      ...(Number(u.input_tokens_details && u.input_tokens_details.cached_tokens) > 0
        ? { prompt_tokens_details: { cached_tokens: Number(u.input_tokens_details.cached_tokens) } }
        : {}),
    },
  };
}

/** canonical(chat) completion → Responses 响应。 */
function chatToResponsesResponse(json, model) {
  const j = json && typeof json === 'object' ? json : {};
  const choice = (Array.isArray(j.choices) ? j.choices[0] : null) || {};
  const msg = choice.message || {};
  const output = [];
  const reasoning = reasoningTextOf(msg);
  if (reasoning) output.push({ id: 'rs_' + Math.random().toString(36).slice(2, 12), type: 'reasoning', summary: [{ type: 'summary_text', text: reasoning }] });
  if (typeof msg.content === 'string' && msg.content) {
    output.push({
      id: 'msg_' + Math.random().toString(36).slice(2, 12),
      type: 'message',
      role: 'assistant',
      status: 'completed',
      content: [{ type: 'output_text', text: msg.content, annotations: [] }],
    });
  }
  for (const c of (Array.isArray(msg.tool_calls) ? msg.tool_calls : [])) {
    output.push({
      id: 'fc_' + Math.random().toString(36).slice(2, 12),
      type: 'function_call',
      status: 'completed',
      call_id: String(c.id || ''),
      name: String((c.function && c.function.name) || ''),
      arguments: String((c.function && c.function.arguments) || '{}'),
    });
  }
  const u = j.usage || {};
  const inTok = Number(u.prompt_tokens) || 0;
  const outTok = Number(u.completion_tokens) || 0;
  const cached = cachedTokensOf(u);
  const incomplete = choice.finish_reason === 'length';
  return {
    id: String(j.id && /^resp/.test(j.id) ? j.id : 'resp_' + Math.random().toString(36).slice(2, 14)),
    object: 'response',
    created_at: Number(j.created) || Math.floor(Date.now() / 1000),
    status: incomplete ? 'incomplete' : 'completed',
    model,
    output,
    ...(incomplete ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
    usage: {
      input_tokens: inTok,
      output_tokens: outTok,
      total_tokens: Number(u.total_tokens) || (inTok + outTok),
      // Responses 协议下 input_tokens **含**缓存命中，命中量在 details 里
      // （不带它就是 0% 命中，客户端以为上游完全没缓存）。
      ...(cached > 0 ? { input_tokens_details: { cached_tokens: cached } } : {}),
    },
  };
}

/**
 * 把上游响应翻译成客户端要的形状（**矩阵的响应侧，非流式**）。
 *
 * ⚠ 2026-10-25 第八轮审计：本函数**曾是一段死代码**（全文件 0 调用点）。
 * 非流式响应翻译实际由 `forwardMatrixResponse` 的 ② 分支完成：它先把上游读成
 * `canon`（chat 形状），再按 `mx.clientWire` 用 `openaiToAnthropicMessage` /
 * `chatToResponsesResponse` 成形（见 `:10308-10312`）。也就是说这里的**同一套映射
 * 在那段里又写了一遍** —— 典型的"同一判定两处实现"，两份迟早漂移，
 * 而漂移发生时只有一份在跑，另一份是纯误导。**已删除**，要改响应翻译去改
 * `forwardMatrixResponse` 的 ② 分支。
 */

/* ==================================================================================
 * 流式矩阵：canonical 事件管线
 *
 * 三种协议的 SSE 帧形状完全不同，但**语义**是同一套：开始 → 文本增量 / 思考增量 /
 * 工具调用（开始+参数增量）→ 结束原因 → 用量 → 结束。
 *
 * 所以不写"每对协议一个翻译器"（那是 6 个单体函数、组合爆炸），而是：
 *     上游帧 --decode--> **canonical 事件** --encode--> 客户端帧
 * 三个解码器 + 三个编码器覆盖全部 9 格；"跨两次"的格子（responses 客户端 → anthropic 上游）
 * 自动由同一根管子得到，不需要另写代码。
 *
 * canonical 事件（就这几个，多了没用）：
 *   {t:'start'}                              流开始
 *   {t:'think', d}                           思考/推理增量
 *   {t:'text',  d}                           正文增量
 *   {t:'tool',  i, id?, name?}               工具调用开始（i = 槽位）
 *   {t:'args',  i, d}                        工具参数增量
 *   {t:'stop',  r}                           结束原因（canonical 用 chat 的措辞）
 *   {t:'usage', in, out}                     用量
 *   {t:'end'}                                流结束
 * ================================================================================== */

/** 上游线协议 → 上游请求路径（相对 /v1）。 */
function upstreamPathOfWire(wire) {
  if (wire === 'anthropic-messages') return '/messages';
  if (wire === 'openai-responses') return '/responses';
  return '/chat/completions';
}

/** 建一个上游 SSE 解码器：帧 → canonical 事件。 */
function makeStreamDecoder(wire) {
  const st = { tools: new Map(), nextSlot: 0, lastSlot: null };

  const toolSlot = (key, id, name) => {
    // 有些上游不给 index，只给 id；两种都要能落槽，否则参数会串到别的调用上
    const hasKey = key !== undefined && key !== null && key !== '';
    const k = hasKey ? String(key) : (id ? 'id:' + id : 'n:' + st.nextSlot);
    // ⚠ 审计 s16（低）：既不给孩子 index、也不给 id 的**后续**参数帧（有些中转只在
    // 第一帧带 id/name，后面的 `arguments` 分片什么都不带）原来会每帧新建一个槽 →
    // 一次工具调用被拆成 N 个"空名函数"，参数散落。这里退回到**最近一次开过的槽**：
    // 单工具调用（绝大多数情况）因此能正确归并；真的并行多工具又不给 index 时，
    // 本来也无从区分，归并到最近一个至少不会造出幻影工具。
    if (!st.tools.has(k) && !hasKey && !id && st.lastSlot !== null && st.lastSlot !== undefined) {
      return st.lastSlot;
    }
    if (!st.tools.has(k)) {
      const slot = st.nextSlot++;
      st.tools.set(k, slot);
      st.lastSlot = slot;
    }
    return st.tools.get(k);
  };

  return {
    feed(evtName, json) {
      const ev = [];
      const j = json && typeof json === 'object' ? json : {};

      if (wire === 'openai-chat') {
        if (j.usage && (j.usage.prompt_tokens || j.usage.completion_tokens)) {
          // ⚠ 缓存字段必须一起带出来。上游（实测 opencode-go）在这里给
          // `prompt_tokens_details.cached_tokens`，丢掉它客户端就只能看到 0% 命中率。
          ev.push({
            t: 'usage',
            in: Number(j.usage.prompt_tokens) || 0,
            out: Number(j.usage.completion_tokens) || 0,
            cached: cachedTokensOf(j.usage),
            cacheWrite: cacheWriteTokensOf(j.usage),
          });
        }
        const choice = (Array.isArray(j.choices) ? j.choices[0] : null) || {};
        const d = choice.delta || {};
        const think = reasoningTextOf(d);
        if (think) ev.push({ t: 'think', d: think });
        if (typeof d.content === 'string' && d.content) ev.push({ t: 'text', d: d.content });
        for (const c of (Array.isArray(d.tool_calls) ? d.tool_calls : [])) {
          const slot = toolSlot(c.index, c.id);
          const name = (c.function && c.function.name) || '';
          if (name) ev.push({ t: 'tool', i: slot, id: String(c.id || ''), name: String(name) });
          const args = (c.function && c.function.arguments) || '';
          if (args) ev.push({ t: 'args', i: slot, d: String(args) });
        }
        if (choice.finish_reason) ev.push({ t: 'stop', r: finishFromStopReason(choice.finish_reason) === 'tool_calls' ? 'tool_calls' : String(choice.finish_reason) });
        return ev;
      }

      if (wire === 'anthropic-messages') {
        const type = String(evtName || j.type || '');
        if (type === 'message_start') {
          const u = (j.message && j.message.usage) || {};
          // Anthropic 原生把缓存字段放在 message_start（服务端开跑前就知道前缀命中多少）——
          // 这条路径（上游就是 anthropic）要原样带出去。
          if (u.input_tokens || u.cache_read_input_tokens || u.cache_creation_input_tokens) {
            // ⚠ 口径统一（审计 s16/s18）：canonical 事件里的 `in` 一律采用 **OpenAI 语义**
            //   —— 含缓存命中（chat 的 `prompt_tokens` 就是这么定义的）。Anthropic 的
            //   `input_tokens` **不含** cache_read / cache_creation，直接透出去会有两处后果：
            //     ① 目标协议是 chat 时客户端拿到的 `prompt_tokens` 偏小（缓存越多差得越远）；
            //     ② Anthropic 编码器算 `realIn = in - cached - cacheWrite` 时会多减一遍
            //        → 夹到 0（实测就是这么"吃掉"整段输入的）。
            //   `cached`/`cacheWrite` 仍单独给出，供编码器拆解。
            ev.push({
              t: 'usage',
              in: (Number(u.input_tokens) || 0) + cachedTokensOf(u) + cacheWriteTokensOf(u),
              out: 0,
              cached: cachedTokensOf(u),
              cacheWrite: cacheWriteTokensOf(u),
            });
          }
          return ev;
        }
        if (type === 'content_block_start') {
          const b = j.content_block || {};
          if (b.type === 'tool_use') ev.push({ t: 'tool', i: Number(j.index) || 0, id: String(b.id || ''), name: String(b.name || '') });
          return ev;
        }
        if (type === 'content_block_delta') {
          const d = j.delta || {};
          if (d.type === 'text_delta' && d.text) ev.push({ t: 'text', d: String(d.text) });
          else if (d.type === 'thinking_delta' && d.thinking) ev.push({ t: 'think', d: String(d.thinking) });
          else if (d.type === 'input_json_delta' && d.partial_json) ev.push({ t: 'args', i: Number(j.index) || 0, d: String(d.partial_json) });
          return ev;
        }
        if (type === 'message_delta') {
          const d = j.delta || {};
          if (d.stop_reason) ev.push({ t: 'stop', r: finishFromStopReason(d.stop_reason) });
          const u = j.usage || {};
          if (u.output_tokens !== undefined) ev.push({ t: 'usage', in: 0, out: Number(u.output_tokens) || 0 });
          return ev;
        }
        return ev;
      }

      if (wire === 'openai-responses') {
        const type = String(evtName || j.type || '');
        if (type === 'response.output_text.delta' && typeof j.delta === 'string') { ev.push({ t: 'text', d: j.delta }); return ev; }
        // `response.refusal.delta`：模型拒绝时的**正文**增量，与 output_text.delta 同一个
        // output_index/content_index，只是 content part 的类型是 `refusal`。
        //
        // ⚠ 旧实现只认 output_text.delta，于是**整段拒绝文案被丢掉**：上游把
        //   "I can't help with that" 放在 refusal part 里，网关解码出 0 个 text 事件 →
        //   客户端拿到一条空回复（`finish_reason: "stop"` + 空 content），日志还记 status=ok。
        //   现场（2026-12-03，参照 dsh-our-free-model 的 feedResponses：它把 refusal 与
        //   output_text 合并进同一个 text 槽）复现：Responses 上游回 refusal 时中转客户端空白。
        // 处置：并入 text 通道。这是**有意**的——canonical 事件流里没有"refusal"这种正交
        //   通道，客户端（chat/messages）也没有对应字段；把拒绝文案当正文交付，用户至少能看到
        //   "为什么没有答案"，比拿到一片空白好。stop 原因仍由 response.completed 里的
        //   `incomplete_details.reason === 'content_filter'` 决定（见下方）。
        if (type === 'response.refusal.delta' && typeof j.delta === 'string') { ev.push({ t: 'text', d: j.delta }); return ev; }
        if (type === 'response.reasoning_summary_text.delta' && typeof j.delta === 'string') { ev.push({ t: 'think', d: j.delta }); return ev; }
        if (type === 'response.output_item.added') {
          const it = j.item || {};
          if (it.type === 'function_call') ev.push({ t: 'tool', i: Number(j.output_index) || 0, id: String(it.call_id || it.id || ''), name: String(it.name || '') });
          return ev;
        }
        if (type === 'response.function_call_arguments.delta' && typeof j.delta === 'string') { ev.push({ t: 'args', i: Number(j.output_index) || 0, d: j.delta }); return ev; }
        if (type === 'response.completed' || type === 'response.incomplete') {
          const r = j.response || {};
          const u = r.usage || {};
          if (u.input_tokens !== undefined || u.output_tokens !== undefined) {
            // ⚠ 缓存字段必须一起带出来（2026-10-13 审计补）。
            // Responses 把命中数放在 `usage.input_tokens_details.cached_tokens`；
            // 不带 → 矩阵路径（anthropic 客户端 ← responses 上游）的用量记录
            // cacheRead 恒为 0，缓存命中率与总输入都算不对（实测抓到）。
            ev.push({
              t: 'usage',
              in: Number(u.input_tokens) || 0,
              out: Number(u.output_tokens) || 0,
              cached: cachedTokensOf(u),
              cacheWrite: cacheWriteTokensOf(u),
            });
          }
          const hasCall = (Array.isArray(r.output) ? r.output : []).some((x) => x && x.type === 'function_call');
          ev.push({ t: 'stop', r: hasCall ? 'tool_calls' : (/incomplete/.test(type) ? 'length' : 'stop') });
          ev.push({ t: 'end' });
          return ev;
        }
        return ev;
      }
      return ev;
    },
  };
}

/**
 * 建一个客户端 SSE 编码器：canonical 事件 → 客户端帧。
 * @param {object} ctx { res, model, inputTokens } —— inputTokens 用于 Anthropic 的 message_start
 */
function makeStreamEncoder(wire, ctx) {
  const res = ctx.res;
  let started = false;
  let blockIndex = -1;
  let openKind = null;         // 'text' | 'think' | 'tool'
  let stopReason = 'end_turn';
  const toolSlots = new Map(); // canonical slot → { blockIndex, id }
  let usageIn = ctx.inputTokens || 0;
  let usageOut = 0;
  // 缓存命中 / 写入的 token（上游收尾才报；见 anthropicUsage 的注释）
  let usageCached = 0;
  let usageCacheWrite = 0;
  let ended = false;
  // ⚠ Responses 的 id 必须**整条流共用一个**。旧实现在 response.created 和 response.completed
  // 里各调一次 randomUUID()，于是同一条响应出现两个 id（实测 resp_2537c6… vs resp_008f6f…），
  // 客户端拿 created.id 去做 previous_response_id / GET /v1/responses/{id} 会找不到。
  // 同时把 output 累积起来回填到 completed —— 旧实现恒为 []，客户端拿不到最终内容。
  const respId = 'resp_' + crypto.randomUUID().replace(/-/g, '').slice(0, 20);
  let outText = '';
  let outThink = '';
  const outTools = [];
  const toolBySlot = new Map();   // canonical 槽位 → outTools 里的对象（用于把参数增量拼回同一个调用）

  /* ----------------------------------------------------------------------------------
   * Responses 的**输出项生命周期**（2026-11-12 修 Codex 丢文本）
   *
   * 旧实现只发裸的 `response.output_text.delta`，从不发 `response.output_item.added`
   * / `response.content_part.added`。Codex 的流状态机是**严格顺序**的：先要
   * OutputItemAdded 建立 active_item，之后才接受 OutputTextDelta，否则它报
   *   `codex_core::util: OutputTextDelta without active item`
   * 并把整条 assistant 消息**丢掉**（会话里连 assistant 消息都没有，用户看到的是空回复）。
   * 参考：openai/codex issue #15720、#16801。
   *
   * 于是这里维护一个"当前打开着哪个输出项"的游标，三条流（text / think / tool）
   * 各自惰性开场、互相收尾，顺序严格是：
   *   output_item.added → (content_part.added | reasoning_summary_part.added)
   *   → *.delta… → (part.done | *.done) → output_item.done
   *
   * ⚠ output_index 必须**递增且不重复**：旧实现把思考写死成 -1，把文本写死成 0，
   *   于是"思考→文本"两个 item 撞在同一个 index 上（Codex 按 index 归并 item，会串）。
   * -------------------------------------------------------------------------------- */
  let nextOutIndex = 0;      // 下一个可用 output_index
  let live = null;           // 当前打开的输出项：{ kind, index, id } 或 null
  const closedItems = [];    // 已收尾的 item（供 completed.output 回填，顺序与流一致）
  const fcIdBySlot = new Map();  // canonical 槽位 → 真正发出去的 function_call item id

  const start = () => {
    if (started) return;
    started = true;
    if (wire === 'anthropic-messages') {
      sseWrite(res, 'message_start', {
        type: 'message_start',
        message: {
          id: 'msg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24),
          type: 'message', role: 'assistant', model: ctx.model,
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: usageIn, output_tokens: 0 },
        },
      });
      return;
    }
    if (wire === 'openai-responses') {
      sseWrite(res, 'response.created', {
        type: 'response.created',
        response: { id: respId, object: 'response', status: 'in_progress', model: ctx.model, output: [] },
      });
      return;
    }
    // openai-chat
    sseWrite(res, 'message', {
      id: 'chatcmpl-' + crypto.randomUUID().replace(/-/g, '').slice(0, 20),
      object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: ctx.model,
      choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
    });
  };

  const closeAnthropicBlock = () => {
    if (wire !== 'anthropic-messages' || openKind === null) return;
    sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
    openKind = null;
  };

  /**
   * 打开一个 Responses 输出项，并按规范先发齐 `output_item.added` + 对应的 part.added。
   *
   * 惰性调用：只有真的来了内容才开场，避免给空回复凭空造一个 item。
   * 开场前会把上一个还开着的 item 收尾（Responses 一次只能有一个 active item）。
   */
  const openItem = (kind, id, fcItem) => {
    closeItem();
    live = { kind, index: nextOutIndex++, id, item: fcItem || null };
    if (kind === 'text') {
      sseWrite(res, 'response.output_item.added', {
        type: 'response.output_item.added', output_index: live.index,
        item: { id, type: 'message', status: 'in_progress', role: 'assistant', content: [] },
      });
      sseWrite(res, 'response.content_part.added', {
        type: 'response.content_part.added', item_id: id, output_index: live.index,
        content_index: 0, part: { type: 'output_text', text: '', annotations: [] },
      });
      return;
    }
    if (kind === 'think') {
      sseWrite(res, 'response.output_item.added', {
        type: 'response.output_item.added', output_index: live.index,
        item: { id, type: 'reasoning', status: 'in_progress', summary: [] },
      });
      sseWrite(res, 'response.reasoning_summary_part.added', {
        type: 'response.reasoning_summary_part.added', item_id: id, output_index: live.index,
        summary_index: 0, part: { type: 'summary_text', text: '' },
      });
      return;
    }
    // function_call：fcItem 由调用点构造（带 call_id / name / arguments）
    sseWrite(res, 'response.output_item.added', {
      type: 'response.output_item.added', output_index: live.index, item: live.item,
    });
  };

  /**
   * 收尾当前打开的输出项：按规范发 `*.done` → `part.done` → `output_item.done`。
   * 幂等（没开着就什么都不做），并登记进 closedItems 供 completed.output 回填。
   */
  const closeItem = () => {
    if (live === null) return;
    const cur = live;
    const { kind, index, id } = cur;
    live = null;
    if (kind === 'text') {
      const text = cur.text || '';
      sseWrite(res, 'response.output_text.done', {
        type: 'response.output_text.done', item_id: id, output_index: index, content_index: 0, text,
      });
      const part = { type: 'output_text', text, annotations: [] };
      sseWrite(res, 'response.content_part.done', {
        type: 'response.content_part.done', item_id: id, output_index: index, content_index: 0, part,
      });
      const item = { id, type: 'message', status: 'completed', role: 'assistant', content: [part] };
      sseWrite(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: index, item });
      closedItems.push(item);
      return;
    }
    if (kind === 'think') {
      const text = cur.text || '';
      sseWrite(res, 'response.reasoning_summary_text.done', {
        type: 'response.reasoning_summary_text.done', item_id: id, output_index: index, summary_index: 0, text,
      });
      const part = { type: 'summary_text', text };
      sseWrite(res, 'response.reasoning_summary_part.done', {
        type: 'response.reasoning_summary_part.done', item_id: id, output_index: index, summary_index: 0, part,
      });
      // ⚠ 完成的 reasoning item **不带 status**（OpenAI 真机形状；带上反而不一致）
      const item = { id, type: 'reasoning', summary: [part] };
      sseWrite(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: index, item });
      closedItems.push(item);
      return;
    }
    // function_call
    const item = cur.item;
    sseWrite(res, 'response.function_call_arguments.done', {
      type: 'response.function_call_arguments.done', item_id: id, output_index: index, arguments: item.arguments,
    });
    const done = { ...item, status: 'completed' };
    sseWrite(res, 'response.output_item.done', { type: 'response.output_item.done', output_index: index, item: done });
    closedItems.push(done);
  };

  return {
    /**
     * 用量快照（2026-10-13 审计补）。
     *
     * ⚠ 为什么必须暴露：矩阵路径（客户端协议 ≠ 上游协议）**此前完全不记用量** ——
     * 实测（`_scratch/audit-usage-coverage.cjs`）：
     *   anthropic 客户端 → anthropic 上游（直通）→ 用量记录 1 条 ✓
     *   anthropic 客户端 → openai-chat 上游（矩阵）→ **用量记录 0 条** ★
     * 于是「使用记录」页对 DSH 最常见的链路（anthropic → chat 上游）**系统性少算**。
     * 这些数在 encoder 里本来就累积着（usageIn/Out/Cached/CacheWrite），只是没对外给。
     */
    usage() {
      return {
        inTok: usageIn || 0, outTok: usageOut || 0,
        cacheRead: usageCached || 0, cacheWrite: usageCacheWrite || 0,
      };
    },
    /** 收尾：写出结束帧。**幂等** —— 上游给了结束帧、pump 收尾又调一次也不会重复写。 */
    finish() {
      if (ended) return;
      ended = true;
      start();
      if (wire === 'anthropic-messages') {
        closeAnthropicBlock();
        // ⚠ `message_delta` 必须把**真实**的 input_tokens 一起带上。
        //
        // `message_start`（L5717）发出去的时候，上游多半还没给 usage，那时只能用本地估算
        // （ctx.inputTokens）。但整轮跑完时上游的 usage **可能已经到了**（emit 里的
        // `usage` 事件会把 `usageIn` 换成真值，见 L5829/L5841/L5861）——
        // 旧实现只把 `output_tokens` 放进 message_delta，于是这份真值被丢掉，
        // 客户端（Claude Code 等）看到的就是**估算值**。
        //
        // 实测（引擎核心审计 D7）：上游固定 `prompt_tokens:1234` 时，
        //   非流式 → `{"input_tokens":1234,...}`（对的）
        //   流式   → message_start 里 `{"input_tokens":8,...}`（估算值），
        //             message_delta 只给 `{"output_tokens":56}`
        // 同一链路两种口径，客户端的计费/上下文显示就按那个错的数字走。
        //
        // 只在与起始值**不同**时附加 —— 上游没给真值时不凭空造一个字段，
        // 保持"没数据就不声明"。
        // ⚠ 与 anthropicUsage 同一口径：canonical 事件里的 `e.in` 来自 chat 的
        // `prompt_tokens`（**含**缓存），Anthropic 的 `input_tokens` **不含** ——
        // 不减就会被客户端算两遍（真实 96% 显示成 49%）。
        const realIn = Math.max(0, (Number(usageIn) || 0) - (Number(usageCached) || 0) - (Number(usageCacheWrite) || 0));
        const deltaUsage = { output_tokens: usageOut };
        if (usageIn !== (ctx.inputTokens || 0)) deltaUsage.input_tokens = realIn;
        // ⚠ 缓存字段也只能在这里给。
        //
        // Anthropic 原生会把 `cache_read_input_tokens` 放在 message_start（服务端开跑前就知道
        // 前缀命中了多少）；但我们这条链路的上游（chat 协议）**直到收尾才报 usage**，
        // message_start 那时早已发出、改不了。所以放在收尾帧 —— 客户端取"最后一次读到的"
        // 即为真值。（实测：不给这两个字段时，客户端算出的缓存命中率恒为 0%。）
        if (usageCached > 0) deltaUsage.cache_read_input_tokens = usageCached;
        if (usageCacheWrite > 0) deltaUsage.cache_creation_input_tokens = usageCacheWrite;
        sseWrite(res, 'message_delta', { type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: deltaUsage });
        sseWrite(res, 'message_stop', { type: 'message_stop' });
        return;
      }
      if (wire === 'openai-responses') {
        // 先把还开着的输出项收尾（否则客户端会认为 item 永远没结束、文本被丢弃）
        closeItem();
        // ⚠ 必须**照流里真实发过的 item 顺序**回填，index 与 item.id 都要和前面的事件一致，
        // 否则客户端按 output_index 归并时对不上（旧实现恒为 []，还算"错得一致"，现在是必须对齐）。
        const output = closedItems.slice();
        // ⚠ 上游被 max_tokens 截断时不能谎报"正常完成"。
        // 旧实现 status 硬编码 'completed'，于是 Codex 把"被腰斩的回复"当正常答完；
        // 而非流式路径（chatToResponsesResponse）早就给的是 incomplete + incomplete_details。
        //
        // ⚠⚠ 但**不能**改发 `response.incomplete` 事件：Codex 的
        //   codex-api/src/sse/responses.rs 会把它转成 ApiError::Stream，而 Stream 是
        //   **可重试**错误 —— 于是每次截断都会被整轮重采样（见 openai/codex#38831）。
        // 所以事件类型保持 response.completed（客户端正常收尾、不重试），
        // 截断事实通过 response.status + incomplete_details 表达（与 OpenAI 非流式的语义一致）。
        const truncated = stopReason === 'length' || stopReason === 'max_tokens';
        sseWrite(res, 'response.completed', {
          type: 'response.completed',
          response: {
            id: respId,
            object: 'response',
            status: truncated ? 'incomplete' : 'completed',
            model: ctx.model,
            output,
            ...(truncated ? { incomplete_details: { reason: 'max_output_tokens' } } : {}),
            usage: {
              input_tokens: usageIn,
              output_tokens: usageOut,
              total_tokens: usageIn + usageOut,
              // Responses 的 input_tokens 含缓存；命中量必须在 details 里，
              // 否则客户端算出的缓存命中率恒为 0%（2026-11-04 一并修）。
              ...(usageCached > 0 ? { input_tokens_details: { cached_tokens: usageCached } } : {}),
            },
          },
        });
        return;
      }
      sseWrite(res, 'message', {
        id: 'chatcmpl', object: 'chat.completion.chunk', created: 0, model: ctx.model,
        choices: [{ index: 0, delta: {}, finish_reason: stopReason || 'stop' }],
        usage: {
          prompt_tokens: usageIn, completion_tokens: usageOut, total_tokens: usageIn + usageOut,
          // chat 协议的 prompt_tokens 含缓存，命中量放 details（否则客户端算 0%）
          ...(usageCached > 0 ? { prompt_tokens_details: { cached_tokens: usageCached } } : {}),
        },
      });
      try { res.write('data: [DONE]\n\n'); } catch { /* 客户端已断开 */ }
    },
    /**
     * 上游流**被截断**时给客户端一个明确的错误，而不是伪装成正常结束。
     *
     * ⚠ 这是"任务静默终止、不报任何错误"的根因所在（2026-10-09 用户报告）。
     *
     * 上游连接被"干净地"切断时（代理掉线、对端 close 而不 reset），
     * `reader.read()` 返回 `done:true` —— **不抛异常**。旧实现在流结束时无条件调
     * `finish()`，于是照样发出 `message_stop` / `[DONE]`：
     * 客户端看到的是一个**语法完整、实则被腰斩**的回复，还以为模型答完了。
     * 实测日志印证：`stream-broken: 0`、`status=fail: 0` —— 这种截断**从未被记录**。
     *
     * 判据：整条流里既没见到协议终止帧（`[DONE]` / `message_stop` / `response.completed`），
     * 也没见到上游的结束语义（chat 的 `finish_reason`、anthropic 的 `stop_reason`）。
     * 两者都没有 = 上游没说完 → 必须让客户端知道。
     */
    error(message) {
      if (ended) return;
      ended = true;
      const msg = String(message || '上游响应被中断');
      try {
        if (wire === 'anthropic-messages') {
          // Anthropic 协议有专门的 error 事件，客户端会把它当真正的错误显示。
          //
          // ⚠ 审计 s17：旧实现直接发 `error` + `message_stop`，**没有 message_start**，
          // 也**不关**已经打开的内容块 → 官方 SDK 的流式状态机按 `message_start` 建消息、
          // 按 `content_block_start/stop` 配对；错误帧挂在一个"没有开头"的流上时，
          // 一部分客户端会抛"unexpected message_stop"或干脆把这条错误吞掉。
          // 这里先补开场（start 幂等）与块收尾，保证整条流的语法是完整的。
          start();
          closeAnthropicBlock();
          sseWrite(res, 'error', { type: 'error', error: { type: 'api_error', message: msg } });
          sseWrite(res, 'message_stop', { type: 'message_stop' });
          return;
        }
        if (wire === 'openai-responses') {
          // ⚠ 截断也要先把手上的 item 收尾：否则已经收到的文本对客户端来说"没有归属"，
          // 直接丢 —— 这正是用户报告的现象（会话里连 assistant 消息都没有）。
          // 收尾后 output 里保留已生成的部分，再报 failed，客户端至少能看到半截内容+错误。
          start();   // 保证 failed 之前一定有 response.created（客户端按它建立 turn 上下文）
          closeItem();
          sseWrite(res, 'response.failed', {
            type: 'response.failed',
            response: {
              id: respId, object: 'response', status: 'failed', model: ctx.model,
              output: closedItems.slice(),
              error: { code: 'upstream_truncated', message: msg },
            },
          });
          return;
        }
        // openai-chat：OpenAI 的流式错误就是一条带 error 的 data 帧
        sseWrite(res, 'message', { error: { message: msg, type: 'upstream_truncated' } });
        try { res.write('data: [DONE]\n\n'); } catch { /* 客户端已断开 */ }
      } catch { /* 客户端已断开 */ }
    },
    emit(events) {
      for (const e of events) {
        if (!e) continue;
        // 累积最终内容（供 Responses 的 completed.output 回填；顺带让收尾帧不依赖上游再给一次全量）
        if (e.t === 'text') outText += e.d;
        else if (e.t === 'think') outThink += e.d;
        else if (e.t === 'tool') {
          const t = { id: e.id, name: e.name, args: '' };
          outTools.push(t);
          toolBySlot.set(e.i, t);
        } else if (e.t === 'args') {
          const t = toolBySlot.get(e.i);
          if (t) t.args += e.d;
        }
        start();
        if (wire === 'anthropic-messages') {
          if (e.t === 'text' || e.t === 'think') {
            const kind = e.t === 'text' ? 'text' : 'think';
            if (openKind !== kind) {
              closeAnthropicBlock();
              blockIndex++;
              openKind = kind;
              sseWrite(res, 'content_block_start', {
                type: 'content_block_start', index: blockIndex,
                content_block: kind === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' },
              });
            }
            sseWrite(res, 'content_block_delta', {
              type: 'content_block_delta', index: blockIndex,
              delta: kind === 'text' ? { type: 'text_delta', text: e.d } : { type: 'thinking_delta', thinking: e.d },
            });
          } else if (e.t === 'tool') {
            closeAnthropicBlock();
            blockIndex++;
            openKind = 'tool';
            toolSlots.set(e.i, { blockIndex, id: e.id });
            sseWrite(res, 'content_block_start', {
              type: 'content_block_start', index: blockIndex,
              content_block: { type: 'tool_use', id: e.id || ('toolu_' + Math.random().toString(36).slice(2, 10)), name: e.name || '' },
            });
          } else if (e.t === 'args') {
            const slot = toolSlots.get(e.i);
            if (slot) sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: slot.blockIndex, delta: { type: 'input_json_delta', partial_json: e.d } });
          } else if (e.t === 'stop') {
            // ⚠ 审计 s17（中）：旧实现把"不是 tool_calls / length"的一切都写成 `end_turn`，
            // 于是上游的 `content_filter` / `refusal`（内容被安全策略拦下）在 Anthropic 客户端
            // 眼里变成"正常答完"——用户只看到半句话、没有任何拒绝标记。refusal 有对应语义。
            const r = String(e.r || '').toLowerCase();
            if (r === 'tool_calls' || r === 'tool_use') stopReason = 'tool_use';
            else if (r === 'length' || r === 'max_tokens') stopReason = 'max_tokens';
            else if (r === 'content_filter' || r === 'refusal') stopReason = 'refusal';
            else stopReason = 'end_turn';
          } else if (e.t === 'usage') {
            if (e.in) usageIn = e.in;
            if (e.out) usageOut = e.out;
            if (e.cached) usageCached = e.cached;
            if (e.cacheWrite) usageCacheWrite = e.cacheWrite;
          } else if (e.t === 'end') {
            this.finish();
          }
          continue;
        }
        if (wire === 'openai-responses') {
          if (e.t === 'text') {
            // ⚠ 审计 s17（中）：id 不能写死 `msg_out`。一条流里 text→think→text 这种交替
            // 会让同一个 item id 出现两次（output_index 却不同），客户端按 id 归并时会把
            // 两段并成一段、或认不出第二段。completed.output 用的是 closedItems 里的真实
            // id，所以这里换一次性 id 不会造成"事件 id 与终态 id 不一致"。
            if (!live || live.kind !== 'text') openItem('text', 'msg_' + Math.random().toString(36).slice(2, 10));
            live.text = (live.text || '') + e.d;
            sseWrite(res, 'response.output_text.delta', {
              type: 'response.output_text.delta', item_id: live.id, output_index: live.index,
              content_index: 0, delta: e.d,
            });
          } else if (e.t === 'think') {
            if (!live || live.kind !== 'think') openItem('think', 'rs_' + Math.random().toString(36).slice(2, 10));
            live.text = (live.text || '') + e.d;
            sseWrite(res, 'response.reasoning_summary_text.delta', {
              type: 'response.reasoning_summary_text.delta', item_id: live.id, output_index: live.index,
              summary_index: 0, delta: e.d,
            });
          } else if (e.t === 'tool') {
            // ⚠ item id 与 args 增量必须**指向同一个** item。旧实现 added 用 e.id、args 写死 'fc_out'，
            // 一旦有多个工具调用，参数就被拼到了错误的 item 上（客户端拿到的参数是串的）。
            const id = e.id || ('call_' + Math.random().toString(36).slice(2, 12));
            const fcItem = { id, type: 'function_call', status: 'in_progress', call_id: id, name: e.name || '', arguments: '' };
            openItem('tool', id, fcItem);
            fcIdBySlot.set(e.i, { index: live.index, id, item: fcItem });
          } else if (e.t === 'args') {
            const rec = fcIdBySlot.get(e.i);
            if (rec) {
              rec.item.arguments += e.d;
              sseWrite(res, 'response.function_call_arguments.delta', {
                type: 'response.function_call_arguments.delta', item_id: rec.id, output_index: rec.index, delta: e.d,
              });
            }
          } else if (e.t === 'usage') {
            if (e.in) usageIn = e.in;
            if (e.out) usageOut = e.out;
            // ⚠ 旧实现这一支**只取 in/out**，把 cached / cacheWrite 丢了 —— 于是 Codex 看到的
            // 缓存命中恒为 0，`input_tokens_details.cached_tokens` 根本不出现（实测 4224 变 0）。
            if (e.cached) usageCached = e.cached;
            if (e.cacheWrite) usageCacheWrite = e.cacheWrite;
          } else if (e.t === 'stop') stopReason = e.r;
          else if (e.t === 'end') this.finish();
          continue;
        }
        // openai-chat
        if (e.t === 'text' || e.t === 'think') {
          const delta = e.t === 'text' ? { content: e.d } : { reasoning_content: e.d };
          sseWrite(res, 'message', { id: 'chatcmpl', object: 'chat.completion.chunk', created: 0, model: ctx.model, choices: [{ index: 0, delta, finish_reason: null }] });
        } else if (e.t === 'tool') {
          sseWrite(res, 'message', {
            id: 'chatcmpl', object: 'chat.completion.chunk', created: 0, model: ctx.model,
            choices: [{ index: 0, delta: { tool_calls: [{ index: e.i, id: e.id || '', type: 'function', function: { name: e.name || '', arguments: '' } }] }, finish_reason: null }],
          });
        } else if (e.t === 'args') {
          sseWrite(res, 'message', {
            id: 'chatcmpl', object: 'chat.completion.chunk', created: 0, model: ctx.model,
            choices: [{ index: 0, delta: { tool_calls: [{ index: e.i, function: { arguments: e.d } }] }, finish_reason: null }],
          });
        } else if (e.t === 'usage') {
          if (e.in) usageIn = e.in;
          if (e.out) usageOut = e.out;
          if (e.cached) usageCached = e.cached;
          if (e.cacheWrite) usageCacheWrite = e.cacheWrite;
        } else if (e.t === 'stop') {
          stopReason = e.r;
        } else if (e.t === 'end') {
          this.finish();
        }
      }
    },
  };
}

/** 把上游 SSE 逐帧喂给解码器，再编码给客户端。 */
/**
 * 矩阵**流式**路径的用量快照（2026-10-13 审计补）。
 *
 * `encoder.usage()` 只有数值，缺"这个 inTok 含不含缓存"的语义 —— 而它取决于
 * **上游** 协议（encoder 只知道客户端 wire，所以在这里补）：
 *   · 上游 anthropic-messages → `input_tokens` 不含缓存读/写 → false
 *   · 上游 openai-chat / openai-responses → 含（cached 是子集）→ true
 * recordUsage 按这个标记决定要不要做那一次减法。
 */
function matrixUsage(encoder, upstreamWire) {
  // 审计 s16/s18：解码器已把 anthropic 的 `input_tokens` 归一化成"含缓存"的 OpenAI 语义
  //（见 makeStreamDecoder 的 message_start 分支），所以这里一律 true —— 否则
  // recordUsage 会再做一次减法，把整段缓存命中从输入里抠掉（虚拟输入量偏小）。
  return Object.assign(encoder.usage(), {
    inTokIncludesCache: true,
  });
}

/**
 * 流式读取的**空闲看门狗**阈值（审计 s18）。
 *
 * 为什么必须有：`reader.read()` 的 Promise 在上游"回了 200 头、然后一个字节都不再发"时
 * **永远不会 settle**。直通路径的 `forward()` 有首包超时，翻译路径（pumpMatrixStream /
 * drainCanonicalStream）此前**没有任何定时器** —— 上游卡死的表现是请求永久挂起、
 * 日志一行不记、客户端一直转圈，排障时完全看不出卡在哪。
 * 这里只兜"完全没有字节"的空闲，不限制总时长（长回答可以跑很久）。
 */
const STREAM_IDLE_MS = (() => {
  const n = Number(process.env.LLM_GATEWAY_STREAM_IDLE_MS || 0);
  return Number.isFinite(n) && n > 0 ? n : 120_000;
})();

/** 读一帧；超过 ms 没有任何字节就抛出（调用方的 catch 会按"上游流中断"处理）。 */
async function readWithIdle(reader, ms) {
  let timer = null;
  const idle = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`上游流空闲超过 ${Math.round(ms / 1000)}s（最后一帧之后不再有任何字节）`)),
      ms,
    );
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    return await Promise.race([reader.read(), idle]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 有界恢复（bounded recovery，2026-12-03，吸收自 OFM 的 `recovery.js`）。
 *
 * 现场（用户报"任务中途只输出思考就停"）：模型把整段预算全花在 reasoning 上，
 * 然后正常收尾 —— `message_stop` / `response.completed` / `[DONE]` 一个不少，
 * 于是**任何"是否被腰斩"的判据都不会命中**，客户端拿到一条"成功但没有正文"的回复。
 * 对 Codex/DSH 这类把正文当答案的客户端来说，这就是一次白跑：用户看到任务结束、什么也没有。
 *
 * 恢复的做法：在**已经建立的这条 SSE 流上**，向上游补发一次"接着写完"的请求，
 * 把新流的正文接在同一条流里。四道闸门（缺一不可，见 `recoveryEligible`）：
 *   ① 只思考、**没有正文**、**没有工具调用** —— 有正文或要调工具就说明它其实干完事了；
 *   ② 必须有非空 checkpoint（否则续写没有锚点，模型只会从头再来一遍）；
 *   ③ 时间预算内（`RECOVERY_TOTAL_MS`，默认 30 分钟，从本次请求开始算）；
 *   ④ **最多恢复一次**（`RECOVERY_MAX`）。恢复本身也计费、也会失败：
 *      无限续写等于把一次失败变成一条停不下来的账单。
 *
 * 关掉：`DSH_GATEWAY_RECOVERY=0`。
 */
const RECOVERY_ENABLED = (() => {
  const v = String(process.env.DSH_GATEWAY_RECOVERY || '').trim();
  return !/^(0|off|false|no)$/i.test(v);
})();

/** 一次请求（含恢复）允许的总时长。与 OFM 的 totalTimeoutMs 取同一量级。 */
const RECOVERY_TOTAL_MS = (() => {
  const n = Number(process.env.DSH_GATEWAY_RECOVERY_TOTAL_MS || 0);
  return Number.isFinite(n) && n > 0 ? n : 1_800_000;
})();

/** 最多恢复几次。默认 1：多一次就多一次不可控的计费与延迟。 */
const RECOVERY_MAX = (() => {
  // ⚠ 空串必须当成"没设"：`Number('' || 0)` = 0、而 0 又满足 `>= 0`，
  // 于是默认值被这个式子吃成 0 → 恢复被永久关掉（2026-12-03 实测：判据全绿却从不触发）。
  const raw = String(process.env.DSH_GATEWAY_RECOVERY_MAX || '').trim();
  if (raw === '') return 1;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 1;
})();

/** checkpoint（拿到的思考正文）最大保留字符数，防止把超长思考原样回灌。 */
const RECOVERY_CHECKPOINT_LIMIT = 131_072;

/**
 * 续写指令。刻意写得**短且硬**：长指令本身会再吃掉一段上下文预算，
 * 而这里要的只是"别再说一遍思路、直接给结论"。
 */
const RECOVERY_INSTRUCTION = [
  'Your previous reply was cut off after analysis and produced no visible answer.',
  'Continue from the checkpoint below and answer now.',
  'Do not call tools. Keep it under 800 words. Give the conclusion first.',
  'Never claim an external action was executed.',
].join(' ');

/**
 * 把"续写请求"拼进请求体。返回**新对象**（不改入参）：
 * 同一个 body 还要用于日志/记账，就地改会让排障时看到的请求体与实际发出去的不一致。
 *
 * 三种协议各走各的分支，且都要能容忍"历史是空/是字符串"的畸形形态（返回 null 让调用方放弃恢复，
 * 绝不因为恢复逻辑本身把请求弄坏）。
 */
function appendRecoveryMessage(body, proto, checkpoint) {
  if (!body || typeof body !== 'object') return null;
  const text = RECOVERY_INSTRUCTION + '\n\nInterrupted analysis checkpoint:\n' + String(checkpoint || '');
  if (proto === 'responses') {
    const input = body.input;
    if (Array.isArray(input)) {
      return {
        ...body,
        input: [...input, { type: 'message', role: 'user', content: [{ type: 'input_text', text }] }],
      };
    }
    if (typeof input === 'string' && input) {
      return {
        ...body,
        input: [
          { type: 'message', role: 'user', content: [{ type: 'input_text', text: input }] },
          { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
        ],
      };
    }
    return { ...body, input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text }] }] };
  }
  const messages = Array.isArray(body.messages) ? body.messages : null;
  if (!messages) return null;
  if (proto === 'messages') {
    return { ...body, messages: [...messages, { role: 'user', content: [{ type: 'text', text }] }] };
  }
  return { ...body, messages: [...messages, { role: 'user', content: text }] };
}

/** 这次流值不值得恢复（判据见 RECOVERY_* 上方的说明）。 */
function recoveryEligible(state) {
  if (!state || !state.enabled) return false;
  if (state.used >= RECOVERY_MAX) return false;
  if (state.clientGone || state.loopTripped) return false;
  if (state.thinkChars <= 0) return false;            // 没有任何思考 → 不是这个病
  if (state.textChars > 0) return false;              // 已经有正文 → 它答完了
  if (state.toolCount > 0) return false;              // 要调工具 → 它还要干活
  if (String(state.checkpoint || '').trim() === '') return false;
  if (Date.now() >= state.deadline) return false;
  return true;
}

/**
 * 等 drain 或 close。审计 s18（低）：旧写法每轮挂两个 `once`、只有一个会触发，
 * 另一个（`drain` 先到后残留的 `close`，或反之）**从不摘除** → 长回答 + 慢客户端时
 * 监听器无界累积（Node 还会打 MaxListenersExceededWarning）。这里两个都摘。
 */
function waitDrainOrClose(res) {
  return new Promise((resolve) => {
    const done = () => {
      res.off('drain', done);
      res.off('close', done);
      resolve();
    };
    res.once('drain', done);
    res.once('close', done);
  });
}

async function pumpMatrixStream({ res, upstream, upstreamWire, clientWire, model, inputTokens, headBytes, recovery }) {
  const decoder = makeStreamDecoder(upstreamWire);
  const encoder = makeStreamEncoder(clientWire, { res, model, inputTokens });
  let reader = upstream.body.getReader();
  const td = new TextDecoder();
  let buf = headBytes ? Buffer.from(headBytes).toString('utf8') : '';
  let curEvent = '';
  let sawEnd = false;
  // 上游有没有给出"答完了"的语义（见 flush 里的说明）
  let sawStop = false;
  // loop_guard（见 flush 里的说明）
  const guard = ACTIVE_LOOP_GUARD ? makeLoopGuard() : null;
  let loopTripped = false;
  let loopText = '';
  // 编码器不对外暴露已发正文长度：这里自己数一份，只用于日志文案
  let textChars = 0;
  // ── 有界恢复（2026-12-03，判据见 RECOVERY_* 上方那段注释）──
  // 只有矩阵流式路径会拿到 recovery 上下文（forward 组装）；拿不到就完全按老路走。
  const rec = (recovery && recovery.body && typeof recovery.body === 'object' && RECOVERY_ENABLED)
    ? { ...recovery, deadline: recovery.deadline || (Date.now() + RECOVERY_TOTAL_MS) }
    : null;
  let recoveryUsed = 0;
  let thinkChars = 0;     // 这一轮拿到的思考字符数（恢复判据①）
  let toolCount = 0;      // 这一轮发起的工具调用数（恢复判据①）
  let checkpoint = '';    // 思考正文（恢复时回灌给上游当锚点）

  // ⚠ 必须做成**可重复调用**的：forward 里的"首事件偷看"会把开头那段（对流式短响应来说
  // 往往就是**全部**）先读进 headBytes，于是下面的 read 循环第一次就拿到 done:true ——
  // 如果只在循环体里解析缓冲区，那些已读字节**永远不会被解析**，客户端收到 200 + 空 body。
  // 实测就是这个现象：5 个跨协议格子全部 200/0 字节。
  const flush = () => {
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line.startsWith('event:')) { curEvent = line.slice(6).trim(); continue; }
      if (!line.startsWith('data:')) { if (line === '') curEvent = ''; continue; }
      const payload = line.slice(5).trim();
      if (!payload) continue;
      // ⚠ 收尾**延后**到本轮读完之后：有界恢复要先判断"这条流是不是只思考、没正文"，
      // 一旦在这里调 finish()，之后补发的续写正文就会落在终止帧后面（客户端直接丢弃）。
      if (payload === '[DONE]') { sawEnd = true; continue; }
      let json = null;
      try { json = JSON.parse(payload); } catch { continue; }
      let evs = decoder.feed(curEvent, json);
      // 同理：{t:'end'} 会在编码器里立刻 finish()。先摘掉、只记标志，由末尾统一收尾。
      if (rec && evs.some((e) => e && e.t === 'end')) {
        sawEnd = true;
        evs = evs.filter((e) => !(e && e.t === 'end'));
      }
      // 恢复判据要用的计数（只认规范事件，不看原始 JSON）
      for (const e of evs) {
        if (!e) continue;
        if (e.t === 'think' && e.d) {
          thinkChars += String(e.d).length;
          if (checkpoint.length < RECOVERY_CHECKPOINT_LIMIT) checkpoint += String(e.d);
        } else if (e.t === 'tool') toolCount += 1;
      }
      // ⚠ 跟踪"上游有没有给出结束语义"。这是区分
      // "上游正常答完（只是没发 [DONE]）" 与 "上游被腰斩" 的唯一依据。
      // chat 的 finish_reason / anthropic 的 stop_reason 都会变成 {t:'stop'}；
      // 显式结束帧会变成 {t:'end'}。
      for (const e of evs) {
        if (!e) continue;
        if (e.t === 'stop') sawStop = true;
        else if (e.t === 'end') sawEnd = true;
      }
      // ⚠ `choices: []` + `usage` 的收尾帧是 **OpenAI 规范的合法终止标记**。
      //
      // 开了 `stream_options: {include_usage: true}` 时 OpenAI 的最后一帧就是它；
      // 不少上游/中转**只发这一帧、不发 `[DONE]`**，也**不给 `finish_reason`**。
      // 漏掉这个形态会把一条**完全正常**的回复判成"上游被腰斩"
      //（审计实测：非流式还会因此触发 failover，变成 503）。
      if (json && json.usage && !(Array.isArray(json.choices) && json.choices.length)) sawStop = true;
      // ── loop_guard（2026-10-25，吸收自 magpie `loop_guard.go`）──
      // 位置在 `encoder.emit` **之前**：emit 之后这一片就已经在客户端屏幕上了，
      // 再切断只能让用户看到"半句话 + 错误"。这里先判，命中就换成错误事件收尾。
      // 只喂 canonical 事件里的 `text`（`{t:'text', d}`）—— reasoning 不喂，理由同
      // translateOpenAIStreamToAnthropic 里那段注释。
      if (guard) {
        for (const e of evs) {
          if (!e || e.t !== 'text' || !e.d) continue;
          textChars += String(e.d).length;
          const t = guard.feed(e.d);
          if (t) { loopText = t; loopTripped = true; guardStats.loopGuard += 1; break; }
        }
      } else {
        for (const e of evs) if (e && e.t === 'text' && e.d) textChars += String(e.d).length;
      }
      if (loopTripped) {
        // flush() 是同步的（它只解析缓冲区），所以这里只做"收尾 + 立旗子"；
        // 真正取消上游读取交给下面的读循环 —— 在 flush 里 await 会让整条流卡在这里。
        log(`[loop] ${upstreamWire} → ${clientWire}：答复陷进重复 → 主动切断并告知客户端`
          + `（已产出 ${textChars} 字符）：${loopText}`);
        encoder.error(loopText);
        encoder.finish();
        return;
      }
      encoder.emit(evs);
    }
  };

  // ⚠ 客户端断开 → 立刻取消上游读取。
  //
  // 直通路径早有这一手（`onClientClose` → `reader.cancel()`，日志
  // "client closed connection, cancelling upstream stream"），**翻译路径一直漏着**。
  // 后果与那边注释里描述的已修旧 bug 逐字相同：用户在界面上点「停止」之后，
  // 上游**继续生成到结束**（重复计费 / 白占额度），而网关还把它记成
  // `served … status=ok`（审计 2026-10-09 D4/V4 实测：客户端收到第 3 帧就断开，
  // 上游仍然把 40 帧全发完，耗时 4.3s，日志 status=ok）。
  // 只置标志、由读循环自己收手：在 'close' 回调里直接调 reader.cancel() 会和
  // 正在进行的 read() 抢锁。
  let clientGone = false;
  const onClose = () => { clientGone = true; };
  res.once('close', onClose);
  const cancelUpstream = async () => {
    try { await reader.cancel(); } catch { /* 忽略 */ }
  };

  /**
   * 就地补发一次"接着写完"。返回 true 表示新流已接上，调用方继续读。
   * 失败一律**放行**：宁可让客户端拿到原样收尾，也不能因为恢复把一条已发出的流弄坏。
   */
  const startRecovery = async () => {
    const nextBody = appendRecoveryMessage(rec.body, rec.proto, checkpoint.slice(-RECOVERY_CHECKPOINT_LIMIT));
    if (!nextBody) { log('[recovery] 请求体形状不支持续写，放弃恢复'); return false; }
    let payload;
    try { payload = JSON.stringify(nextBody); } catch { return false; }
    const left = Math.max(0, Math.round((rec.deadline - Date.now()) / 1000));
    log(`[recovery] ${upstreamWire} → ${clientWire}：上游正常收尾但只有思考（${thinkChars} 字符）、没有正文`
      + ` → 就地补发一次"接着写完"（第 ${recoveryUsed + 1}/${RECOVERY_MAX} 次，剩余预算 ${left}s）`);
    let resp;
    try {
      resp = await fetch(rec.url, { method: 'POST', headers: rec.headers, body: payload, signal: rec.signal, dispatcher: rec.dispatcher || undefined });
    } catch (e) {
      log(`[recovery] 续写请求失败：${e && e.message}（客户端将拿到原样收尾）`);
      return false;
    }
    if (!resp || !resp.ok || !resp.body) {
      let detail = '';
      try { detail = await readTextWithTimeout(resp, 5000, 300); } catch { /* 忽略 */ }
      log(`[recovery] 续写请求被上游拒绝：HTTP ${resp && resp.status} ${maskSecrets(detail)}（客户端将拿到原样收尾）`);
      return false;
    }
    try { await reader.cancel(); } catch { /* 旧流已读完 */ }
    reader = resp.body.getReader();
    // 缓冲区与"有没有结束语义"必须全部重置：新流是独立的一条
    buf = '';
    curEvent = '';
    sawEnd = false;
    sawStop = false;
    thinkChars = 0;
    textChars = 0;
    toolCount = 0;
    checkpoint = '';
    recoveryUsed += 1;
    return true;
  };

  try {
    for (let round = 0; ; round += 1) {
    for (;;) {
      if (clientGone) { await cancelUpstream(); break; }
      const { done, value } = await readWithIdle(reader, STREAM_IDLE_MS);
      if (done) break;
      buf += td.decode(value, { stream: true });
      flush();
      // 循环守卫命中 → 立刻停止读上游。上面 flush 里已经发过 error + 收尾帧，
      // 继续读只会把更多重复内容拉下来（上游按 token 计费）。
      if (loopTripped) { await cancelUpstream(); break; }
      // ⚠ 背压：直通路径 res.write()===false 时会等 drain（否则慢客户端 + 快上游
      // 会把整段响应堆在 Node 缓冲里）。翻译路径一直没等 —— 这里补上。
      if (res.writableNeedDrain && !clientGone) {
        await waitDrainOrClose(res);
      }
      if (res.destroyed || res.writableEnded) { clientGone = true; }
    }
    flush();   // 收尾：偷看过的字节可能整条都在 buf 里（见上面的说明）
    if (loopTripped) { await cancelUpstream(); break; }
    // ── 有界恢复 ──────────────────────────────────────────────────
    // 只在"上游正常收尾、但这条流只有思考没有正文"时触发（判据见 recoveryEligible）。
    if (!clientGone && rec) {
      const state = {
        enabled: true, used: recoveryUsed, clientGone, loopTripped,
        thinkChars, textChars, toolCount, checkpoint, deadline: rec.deadline,
      };
      if (recoveryEligible(state) && (await startRecovery())) continue;   // 新流接上了 → 再读一轮
    }
    break;
    }
  } catch (e) {
    // 上游流中途断连：客户端已经收到 200 + 半截 SSE，**不可能**再改状态码了。
    // 唯一诚实的收尾是让连接断掉，客户端据此知道自己拿到的是残帧、可以重试。
    // （旧实现让异常一路冒到 routeRequest 的兜底 catch，而 `json()` 在 headersSent 时
    //   一个字节也写不出去、也不销毁 —— 客户端于是**永远等不到终止**，
    //   实测矩阵路径悬挂 4s+ 不关，直通路径 202ms 就关了。）
    log(`[matrix] 上游流中断（${upstreamWire} → ${clientWire}）：${e && e.message}；已断开客户端连接（残帧）`);
    await cancelUpstream();
    try { if (!res.destroyed && !res.writableEnded) res.destroy(); } catch { /* 忽略 */ }
    return { clientGone: false, broken: true };
  } finally {
    try { res.removeListener('close', onClose); } catch { /* 忽略 */ }
    try { reader.releaseLock(); } catch { /* 忽略 */ }
  }
  // 循环守卫命中的收尾在上面 flush 里已经发过 error + message_stop/response.failed；
  // 这里只把用量与状态如实带回去，**绝不能**再走下面的"上游被腰斩"分支 ——
  // 那条会补一个"未收到结束信号"的错误，与真相（我们自己切断的）自相矛盾。
  if (loopTripped) {
    return { clientGone: false, truncated: true, loop: true, usage: matrixUsage(encoder, upstreamWire) };
  }
  // ⚠ 上游流**被腰斩**时必须报错，不能伪装成正常结束。
  //
  // 上游连接被"干净地"切断（代理掉线、对端 close 而不 reset）时 `reader.read()`
  // 返回 `done:true`，**不抛异常** —— 于是会走到下面那行 `finish()`，
  // 照样发出 `message_stop` / `[DONE]`。客户端看到一个语法完整、实则被截断的回复，
  // 以为模型答完了，**界面上不会有任何错误**。
  // 实测日志印证（2026-10-09 用户报"任务不时自动终止但不报错"）：
  //   `stream-broken: 0`、`status=fail: 0` —— 这种截断从未被记录过一次。
  //
  // 判据：整条流里既没有协议终止帧（[DONE]/message_stop/response.completed），
  // 也没有上游的结束语义（finish_reason / stop_reason）→ 上游没说完。
  if (!clientGone && !sawEnd && !sawStop) {
    log(`[matrix] 上游流被截断（${upstreamWire} → ${clientWire}）：未收到任何结束信号`
      + `（无 [DONE]/message_stop，也无 finish_reason/stop_reason）→ 明确告知客户端"回复不完整"`);
    encoder.error('上游响应被中断（未收到结束信号）—— 这条回复不完整，请重试');
    return { clientGone: false, truncated: true, usage: matrixUsage(encoder, upstreamWire) };
  }
  // 上游没有明确的结束帧时（如 Anthropic 的 message_stop 不映射成事件）也要收尾，
  // 否则客户端会一直等 message_stop / response.completed / [DONE]。
  // end / [DONE] 事件已被延后（见 flush 里的说明），收尾统一在这里做一次。
  if (!clientGone) encoder.finish();
  // 把用量带回去给 forward() 记账（矩阵路径此前完全不记，见 encoder.usage() 的说明）
  return { clientGone, usage: matrixUsage(encoder, upstreamWire) };
}

/** canonical 事件 → chat 的完整响应（用于"上游流式、客户端要非流式"）。 */
function canonicalToChatCompletion(acc, model) {
  const msg = { role: 'assistant', content: acc.text || '' };
  if (acc.thinking) msg.reasoning_content = acc.thinking;
  if (acc.tools.length) {
    msg.tool_calls = acc.tools.map((t) => ({
      id: t.id || ('call_' + Math.random().toString(36).slice(2, 10)),
      type: 'function',
      function: { name: t.name || '', arguments: t.args || '{}' },
    }));
  }
  let finish = 'stop';
  if (acc.tools.length) finish = 'tool_calls';
  else if (acc.stop === 'length' || acc.stop === 'max_tokens') finish = 'length';
  else if (acc.stop === 'content_filter') finish = 'content_filter';
  const inTok = acc.usageIn || 0;
  const outTok = acc.usageOut || 0;
  // 缓存字段要一起带上（2026-10-13 审计补）：
  // 少带它们 → 使用记录页在**聚合路径**上永远算不出缓存命中率（恒 0%）。
  const det = {};
  if (acc.usageCached) det.cached_tokens = acc.usageCached;
  if (acc.usageCacheWrite) det.cache_creation_input_tokens = acc.usageCacheWrite;
  return {
    id: 'chatcmpl-' + Math.random().toString(36).slice(2, 14),
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [{ index: 0, message: msg, finish_reason: finish }],
    usage: {
      prompt_tokens: inTok, completion_tokens: outTok, total_tokens: inTok + outTok,
      ...(Object.keys(det).length ? { prompt_tokens_details: det } : {}),
      ...(acc.usageCacheWrite ? { cache_creation_input_tokens: acc.usageCacheWrite } : {}),
    },
  };
}

/** 把 canonical 事件累积成完整响应（不写任何东西到 res）。 */
function makeCanonicalCollector() {
  // ⚠ `sawTerminal` 是**必须**的：`acc.stop` 有默认值 `'stop'`，所以上游被腰斩时
  // 光看 `acc.stop` 分不出"答完了"与"被切断了"—— 于是聚合出来的响应会带着
  // `finish_reason: "stop"` 回给客户端，看起来一切正常。
  // 实测（2026-10-09 第三次审计）：客户端要 openai-chat **非流式**、上游是
  // anthropic-messages 且中途干净断开 → 回 `HTTP 200` + 半截内容 + `finish_reason:"stop"`，
  // 日志记 `status=ok`。这就是用户报的"任务静默终止"在**矩阵聚合路径**上的形态。
  const acc = { text: '', thinking: '', tools: [], stop: 'stop', usageIn: 0, usageOut: 0,
    // ⚠ 缓存读/写也必须收（2026-10-13 审计补）。
    // 旧实现只记 usageIn/usageOut —— 而解码器早就把 `cached`/`cacheWrite` 放进 usage 事件了
    //（见 cachedTokensOf 的注释），这里不接就等于**聚合路径永远算不出缓存命中率**。
    usageCached: 0, usageCacheWrite: 0, sawTerminal: false };;
  const bySlot = new Map();
  return {
    acc,
    feed(events) {
      for (const e of events) {
        if (!e) continue;
        if (e.t === 'text') acc.text += e.d;
        else if (e.t === 'think') acc.thinking += e.d;
        else if (e.t === 'tool') {
          const t = { id: e.id, name: e.name, args: '' };
          bySlot.set(e.i, t);
          acc.tools.push(t);
        } else if (e.t === 'args') {
          const t = bySlot.get(e.i);
          if (t) t.args += e.d;
        } else if (e.t === 'stop') { acc.stop = e.r; acc.sawTerminal = true; }
        else if (e.t === 'end') acc.sawTerminal = true;
        else if (e.t === 'usage') {
          if (e.in) acc.usageIn = e.in;
          if (e.out) acc.usageOut = e.out;
          // 缓存字段单独收（2026-10-13 审计补，见 acc 声明处的说明）
          if (e.cached) acc.usageCached = e.cached;
          if (e.cacheWrite) acc.usageCacheWrite = e.cacheWrite;
        }
      }
    },
    /** 上游**明说**结束了（finish_reason / stop_reason / 显式结束帧）吗？ */
    sawTerminal() { return acc.sawTerminal; },
  };
}

/** 从上游流里按 canonical 管线读干净（用于聚合）。 */
async function drainCanonicalStream({ upstream, upstreamWire, collector, headBytes }) {
  const decoder = makeStreamDecoder(upstreamWire);
  const reader = upstream.body.getReader();
  const td = new TextDecoder();
  let buf = headBytes ? Buffer.from(headBytes).toString('utf8') : '';
  let curEvent = '';
  // ⚠ 与 `pumpMatrixStream` 同一个坑，必须同样的修法：flush 要能重复调用，
  // 且**循环结束后再调一次**。原因：forward 的"首事件偷看"会把开头那段先读进 headBytes，
  // 流短的时候循环第一次就可能拿到 done:true，只在循环体里解析会让那些字节永远不被解析。
  // （审计发现：本函数当初漏了这一手，而上游流式 + 客户端非流式的组合正好走这里，
  //   表现为**最后一帧被静默吞掉**、usage 记 0。）
  const flush = () => {
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      if (line.startsWith('event:')) { curEvent = line.slice(6).trim(); continue; }
      if (!line.startsWith('data:')) { if (line === '') curEvent = ''; continue; }
      const payload = line.slice(5).trim();
      if (!payload) continue;
      // ⚠ 审计 s18（高）：这里原来直接 `continue`，于是 `[DONE]` **既不算终止信号也不喂
      //   collector** —— 而不少中转只发 `[DONE]`、不给 `finish_reason`。结果一条完全正常的
      //   回复被 `col.sawTerminal()` 判成"上游被腰斩"，客户端拿到 502
      //  （没有 finish_reason 的流式上游 + 非流式客户端 = 必现）。pumpMatrixStream 那边是对的。
      if (payload === '[DONE]') { collector.feed([{ t: 'end' }]); continue; }
      let json = null;
      try { json = JSON.parse(payload); } catch { continue; }
      collector.feed(decoder.feed(curEvent, json));
    }
  };
  try {
    for (;;) {
      const { done, value } = await readWithIdle(reader, STREAM_IDLE_MS);
      if (done) break;
      buf += td.decode(value, { stream: true });
      flush();
    }
    flush();
  } finally {
    // 尾部还剩着不成帧的残句 → 记一条，否则"少了一帧"永远没人知道
    if (buf.trim()) log(`[matrix] 上游流结束时仍有未成帧的残句（${buf.length}B），已丢弃：${buf.slice(0, 80)}`);
    try { reader.releaseLock(); } catch { /* 忽略 */ }
  }
}

/**
 * 矩阵响应分支：上游协议 ≠ 客户端协议时，翻译后再写给客户端。
 *
 * 调用位置很关键（在 forward 里）：**必须晚于"首事件偷看"**（那时才确认上游给的是正常流），
 * 又**必须早于任何 res.writeHead** —— 一旦写了响应头，形状就改不了了。
 */
async function forwardMatrixResponse({ res, upstream, bodyStream, ctype, pendingHead, mx, usageSink, recovery }) {
  const isSse = !!bodyStream && /event-stream/i.test(ctype);
  log(`[matrix] 进入响应翻译：upstream=${mx.upstreamWire} client=${mx.clientWire} `
    + `isSse=${isSse} clientStream=${mx.clientStream} ctype=${ctype} head=${pendingHead ? pendingHead.length : 0}B`);
  const headers = {
    'content-type': mx.clientStream ? 'text/event-stream' : 'application/json',
    'cache-control': 'no-cache',
    'access-control-allow-origin': '*',
  };

  // ① 客户端要流式 + 上游是流式 → 真正的逐帧翻译
  if (isSse && mx.clientStream) {
    try { res.writeHead(200, headers); } catch (e) { log(`client disconnected before headers: ${e.message}`); return false; }
    const pr = await pumpMatrixStream({
      res, upstream, upstreamWire: mx.upstreamWire, clientWire: mx.clientWire,
      model: mx.model, inputTokens: mx.inputTokens, headBytes: pendingHead,
      recovery: recovery || null,
    });
    if (!res.destroyed && !res.writableEnded) { try { res.end(); } catch { /* 忽略 */ } }
    // 客户端中途走了 → 返回 false，让调用方**别把它记成 status=ok**。
    // 直通路径早有这个语义（`onClientClose` → 日志 `stream-broken status=fail`），
    // 翻译路径一直记成 ok —— 于是"用户点了停止"在日志里看起来像一次成功调用，
    // 排障时完全看不出上游其实被取消了（审计 2026-10-09 D4 实测：
    // 客户端收到第 3 帧就断开，日志仍是 `served … status=ok dur=4313ms`）。
    // 返回 false 不会引发 failover：调用方有 headersSent 守卫（响应头已发出）。
    if (pr && pr.clientGone) {
      log('[matrix] 客户端中途断开，已取消上游读取（不记 ok）');
      // 客户中途走了也把**已经拿到**的用量回传 —— 上游那边通常已计费，
      // 不记就等于统计比账单少（审计 2026-10-13）。
      if (usageSink && pr && pr.usage) Object.assign(usageSink, pr.usage);
      return false;
    }
    if (usageSink && pr && pr.usage) Object.assign(usageSink, pr.usage);
    return true;
  }

  // ② 其余情况：先把上游读成 canonical，再整体编成客户端要的形状
  //    （上游流式而客户端要非流式时，这一步顺便完成了聚合）
  let canon;
  if (isSse) {
    const col = makeCanonicalCollector();
    // 客户端要非流式，但上游已经在流了：把偷看过的首块也喂回去
    //
    // ⚠ 必须 try/catch。`drainCanonicalStream` 只做了 finally（释放 reader 锁），
    // **没有 catch** —— 上游流中途断连时 `reader.read()` 抛出的异常会一路冒到
    // `routeRequest` 的兜底 catch，最后被 `replyBodyError` 包装成
    // **`400 invalid JSON body: terminated`** 回给客户端：
    // 请求体明明是合法的，却被指着说 JSON 无效（审计 2026-10-09 D6 实测），
    // 而且不会 failover。下面非 SSE 分支对同一种失败是正确返回 502 的 —— 这里对齐它。
    try {
      await drainCanonicalStream({ upstream, upstreamWire: mx.upstreamWire, collector: col, headBytes: pendingHead });
    } catch (e) {
      log(`matrix: 读上游流失败（${mx.upstreamWire} → ${mx.clientWire}）：${e && e.message}`);
      return { stop: { status: 502, upstreamStatus: upstream.status, reason: '上游响应读取失败（流中途断开）' } };
    }
    // ⚠ 上游**干净地**腰斩时 `reader.read()` 返回 `done:true`（不抛异常），
    // 上面那个 catch 抓不到 —— 于是聚合成一条"看起来完整"的响应回给客户端：
    // `HTTP 200` + 半截内容 + `finish_reason:"stop"`，日志还记 `status=ok`。
    // 实测（2026-10-09 第三次审计复现）就是这个现象。
    // 客户端要非流式时**还没收到任何东西**，所以必须明确报错，而不是交付半截内容。
    if (!col.sawTerminal()) {
      log(`matrix: 上游流被截断（${mx.upstreamWire} → ${mx.clientWire}）：未收到结束信号`
        + `（无 finish_reason/stop_reason/结束帧）—— 已聚合 ${col.acc.text.length} 字符，明确报错而非交付半截内容`);
      return {
        stop: {
          status: 502,
          upstreamStatus: upstream.status,
          reason: '上游响应被中断（未收到结束信号）—— 这条回复不完整，请重试',
        },
      };
    }
    canon = canonicalToChatCompletion(col.acc, mx.model);
  } else {
    let text = '';
    try {
      text = pendingHead && pendingHead.length ? Buffer.from(pendingHead).toString('utf8') : '';
      if (upstream.body) {
        const rd = upstream.body.getReader();
        const td = new TextDecoder();
        for (;;) {
          const { done, value } = await rd.read();
          if (done) break;
          text += td.decode(value, { stream: true });
        }
        try { rd.releaseLock(); } catch { /* 忽略 */ }
      }
    } catch (e) {
      log(`matrix: 读上游响应失败：${e && e.message}`);
      // ⚠ 返回 false 在 forward 的契约里是「**这家**失败，换下一家」。
      // 但"读不出上游响应"不是换一家就能好的 —— 上游已经处理了这次请求（可能已计费），
      // 一路 failover 只会 N 倍计费，而用户最终拿到的是网关自己的
      // `all providers ... are unavailable`，真实原因只躺在日志里。
      // 所以要 stop 并把上游状态透出去。
      return { stop: { status: 502, upstreamStatus: upstream.status, reason: '上游响应读取失败' } };
    }
    let json = null;
    try { json = JSON.parse(text); } catch (e) {
      // 最常见的真实形态：反代/网关插在中间，上游 200 但返回 HTML 错误页。
      log(`matrix: 上游响应不是合法 JSON（${mx.upstreamWire} → ${mx.clientWire}）：${maskSecrets(String(text)).slice(0, 120)}`);
      return {
        stop: {
          status: 502,
          upstreamStatus: upstream.status,
          reason: `上游返回的不是 JSON（Content-Type: ${ctype || '未声明'}）—— 通常是上游前面有反代/网关插了错误页`,
        },
      };
    }
    // 已经是 canonical(chat) 就不用再过一遍 collector
    if (mx.upstreamWire === 'openai-chat') canon = json;
    else canon = mx.upstreamWire === 'anthropic-messages'
      ? anthropicMessageToChatCompletion(json, mx.model)
      : responsesToChatCompletion(json, mx.model);
  }

  if (res.destroyed || res.writableEnded) return false;
  // 用量回传（2026-10-13 审计补）：canon 里带着 usage（无论来自聚合还是完整 JSON），
  // 在这里统一取出交给 forward() 记账。放在写出**之前**取，避免写出失败时丢账。
  if (usageSink && canon && canon.usage && typeof canon.usage === 'object') {
    const u = canon.usage;
    const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
    const det = u.prompt_tokens_details || u.input_tokens_details || {};
    usageSink.inTok = num(u.prompt_tokens) || num(u.input_tokens);
    usageSink.outTok = num(u.completion_tokens) || num(u.output_tokens);
    usageSink.cacheRead = num(det.cached_tokens) || num(u.cache_read_input_tokens);
    usageSink.cacheWrite = num(u.cache_creation_input_tokens);
    // 这里的 inTok 取自上游：chat 的 `prompt_tokens` / Responses 的 `input_tokens`
    // **含**缓存命中。审计 s16/s18 之后 anthropic 的转换结果也统一成这个口径
    //（anthropicMessageToChatCompletion 把 cache_read/cache_creation 加进 prompt_tokens），
    // 所以这里一律 true，不再按上游协议分支（分支会导致 anthropic 上游少记输入）。
    usageSink.inTokIncludesCache = true;
  }
  // ⚠ 客户端要流式、而上游给了完整 JSON（上游不支持流式 / 我们翻译时没带上 stream）：
  // **仍然要按客户端协议合成一条 SSE 流**，不能回非流式 JSON ——
  // 流式客户端拿到 application/json 会解析失败或一直等 message_stop。
  if (mx.clientStream) {
    try { res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' }); }
    catch (e) { log(`client disconnected before headers: ${e.message}`); return false; }
    const enc = makeStreamEncoder(mx.clientWire, { res, model: mx.model, inputTokens: mx.inputTokens });
    enc.emit(chatCompletionToCanonicalEvents(canon));
    enc.finish();
    if (!res.destroyed && !res.writableEnded) { try { res.end(); } catch { /* 忽略 */ } }
    return true;
  }
  const payload = mx.clientWire === 'openai-chat'
    ? canon
    : (mx.clientWire === 'anthropic-messages'
      ? openaiToAnthropicMessage(canon, mx.model, mx.inputTokens)
      : chatToResponsesResponse(canon, mx.model));
  // ⚠ 不要在这里先 res.writeHead()：json() 内部自己会 writeHead，
  // 重复写头会抛 ERR_HTTP_HEADERS_SENT，而这句抛错被 json 自己的 try/catch 吞掉 →
  // **响应永远不 end，客户端一路挂到超时**（实测：网关日志记 status=ok，客户端却 TIMEOUT）。
  json(res, 200, payload);
  return true;
}

/** 把一条完整的 chat completion 拆成 canonical 事件（用于"上游非流式、客户端要流式"）。 */
function chatCompletionToCanonicalEvents(json) {
  const ev = [];
  const j = json && typeof json === 'object' ? json : {};
  const choice = (Array.isArray(j.choices) ? j.choices[0] : null) || {};
  const msg = choice.message || {};
  const think = reasoningTextOf(msg);
  if (think) ev.push({ t: 'think', d: think });
  if (typeof msg.content === 'string' && msg.content) ev.push({ t: 'text', d: msg.content });
  const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
  calls.forEach((c, i) => {
    ev.push({ t: 'tool', i, id: String(c.id || ''), name: String((c.function && c.function.name) || '') });
    const args = (c.function && c.function.arguments) || '';
    if (args) ev.push({ t: 'args', i, d: String(args) });
  });
  const u = j.usage || {};
  if (u.prompt_tokens !== undefined || u.completion_tokens !== undefined) {
    // 缓存字段一并带出（2026-10-13 审计补）：非流式 chat 响应同样会带
    // `prompt_tokens_details.cached_tokens`，漏掉它这条路径的缓存统计就是 0。
    ev.push({
      t: 'usage',
      in: Number(u.prompt_tokens) || 0,
      out: Number(u.completion_tokens) || 0,
      cached: cachedTokensOf(u),
      cacheWrite: cacheWriteTokensOf(u),
    });
  }
  ev.push({ t: 'stop', r: calls.length ? 'tool_calls' : (choice.finish_reason === 'length' ? 'length' : 'stop') });
  ev.push({ t: 'end' });
  return ev;
}

/**
 * 从 OpenAI 风格的 usage 里取**缓存命中**的 token 数。
 *
 * 各家的字段名不统一，实测见过的：
 *   · `prompt_tokens_details.cached_tokens`（opencode-go 实测返回 2048/2944）
 *   · `prompt_cache_hit_tokens`（DeepSeek 官方）
 *   · `cache_read_input_tokens`（Anthropic 原生）
 *   · `cached_tokens`（少数中转直接平铺）
 * 取不到就返回 0。
 */
function cachedTokensOf(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const d = usage.prompt_tokens_details || usage.input_tokens_details || {};
  const n = Number(d.cached_tokens ?? d.cache_read_input_tokens
    ?? usage.prompt_cache_hit_tokens ?? usage.cached_tokens ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 从 OpenAI 风格的 usage 里取**缓存写入**的 token 数（Anthropic 的 cache_creation_input_tokens）。
 * 同样各家不一：`prompt_tokens_details.cache_creation_input_tokens` / `cache_write_tokens`。
 */
function cacheWriteTokensOf(usage) {
  if (!usage || typeof usage !== 'object') return 0;
  const d = usage.prompt_tokens_details || usage.input_tokens_details || {};
  const n = Number(d.cache_creation_input_tokens ?? d.cache_write_tokens ?? 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * 构造 Anthropic 形状的 usage（**含缓存字段**）。
 *
 * ⚠ 这两个字段不能省。客户端（DSH / Claude Code）算"缓存命中率"读的就是
 * `cache_read_input_tokens` —— 不给它，命中率恒为 **0%**，哪怕上游明明命中了。
 *
 * 实测（2026-10-09，用户报"缓存命中率全变成 0%"）：
 *   · 上游 opencode-go 对同一段长前缀返回
 *     `prompt_tokens_details: { cached_tokens: 2048 }`（首轮）→ `{ cached_tokens: 2944 }`（次轮）
 *     —— **上游缓存是好的**；
 *   · 而本引擎里搜 `cached_tokens` / `cache_read_input_tokens` **零命中** ——
 *     翻译时整个字段被丢掉，客户端于是只能看到 0。
 * 这是"上游对了、网关把它抹平了"的典型。
 *
 * @param {object} usage 上游的 usage（OpenAI 形状，可空）
 * @param {number} inTok  已确定的 input_tokens
 * @param {number} outTok 已确定的 output_tokens
 */
function anthropicUsage(usage, inTok, outTok) {
  const cr = cachedTokensOf(usage);
  const cw = cacheWriteTokensOf(usage);
  const rawIn = Number(inTok) || 0;
  const u = {
    // ⚠ 2026-11-04 实测修复（用户报"缓存命中率严重下降"，真实 97% 显示成 49%）。
    //
    // Anthropic 的 usage 是**三桶互斥**：input_tokens = 既没读缓存、也没写缓存的部分，
    // 另外两桶是 cache_read_input_tokens / cache_creation_input_tokens。客户端算命中率
    // 的分母就是这三者之和（DSH：billedInputTokens = uncached + read + write）。
    //
    // 而 OpenAI chat 的 `prompt_tokens` **包含** `prompt_tokens_details.cached_tokens`
    // （Responses 的 `input_tokens` 包含 `input_tokens_details.cached_tokens`）。
    // 直接把 prompt_tokens 当 input_tokens 报出去，缓存段就被算了两遍 → 命中率腰斩。
    // 实测：prompt_tokens=4386 / cached=4224 → 旧口径 4224/8610=49%，真值 4224/4386=96%。
    //
    // 只在"上游是 OpenAI 口径"时减；Anthropic 原生的 input_tokens 本身就不含缓存，
    // 再减一次会直接变成 0（这是另一种方向的错，必须按**形状**判，不能无条件减）。
    input_tokens: inputTokensIncludeCache(usage) ? Math.max(0, rawIn - cr - cw) : rawIn,
    output_tokens: Number(outTok) || 0,
  };
  // 只在有值时附加 —— 上游没给就别凭空声明一个 0，否则客户端无法区分
  // "确实没命中" 与 "上游没报这个字段"。
  if (cr > 0) u.cache_read_input_tokens = cr;
  if (cw > 0) u.cache_creation_input_tokens = cw;
  return u;
}

/**
 * 上游 usage 的 `prompt_tokens` / `input_tokens` 是否**包含**缓存命中。
 *
 *  · Anthropic 原生：`input_tokens` 与 `cache_read_input_tokens` / `cache_creation_input_tokens`
 *    是三个互斥分桶 → **不含**。
 *  · OpenAI chat：`prompt_tokens` 包含 `prompt_tokens_details.cached_tokens` → **含**。
 *  · OpenAI Responses：`input_tokens` 包含 `input_tokens_details.cached_tokens` → **含**。
 *
 * ⚠ 判据必须是 **`prompt_tokens` 这个键在不在**，不能是「有没有 Anthropic 缓存字段」。
 * 实测（2026-11-04，workbuddy → DeepSeek-V4.1-Flash）上游回的是**混合形状**：
 *
 *   {"prompt_tokens":4386,"prompt_tokens_details":{"cached_tokens":4224},
 *    "prompt_cache_hit_tokens":4224,"prompt_cache_miss_tokens":162,
 *    "cache_read_input_tokens":0,"cache_creation_input_tokens":0, ...}
 *
 * 它同时挂了 OpenAI 的 `prompt_tokens`（含缓存）和 Anthropic 的两桶字段（**恒为 0**）。
 * 旧判据"看到 cache_read_input_tokens 就当 Anthropic"于是判成不含缓存 →
 * `input_tokens` 原样报 4386，客户端再加上 4224 的 cache_read，命中率从 96% 腰斩成 49%。
 */
function inputTokensIncludeCache(usage) {
  if (!usage || typeof usage !== 'object') return false;
  // OpenAI chat：有 prompt_tokens，就按"含缓存"处理（哪怕旁边挂着恒为 0 的 Anthropic 字段）。
  if (Number(usage.prompt_tokens) > 0) return true;
  if ('prompt_tokens' in usage) return true;
  // OpenAI Responses：input_tokens 含 input_tokens_details.cached_tokens。
  if (usage.input_tokens_details && typeof usage.input_tokens_details === 'object') return true;
  // 其余（含 Anthropic 原生 input_tokens 三桶互斥）→ 不含。
  return false;
}

/** 把 OpenAI 非流式响应 → Anthropic message */
function openaiToAnthropicMessage(json, model, fallbackInTokens) {
  const choice = (json && Array.isArray(json.choices) ? json.choices[0] : null) || {};
  const msg = choice.message || {};
  const content = [];
  // D5：兼容 reasoning_content / reasoning / reasoning_details（旧实现只认第一个）
  const msgReasoning = reasoningTextOf(msg);
  if (msgReasoning) {
    content.push({ type: 'thinking', thinking: msgReasoning, signature: '' });
  }
  if (typeof msg.content === 'string' && msg.content) content.push({ type: 'text', text: msg.content });
  for (const call of Array.isArray(msg.tool_calls) ? msg.tool_calls : []) {
    let input = {};
    try { input = JSON.parse((call.function && call.function.arguments) || '{}'); } catch { input = {}; }
    content.push({
      type: 'tool_use',
      id: String(call.id || 'call_' + Math.random().toString(36).slice(2, 10)),
      name: String((call.function && call.function.name) || ''),
      input,
    });
  }
  const usage = json && json.usage ? json.usage : {};
  const inTok = Number(usage.prompt_tokens) > 0 ? Number(usage.prompt_tokens) : (fallbackInTokens || 0);
  const outTok = Number(usage.completion_tokens) > 0
    ? Number(usage.completion_tokens)
    : estimateTokens(content.map((c) => c.text || c.thinking || JSON.stringify(c.input || '')).join(''));
  // ⚠ 有 tool_calls 就必须是 tool_use，**不能**看 finish_reason。
  // OpenAI 世界里"给了 tool_calls 却把 finish_reason 写成 stop"是被普遍容忍的写法，
  // 而 Anthropic 客户端见到 end_turn 就**不执行工具**、直接把这轮当最终答案收尾。
  // 实测（2026-10-08 审计复现）：同一个上游、同一份 body，
  //   流式 → stop_reason:"tool_use"（工具照常执行）
  //   非流式 → stop_reason:"end_turn"（工具被丢掉）
  // ——同一条翻译链的两条路径给出相反结论，属于必须消除的自相矛盾。
  // 对齐 `canonicalToChatCompletion` 与 `responsesToChatCompletion` 里同样的写法。
  const stopReason = content.some((c) => c.type === 'tool_use')
    ? 'tool_use'
    : stopReasonFromFinish(choice.finish_reason);
  return {
    id: (json && json.id) || ('msg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24)),
    type: 'message',
    role: 'assistant',
    model,
    content: content.length ? content : [{ type: 'text', text: '' }],
    stop_reason: stopReason,
    stop_sequence: null,
    // ⚠ 必须走 anthropicUsage() —— 直接写 { input_tokens, output_tokens } 会把
    // `prompt_tokens_details.cached_tokens` 丢掉，客户端看到的缓存命中率恒为 0%
    // （见 anthropicUsage 的注释与实测）。
    usage: anthropicUsage(usage, inTok, outTok),
  };
}

/** 写一个 Anthropic SSE 事件 */
function sseWrite(res, type, payload) {
  try {
    res.write(`event: ${type}\ndata: ${JSON.stringify(payload)}\n\n`);
  } catch { /* 客户端已断开：由调用方的写失败检查兜住 */ }
}

/**
 * OpenAI SSE → Anthropic SSE 流翻译。
 * 逐块解析 `data: {...}`，把 delta.content / delta.reasoning_content / delta.tool_calls 映射成
 * Anthropic 的 content_block_start/delta/stop 事件序列。
 * @param {object} o { res, upstream, model, inputTokens, onDone }
 * @returns {Promise<{ok:boolean, usage?:object, text?:string}>} 聚合结果（非流式客户端用它拼完整消息）
 */
async function translateOpenAIStreamToAnthropic({ res, upstream, model, inputTokens, aggregateOnly, headBytes, writeHeadOnce }) {
  const reader = upstream.body.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let started = false;
  let blockIndex = -1;          // 当前打开的 content block 下标
  let openKind = null;          // 'text' | 'thinking' | 'tool_use'
  let finished = false;
  let stopReason = 'end_turn';
  let outText = '';
  let outThinking = '';
  const toolCalls = new Map();  // index → { id, name, args }
  const toolCallState = { last: 0 };   // 第二轮审计修复：缺 index 的分片按"新调用/续片"分流，不再一律落 0
  let usage = null;

  // 2026-10-15（用户实测事故）：**翻译路径此前没有任何空闲超时**。
  //
  // 直通路径（forward）早就有 IDLE_READ_MS=90s 的看门狗，这条路径一直漏着 ——
  // 上游"连上了、响应头也回来了，然后一个字节都不吐"（反代挂起 / 供应商排队卡死）时，
  // `reader.read()` 会**永远不返回**：客户端无限等待、连接与半开探测名额都被占着，
  // 而日志里**一行都不会有**（这正是"调用卡住/任务莫名中断"最难查的形态）。
  // 这里补上同一口径的看门狗：到点取消 reader，让下面的收尾逻辑如实报"回复不完整"。
  const IDLE_READ_MS = 90_000;
  let lastRead = Date.now();
  let idleFired = false;
  const idleTimer = setInterval(() => {
    if (Date.now() - lastRead > IDLE_READ_MS) {
      log(`流翻译：上游 ${IDLE_READ_MS}ms 无数据（首字节为空转或中途卡死）→ 主动断开`
        + `（已产出 ${outText.length} 字符；让客户端尽快知道要重试，而不是无限等待）`);
      idleFired = true;
      clearInterval(idleTimer);
      try { reader.cancel(); } catch { /* 忽略 */ }
    }
  }, 5000);

  const startBlock = (kind, block) => {
    blockIndex++;
    openKind = kind;
    if (!aggregateOnly) {
      sseWrite(res, 'content_block_start', { type: 'content_block_start', index: blockIndex, content_block: block });
    }
  };
  const closeBlock = () => {
    if (openKind === null) return;
    if (!aggregateOnly) sseWrite(res, 'content_block_stop', { type: 'content_block_stop', index: blockIndex });
    openKind = null;
  };
  const ensureStart = () => {
    if (started) return;
    started = true;
    if (!aggregateOnly) {
      // 2026-10-15：响应头是**惰性**的 —— 到这一刻（第一条真正要写的内容）才写出去。
      // 这样"上游接上却一个字节都不吐、随后被掐断"时，客户端还没收到任何东西，
      // 调用方可以安全地 failover 到下一家（见 truncation 分支的 deliveredNothing）。
      try { if (typeof writeHeadOnce === 'function') writeHeadOnce(); } catch { /* 忽略 */ }
      sseWrite(res, 'message_start', {
        type: 'message_start',
        message: {
          id: 'msg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24),
          type: 'message', role: 'assistant', model,
          content: [], stop_reason: null, stop_sequence: null,
          usage: { input_tokens: inputTokens || 0, output_tokens: 0 },
        },
      });
    }
  };

  // DSML（2026-10-13 本版）：**流式也能构造 tool_use 了**。
  // 做法是复用同一套 toolCalls 状态机：把原生工具标记解析出的调用塞进去，由流结束的
  // flushToolCalls() 一次性补成真正的 tool_use 块 —— 与结构化 tool_calls **同一个出口**。
  // 刻意不新造一套流式状态机：本项目吃过多次"同一逻辑两处实现→漂移"的亏（见 parity 脚本的说明）。
  // 槽位用**负数**：结构化调用的槽位是上游给的 index（≥0），两者同时出现也不会串台；
  // flushToolCalls 按槽位升序发块，负数在前（先 DSML、后结构化），Anthropic 语义上无差别。
  let dsmlSlot = 0;
  const addDsmlCalls = (calls) => {
    for (const c of calls) {
      dsmlSlot -= 1;
      toolCalls.set(dsmlSlot, {
        id: 'toolu_dsml_' + crypto.randomUUID().replace(/-/g, '').slice(0, 12),
        name: c.name,
        args: JSON.stringify(c.args || {}),
        started: false,
        sent: 0,
      });
    }
  };
  /** 发一段正文（必要时开 text 块）。DSML 剔除后的正文与"收尾归还的残余"共用它。 */
  const emitText = (s) => {
    if (!s) return;
    if (openKind !== 'text') { closeBlock(); startBlock('text', { type: 'text', text: '' }); }
    outText += s;
    if (!aggregateOnly) {
      sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text: s } });
    }
  };

  // ── loop_guard（2026-10-25，吸收自 magpie `loop_guard.go`）──
  // 只喂**正文**（reasoning 不喂）：实测那类死循环是模型一直"想"同一句话，
  // 而 reasoning 里出现高重复是正常的（反复权衡同一个决定），拿它判会误切断正常回复。
  // 命中后走"已交付内容的错误收尾"分支：`ok: true` 阻止 failover（内容已经发出去了，
  // 换一家只会把第二个回复续写进同一条响应），同时明确告诉客户端不完整。
  const guard = ACTIVE_LOOP_GUARD ? makeLoopGuard() : null;
  let loopTripped = false;
  let loopText = '';
  const checkLoop = (chunk) => {
    if (!guard || loopTripped) return false;
    const t = guard.feed(chunk);
    if (!t) return false;
    loopTripped = true;
    loopText = t;
    guardStats.loopGuard += 1;
    log(`[loop] 流式答复陷进重复 → 主动切断（已产出 ${outText.length} 字符）：${t}`);
    return true;
  };

  const handleChunk = (json) => {
    ensureStart();
    if (json && json.usage && (json.usage.prompt_tokens || json.usage.completion_tokens)) usage = json.usage;
    // ⚠ `choices: []` + `usage` 的收尾帧是 **OpenAI 规范的合法终止标记**。
    //
    // 客户端开 `stream_options: {include_usage: true}` 时，OpenAI 的最后一帧就是
    // `{"choices":[],"usage":{...}}`；不少上游/中转**只发这一帧、不发 `[DONE]`**，
    // 也**不给 `finish_reason`**。
    //
    // 我第一版截断检测漏了这个形态，后果很重：一条**完全正常**的回复被判成"上游被腰斩"，
    // 流式发出 `event: error`、非流式更糟 —— 因为那时 `res.headersSent` 还是假，
    // `{ok:false}` 会触发 **failover**，把一次正常请求变成
    // `503 all providers for model … are unavailable`（审计实测复现）。
    // 所以这里必须把它算作"上游说完了"。
    if (json && json.usage && !(Array.isArray(json.choices) && json.choices.length)) finished = true;
    const choice = (Array.isArray(json.choices) ? json.choices[0] : null) || {};
    const delta = choice.delta || {};
    // D5：兼容 reasoning_content / reasoning / reasoning_details（旧实现只认第一个）
    const deltaReasoning = reasoningTextOf(delta);
    if (deltaReasoning) {
      if (openKind !== 'thinking') { closeBlock(); startBlock('thinking', { type: 'thinking', thinking: '' }); }
      outThinking += deltaReasoning;
      if (!aggregateOnly) {
        sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'thinking_delta', thinking: deltaReasoning } });
      }
    }
    if (typeof delta.content === 'string' && delta.content) {
      // ⚠ 必须用 typeof 探测 provider：本作用域内**没有** provider 变量，
      // 直接写 `provider.id` 会在 noteDsml 的 try/catch **之外**求值并抛错，把流打断
      //（实测：注入后流式响应被截断，gateway.test.js 的 text_delta 断言失败）。
      // `typeof` 对未声明的标识符也安全，这是唯一不会连累转发的写法。
      try {
        noteDsml(delta.content, (typeof provider !== 'undefined' && provider && provider.id) || '?', 'chat 流式增量');
      } catch (_) { /* 观测绝不影响转发 */ }
      // DSML 过滤：扣住未闭合的标记尾巴，完整块则解析出来（见 dsmlStreamFeed 注释）
      let dsmlOut = { text: delta.content, calls: [] };
      try { dsmlOut = dsmlStreamFeed(res, delta.content); } catch (_) { dsmlOut = { text: delta.content, calls: [] }; }
      if (dsmlOut.calls.length) {
        addDsmlCalls(dsmlOut.calls);
        try {
          log('[DSML] 流式：上游用原生工具标记回了 ' + dsmlOut.calls.length + ' 个调用（'
            + dsmlOut.calls.map((c) => c.name).join(', ') + '）→ 已剔除标记并**转成真正的 tool_use 块**'
            + '（流结束时统一补出，与结构化 tool_calls 同一出口），客户端可正常执行。');
        } catch (_) { /* 忽略 */ }
      }
      // loop_guard 必须在 emitText **之前**判：emitText 一旦把这一片发出去，
      // 后面的"切断"就只能靠客户端重试，而这片正文往往正是第 257 个重复单元。
      // handleChunk 是同步的，所以这里只立旗子；真正断开上游由下面的读循环做。
      if (checkLoop(dsmlOut.text)) return;
      emitText(dsmlOut.text);
    }
    for (const call of Array.isArray(delta.tool_calls) ? delta.tool_calls : []) {
      const idx = toolCallSlot(call, toolCalls, toolCallState);
      let entry = toolCalls.get(idx);
      if (!entry) {
        // 第三轮审计修复：这里**只累积，不开块**（开块统一延到流结束的 flushToolCalls）。
        // 原因见 flushToolCalls 的注释：边到边写会用"当前块号"，交错分片必然串台。
        // 顺带保留了 2026-09-16 事故的修复意图——名字未到就不开块，客户端不会拿到空名 tool_use。
        entry = { id: call.id || ('call_' + Math.random().toString(36).slice(2, 10)), name: '', args: '', started: false, sent: 0 };
        toolCalls.set(idx, entry);
      }
      if (call.id) entry.id = call.id;
      if (call.function && typeof call.function.name === 'string' && call.function.name) entry.name = call.function.name;
      const frag = (call.function && call.function.arguments) || '';
      if (frag) entry.args += frag;
    }
    if (choice.finish_reason) { stopReason = stopReasonFromFinish(choice.finish_reason); finished = true; }
  };

  /**
   * 把**全部**工具调用按槽位升序补成 content block（流结束时统一调用）。
   *
   * 第三轮审计修复（并行工具调用参数串台 —— 既存缺陷）：
   * 旧实现在分片到达时就开块、并**立即**写 `input_json_delta`，而写入用的是"当前打开的块号"
   * `blockIndex`。当上游交错发送两个工具调用的参数分片时（并行工具调用是常规形态）：
   *   A(块0) → B(块1，closeBlock 关掉 A 的块) → A 的续片 → 参数被写进 **B 的块**
   * 双方参数 JSON 都被污染（客户端 parse 失败 → 工具入参为空/报错），且这个顺序在真实
   * 上游里很常见。现有测试只覆盖单调用（index 恒为 0），所以一直没暴露。
   *
   * 现在改为**延迟到流结束统一开块**：参数先在各 entry 里累积，收尾时按槽位升序逐块发出，
   * 每块一次性带上自己的完整参数 —— 每个 tool_use 块天然连续、完整、与自己的 id/name 对齐。
   * 代价：工具块统一出现在文本之后（Anthropic 的一个 message 内 text 与 tool_use 的先后
   * 不影响语义；客户端本就要等 stop_reason=tool_use 才会执行工具）。
   *
   * 同时保留 2026-09-16 事故的修复意图：名字始终未到的条目以空名透传并记日志（绝不静默丢调用）。
   */
  const flushToolCalls = () => {
    for (const [idx, entry] of [...toolCalls.entries()].sort((a, b) => a[0] - b[0])) {
      if (entry.started) continue;
      if (!entry.name) log(`上游工具调用缺少 name（index=${idx}）→ 以空名透传（上游协议异常）`);
      closeBlock();
      startBlock('tool_use', { type: 'tool_use', id: entry.id, name: entry.name, input: {} });
      entry.started = true;
      if (entry.args && !aggregateOnly) {
        sseWrite(res, 'content_block_delta', { type: 'content_block_delta', index: blockIndex, delta: { type: 'input_json_delta', partial_json: entry.args } });
        entry.sent = entry.args.length;
      }
    }
  };

  let clientGone = false;
  const onClose = () => { clientGone = true; try { reader.cancel(); } catch { /* 忽略 */ } };
  try { res.once('close', onClose); } catch { /* 忽略 */ }
  // 把"行切分 + data: 解析"抽成闭包：偷看过的首事件字节（headBytes）先喂进来，再读流
  const feed = (text) => {
    buf += text;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).replace(/\r$/, '');
      buf = buf.slice(nl + 1);
      const m = /^data:\s*(.*)$/.exec(line);
      if (!m) continue;
      const payload = m[1].trim();
      if (payload === '[DONE]') { finished = true; continue; }
      try { handleChunk(JSON.parse(payload)); } catch { /* 非 JSON 心跳/注释：跳过 */ }
    }
  };
  try {
    if (headBytes && headBytes.length) feed(Buffer.from(headBytes).toString('utf8'));
    for (;;) {
      if (clientGone || res.destroyed || res.writableEnded) { try { await reader.cancel(); } catch { /* 忽略 */ } return { ok: false }; }
      // eslint-disable-next-line no-await-in-loop
      const { done, value } = await reader.read();
      if (done) break;
      lastRead = Date.now();   // 看门狗口径：只认"真的读到了数据"
      feed(decoder.decode(value, { stream: true }));
      // loop_guard 已命中 → 立刻停止读上游（继续读只会把更多重复内容写进 outText，
      // 而它们已经不会再发给客户端了）。取消 reader 让上游尽快释放连接。
      if (loopTripped) { try { await reader.cancel(); } catch { /* 忽略 */ } break; }
    }
  } catch (e) {
    log(`流翻译读取失败：${e && e.message}`);
  } finally {
    clearInterval(idleTimer);   // ⚠ 必须在 finally 里清：正常结束/异常/客户端断开三条路都要清
    try { res.removeListener('close', onClose); } catch { /* 忽略 */ }
    try { reader.releaseLock(); } catch { /* 忽略 */ }
  }
  if (clientGone) {
    // 2026-10-14（可观测性）：翻译/矩阵路径原本**静默**返回，调用方随即打
    // `[call] … stream-broken status=fail`，日志里看不出是"客户端先走了"还是"上游断了"。
    // 排查用户报的"调用某模型多次报错终止任务"时，这正是最关键的分歧点。
    log('[matrix] stream-broken：客户端在收尾阶段已断开（不记 ok；上游读取已取消）');
    return { ok: false };
  }
  // loop_guard 命中：正文已经发出去几百个单元，**不能** failover（会把第二个回复续写进同一条响应）。
  // 语义与下面"上游被腰斩"分支一致：`ok: true` 阻止换家，`truncated: true` 保留可观测性，
  // 但错误文案要说清"是我们主动切断的，因为模型在重复"，否则用户会以为是网络问题。
  if (loopTripped) {
    log(`[loop] 流翻译：已按循环守卫切断（已产出 ${outText.length} 字符，客户端会收到明确错误）`);
    ensureStart();
    closeBlock();
    if (!aggregateOnly) {
      sseWrite(res, 'error', {
        type: 'error',
        error: { type: 'api_error', message: loopText || '这条回复陷进了重复，网关已切断' },
      });
      sseWrite(res, 'message_stop', { type: 'message_stop' });
      try { res.end(); } catch { /* 忽略 */ }
    }
    return {
      ok: true,
      truncated: true,
      loop: true,
      usage: anthropicUsage(usage, inputTokens || 0, estimateTokens(outText + outThinking)),
      stopReason,
      text: outText,
      thinking: outThinking,
      toolCalls: [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v),
    };
  }
  // 收尾：把 dsmlStreamFeed 扣住的残余**归还**给客户端。
  // 扣留本身是为了防"标记被切成两片时泄漏"，但流结束时必须吐出来 —— 否则一个正当的尾部 '<'
  // 会被静默吞掉（dsmlStreamFlush 就是为此存在，本版才真正接上线）。
  // 位置在 clientGone 检查**之后**：客户端都断了就不必再归还（写也会失败）。
  try {
    const rest = dsmlStreamFlush(res);
    if (rest) {
      let parsed = parseDsmlToolCalls(rest);
      if (!parsed.calls.length) {
        // 上游没写 `</|DSML|calls>` 闭合标记：DSML_CALLS_RE 要求闭合标签，这里退一步只按 invoke 解析
        //（调用本身可能是完整的，比当正文吐出去有用）。块外正文保留，块内残片丢弃。
        const inv = parseDsmlInvokes(rest);
        if (inv.length) {
          const openM = rest.search(/<\s*[|｜]\s*DSML\s*[|｜]\s*calls\s*>/i);
          parsed = { text: openM >= 0 ? rest.slice(0, openM) : rest, calls: inv };
        }
      }
      if (parsed.calls.length) {
        addDsmlCalls(parsed.calls);
        log('[DSML] 流式收尾：上游未闭合工具标记，但其中 ' + parsed.calls.length
          + ' 个调用是完整的 → 已转成 tool_use（否则这些工具不会被执行）');
        // ⚠ 这里**只能**发 `parsed.text`。写成 `parsed.text || rest` 会把整个残余（含标记）
        // 当正文吐出去 —— 而"块外正文为空"（标记紧跟在前一段正文之后）恰恰是最常见的情形，
        // 空串是 falsy，于是标记原样泄漏给客户端（本版实测踩到，流式②用例抓住）。
        emitText(parsed.text || '');
      } else {
        // 解析不出调用 → 原样归还（宁可显示乱码，也不静默吞掉正文）
        emitText(rest);
      }
    }
  } catch (e) {
    // 观测/收尾绝不影响已发内容
    try { log('DSML 收尾归还失败（不影响已发出的内容）：' + (e && e.message)); } catch (_) { /* 忽略 */ }
  }

  // ⚠ 上游流**被腰斩**时必须报错，不能伪装成正常结束。
  //
  // `finished` 在 L6520（收到 finish_reason）或 L6567（收到 [DONE]）时置真 ——
  // 也就是说它**就是**"上游说完了"的判据。但旧实现只把它当普通变量，
  // 收尾时无条件走正常路径：上游连接被"干净地"切断（代理掉线、对端 close 而不 reset）时
  // `reader.read()` 返回 `done:true`（**不抛异常**），于是照样发出
  // `message_delta` + `message_stop` —— 客户端看到一个语法完整、实则被腰斩的回复，
  // 以为模型答完了，**界面上没有任何错误**。
  //
  // 这正是用户报的"任务会不时的自动终止，但是不会报任何错误"（2026-10-09）。
  // 日志侧的印证：`stream-broken: 0`、`status=fail: 0` —— 这种截断从未被记录过。
  if (!finished) {
    // 2026-10-15（用户实测事故）：**一个字节都没交付**时不该就地判死，应该换下一家。
    //
    // 现场（用户 16:17:51 实测）：commandcode 收下请求、42 秒后被掐断 ——
    //   `流翻译读取失败：terminated` + `已产出 0 字符`。
    // 旧实现照样走下面的分支：先 ensureStart() 写出 message_start（= 向客户端宣告"开始了"），
    // 再发一个 error 事件收尾 → 用户看到"本轮运行失败：上游响应被中断…"，
    // **而 amd / x666 / cline / nvidia / muyuan.do 这些候选一次都没被尝试**。
    //
    // 用户要求：任何一家失败都要继续按优先级往下走。这里"零字节交付"正是可以安全 failover 的
    // 情形 —— 客户端还没收到任何内容块，换一家重发不会造成"两个回复拼在一起"。
    // 判定用 `started`（= ensureStart 是否已经写过 message_start）：它为假说明
    // 除了 HTTP 响应头之外什么都没发。
    const deliveredNothing = !started;
    log(`流翻译：上游流被截断（未收到 finish_reason / [DONE] / usage 收尾帧）`
      + `—— 已产出 ${outText.length} 字符`
      + (idleFired ? '（因上游长时间无数据被网关主动断开）' : '')
      + (deliveredNothing && !aggregateOnly
        ? '；**尚未向客户端写入任何内容** → 交回 failover，让下一家候选接手'
        : '；明确告知客户端"回复不完整"'));
    if (deliveredNothing && !aggregateOnly) {
      // 未写任何内容 → 返回 falsy 触发 failover（调用方有 headersSent 守卫；
      // 而"零内容"恰恰意味着响应体还没开始，守卫不会拦住我们 —— 见调用处的惰性写头）。
      return { ok: false, truncated: true, deliveredNothing: true, usage: anthropicUsage(usage, inputTokens || 0, 0) };
    }
    ensureStart();
    closeBlock();
    if (!aggregateOnly) {
      sseWrite(res, 'error', {
        type: 'error',
        error: { type: 'api_error', message: '上游响应被中断（未收到结束信号）—— 这条回复不完整，请重试' },
      });
      sseWrite(res, 'message_stop', { type: 'message_stop' });
      try { res.end(); } catch { /* 忽略 */ }
    }
    // ⚠ 返回值**不能**是 `{ok:false}`。
    //
    // 调用方（L6917/L6921）看到 falsy 就返回 false → 触发 **failover**：
    //   · 流式：200 与部分内容**已经发出**，换一家上游只会把第二个回复续写进同一条响应，
    //     客户端看到两个模型的内容拼在一起；
    //   · 非流式：那时 `res.headersSent` 还是假，于是真的去换下一家，
    //     全部失败后回 `503 all providers for model … are unavailable` ——
    //     把一次"已拿到部分内容"变成"所有上游不可用"（审计实测复现）。
    //
    // 正确语义是"**已经处理完了，别再重试**"：`truncated: true` 既保留可观测性，
    // `ok: true` 又阻止 failover（内容已经尽力交付，并已明确告知客户端不完整）。
    return {
      ok: true,
      truncated: true,
      usage: anthropicUsage(usage, inputTokens || 0, 0),
      stopReason,
      text: outText,
      thinking: outThinking,
      toolCalls: [...toolCalls.values()].map((t) => ({ id: t.id, name: t.name, args: t.args })),
    };
  }

  ensureStart();
  flushToolCalls();   // 延迟开块：全部工具调用在此一次性、连续地补出（并行调用不会串台）
  closeBlock();
  const outTok = usage && Number(usage.completion_tokens) > 0
    ? Number(usage.completion_tokens)
    : estimateTokens(outText + outThinking + [...toolCalls.values()].map((t) => t.args).join(''));
  // ⚠ message_delta 要带上**真实**的 input_tokens。
  //
  // 下面 L6441 返回的 `usage.input_tokens` 已经优先用了上游的 `prompt_tokens`，
  // 但 `message_delta` 只带 `output_tokens` —— 客户端（Claude Code 等）正是**只看流里的
  // usage** 来显示上下文与计费的，于是同一轮请求：非流式看到 1234、流式看到 message_start
  // 里的本地估算值（len/4，实测 8），两个口径自相矛盾（引擎核心审计 D7 实测）。
  //
  // 这里的 `ensureStart()` 已经把估算值写进 message_start 了，改不了（事件已发出），
  // 所以在收尾帧把真值补回来 —— 客户端取"最后一次读到的 input_tokens"即为真值。
  // 缓存命中/写入只能在收尾帧给（上游收尾才报；message_start 早已发出）。
  // 不给这两个字段，客户端算出的缓存命中率恒为 **0%** —— 实测上游明明报了
  // `prompt_tokens_details.cached_tokens: 2944`（见 anthropicUsage 的注释）。
  const realCached = cachedTokensOf(usage);
  const realCacheWrite = cacheWriteTokensOf(usage);
  // ⚠ 与 anthropicUsage 同一口径：chat 的 prompt_tokens **含**缓存，Anthropic 的
  // input_tokens **不含** —— 不减就会被客户端算两遍（真实 96% 显示成 49%）。
  const realInTok = (usage && Number(usage.prompt_tokens) > 0)
    ? Math.max(0, Number(usage.prompt_tokens) - realCached - realCacheWrite)
    : null;
  const deltaUsage = { output_tokens: outTok };
  if (realInTok !== null) deltaUsage.input_tokens = realInTok;
  if (realCached > 0) deltaUsage.cache_read_input_tokens = realCached;
  if (realCacheWrite > 0) deltaUsage.cache_creation_input_tokens = realCacheWrite;
  if (!aggregateOnly) {
    sseWrite(res, 'message_delta', {
      type: 'message_delta',
      delta: { stop_reason: toolCalls.size && stopReason === 'end_turn' ? 'tool_use' : stopReason, stop_sequence: null },
      usage: deltaUsage,
    });
    sseWrite(res, 'message_stop', { type: 'message_stop' });
    try { res.end(); } catch { /* 忽略 */ }
  }
  return {
    ok: true,
    usage: anthropicUsage(usage, (usage && Number(usage.prompt_tokens)) || inputTokens || 0, outTok),
    stopReason: toolCalls.size && stopReason === 'end_turn' ? 'tool_use' : stopReason,
    text: outText,
    thinking: outThinking,
    // 第四轮审计修复：按**槽位序**返回，而不是 Map 插入序。插入序 = "分片首次出现的顺序"，
    // 当上游先发 index=5 再发 index=0 时，聚合出的 tool_use 顺序会颠倒（与流式路径的
    // flushToolCalls 排序不一致）。客户端虽按 id 区分调用，但顺序应与上游 index 一致。
    toolCalls: [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v),
    finished,
  };
}

/**
 * 把"Anthropic 协议的客户端请求"转发给"只支持 OpenAI chat 的上游"。
 * 返回值与 forward() 契约一致：true / false / {stop:{status,upstreamStatus}}。
 * 账户池：额度耗尽 / 会话失效 / 限流 → 换**同供应商的下一个账户**；全部不可用才交给下一家供应商。
 */
async function forwardAnthropicViaOpenAI(provider, upstreamBaseHeaders, body, res, opts) {
  noteToolFingerprint(provider.id, body);
  // 同 forward()：本函数内所有熔断调用统一带这个模型作用域。
  // 此处 body.model 已经是**上游 ID**（bodyForProvider 映射过），logicalModelOf 折回逻辑名。
  const bModel = logicalModelOf(provider, body && body.model);
  if (!breakerAcquire(provider.id, bModel)) {
    log(`skip ${provider.id} (breaker: cooldown or half-open probe already in flight)`);
    return false;
  }
  const quirks = providerQuirks(provider);
  const wantsStream = !!body.stream;
  // 限流冷却的作用域用**上游模型 ID**（body 已由 bodyForProvider 映射），与直通路径一致
  const scopeModel = (body && typeof body.model === 'string') ? body.model : '';
  // 死家前置预检：与直通路径同一判据（详见 upstreamSuspect 上方注释）。这条路径
  //（Anthropic 客户端 → openai-chat 上游）是 dsh/cline 走得最多的一条，不能只修直通那条。
  // 放在选账户**之前**：账号池的冷却/轮换不该被一个死家牵动，且预检是供应商粒度、只需一次。
  if (upstreamSuspect(provider, bModel)) {
    const pre = await upstreamPreflight(provider);
    if (!pre.ok) {
      log(`upstream ${provider.id} 预检连不通（${pre.detail}）→ 不发请求，直接记为网络失败并换下一家`
        + `（省掉本次最多 ${effectiveTimeoutMs(provider, scopeModel, opts)}ms 的上游等待）`);
      catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
      breakerRecordFail(provider.id, 0, 0, false, bModel);
      return false;
    }
    log(`upstream ${provider.id} 预检通过（${pre.detail}），继续转发`);
  }
  const picked = pickAccount(provider, scopeModel);
  if (picked.acct === null && picked.cooling > 0) {
    log(`provider ${provider.id}: ${picked.cooling} 个账户全部冷却中 → 交给下一家`);
    // 第二轮审计修复（P1）：这里占用了 breakerAcquire 的半开探测名额，却直接 return ——
    // 名额悬空后该家会被 `skip ... (breaker: cooldown or half-open probe already in flight)`
    // 挡到 BREAKER_STALE_MS（180s）才回收，**且影响该家的所有模型**；客户端还会拿到
    // "all providers ... breaker cooldown"（把"账户全冷却"误报成"供应商熔断"）。
    // 本函数其余所有 return/continue 路径都已结算（见各分支处的 breakerRecordSuccess/
    // breakerRecordFail），只有这一条遗漏。语义上"账户冷却"不构成供应商故障 → 交还名额
    // （只交名额，不清失败计数：这家对该模型可能正在连续失败，不能被这次跳过抹掉证据）。
    breakerReleaseSlot(provider.id, bModel);
    return false;
  }
  const attemptAccounts = picked.acct ? [picked.acct, ...picked.accounts.filter((a) => a !== picked.acct && accountUsable(provider.id, a, scopeModel))] : [null];
  const upstreamPath = '/chat/completions';
  let lastDetail = '';
  let lastStatus = 0;

  // 「上游自己忙」429 的原地重试预算（**本次调用**内共享，不是每账户一份）。
  // ⚠ 必须在循环**外面**声明：放在循环体内会在每次迭代被重置 → `ai--` 变成死循环。
  let busy429RetriesLeft = INLINE_429_MAX_RETRIES;
  // 「换凭据重发」的记账（每账户最多一次），与直通路径同一语义 —— 详见 forwardWithAccounts 里的
  // 同名变量注释：换账户是"这把号额度到顶"，换凭据是"这把号没问题、手里这份 token 过期了"。
  // ⚠ 必须声明在循环**外面**：放在循环体会被每次迭代重置，`ai--` 就成了死循环。
  const credRetried = new Set();
  // 11128 的"中性 system 原地重试"记账（每家最多一次）。与 credRetried 同样的理由声明在循环外。
  // 语义：身份句改写 + 句式改写都做完仍回 11128 → 说明上游换了我们还不认识的提示词指纹，
  // 此时**牺牲 system 里的细节指令**换"这一发能过"：换成 WB_NEUTRAL_SYSTEM 再发一次。
  // （2026-10-30：实测这样做能让"原样必 11128"的 DSH 真实 prompt 通过，代价是丢了系统提示。）
  const wb11128NeutralRetried = new Set();
  for (let ai = 0; ai < attemptAccounts.length; ai++) {
    const acct = attemptAccounts[ai];
    const startedAt = Date.now();
    /**
     * 用量记账（2026-10-13 审计补）。
     *
     * ⚠ 这条路径此前**完全不记用量** —— 而它正是 DSH/Claude Code 最常用的链路
     *（客户端 anthropic → 上游只支持 openai-chat，见 handleMessages 里的 `toOpenAI` 分流）。
     * 实测（`_scratch/audit-usage-coverage.cjs`）：
     *   直通（anthropic→anthropic）：1 条记录 ✓
     *   anthropic→chat（**本函数**）：0 条记录 ★
     * 于是「使用记录」页会系统性少算最常见的调用。
     *
     * 用 anthropic 形状的 usage（translateOpenAIStreamToAnthropic 已经算好了）：
     *   input_tokens / output_tokens / cache_read_input_tokens / cache_creation_input_tokens
     */
    const recUsage = (u, status) => {
      try {
        const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
        // ⚠ 这里传的是**上游原值**，不做归一化。
        // `input_tokens` 来自 anthropicUsage(usage, prompt_tokens, ...)，
        // 而 OpenAI 的 prompt_tokens **包含**缓存命中 —— 归一化（减去 cacheRead）
        // 统一由 recordUsage() 负责，避免"三个调用点各减一次、漏一个就重复计数"。
        recordUsage({
          ts: startedAt,
          // 2026-10-16 修复：折回**逻辑模型名**，不要记上游 ID（`body.model` 此处已被
          // bodyForProvider 映射成上游 ID）。复用本函数已算好的 `bModel` —— 它与上面
          // breakerAcquire 用的是同一个值，记账与熔断口径因此不可能漂移。
          // 实测影响：commandcode 的 `deepseek/deepseek-v4.1-flash` 与 amd 的
          // `DeepSeek-V4.1-Flash` 本应是同一行 `deepseek-v4.1-flash`，旧实现记成三行。
          model: bModel || '',
          provider: provider.id,
          endpoint: upstreamPath,
          status: status || 'ok',
          stream: wantsStream,
          durMs: Date.now() - startedAt,
          ttfbMs: 0,
          inTok: num(u && u.input_tokens),
          outTok: num(u && u.output_tokens),
          cacheRead: num(u && u.cache_read_input_tokens),
          cacheWrite: num(u && u.cache_creation_input_tokens),
          // `input_tokens` 取自 anthropicUsage()：2026-11-04 起那里**已经**把
          // OpenAI `prompt_tokens` 里的缓存段减掉了（Anthropic 的三桶互斥语义）。
          // 所以这里不能再声明"含缓存"，否则 recordUsage 会**再减一次** → 落盘 inTok=0。
          inTokIncludesCache: false,
        });
      } catch (e) {
        // 旁路失败要留痕（本次审计教训：静默 catch 会让"没记账"完全看不出来）
        log(`usage: anthropic←chat 记账失败（不影响转发）：${(e && e.message) || e}`);
      }
    };
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), effectiveTimeoutMs(provider, scopeModel, opts));
    let headers;
    try {
      // 与直通路径共用同一套账户头构造（凭据 / 身份头 / Bearer / 自定义头，避免两处漂移）
      headers = await accountUpstreamHeaders(provider, acct, upstreamBaseHeaders, { anthropicUpstream: false, model: scopeModel });
    } catch (e) {
      // 凭据解析失败要分型（审计 s08/4181）：`e.transient` 是刷新令牌时的网络抖动/5xx/HTML 错误页，
      // **不代表**这把号坏了 —— 记 'session' 会把整家锁 60 分钟（WorkBuddy 通常只有一个 auto 账户）。
      if (e && e.transient) {
        log(`provider ${provider.id} 凭据刷新瞬时失败（${acct ? acct.id : '-'}，不冷却该账户）：${e && e.message}`);
        if (acct) { clearTimeout(timer); continue; }
        clearTimeout(timer);
        breakerRecordFail(provider.id, 401, 0, false, bModel);
        return false;
      }
      log(`provider ${provider.id} 凭据不可用（${acct ? acct.id : '-'}）：${e && e.message}`);
      if (acct) { clearTimeout(timer); markAccountFailure(provider.id, acct, 'session', e && e.message); continue; }
      clearTimeout(timer);
      breakerRecordFail(provider.id, 401, 0, false, bModel);
      return false;
    }

    const openaiBody = anthropicToOpenAIRequest(body, provider);
    if (quirks.has('force-stream')) openaiBody.stream = true;
    else openaiBody.stream = wantsStream;
    // OpenCode 免费档**只接受流式**：`stream:false` 恒 403 FreeTierError（2026-10-19 实测对照）。
    // 这条路径的非流式交付已经具备 —— 响应侧按 `wantsStream` 分流，走的是"收完 SSE 再聚合回
    // 一条完整 Anthropic message"那条分支（见本函数下方 `wantsStream && !aggregateOnly` 的 else）。
    // 所以只要把上游请求改对流式即可，**不需要**额外的聚合开关。
    if (headers && headers['x-opencode-client'] && openaiBody.stream !== true) {
      openaiBody.stream = true;
      log('OpenCode 免费档：该车道只接受流式 → 已把请求改为 stream:true'
        + (wantsStream ? '' : '（客户端要的是非流式，网关收完 SSE 后聚合回单条 message 交付）'));
    }
    if (quirks.has('stringify-tool-choice') && openaiBody.tool_choice && typeof openaiBody.tool_choice === 'object') {
      openaiBody.tool_choice = (openaiBody.tool_choice.function && openaiBody.tool_choice.function.name) || 'auto';
    }
    if (quirks.has('prepend-system') && Array.isArray(openaiBody.messages)
      && !(openaiBody.messages[0] && openaiBody.messages[0].role === 'system')) {
      openaiBody.messages.unshift({ role: 'system', content: 'You are a helpful assistant.' });
    }
    // 复用 OpenAI 路径的角色/推理档位归一（developer→system、reasoning_effort 按家映射）
    let finalBody = translateBody(openaiBody, provider);
    // 工具裁剪：这条路径**不经过 forward()**，必须同样裁一次，否则"声明了 openai-chat 的家"
    // 会带着全部工具打上游（现场：commandcode → 节点超限被跳过，opencode 免费档 → 403。
    //  ⚠ workbuddy 的 11128 与此无关，见 trimToolsForUpstream 顶部的归因更正）。
    {
      const trimmed = trimToolsForUpstream(finalBody);
      if (trimmed) {
        finalBody = trimmed.body;
        log(`工具裁剪（翻译路径）：${trimmed.total} → ${trimmed.kept} 个`
          + `（保留内置 ${trimmed.builtins} + MCP ${trimmed.mcp}）｜上限 ${ACTIVE_MAX_TOOLS}`);
      }
    }
    // OpenCode 车道的工具指纹门：这条路径上 body 已经是 OpenAI 形状，style 用 'chat'。
    // ⚠ 工具配对修复 / 指纹门都写在 forward() 里，而**这条路径不经过 forward()** ——
    // 少了这一处，"声明了 openai-chat 的家"就缺了免费档要求的工具声明。
    //（会话头不在这里补：它由调用方 applyOpencodeLaneHeaders 统一处理，两条路径共用一份 headers。）
    if (headers && headers['x-opencode-client']) {
      const fp = ensureFingerprintTools(finalBody, 'chat');
      if (fp) {
        finalBody = fp.body;
        log(`OpenCode 免费档工具指纹（翻译路径）：补声明 ${fp.added.join('/')}`);
      }
    }

    // ── 11128 自救：上一轮已判定"改写都救不回来" → 这一轮直接换中性 system 再发 ──────
    // ⚠ 必须在这里（每次构建 body 之后）改，**不能**在 11128 分支里改上一轮的 `finalBody`：
    //   循环每轮都会从 Anthropic 原始 `body` 重新 `anthropicToOpenAIRequest` 构建一份新的
    //   OpenAI 体，上一轮的修改会被原样覆盖 —— 首版就是这么写的，靠"第二次请求仍是原 system"
    //   的断言才暴露出来（教训：要改的对象必须与真正 `JSON.stringify` 的是同一个实例）。
    if (String(provider.auth || '').toLowerCase() === 'workbuddy' && wb11128NeutralRetried.has(provider.id)) {
      if (neutralizeWorkbuddySystem(finalBody, null, provider.id)) {
        log(`WorkBuddy 11128 自救：本次请求的 system 已换成中性说明（${WB_NEUTRAL_SYSTEM.length} 字符），`
          + '工具声明与工具调用不受影响；代价是 system 里的细节指令这一发不生效');
      }
    }

    // ── 请求体过大 → 本次调用跳过这家（2026-10-16）──────────────────────────
    //
    // 判据与动机见 `exceedsJsonNodeBudget` 上方注释。要点：
    //   · 只看**本次**的请求体，不留任何跨请求状态 —— 下次请求小了，这家立刻照常可用；
    //   · 这家**不算失败**：不记熔断、不冷却账户、不写用量（不是它的错，也不是请求的错）；
    //   · 省掉一次注定 400 的往返（实测每次白等约 3.3 秒）。
    //
    // ⚠⚠ 必须量 `finalBody`（= 真正要 JSON.stringify 发出去的那份），不能量传进来的
    //   Anthropic 原始体：两者节点数**不一样**，而 32768 这个上限卡的是**上游真正解析的
    //   那份 JSON**。标定阶段实测过这个坑 —— 量错对象会让判据完全失效（要么全跳、要么全不跳）。
    //   放在这里还有个好处：`anthropicToOpenAIRequest` 只被调用一次（它有诊断计数副作用，
    //   提前多调一次会把计数翻倍）。
    //
    // ⚠ 结算方式沿用本文件既有约定：这条路径**已经** `breakerAcquire` 过（在本函数开头），
    //   所以"跳过"必须 `breakerReleaseSlot` 交还半开名额，否则该家会被挡到
    //   BREAKER_STALE_MS(180s)——正是本文件多处修复记录反复强调的那个坑。
    //
    // ⚠ `providerChecksJsonNodes` 前置判断是**性能**考虑：没配 `jsonNodeLimit` 的家
    //   （默认）不必白跑一次全量遍历。
    if (providerChecksJsonNodes(provider) && exceedsJsonNodeBudget(finalBody, provider, 'translated')) {
      log(`skip ${provider.id} (请求体过大：超过该家节点上限约 ${providerJsonNodeLimitForLog(provider)}，`
        + `本次调用跳过，不记失败) → 交给下一家`);
      clearTimeout(timer);
      breakerReleaseSlot(provider.id, bModel);
      return false;
    }

    // ── Freebuff 免费车道（翻译路径，2026-12-04）───────────────────────────
    //
    // 与 forward() 里那段同源，但**必须在这里再做一次**：这条路径自己发 fetch，
    // 不经过 forward()。DSH 走的就是这条（Anthropic 客户端 → OpenAI 上游）。
    // 免费车要的是"整份精确头集合 + codebuff_metadata"，两边共用 freebuffDecorateRequest。
    let fbDispatcher = null;
    if (isFreebuffProvider(provider)) {
      try {
        const decorated = await freebuffDecorateRequest(provider, upstreamPath, finalBody);
        finalBody = decorated.body;
        headers = decorated.headers;
        // 与直通路径同因：抹掉 undici 自动补的 sec-fetch-mode（详见 freebuffExactDispatcher）
        fbDispatcher = await freebuffExactDispatcher();
      } catch (e) {
        log(`freebuff ${provider.id} 会话准备失败（翻译路径）：${maskSecrets(String((e && e.message) || e))}`
          + '（本次调用跳过这家，不记熔断）');
        clearTimeout(timer);
        breakerReleaseSlot(provider.id, bModel);
        return false;
      }
    }

    let upstream = null;
    const upstreamUrl = upstreamUrlFor(provider, upstreamPath);
    try {
      upstream = await fetch(upstreamUrl, {
        method: 'POST', headers, body: JSON.stringify(finalBody), signal: controller.signal,
        dispatcher: fbDispatcher || undefined,
      });
    } catch (e) {
      clearTimeout(timer);
      const causeText = describeFetchError(e);
      const elapsed = Date.now() - startedAt;
      // 规则 1：与直通路径同一处理（详见 switchHostToDirect 的注释）。
      // 出口轮换同样**优先于**切直连（理由见 rotateOutlet 上方注释）。
      if (!describeAbortIfOurs(e, { signal: controller.signal, timeoutMs: effectiveTimeoutMs(provider, scopeModel, opts), elapsedMs: elapsed })) {
        let rotated = false;
        try { rotated = rotateOutlet(provider, causeText); } catch (_) { /* 轮换绝不连累转发 */ }
        if (!rotated) {
          try { await switchHostToDirect(provider); } catch (_) { /* 切换绝不连累转发 */ }
        }
      }
      if (isTransientNetError(e) && elapsed < NET_RETRY_MAX_ELAPSED_MS) {
        log(`upstream ${provider.id} 网络错误（${causeText}，${elapsed}ms）→ 原地重试一次`);
        const c2 = new AbortController();
        const t2 = setTimeout(() => c2.abort(), effectiveTimeoutMs(provider, scopeModel, opts));
        try {
          upstream = await fetch(upstreamUrl, {
            method: 'POST', headers, body: JSON.stringify(finalBody), signal: c2.signal,
            dispatcher: fbDispatcher || undefined,
          });
        } catch (e2) {
          log(`upstream ${provider.id} 重试仍失败：${describeFetchError(e2)}`);
        } finally { clearTimeout(t2); }
      }
      if (!upstream) {
        // 与直通路径同一条判据：把"我们超时放弃"和"上游/代理掐了连接"分开。
        // 这条路径（Anthropic 客户端 → OpenAI 上游）是 DSH 走得最多的一条，
        // 少了它，日志里同样是 17 条无法区分的一模一样的行。
        const abortInfo = describeAbortIfOurs(e, { signal: controller.signal, timeoutMs: effectiveTimeoutMs(provider, scopeModel, opts), elapsedMs: Date.now() - startedAt });
        const why = abortInfo
          ? `上游无响应，${abortInfo.text}`
          : `${e.message}${causeText ? ' (' + causeText + ')' : ''}${proxyHintFor(upstreamUrl, causeText)}`;
        log(`upstream ${provider.id} request error: ${why}`);
        catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
        // 第 4 个参数驱动探测超时阶梯：被短阈值掐掉的探测下次放行完整超时（详见 providerTimeoutMs）
        breakerRecordFail(provider.id, 0, 0, !!abortInfo, bModel);
        return false;
      }
    }
    clearTimeout(timer);

    if (!upstream.ok) {
      lastStatus = upstream.status;
      lastDetail = await readTextWithTimeout(upstream, 5000, 500);
      log(`upstream ${provider.id} HTTP ${upstream.status}: ${maskSecrets(lastDetail)}`);
      // ── 瞬时 429「上游自己忙」原地重试一次（2026-10-14，与直通路径同一判据）──────────
      //
      // DSH（Anthropic 客户端）走的就是**这条翻译路径**，所以直通路径修了这里也必须修 ——
      // 实测：只在 forward() 里加、没加这里时，一次 429 仍然直接判失败
      //（日志只有 `upstream p1 HTTP 429` 然后 `all-providers status=fail`，重试根本没发生）。
      //
      // 现场：commandcode 的免费模型回
      //   `429 {"error":{"message":"Upstream model provider is temporarily unavailable.
      //                       Please try again in a moment.","type":"rate_limit_error"}}`
      // 上游自己说"稍后重试"，实测该模型约 1/3 成功率、随机 200/429，同家 deepseek 一直 200。
      // 多试一次就有很大概率成功；而旧实现一次 429 就记一次模型级失败 → 3 次开闸冷却，
      // 且半开探测**只放行一次**、极易再次开闸 → 该模型在用户看来"永远不可用"。
      //
      // 用 `continue` 回到同一个 `for (const acct of attemptAccounts)` 循环重发一次：
      // 此时**还没向客户端写过任何字节**（这是本循环 early-continue 的既定前提），
      // 所以重发是安全的。同一账户只重试一次（opts.retried429 记在本次请求上）。
      // 用 `ai--` **重跑同一个账户**，而不是 `continue`（那会走到下一个账户 → 只有一个账户时
      // 直接"全部账户不可用"，请求根本没重发 —— 实测踩到：日志说"原地重试一次"，
      // 紧接着就是 `provider p1 全部账户不可用`，上游仍只被调用 1 次）。
      if (upstream.status === 429
          && busy429RetriesLeft > 0
          && UPSTREAM_BUSY_429_RE.test(String(lastDetail || ''))
          && !/insufficient[_a-z]*quota|balance|credit|欠费|余额|额度/i.test(String(lastDetail || ''))) {
        busy429RetriesLeft -= 1;
        // 与直通路径同一处理：等待时长尊重上游 Retry-After（amd 回 1 秒，固定 400ms 会再撞并发上限）。
        const raMs = retryAfterMs(upstream);
        const waitMs = Math.min(Math.max(INLINE_429_RETRY_DELAY_MS, raMs), INLINE_429_RETRY_MAX_WAIT_MS);
        log(`upstream ${provider.id} 429 判定为"上游自己忙"（正文请求稍后重试）→ 原地重试一次`
          + `（等待 ${fmtMs(waitMs)}${raMs > 0 ? `，遵循上游 Retry-After ${fmtMs(raMs)}` : ''}`
          + `；本次请求剩余重试预算 ${busy429RetriesLeft}）`);
        await new Promise((r) => setTimeout(r, waitMs));
        ai -= 1;
        continue;
      }
      // ⚠ 这两类判定必须排在**账户级**判定与**状态码通配**之前，理由各有不同：
      //  ① 排在账户级之后 → 一个"地区受限"的模型会被 `classifyAccountFailure(403, …)` 判成
      //     `session`，把该家**所有 Key** 逐个标记冷却 1 小时。连坐效果与"熔断整家"等价：
      //     实测随后请求同家另一个完全正常的模型，路由阶段就是
      //     `provider p1: 2 个账户全部冷却中 → 交给下一家`。
      //  ② 排在 `401||403||429||>=500` 分支**之内** → 400/404 形态的"这家不提供该模型"
      //    （`Requested model X not supported`）永远走不到这一行，落到下面的
      //     `DETERMINISTIC_4XX_STATUS → {stop}` 直接回客户端 400。
      //     直通路径对同一种响应是继续 failover 的（2026-09-23 修过那一处），翻译路径当时漏了。
      //
      // 2026-10-14 新增（commandcode 实测，DSH 走的就是这条翻译路径）：
      // 「模型不在这个端点上」要**先于**"不提供该模型"单独成支 —— 两者处置相同（继续 failover、
      // 不熔断、不冷却账户），但提示不同：这里必须告诉用户改 baseURL 路径。
      if (isEndpointMismatchByProvider(upstream.status, lastDetail)) {
        const hint = suggestedEndpointHint(lastDetail);
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"模型不在这个端点上"（请求本身没问题，`
          + `是本供应商的 baseURL 指到了不对的路由）→ 继续 failover（不熔断该家、不冷却账户）`
          + (hint ? `；**上游建议改用 ${hint}**，请改供应商设置里的地址` : ''));
        breakerReleaseSlot(provider.id, bModel);
        // 持续性配置错误 → 记模型级失败（攒够阈值冷却该家该模型），避免每轮都白打这 25 秒。
        breakerRecordFail(provider.id, upstream.status, 0, false, bModel);
        return false;
      }
      if (isModelUnavailableByProvider(upstream.status, lastDetail)) {
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"这家不提供该模型"（含地区/套餐受限）`
          + ' → 继续 failover（**不熔断该家、不冷却账户**；该家对别的模型仍然正常。'
          + '若长期如此，请从配置的 models 里移除该映射）');
        noteModelNotOffered(provider, body && body.model);   // 2026-10-29：排到最后，别再每轮白试
        // ⚠ 必须交还半开探测名额。理由与直通路径同一处完全相同：
        // 上游能正常应答（只是没有这个模型），连接性是健康的；不交还的话
        // half-open 名额被永久占用 → 该家所有模型在熔断窗口内全部 503（连坐）。
        // 实测（.audit\a2-breaker-anthropic-path.js）：Anthropic 客户端 → openai-chat 上游，
        // 半开探测命中这条 early return 后，请求同家另一个正常模型也拿 503、上游命中 0。
        breakerReleaseSlot(provider.id, bModel);
        return false;
      }
      // 与直通路径同一条判据（见 UPSTREAM_BROKEN_4XX_RE 的定义处）：
      // **上游自己坏了却包成 4xx** 不是"请求有错"，继续 failover 才有意义。
      // 这条路径是 Anthropic 客户端 → chat 上游（DSH 走得最多的那条），
      // 少了它，"优先级更高但坏掉的家"照样能把请求打死。
      if (UPSTREAM_BROKEN_4XX_RE.test(String(lastDetail || ''))) {
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"上游侧故障被包成 4xx"`
          + `（${maskSecrets(String(lastDetail || '')).slice(0, 80)}）→ 继续 failover（不熔断该家、不冷却账户）`);
        // 同 MODEL_UNSUPPORTED 那处：上游连接性是健康的 → 必须交还半开探测名额（只交名额，不清失败计数）。
        breakerReleaseSlot(provider.id, bModel);
        return false;
      }
      if (CLIENT_FINGERPRINT_RE.test(String(lastDetail || ''))) {
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"客户端指纹被拒" → 熔断该家并停止重试。`
          + '这类拒绝与账号无关（换 Key/重试都没用），继续请求只会加剧风控；'
          + '本程序运行在 Node 上，无法伪装 TLS/HTTP 客户端指纹，这是已知上限。');
        catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
        breakerRecordFail(provider.id, 403, 0, false, bModel);
        return false;
      }
      // 「上游说本机 **出口 IP** 被标记」（2026-10-20）—— 必须与直通路径同步判定。
      //
      // ⚠ 这是第 9 处"同一判定两处实现"：只在 forward() 里加是**无效的** ——
      //   Anthropic 客户端（Claude Code / Desktop）打声明了 openai-chat 的家走的是**这条**翻译路径，
      //   实测日志里只出现 `upstream opencode HTTP 403`，轮换一次都没触发。
      // 处置：换出口（换 IP），不熔断该家、不冷却账户 —— 问题在出口，不在账号。
      if (IP_BURNED_RE.test(String(lastDetail || ''))) {
        const rotated = rotateOutlet(provider, String(lastDetail || '').slice(0, 80));
        log(`upstream ${provider.id} HTTP ${upstream.status} 上游判定**本机出口 IP 被标记**`
          + `（abusive traffic / current network）`
          + (rotated ? ' → 已轮换出口，下一次请求会从新 IP 出去' : ' → 但只配了一个出口，无可轮换（见配置 proxy.outlets）')
          + '；继续 failover（不熔断该家、不冷却账户——问题在出口，不在账号）');
        breakerReleaseSlot(provider.id, bModel);
        return false;
      }
      // ⚠⚠ 2026-10-10：WorkBuddy 软性渠道拦截 —— **本路径（矩阵/翻译）必须与直通路径同步**。
      //
      // 实测事故：Claude Code（Anthropic 客户端）→ 网关 → workbuddy（chat 上游）走的是**这条**
      // 矩阵路径。同一个 400 `code:11128 "unapproved channel" / "Please send it again"`
      // 在直通路径已按"继续 failover"处理，但这里漏了 → 仍然终止 failover →
      // 客户端拿到 `400 … the request itself is invalid … failover stopped on purpose`
      // → **Claude Code 整个任务中止**（用户报的"不时报错停止任务"，实测 52 次成功夹 1 次）。
      //
      // 这是本轮第 7 处"同一判定在两处实现、改一处漏一处"。
      // 与直通路径一致：不熔断该家、不冷却账户，只**继续换下一家**；
      // 但**必须作废凭据缓存** —— 见 forward() 里同一条分支的详细说明
      // （11128 的真实成因多为 accessToken 已不认，而不是随机风控）。
      if (WORKBUDDY_CHANNEL_BLOCK_RE.test(String(lastDetail || ''))) {
        // 现场转储（2026-10-25 审计修复）：与直通路径同一条分支 —— 这是第 N 处
        // "同一判定两处实现"，直通路径补了这里必须补，否则 DSH / Claude Code 这条
        // （走得最多的）翻译路径上开关依然是死的。
        // 只在开关真的开着时才序列化（这家已判失败，但没必要为一次转储多跑一遍
        // JSON.stringify：1.5MB 的请求体在本机也要几毫秒）。
        dumpWorkbuddy11128(
          provider,
          process.env.DSH_GATEWAY_DUMP_WB11128 === '1' ? JSON.stringify(finalBody) : null,
          lastDetail,
        );
        const missingConv = /conversation\s+id\s+missing/i.test(String(lastDetail || ''));
        // ── 自救第二级：把 system 换成中性说明，原地重试一次（2026-10-30）────────────
        // 身份句改写（WB_CHANNEL_IDENTITY_RE）与句式改写（WB_PROMPT_FINGERPRINTS）都做完
        // 仍然 11128 → 说明上游认的是我们还不认识的提示词特征。此时若直接继续 failover，
        // 等于这家**永远用不上**（DSH 每轮都会带同一份 system，每次都撞）。
        // 换成一段"没有任何客户端特征"的中性 system 再发一次，实测能过；
        // 代价是这次请求丢了 system 里的细节指令（工具声明还在，工具调用不受影响）。
        // ⚠ 每家只试一次：`wb11128NeutralRetried` 在循环外声明，`ai--` 不会死循环。
        // ⚠ 必须 clearTimeout：上一轮的定时器不清掉会在下一轮把请求误判成超时。
        if (String(provider.auth || '').toLowerCase() === 'workbuddy'
            && !wb11128NeutralRetried.has(provider.id)) {
          wb11128NeutralRetried.add(provider.id);
          const droppedNeutral = invalidateWorkBuddyCredential(provider.id);
          log(`upstream ${provider.id} HTTP ${upstream.status} 11128：身份句/句式改写都没救回来`
            + ' → 把 system 换成中性说明后再发一次'
            + `（凭据缓存作废 ${droppedNeutral} 条）`
            + '｜若这次成功，说明上游认的是 system 里的提示词特征，与凭据/头/出口无关');
          clearTimeout(timer);
          ai--;
          continue;
        }
        const dropped = String(provider.auth || '').toLowerCase() === 'workbuddy'
          ? invalidateWorkBuddyCredential(provider.id) : 0;
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为 WorkBuddy 渠道校验拒绝（11128）`
          + (missingConv
            ? '：上游说 **conversation id missing** → 缺 X-Conversation-* 三头（本版已自动补）'
            : `：已作废该家 ${dropped} 条凭据缓存，下一次尝试会重新读取桌面 auth 文件`
              + '（若身份改写已开启仍反复出现，多半是上游换了提示词指纹 → DSH_GATEWAY_DUMP_WB11128=1 转储比对）')
          + ' → 继续 failover，不终止客户端任务');
        breakerReleaseSlot(provider.id, bModel);   // 上游连接性是健康的 → 交还半开名额（不清失败计数）
        return false;
      }
      const acctRule = acct ? accountFailureRule(upstream.status, lastDetail) : null;
      const acctKind = acctRule ? acctRule.kind : null;
      if (acctKind) {
        // ── 凭据类拒绝 → 换一份凭据，**原地重试同一个账户**（2026-10-30）──────────
        // 与直通路径（forwardWithAccounts）同一判据、同一处置，这条路径是 DSH 最常用的
        // （Anthropic 客户端 → openai-chat 上游），漏了它等于只修一半。
        if (acct && String(provider.auth || '').toLowerCase() === 'workbuddy'
            && !credRetried.has(acct.id)
            && isWorkbuddyCredentialReject(upstream.status, lastDetail)) {
          credRetried.add(acct.id);
          const droppedCred = invalidateWorkBuddyCredential(provider.id);
          workbuddyForceRefresh.add(String(provider.id));
          log(`account ${provider.id}#${acct.id} 凭据被上游拒绝（HTTP ${upstream.status}）`
            + ` → 作废 ${droppedCred} 条凭据缓存并强制刷新，**原地重试同一账户一次**`
            + `（换账户没用：同一台机器的凭据是同一套）`);
          clearTimeout(timer);
          ai--;          // 下一轮仍是这个账户，变的只是手里那份 token
          continue;
        }
        // F11：把 Retry-After 一并传下去。直通路径早就传了（见 forward 里的 failureSink.retryMs），
        // 翻译路径一直漏着 —— 上游明确说"600 秒后再来"时，这里只按指数退避冷却（90s 起）。
        markAccountFailure(provider.id, acct, acctKind, lastDetail, scopeModel, retryAfterMs(upstream));
        // 2026-10-14（与直通路径同一处修正）：**rate 类照记一次模型级失败**。
        // 旧实现只 `continue`（换下一把 Key），一次失败都不记 —— 一条车道只有 1~2 把 Key 时，
        // 每个请求都会把这几把 Key 的限额打满（amd 实测：Model 'DeepSeek-V4.1-Flash' is at its
        // concurrency limit (16)，4 次/天），而路由下一轮照样先选它。
        // 只记 rate（模型级）；credit/session 是"这一把 Key 的事实"，账户池已处理，
        // 记供应商级会让多账户白配（nvidia 4 把 Key 全废的旧坑）。
        if (acctKind === 'rate') {
          breakerRecordFail(provider.id, upstream.status, retryAfterMs(upstream), false, bModel);
        }
        continue;   // 换下一个账户（此时尚未向客户端写任何字节）
      }
      if (upstream.status === 401 || upstream.status === 403 || upstream.status === 429 || upstream.status >= 500) {
        // 无账户池的 WorkBuddy（只配了 authFile、没配 accounts）同样能自愈：
        // 判据与账户池分支一致，只是"重试"没有账户可换，重试的就是同一份配置 ——
        // 真正变化的是下一轮 `accountUpstreamHeaders` 会强制刷新后重新取到的 token。
        if (!acct && String(provider.auth || '').toLowerCase() === 'workbuddy'
            && !credRetried.has('-')
            && isWorkbuddyCredentialReject(upstream.status, lastDetail)) {
          credRetried.add('-');
          const droppedCred = invalidateWorkBuddyCredential(provider.id);
          workbuddyForceRefresh.add(String(provider.id));
          log(`provider ${provider.id} 凭据被上游拒绝（HTTP ${upstream.status}）`
            + ` → 作废 ${droppedCred} 条凭据缓存并强制刷新，**原地重试一次**`);
          clearTimeout(timer);
          continue;
        }
        catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
        // 传 lastDetail：识别"该模型被下架"的 403 → 只冷却该模型，不连坐整家（2026-10-14）。
        breakerRecordFail(provider.id, upstream.status, upstream.status === 429 ? retryAfterMs(upstream) : 0, false, bModel, lastDetail);
        return false;
      }
      breakerReleaseSlot(provider.id, bModel);
      if (PROVIDER_SIDE_4XX_RE.test(lastDetail)) {
        catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
        // ⚠ 2026-10-14 修正（与直通路径同一个坑，见该处注释）：**`0` 不能当"临时"的实参** ——
        // 它是"网络层失败"的哨兵值，会被判成整家级却又不 immediate（没有"一次就开闸"），
        // 于是 fails 永远停在 1、永远开不了闸；而上一行刚 breakerRecordSuccess 清零过。
        // 长期（充值前不会自愈）→ 403 整家长熔断（传空模型名 = 整家级）；
        // 临时 → 传真实状态码、落**模型级**，攒够 3 次才冷却这个模型。
        breakerRecordFail(provider.id, PERSISTENT_ACCOUNT_RE.test(lastDetail) ? 403 : lastStatus, 0, false,
          PERSISTENT_ACCOUNT_RE.test(lastDetail) ? '' : bModel);
        return false;
      }
      // 2026-10-14 新增（与直通路径同一处修正，理由见 isOpaqueProvider4xx 的定义处）：
      // `400 {"model":"deepseek-v4.1-flash"}` 这种"没有任何错误说明"的 4xx 只说明这一发没成，
      // 不能拿来终止整轮任务。实测证据：同一家同一模型 30 分钟后连续两次成功。
      if (isOpaqueProvider4xx(upstream.status, lastDetail)) {
        log(`upstream ${provider.id} HTTP ${upstream.status} 响应体没有任何错误说明`
          + `（${maskSecrets(String(lastDetail || '')).slice(0, 60) || '空体'}）→ 判定为"这一发没成、请求本身没问题"`
          + ' → 继续 failover（不熔断该家、不冷却账户）');
        breakerReleaseSlot(provider.id, bModel);
        return false;
      }
      // 「该模型不支持这条线协议」（2026-11-12）—— 与 forward() 里那条同源分支。
      // 这条路是 Anthropic 客户端 → OpenAI 上游，**DSH 走得最多的那条**，
      // 也是 agentrouter 报错时最常经过的一条（/v1/messages 被翻译成 /v1/chat/completions）。
      // 不给这条分支的话，用户拿到的是「确定性 4xx」，而那 400 的措辞里本来已经写好了答案。
      if (isModelWireUnsupported(lastDetail)) {
        const hint = suggestedEndpointHint(lastDetail);
        // ⚠ 给用户看的是**配置里该填的枚举值**，不是上游说的 URL 路径（审计 M5）
        const apiValue = wireHintApiValue(lastDetail);
        log(`upstream ${provider.id} HTTP ${upstream.status} 判定为"该模型不支持这条线协议"（请求本身没问题：`
          + `上游/该家把 tools 与 reasoning 一起发给了一个不收的端点）→ 继续 failover（不熔断该家、不冷却账户）；`
          + `**请在供应商设置里把该模型的「上游协议」(api) 改成 ${apiValue}`
          + (hint ? `（上游原话提到的路径是 ${hint}，但这里要填的是枚举值 ${apiValue}）` : '')
          + `**，或退一步把 reasoning 关掉（reasoning_effort: 'none'）`);
        breakerReleaseSlot(provider.id, bModel);
        // configClass：配置写错、不是故障 —— 10 秒固定短冷却 + 503 文案带原因（审计 M15）
        breakerRecordFail(provider.id, upstream.status, 0, false, bModel, lastDetail, {
          configClass: true,
          configHint: `该模型在这条线协议上不接受 tools + reasoning，请把该模型的「上游协议」(api) 改成 ${apiValue}`,
        });
        return { deterministic4xx: {
          status: upstream.status, upstreamStatus: upstream.status, wireUnsupported: true, wireHint: apiValue,
        } };
      }
      const status = DETERMINISTIC_4XX_STATUS[upstream.status] || 400;
      log(`upstream ${provider.id} 确定性 4xx HTTP ${upstream.status} → 记为候选失败，**继续 failover**（回 ${status}，不回显上游原文）`);
      // 2026-10-15（用户明确要求）：与直通路径同一处修正 —— **不再终止 failover**。
      // 详见 forward() 里那条同源注释：commandcode 的瞬时 400（`invalid request error trace_id`）
      // 被当成"请求本身有错"时，用户整轮任务直接拿到 400，而其余候选一次都没被尝试。
      // 这条路是 Anthropic 客户端 → OpenAI 上游，**DSH 走得最多的那条**。
      breakerReleaseSlot(provider.id, bModel);   // 上游连接性是健康的 → 交还半开名额（不清失败计数）
      return { deterministic4xx: { status, upstreamStatus: upstream.status } };
    }

    // 成功：OpenAI 响应 → Anthropic
    if (acct) markAccountOk(provider.id, acct, scopeModel);
    breakerRecordSuccess(provider.id, bModel);
    const ctype = String(upstream.headers.get('content-type') || '');
    const inputTokens = estimateTokens(JSON.stringify(finalBody.messages || []));
    try {
      if (/event-stream/i.test(ctype)) {
        // —— SSE「首事件就是 error」识别（2026-09-16，与 forward() 同规则）——
        // 实测部分上游/中转对失败请求回 HTTP 200 + text/event-stream，流里第一件事就是
        // `data: {"error":…}`（chiyi-ds 形态）。若不识别就按成功往客户端写头，客户端会拿到
        // 一条**空回复**而不是"换下一家"。这里在写响应头之前偷看首个事件：是错误就当作该家失败，
        // 依账户池/供应商顺序继续；此时尚未向客户端写任何字节，failover 是安全的。
        let headBytes = null;
        try {
          const peekReader = upstream.body.getReader();
          const chunks = [];
          let total = 0;
          // 审计 s14（高）：同直通路径那处 —— 偷看不能无限等（上游 200 后不吐字节会永久挂起）。
          const peekIdleMs = Math.min(STREAM_IDLE_MS, 30_000);
          while (total < 8192) {
            // eslint-disable-next-line no-await-in-loop
            const { done, value } = await readWithIdle(peekReader, peekIdleMs);
            if (done) break;
            const buf = Buffer.from(value);
            chunks.push(buf);
            total += buf.length;
            if (/\n\n|\r\n\r\n/.test(Buffer.concat(chunks).toString('utf8'))) break;
          }
          headBytes = Buffer.concat(chunks);
          const head = headBytes.toString('utf8');
          const looksError = /"error"\s*:/.test(head) && !/"choices"\s*:/.test(head);
          if (looksError) {
            const detail = head.replace(/\s+/g, ' ').slice(0, 200);
            log(`upstream ${provider.id} HTTP 200 但 SSE 首事件是错误 → 判定该家失败并换下一家：${maskSecrets(detail)}`);
            // 第二轮审计修复（严重）：这里原本是
            //     classifyAccountFailure(200, detail) || classifyAccountFailure(402, detail)
            // 而 `classifyAccountFailure` 第一句就是 `if (status === 402) return 'credit'`
            //（只看状态码、不看文案）→ **或运算的后半段恒为真**，于是任何"HTTP 200 + 首事件是
            // 错误"（瞬时 503、上下文超限、不支持 thinking……）都会把该 Key 按"额度耗尽"标记，
            // 走 ACCOUNT_CREDIT_COOLDOWN_MS = 30 分钟的**账户级**冷却 —— 该 Key 上**所有模型**
            // 连坐半小时（真实上游确实以 200+SSE 返回这些错误，见 cline/amd 的历史日志）。
            // 正确语义：只按**文案**判额度/会话类失败（WORKBUDDY_CREDIT_RE / SESSION_RE 已覆盖
            // "insufficient credit / quota exceeded / 余额不足 / 额度用尽"等），
            // 其它 200+SSE 错误交给下面的 breakerRecordFail 做**供应商级**短熔断就够了。
            // 分类用**未截断**的 head（额度文案可能排在 error 对象靠后处，200 字符会把它截掉）；
            // 截断值只留给日志。与下方非 2xx 分支（500 字符、同一套正则）保持一致。
            const classifyText = head.replace(/\s+/g, ' ').slice(0, 500);
            const kind = acct ? classifyAccountFailure(200, classifyText) : null;
            if (kind) {
              // 账户级失败（额度/会话）→ 换**同供应商的下一把 Key**，且不计供应商熔断。
              // 第三轮审计修复：原实现在这里一律 `return false`，只换下一家供应商 —— 与函数契约
              //（"额度耗尽/会话失效/限流 → 换同供应商的下一个账户；全部不可用才交给下一家"）
              // 以及上方非 2xx 分支的 `continue` 都不一致，等于把多 Key 容灾在这条路径上废掉。
              // 这里尚未向客户端写任何字节、上游流已取消，continue 是安全的。
              markAccountFailure(provider.id, acct, kind, classifyText, scopeModel);
              log(`upstream ${provider.id} HTTP 200 但 SSE 首事件报账户级失败（${kind}）→ 换同供应商的下一把 Key`);
              try { await peekReader.cancel(); } catch { /* 忽略 */ }
              continue;
            }
            catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
            breakerRecordFail(provider.id, 0, 0, false, bModel);
            try { await peekReader.cancel(); } catch { /* 忽略 */ }
            return false;   // 未写任何字节 → 交给下一家供应商
          }
          peekReader.releaseLock();
        } catch (peekErr) {
          log(`上游首事件偷看失败（按正常流继续）：${peekErr && peekErr.message}`);
          headBytes = null;
          // 同直通路径那处：锁必须在异常路径也释放，否则下面的
          // `upstream.body.getReader()` 会抛 `ReadableStream is locked`，
          // 而此时 200 已发出 → 客户端 0 字节悬挂（审计 2026-10-09 D5）。
          try { peekReader.releaseLock(); } catch { /* 已释放/已取消 → 忽略 */ }
        }
        if (wantsStream && !opts?.aggregateOnly) {
          // 2026-10-15（用户实测事故）：**惰性写响应头**。
          //
          // 旧实现无条件先 `res.writeHead(200, …)` —— 一旦写出，`res.headersSent` 即为真，
          // 于是"流在零内容时被掐断"就**再也无法 failover**（调用方的 headersSent 守卫会拦下），
          // 用户只能拿到 `event: error`，而其余候选一次都没试。
          // 现场：commandcode 收下请求、42 秒后被掐断，`已产出 0 字符`（16:17:51 实测）。
          //
          // 现在把写头推迟到"真的要有内容写出去"的那一刻（见翻译函数里的 writeHeadOnce 调用）。
          // 若整个流到死都没有内容，就一个字节都不写 → 交回 failover 让下一家接手。
          let headWritten = false;
          const writeHeadOnce = () => {
            if (headWritten) return;
            headWritten = true;
            res.writeHead(200, {
              'content-type': 'text/event-stream; charset=utf-8',
              'cache-control': 'no-cache',
              'access-control-allow-origin': '*',
            });
          };
          const r = await translateOpenAIStreamToAnthropic({ res, upstream, model: body.model, inputTokens, aggregateOnly: false, headBytes, writeHeadOnce });
          recUsage(r && r.usage, r && r.ok ? 'ok' : 'fail');
          // 审计 s19（高）：上面的 breakerRecordSuccess 是在 HTTP 200 时记的（那时一个响应体字节都还没读）。
          // 流翻了一半就断的上游不能算成功 —— 这里补一次模型级失败记账，否则"200 然后立刻断流"
          // 这种最坏的供应商永远不会被熔断，每个请求都要白等一次。
          if (!r.ok) { try { breakerRecordFail(provider.id, 0, 0, false, bModel); } catch { /* 记账不影响转发 */ } }
          return r.ok ? true : false;
        }
        // 客户端要非流式（或下游是 Responses 聚合）：把流收完再回一条完整 message
        const agg = await translateOpenAIStreamToAnthropic({ res, upstream, model: body.model, inputTokens, aggregateOnly: true, headBytes });
        // ⚠ 非流式路径下客户端**还没收到任何东西**，所以不能像流式那样"把残缺内容当成功交出去"。
        //
        // 这条流被上游腰斩了（`truncated`），手上只有半截内容：
        //   · 回 200 + 半截内容 → 客户端以为答完了，**静默截断依旧存在**；
        //   · 返回 falsy → 触发 failover（见上面的 `if (!agg.ok) return false`），
        //     全部失败后变成 `503 all providers … are unavailable` ——
        //     把"已拿到部分内容"说成"所有上游不可用"，更误导。
        // 两者都不对。正解是**就地回一个明确的错误**（不是 failover），让客户端知道该重试。
        if (agg.truncated) {
          // 审计 s19（中）：这里 `return true` 让调用方按"已成功交付"记账（写会话亲和、用量记 ok），
          // 而实际上这家把流切断了。交付上确实不能 failover（见下），但**失败**必须记下来。
          try { breakerRecordFail(provider.id, 0, 0, false, bModel); } catch { /* 记账不影响交付 */ }
          json(res, 502, {
            type: 'error',
            error: { type: 'api_error', message: '上游响应被中断（未收到结束信号）—— 这条回复不完整，请重试' },
          });
          return true;   // 已就地交付错误；再 failover 只会把 502 换成误导性的 503
        }
        if (!agg.ok) return false;
        const content = [];
        if (agg.thinking) content.push({ type: 'thinking', thinking: agg.thinking, signature: '' });
        if (agg.text) content.push({ type: 'text', text: agg.text });
        for (const t of agg.toolCalls || []) {
          let input = {};
          try { input = JSON.parse(t.args || '{}'); } catch { input = {}; }
          content.push({ type: 'tool_use', id: t.id, name: t.name, input });
        }
        json(res, 200, {
          id: 'msg_' + crypto.randomUUID().replace(/-/g, '').slice(0, 24),
          type: 'message', role: 'assistant', model: body.model,
          content: content.length ? content : [{ type: 'text', text: '' }],
          stop_reason: agg.stopReason, stop_sequence: null,
          usage: agg.usage,
        });
        recUsage(agg.usage, 'ok');
        return true;
      }
      const text = await readTextWithTimeout(upstream, 30_000, 4 * 1024 * 1024);
      let parsed = null;
      try { parsed = JSON.parse(text); } catch { /* 非 JSON：见下 */ }
      if (!parsed) {
        // ⚠ `return false` 的契约是「**这家**失败，换下一家」。
        // 但"上游 200 却给了非 JSON"不是换一家能解决的 —— 上游已经处理过这次请求（可能已计费），
        // 一路 failover 只是 N 倍计费，而用户最终拿到的是网关自己的
        // `all providers ... are unavailable`，真正的原因（反代插了 HTML 错误页）只躺在日志里。
        // 实测（2026-10-08）：这是 Anthropic 客户端 → chat 上游这条**最常用**路径上的行为，
        // 与矩阵路径的 502 处置不一致。
        log(`upstream ${provider.id} 非 JSON 响应（anthropic→openai 翻译路径，Content-Type: ${ctype || '未声明'}）：${maskSecrets(String(text)).slice(0, 120)}`);
        return {
          stop: {
            status: 502,
            upstreamStatus: upstream.status,
            reason: `上游返回的不是 JSON（Content-Type: ${ctype || '未声明'}）—— 通常是上游前面有反代/网关插了错误页`,
          },
        };
      }
      const msgOut = openaiToAnthropicMessage(parsed, body.model, inputTokens);
      noteDsmlFromMessage(msgOut, provider.id, 'chat 非流式');
      try {
        const nDsml = applyDsmlToAnthropicMessage(msgOut);
        if (nDsml > 0) log('[DSML] ' + provider.id + '：上游用原生工具标记回了 ' + nDsml + ' 个调用，已转换成 tool_use 块（客户端可正常执行）');
      } catch (_) { /* 转换失败不影响转发 */ }
      json(res, 200, msgOut);
      recUsage(msgOut && msgOut.usage, 'ok');
      return true;
    } catch (e) {
      log(`anthropic→openai 响应翻译失败：${e && e.message}`);
      if (!res.headersSent) return false;
      try { res.destroy(); } catch { /* 忽略 */ }
      return false;
    }
  }
  // 所有账户都不行。
  // 契约（2026-09-18 用户要求，gateway.test.js 有对应回归）：Key 级失败先在**家内**轮换，
  // 只有该家**所有** Key 都不可用，才判该家不可用（长熔断）并换下一家 —— 所以这里**必须**
  // 记供应商级熔断，不能因为"失败原因属于账户级"就跳过，否则坏家会被每个请求重复打点。
  //
  // D4（审计修复，已按上述契约收敛）：审计原文建议"这里不记供应商熔断"，但那与既有契约冲突，
  // 故**不采纳**。审计真正说对的是另一半：**半开探测名额会在这里泄漏** ——
  // 本函数开头调用了 breakerAcquire()（占用半开名额），若循环内每次都 continue/耗尽后走到这里，
  // 旧实现只在 lastStatus 命中 401/403/429/5xx 时才写熔断条目；**凭据不可用**那条路径
  // 不赋值 lastStatus（保持 0）→ 既不写条目也不释放名额 → 该家永久卡在 half-open。
  // 现在：无论是否达到"整家熔断"的条件，都先确保半开名额被结算（记失败或交还），不留悬挂。
  log(`provider ${provider.id} 全部账户不可用（最后 HTTP ${lastStatus}）：${maskSecrets(lastDetail).slice(0, 160)}`);
  // ⚠ 收尾这处通配必须与上面两处（forward / forwardAnthropicViaOpenAI）一样先摘掉两类
  // **与账号无关**的拒绝，否则会出现"同一份上游响应、换个路径就换个后果"：
  //   · 地区/套餐受限（`… is not available in your region`）—— 换 Key 无用；
  //   · 客户端指纹被拒 —— 换 Key 更无用。
  // 2026-09-30 审计实测：翻译路径 + 账户池下，一个地区受限的模型会顺着这个收尾
  // `breakerRecordFail(provider.id, 403)` 把**整家**熔断 30 分钟，随后同家另一个完全
  // 正常的模型在路由阶段就被 `skip p1 (breaker open)` 挡掉。直通路径因为豁免在最顶层，
  // 所以只有翻译路径复现 —— 这正是"三处都要判"里漏掉的第三处。
  if (isEndpointMismatchByProvider(lastStatus, lastDetail)) {
    const hint = suggestedEndpointHint(lastDetail);
    log(`provider ${provider.id} 的失败原因是"模型不在这个端点上"（baseURL 指到了不对的路由）`
      + ' → 交还半开名额、**不熔断该家**，继续 failover'
      + (hint ? `；**上游建议改用 ${hint}**` : ''));
    breakerReleaseSlot(provider.id, bModel);
    return false;
  }
  if (isModelUnavailableByProvider(lastStatus, lastDetail)) {
    log(`provider ${provider.id} 的失败原因是"这家不提供该模型"（含地区/套餐受限）→ 交还半开名额，**不熔断该家**`
      + '（该家对别的模型仍然正常；若长期如此，请从配置的 models 里移除该映射）');
    breakerReleaseSlot(provider.id, bModel);
    return false;
  }
  // 同 UPSTREAM_BROKEN_4XX_RE 的定义处：上游自己坏了却包成 4xx → 该家不算"请求有错"，
  // 交还半开名额、不熔断，让 failover 继续。
  if (UPSTREAM_BROKEN_4XX_RE.test(String(lastDetail || ''))) {
    log(`provider ${provider.id} 的失败原因是"上游侧故障被包成 4xx"（${maskSecrets(String(lastDetail || '')).slice(0, 80)}）`
      + ' → 交还半开名额，**不熔断该家**，继续 failover');
    breakerReleaseSlot(provider.id, bModel);
    return false;
  }
  if (CLIENT_FINGERPRINT_RE.test(String(lastDetail || ''))) {
    log(`provider ${provider.id} 的失败原因是"客户端指纹被拒" → 熔断该家（换 Key 无用）`);
    catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
    breakerRecordFail(provider.id, 403, 0, false, bModel);
    return false;
  }
  if (lastStatus === 401 || lastStatus === 403 || lastStatus === 429 || lastStatus >= 500) {
    // ⚠ 2026-10-14：先判「该模型被下架」的 403。它同样会走到这里（账户池只剩一个账户时，
    // 一次 403 就把账户判失败 → 落到这个收尾），而旧实现写死空模型名 → **整家**冷却 30 分钟。
    // 实测 commandcode 退役 `ling-3.1-flash:free` 时，正文明确只针对该模型
    //（`permission_error` + "has been retired … pick inclusionai/ling-3.1-flash"），
    // 却把同家 deepseek-v4.1-flash / glm-5.3-flash 一起停了半小时。
    if (lastStatus === 403 && bModel && isModelRetired403(lastDetail)) {
      log(`provider ${provider.id} 的失败原因是"该模型已被上游下架/退役"（${maskSecrets(String(lastDetail || '')).slice(0, 90)}）`
        + ' → **只冷却该模型**，不连坐整家（该家对别的模型仍然正常）');
      catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
      breakerRecordFail(provider.id, 403, 0, false, bModel, lastDetail);
      return false;
    }
    catalogCache.set(provider.id, { models: null, ts: Date.now(), failed: true });
    // 走到这里是"该家**所有账户**都不行"（账户池耗尽）→ 与模型无关，显式传空模型名走供应商级
    breakerRecordFail(provider.id, lastStatus, 0, false, '', lastDetail);
  } else {
    // 未拿到可判定的上游状态码（如凭据解析失败、账户全部处于冷却而直接跳过）：
    // 该家这轮没被证明是坏的，但半开名额已占用 —— 交还名额，避免永久 half-open
    // （只交名额，不清失败计数：不能因为"没拿到可判定的状态码"就把这家连续失败的记录抹掉）。
    breakerReleaseSlot(provider.id, bModel);
  }
  return false;
}

// 诊断 dump（R8）：env DSH_GATEWAY_DUMP_BODY=<dir> 时，把每个 chat/messages 请求的
// 结构摘要落盘（不存明文 key；摘要里的样本先经 maskSecretTokens 打码再落盘），
// 用于定位上游敏感词拦截的触发特征。
// env DSH_GATEWAY_DUMP_FULL=1 时额外把完整请求体落盘（脱敏 key），用于取证真实请求。
// 审计修复（P3，本次）：目录内 gw-*.json 摘要同样受保留上限约束（旧版无清理策略 → 无界增长）；
// full-*.json 是用户显式开启 DSH_GATEWAY_DUMP_FULL 才产生的取证文件，不做自动删除。
function dumpBodyDigest(body, tag) {
  try {
    const dir = process.env.DSH_GATEWAY_DUMP_BODY;
    if (!dir) return;
    fs.mkdirSync(dir, { recursive: true });
    // Responses 协议（tag='responses'）没有 messages：input 才是"消息"（字符串 / item 数组）
    const items = Array.isArray(body && body.input) ? body.input
      : (Array.isArray(body && body.messages) ? body.messages : null);
    // 完整请求体（脱敏后落盘，供逐字节对比/取证——明文 key/长串经 maskSecretTokens 打码）
    if (process.env.DSH_GATEWAY_DUMP_FULL === '1' && body && (body.messages || body.input)) {
      const sanitized = { ...body };
      if (typeof sanitized.instructions === 'string') sanitized.instructions = maskSecretTokens(sanitized.instructions);
      if (typeof body.input === 'string') {
        sanitized.input = maskSecretTokens(body.input);
      } else if (Array.isArray(body.input)) {
        sanitized.input = body.input.map((it) => {
          if (!it || typeof it !== 'object' || Array.isArray(it)) return it;
          const n = { ...it };
          if (typeof n.content === 'string') n.content = maskSecretTokens(n.content);
          if (Array.isArray(n.content)) {
            n.content = n.content.map((b) =>
              (b && typeof b.text === 'string') ? { ...b, text: maskSecretTokens(b.text) } : b);
          }
          if (typeof n.output === 'string') n.output = maskSecretTokens(n.output);
          if (n.arguments) n.arguments = '<arguments>';   // 不落工具参数细节
          return n;
        });
      }
      if (Array.isArray(body.messages)) {
        sanitized.messages = body.messages.map((m) => {
          if (!m) return m;
          const n = { ...m };
          if (typeof n.content === 'string') n.content = maskSecretTokens(n.content);
          if (Array.isArray(n.content)) {
            n.content = n.content.map((b) =>
              (b && b.type === 'text' && typeof b.text === 'string')
                ? { ...b, text: maskSecretTokens(b.text) } : b);
          }
          if (n.tool_calls) n.tool_calls = '<tool_calls>';   // 不落工具参数细节
          return n;
        });
      }
      const fullF = path.join(dir, 'full-' + Date.now() + '-' + tag + '.json');
      fs.writeFileSync(fullF, JSON.stringify(sanitized), 'utf8');
      log(`[dump] 完整请求体(脱敏) -> ${fullF} (${(items || []).length} 条消息)`);
    }
    const digest = {
      at: localStamp(),
      tag,
      model: body && body.model,
      stream: !!(body && body.stream),
      // R4：Responses 用 reasoning.effort 表达推理档位（chat 用 reasoning_effort/thinking）
      reasoning_effort: (body && body.reasoning_effort) ?? (body && body.reasoning && body.reasoning.effort),
      thinking: body && body.thinking,
      previous_response_id: body && body.previous_response_id,
      hasTools: Array.isArray(body && body.tools) ? body.tools.length : 0,
      msgCount: items ? items.length : 0,
      // R10：记录消息结构取证（roles 空说明 role 字段缺失/结构异常）
      msg0Keys: (items && items[0]) ? Object.keys(items[0]) : [],
      msg0Role: (items && items[0]) ? items[0].role : undefined,
      msg0ContentType: (items && items[0] && items[0].content) ? (Array.isArray(items[0].content) ? 'array:' + items[0].content.length : typeof items[0].content) : (items && items[0] && typeof items[0].output === 'string' ? 'output:string' : undefined),
      msg0Sample: (items && items[0] && typeof items[0].content === 'string')
        ? maskSecretTokens(items[0].content).slice(0, 80)   // 审计修复：样本先打码（旧版可能落真密钥前缀）
        : undefined,
      roles: items
        ? items.slice(0, 50).map((m) => (m && (m.role || m.type)) || '?').join(',')
        : '',
      tools: Array.isArray(body && body.tools)
        ? body.tools.map((t) => (t && t.function && t.function.name) || '?').join(',')
        : '',
    };
    const f = path.join(dir, 'gw-' + Date.now() + '-' + tag + '.json');
    fs.writeFileSync(f, JSON.stringify(digest, null, 2), 'utf8');
    log(`[dump] 请求摘要 -> ${f}`);
    pruneDumpDir(dir, /^gw-.*\.json$/i, DUMP_KEEP_FILES);
  } catch (_) { /* dump 失败不影响服务 */ }
}

async function handleCompletion(cfg, req, res, body, upstreamPath, opts) {
  const responsesMode = !!(opts && opts.responses);          // POST /v1/responses
  const search = (opts && opts.search) || '';                // 查询串原样带给上游（?api-version= 等）
  dumpBodyDigest(body, responsesMode ? 'responses' : 'chat');   // R8：诊断用（env 控制）
  const model = body && body.model;
  if (!model) return json(res, 400, { error: { message: 'model is required' } });
  const reqStart = Date.now();   // 调用计时（T1 调用日志）
  const client = req.socket?.remoteAddress || 'local';
  const stream = !!(body && body.stream);
  const logCall = (via, status) =>
    log(`[call] ${model} ${via} status=${status} stream=${stream ? 1 : 0} dur=${Date.now() - reqStart}ms from=${client}${responsesMode ? ' proto=responses' : ''}`);

  const candidates = providersForModel(cfg, model);
  if (candidates.length === 0) {
    return json(res, 404, { error: { message: `no providers configured for model "${model}"` } });
  }

  // 1) 候选收敛（**配置列表为唯一权威**，见 selectCandidates）：
  //    只为"一个模型都没配"的 provider 探测上游目录 —— 配置齐全时请求路径上零探测
  //    （旧版对每个候选都探测，实测每次请求要多等 ~1.5s；而且探测结果会把
  //     "目录里有但其实不能服务"的供应商拉进候选，正是 2026-09-15 事故的来源）。
  const catalogResults = await Promise.all(candidates.map((p) => (needsCatalog(p)
    ? fetchCatalog(p, false, cfg.clientUA, effectiveClientProfile(cfg, p), cfg)
    : null)));
  let { eligible, reasons, tierSizes } = selectCandidates(candidates, catalogResults, model);
  // 多模态（2026-09-16）：请求里带图片时，只保留声明了图片能力的候选
  //（否则会被路由到纯文本家，上游报错或图片被忽略）
  const imgStats = imageBlockStats(body);
  // 审计修复（s07）：判定结果只算一次，路由过滤与模型映射共用（旧版每候选/每次 attempt 都重扫整个 messages）
  const hasImage = imgStats.total > 0;
  if (hasImage) {
    const vf = filterVisionCandidates(eligible, reasons, model);
    if (vf.dropped > 0) {
      log(`[route] ${model}: 请求含图片（本轮 ${imgStats.lastTurn} 张 / 历史 ${imgStats.history} 张）`
        + ` → 跳过未声明图片能力的 ${vf.dropped} 家`);
      eligible = vf.eligible;
      reasons = vf.reasons;
    }
  }
  const reasonsText = routeReasonsText(reasons);
  // 选路决策日志（2026-09-15 加）：**每次请求都记**——"为什么发给了这家"必须能在日志里
  // 直接看到（此前只在失败时才记原因，用户遇到"该走 A 却走了 B"时无从判断）。
  log(`[route] ${model}: ${eligible.length} 个候选（配置声明 ${tierSizes[0]} / 未配置按目录兜底 ${tierSizes[1]}）｜${reasonsText}`);

  // V1 防封：跳过熔断中的 provider（连续失败保护期，不发起上游请求）
  const breakerOpen = (p) => { if (breakerIsOpen(p.id, model)) { log(`skip ${p.id} (breaker open)`); return true; } return false; };
  const ordered = eligible.filter((p) => !breakerOpen(p));
  if (ordered.length === 0) {
    if (eligible.length === 0 && candidates.length > 0 && candidates.every((p) => breakerIsOpen(p.id, model))) {
      // 全部候选都熔断中（catalog 因熔断未探测 → 归属无法判定）：暂时状态 → 503 + 重试提示（R20）
      log(`[route] ${model}: 全部候选熔断，归属无法判定（${reasonsText}）`);
      logCall('breaker-all', 'fail');
      return json(res, 503, { error: { message: breakerAllMessage(candidates, model) } });
    }
    if (eligible.length === 0) {
      // 没有任何候选承载该模型：catalog 未收录 / models 列表不含 → 404 + 排查提示
      //（只回网关自身的判定码，不回显上游内容）
      log(`[route] ${model}: 无候选 provider（${reasonsText}）`);
      logCall('no-provider', 'fail');
      return json(res, 404, { error: {
        message: `model "${model}" is not offered by any configured provider — ${MODEL_NOT_OFFERED_HINT}`,
        details: routeReasonsDetail(reasons),
      } });
    }
    // 候选存在但全部处于熔断冷却：暂时状态 → 503 + 重试提示（R20）
    log(`[route] ${model}: 候选全部熔断（${reasonsText}）`);
    logCall('breaker-all', 'fail');
    return json(res, 503, { error: { message: breakerAllMessage(eligible, model) } });
  }

  // 路由模式（S1）：
  //  - 缺省 / "failover"：主备——固定从候选头开始尝试，失败切下一家（传统行为）；
  //    候选顺序 = priority 升序、同级按配置数组顺序（见 providersForModel）
  //  - "round-robin"：轮询——同一模型每次请求从不同起点开始，流量分摊到各家；失败同样切下一家
  let tryOrder = ordered;
  // 2026-10-15：本轮的"确定性 4xx"记忆（见下方 `out.deterministic4xx` 分支）。
  // 只有全部候选都失败时才用它回客户端 —— 它比泛化的 503 更有诊断价值。
  let lastDeterministic4xx = null;
  if (cfg.routing === 'round-robin' && ordered.length > 1) {
    // 审计修复（P3）：rrCounters 的 key 是**客户端可控**的 model 字符串——无界增长。
    // 加一个粗粒度上限（超限即整体重置，轮询起点偏差可忽略）。
    if (rrCounters.size > 1000) rrCounters.clear();
    let n = rrCounters.get(model) || 0;
    rrCounters.set(model, n + 1);
    const start = n % ordered.length;
    if (start > 0) tryOrder = [...ordered.slice(start), ...ordered.slice(0, start)];
  }
  // Responses 有状态：多轮请求（previous_response_id）必须回到持有该上下文的原供应商，
  // 否则上游不认识这个 id（404）或上下文丢失。命中亲和表 → 提到尝试序列最前（其余仍可 failover）。
  if (responsesMode && typeof body.previous_response_id === 'string' && body.previous_response_id) {
    const owner = affinityGet(body.previous_response_id);
    if (owner) {
      const i = tryOrder.findIndex((x) => x.id === owner);
      if (i > 0) {
        tryOrder = [tryOrder[i], ...tryOrder.slice(0, i), ...tryOrder.slice(i + 1)];
        log(`responses affinity: previous_response_id ${body.previous_response_id} → ${owner} 优先`);
      } else if (i < 0) {
        log(`responses affinity: previous_response_id 属于 ${owner}，但它不是 "${model}" 的候选 → 忽略`);
      }
    }
  }
  // 会话亲和（缓存友好）：同一会话优先回到上次成功的那家。
  // Anthropic 的 prompt cache 绑定在上游账号上 —— 反复换家 = 缓存永远命中不了 = 成本翻几倍。
  // 与上面 Responses 亲和的区别：那条是"必须回去"（否则 404），这条只是"优先回去"，
  // 命中不了就照常按 priority 走，**不改变任何失败语义**。
  const sessKey = sessionAffinityEnabled(cfg) ? sessionKeyOf(body, req) : null;
  if (sessKey) {
    const owner = sessionAffinityGet(sessKey);
    if (owner) {
      const i = tryOrder.findIndex((x) => x.id === owner);
      if (i > 0) {
        tryOrder = [tryOrder[i], ...tryOrder.slice(0, i), ...tryOrder.slice(i + 1)];
        log(`[route] ${model}: 会话亲和 → ${owner} 提到首位（缓存热度；失败仍照常 failover）`);
      } else if (i < 0) {
        // 上次成功的那家这次不在候选里（被停用 / 不再声明该模型）→ 本轮重新学习即可
        log(`[route] ${model}: 会话亲和的 ${owner} 已不在候选中 → 本轮重新选路`);
      }
    }
  }
  // ── 整体预算（2026-10-17）：见 requestBudgetMs 上方的事故说明 ──
  //
  // 逐个候选的 timeoutMs 会**串行累加**（deepseek-v4.1-flash 7 个候选合计 405 秒，
  // claude-haiku-5-5 合计 260 秒），而客户端自己的超时（Claude Code 约 60–120 秒）先到 ——
  // 客户端断开后，后面所有候选的尝试都是白费的。所以这里设一个总闸：
  // 超出预算就**不再开始新的候选**，把已有的最好结果/失败如实回给客户端。
  const budgetMs = requestBudgetMs(cfg);
  const deadline = reqStart + budgetMs;
  let budgetExhausted = false;
  // 实际**开始过**的候选数（不是"轮到第几个"）：有候选会被 skip（熔断/体积超限），
  // 两者不同。报错文案里说"试了 N 家"必须用这个真值，否则会误导用户。
  let triedCount = 0;
  // 本轮是否见过"上游 5xx + 空 body"（2026-12-03）：由 forward 在 opts.emptyBodyTracker 里落笔，
  // 全部候选失败时用它给出可诊断的 503 文案（见 emptyBodyFailure）。
  const emptyBodyTracker = {};

  // ── roomy（2026-10-25，吸收自 magpie `fallback.go`）──
  // 候选里的窗口差距是真实存在的：同一个 deepseek-v4.1-flash，免费档常见 128K~200K，
  // 订阅/中转常见 1M。请求带 40 万 token 的对话时，按 priority 先问免费档 = 一次必然失败的往返
  // （白等一次超时、还可能被记一次失败）。这里把"声明窗口装不下"的候选**排到最后**（不删除）。
  // 位置在亲和之后：亲和表达的是"必须/最好回这家"，语义强于体积，且被移动的候选本来也装不下。
  if (ACTIVE_ROOMY) {
    const rm = roomyOrder(tryOrder, model, body);
    if (rm) {
      tryOrder = rm.order;
      guardStats.roomy += 1;
      log(`[route] ${model}: 约 ${rm.est} tokens，装不下的候选排到最后：${rm.moved.join('、')}`
        + '（不删除 —— 全都失败时仍会轮到它们）');
    }
  }
  // 2026-10-29：先前明确回过"这家不提供该模型"的候选**排到最后**（同样不删除）。
  // 位置在 roomy 之后：两种降级理由各自独立，谁先谁后都不改变"好候选先上场"这个性质。
  tryOrder = demoteNotOffered(tryOrder, model);

  // ── tool_loop（2026-10-25，吸收自 magpie `tool_loop.go`）──
  // 死循环的证据**已经在请求体里**：agent 每一轮都把整段对话重发一遍，
  // 所以"连续 8 轮一模一样的工具调用 + 一样的输出"在发上游之前就看得见。
  // 现场（magpie 实测）：Codex 在 WorkBuddy 上半小时读同一段代码 308 次、当晚白烧 537 credits。
  // 处置是**本地作答**：既不烧钱，也不会让 agent 卡在一个永远不会变化的观察上。
  // ⚠ 例外（审计修复 s06）：`previous_response_id` 有状态模式下 body 里只有本轮增量，
  // 历史不在请求体内 → 本守卫判不出来（见下方一次性提示日志）。
  if (ACTIVE_TOOL_LOOP) {
    const wire = responsesMode ? 'openai-responses' : 'openai-chat';
    const loop = detectToolLoop(body, wire);
    if (loop) {
      const text = toolLoopNotice(loop);
      guardStats.toolLoop += 1;
      log(`[loop] ${model}: 工具死循环 —— 连续 ${loop.repeats} 轮相同调用（${loop.names.filter(Boolean).slice(0, 3).join('、')}）`
        + '→ 本地作答，不发给任何上游');
      recordUsage({
        model, provider: '(local)', endpoint: '/v1/' + (responsesMode ? 'responses' : 'chat/completions'),
        status: 'ok', durMs: Date.now() - reqStart, inTok: 0, outTok: estimateTokens(text),
      });
      logCall('local-loop', 'ok');
      if (stream) return serveLocalAnswer(res, wire, model, text);
      return json(res, 200, localWholeBody(wire, model, text));
    }
    // 审计修复（s06）：previous_response_id 有状态模式下 body.input 只有本轮增量，
    // toolExchanges 拿不到"调用 + 结果"配对 → 这里恒判不出死循环，且此前**完全无声**。
    // 无法可靠判定时至少留一条可发现的日志（同一 response.id 只记一次，防刷屏）。
    if (responsesMode && typeof body.previous_response_id === 'string' && body.previous_response_id
      && toolExchanges(body, 'openai-responses').length === 0) {
      const rid = body.previous_response_id;
      if (!loopUndetectableLogged.has(rid)) {
        if (loopUndetectableLogged.size >= 256) loopUndetectableLogged.clear();
        loopUndetectableLogged.add(rid);
        log('[loop] previous_response_id 模式：本轮 body 只有增量条目，死循环无法判定'
          + '（如需保护请关闭有状态模式或把历史放进 input）');
      }
    }
  }

  for (const p of tryOrder) {
    // 进每个候选**之前**检查总预算。用 >= 而不是 >：刚好用满也不再开新的一家 ——
    // 新开一家最坏还要等它自己的 timeoutMs，那必然超出客户端耐心。
    if (Date.now() >= deadline) {
      budgetExhausted = true;
      log(`failover 总预算 ${Math.round(budgetMs / 1000)}s 已用尽（已试 ${triedCount}/${tryOrder.length} 家）`
        + `→ 不再开始新的候选，立刻收口（客户端早已超时的话，继续试是没人听的）`);
      break;
    }
    triedCount++;
    // 模型映射：把逻辑名换成该供应商的上游真实 ID（未声明映射 → 原样透传）；
    // 带图片时优先选声明了 vision 的那条上游 ID（见 upstreamIdFor）
    const attemptBody = bodyForProvider(body, p, model, hasImage);
    const upModel = attemptBody.model;
    log(`try ${p.id} for ${model}${upModel !== model ? ' → ' + upModel : ''}`);
    // 透传 dsh 原始请求标识（K1 防屏蔽）/ 仿真模式（V2: clientProfile）：clientHeaders = req.headers
    // Responses：记录 response.id → provider 亲和（后续 GET/DELETE/cancel/input_items 与多轮都靠它）
    let sniffed = false;
    // ── 协议矩阵：这家上游对这个模型说的是哪条线协议？──
    // 逐模型优先（`models: [{id, as, api}]`），其次供应商级 `protocol`，都没有就跟随客户端。
    // 同协议 → 完全走原来的透传路径（一个字节都不多绕）；不同协议 → 翻译请求体 + 换上游路径，
    // 并把 matrix 传给 forward，由它把响应翻回客户端的形状。
    const clientWire = responsesMode ? 'openai-responses' : 'openai-chat';
    const upWire = resolveUpstreamWire(p, model, hasImage) || clientWire;
    const translating = upWire !== clientWire;
    let sendBody = attemptBody;
    let sendPath = upstreamPath.replace(/^\/v1/, '');
    if (translating) {
      sendBody = translateMatrixRequest(attemptBody, clientWire, upWire, p);
      sendPath = upstreamPathOfWire(upWire);
      log(`try ${p.id} for ${model} [matrix ${clientWire} → ${upWire}]`);
    }
    const fwdOpts = Object.assign(
      translating
      // ⚠ 翻译后**不能**再传 responses:true —— 那会让 forward 按 Responses 形状去处理
      // 一个已经变成别的协议的请求体（实测会在 translateResponsesBody 里把 input 拍平）。
      ? { matrix: {
        clientWire,
        upstreamWire: upWire,
        model,
        inputTokens: estimateTokens(JSON.stringify((attemptBody && (attemptBody.messages || attemptBody.input)) || '')),
        clientStream: stream,
      } }
      : (responsesMode ? {
        responses: true,
        onSniff: (text) => {
          if (sniffed) return true;
          const id = sniffResponseId(text);
          if (!id) return false;
          sniffed = true;
          affinitySet(id, p.id);
          log(`responses affinity: ${id} → ${p.id}`);
          return true;
        },
      } : {}),
      // 把"预算剩余 ÷ 剩余候选数"传给 forward：见 effectiveTimeoutMs 的事故说明。
      // 只压"剩余预算"会让第一个慢候选独占几乎全部预算（实测 amd 一家吃掉 66 秒，
      // 导致后面本可成功的 commandcode 没机会上场）。
      {
        remainingBudgetMs: Math.max(0, deadline - Date.now()),
        remainingCandidates: tryOrder.length - tryOrder.indexOf(p),
        // 空 body 5xx 的标记出口（见 emptyBodyFailure）：forward 直接写这个对象
        emptyBodyTracker,
      },
    );
    const out = await forwardWithAccounts(p, sendPath + search, passthroughHeaders(req.headers, p.apiKey, cfg.clientUA, effectiveClientProfile(cfg, p), cfg), sendBody, res, fwdOpts);
    if (out === true) {
      log(`served ${model} via ${viaTag(p.id)}`);
      // 成功即自愈：这家其实服务得了该模型 → 撤掉"不提供该模型"的记忆（2026-10-29）。
      clearModelNotOffered(p.id, model);
      // 会话亲和记档：记的是**实际成功的那家**（可能是 failover 之后的一家），
      // 下一轮就优先回到它 —— 缓存热度跟着真实服务方走，而不是跟着配置优先级走。
      if (sessKey) sessionAffinitySet(sessKey, p.id);
      logCall(`via=${viaTag(p.id)}`, 'ok');
      return;
    }
    // 审计修复（P1，本次）：确定性 4xx → 立即终止 failover，按映射后的状态码回复客户端
    if (out && out.stop) {
      log(`failover stopped (${model} via ${p.id} HTTP ${out.stop.upstreamStatus} → ${out.stop.status})`);
      logCall(`via=${viaTag(p.id)}`, 'fail:' + out.stop.status);
      // 矩阵分支会带 `reason`（例如"上游返回的不是 JSON"）—— 那种情况下
      // stopFailoverMessage 的"请求本身有问题"是**错的**文案，会把用户引向排查自己的请求。
      // 有 reason 就用 reason，并把上游状态附上。
      const msg = out.stop.reason
        ? `${out.stop.reason}（上游 ${p.id} 返回 HTTP ${out.stop.upstreamStatus}）`
        : stopFailoverMessage(p.id, model, out.stop.upstreamStatus);
      return json(res, out.stop.status, { error: { message: msg } });
    }
    // 2026-10-15（用户明确要求）：确定性 4xx 只**记住**，不终止 —— 继续走完剩余候选。
    //
    // 为什么不能就地终止：实测 commandcode 会对同一个模型、同一份请求**偶尔**回
    //   HTTP 400 {"error":{"message":"{\"message\":\"invalid request error trace_id: …\"}"}}
    // 而它是上游自己的抽风（前后各一次都 200）。旧实现就地 return 400 → 用户整轮任务被打死，
    // 而 amd / x666 / cline / nvidia / muyuan.do 一次都没被尝试。
    // 现在：先把错误记下来，继续 for；只有**全部候选都失败**时，才把最后那个确定性 4xx
    // 回给客户端（比泛化的 503 "all providers unavailable" 更有诊断价值）。
    if (out && out.deterministic4xx) {
      if (!lastDeterministic4xx) lastDeterministic4xx = { ...out.deterministic4xx, providerId: p.id };
      log(`upstream ${p.id} 确定性 4xx HTTP ${out.deterministic4xx.upstreamStatus}`
        + ` → 已记下并继续尝试其余候选（不终止本轮任务）`);
    }
    // R25（审计修复）：响应头已发出（流中途失败/客户端断开）→ failover 无意义，
    // 继续只会对剩余供应商重复计费/风控
    if (res.headersSent || res.destroyed) {
      logCall('stream-broken', 'fail');
      return;
    }
  }
  // 走完全部候选仍无一家成功。若期间见过"确定性 4xx"，优先回它 ——
  // 它比泛化的 503 更能说明问题（且与旧行为对客户端的状态码保持兼容）。
  if (lastDeterministic4xx) {
    log(`failover exhausted (${model})：全部候选失败，回最后一次确定性 4xx`
      + `（via ${lastDeterministic4xx.providerId} HTTP ${lastDeterministic4xx.upstreamStatus}`
      + ` → ${lastDeterministic4xx.status}）`);
    logCall(`via=${lastDeterministic4xx.providerId}`, 'fail:' + lastDeterministic4xx.status);
    return json(res, lastDeterministic4xx.status, {
      error: {
        message: stopFailoverMessage(lastDeterministic4xx.providerId, model, lastDeterministic4xx.upstreamStatus, {
          budgetExhausted, tried: triedCount, total: tryOrder.length, budgetMs,
          wireUnsupported: lastDeterministic4xx.wireUnsupported,
          wireHint: lastDeterministic4xx.wireHint,
        }),
      },
    });
  }
  logCall('all-providers', 'fail');
  // 预算用尽时的措辞必须与"所有家都不可用"区分开 —— 否则用户会去查供应商，
  // 而实际原因是"候选链太慢、预算先用完了"（诊断方向完全不同）。
  const budgetNote = budgetExhausted
    ? `（失败前已用尽 ${Math.round(budgetMs / 1000)} 秒总预算而提前收口：候选链太慢。`
      + `可调大网关配置的 requestBudgetMs，或检查各家 timeoutMs —— 客户端若已先超时，` +
      `再试下去也不会有人收到结果）`
    : '';
  // 空 body 的 5xx（2026-12-03）：这是最没有信息量的失败形态，必须单独说清
  //（`emptyBodyFailure` 的注释里有三类成因与各自的处置）。判据是"本轮至少有一家
  // 回了空体 5xx" —— 只要有过，多半就是这次失败的真正原因，值得占据文案首位。
  const emptyBodyNote = emptyBodyTracker.status
    ? ` —— ${emptyBodyFailure(emptyBodyTracker.status, hasImageRequest(body))}`
    : '';
  json(res, 503, {
    error: {
      message: `all providers for model "${model}" are unavailable`
        + (budgetExhausted ? ` —— 本轮在 ${Math.round(budgetMs / 1000)} 秒总预算内未成功，已提前停止尝试` : '')
        + emptyBodyNote
        + budgetNote,
    },
  });
}

/* ---------------- OpenAI Responses 协议：资源子路由（GET/DELETE/cancel/input_items） ----------------
 * Responses 是**有状态**协议：response 对象只存在于创建它的那家上游。客户端（Codex、OpenAI
 * SDK、dsh 的 responses 模式）在 POST 之后会用 response.id 继续操作：
 *   GET    /v1/responses/{id}               取回响应对象
 *   GET    /v1/responses/{id}/input_items   取回输入条目（分页 ?limit=&after=&order=）
 *   DELETE /v1/responses/{id}               删除
 *   POST   /v1/responses/{id}/cancel        取消进行中的响应
 * 旧版这些路径全部落到 `404 unsupported route`（网关只认 POST /v1/responses）——
 * 客户端表现为"会话无法恢复/取消无效"，而 Codex 这类客户端会真的用到它们。
 *
 * 路由规则：
 *   ① 亲和表命中（本进程创建过）→ 只发原供应商（唯一持有该资源的家）；失败不再猜别家；
 *   ② 未知 id（网关重启后、或别的实例创建）→ **只读**操作（GET/input_items）按 priority
 *      逐家试探：每家对不属于自己的 id 都回 404，换家无副作用；**写**操作（DELETE/cancel）
 *      不猜，直接 404——避免把删除/取消误发给无关供应商；
 *   ③ 查询串原样透传；上游 JSON 响应原样回传（含状态码）。
 */
async function handleResponsesResource(cfg, req, res, url, tail) {
  const segs = String(tail || '').split('/').filter((s) => s !== '');
  const rawId = segs[0] || '';
  const action = segs[1] || '';
  if (!rawId) return json(res, 404, { error: { message: `unsupported route ${url.pathname}` } });
  let id;
  try { id = decodeURIComponent(rawId); } catch { id = rawId; }   // 畸形百分号编码 → 原样
  const method = req.method;
  const base = '/responses/' + encodeURIComponent(id);
  let upstreamPath = null;
  if (method === 'GET' && !action) upstreamPath = base;
  else if (method === 'GET' && action === 'input_items') upstreamPath = base + '/input_items';
  else if (method === 'DELETE' && !action) upstreamPath = base;
  else if (method === 'POST' && action === 'cancel') upstreamPath = base + '/cancel';
  if (!upstreamPath) {
    return json(res, 404, { error: { message: `unsupported route ${url.pathname}` } });
  }
  // cancel 可能带 body（通常为空）：读完丢弃，避免 keep-alive 下未消费的请求体影响连接
  if (method === 'POST') {
    try { await bodyOf(req); } catch (e) { return replyBodyError(res, req, e, false); }
  }

  const readOnly = method === 'GET';
  // 候选供应商：与模型路由一致，按 priority 升序、同级按配置数组顺序（见 providersForModel）
  const enabled = (cfg.providers || []).filter((p) => p && p.enabled !== false);
  let targets = null;
  const owner = affinityGet(id);
  if (owner) {
    const p = enabled.find((x) => x.id === owner);
    if (p) targets = [p];
    else log(`responses ${method} ${id}: 亲和供应商 ${owner} 已不在配置中，改走探测`);
  }
  if (!targets) {
    if (!readOnly) {
      log(`responses ${method} ${id}: 未知 id 且为写操作 → 不试探供应商（避免误删/误取消别家资源）`);
      return json(res, 404, { error: {
        message: `response "${id}" is not known to this gateway instance; `
          + `refusing to guess which provider owns it for ${method} (re-create it via POST /v1/responses)`,
      } });
    }
    targets = enabled;
  }
  if (targets.length === 0) {
    return json(res, 404, { error: { message: 'no providers configured' } });
  }

  const reqStart = Date.now();
  const client = req.socket?.remoteAddress || 'local';
  const callLog = (via, status) =>
    log(`[call] responses ${method} ${id} ${via} status=${status} dur=${Date.now() - reqStart}ms from=${client} proto=responses`);
  const upPath = upstreamPath + (url.search || '');
  // 上游"故障"（≠ 资源不存在）：502=上游不可用/报错，503=熔断冷却中。
  // 关键点：不能回 404 —— 那等于告诉客户端"response 已被删除"（客户端会丢弃上下文）。
  let failStatus = 0;
  let upstreamNote = '';
  let sawNotFound = false;      // 上游确实回了 404（资源/路由不存在）
  let sawRouteMissing = false;  // 其中至少一家是"整条子路由没实现"（供应商能力缺失）
  for (const p of targets) {
    if (breakerIsOpen(p.id)) {
      log(`skip ${p.id} (breaker open)`);
      if (owner) { failStatus = 503; upstreamNote = 'provider in breaker cooldown'; }
      continue;
    }
    const out = await forward(p, upPath, passthroughHeaders(req.headers, p.apiKey, cfg.clientUA, effectiveClientProfile(cfg, p), cfg), null, res, { raw: true, method });
    if (out === true) {
      callLog(`via=${p.id}`, 'ok');
      return;
    }
    if (out && out.stop) {   // 确定性 4xx（400/413/422/404…）：请求本身有问题，不再换家
      callLog(`via=${p.id}`, 'fail:' + out.stop.status);
      // 注意：不能复用 stopFailoverMessage——那句文案是"模型"语境（model "…"），
      // 而这里的主语是 response 资源，照抄会把 response id 说成模型名，越看越糊涂。
      return json(res, out.stop.status, { error: {
        message: `provider "${p.id}" rejected ${method} /v1/responses/{id} with HTTP ${out.stop.upstreamStatus} — `
          + 'the request itself was rejected upstream (e.g. the response already completed / is not cancellable, '
          + 'or the provider validates this endpoint differently); see the gateway log for the upstream detail.',
      } });
    }
    if (out && out.notFound) {
      sawNotFound = true;
      if (out.routeMissing) sawRouteMissing = true;
    }
    if (out && out.retryable !== undefined) {
      failStatus = 502;
      upstreamNote = out.retryable ? 'upstream HTTP ' + out.retryable : 'upstream request failed';
    }
    if (res.headersSent || res.destroyed) { callLog('stream-broken', 'fail'); return; }
  }
  if (failStatus) {
    callLog(owner ? 'owner-unavailable' : 'probe-unavailable', 'fail:' + failStatus);
    return json(res, failStatus, { error: {
      message: `provider unavailable while handling response "${id}" (${upstreamNote}); the resource is not necessarily gone — retry shortly`,
    } });
  }
  callLog((owner ? 'owner-miss' : 'probe-miss') + (sawRouteMissing ? '/route-missing' : ''), 'fail');
  const ep = `${method} /v1/responses/{id}${upstreamPath.endsWith('/input_items') ? '/input_items' : (upstreamPath.endsWith('/cancel') ? '/cancel' : '')}`;
  const routeHint = sawRouteMissing
    ? ` — the provider does not implement the Responses resource endpoint "${ep}" `
      + '(many new-api/one-api style gateways only support response creation via POST /v1/responses); '
      + 'this is a provider capability limit, not a deletion'
    : (owner ? ` (owner ${owner} returned no such resource — it may have expired or been deleted)` : '');
  json(res, 404, { error: {
    message: `response "${id}" was not found on any configured provider` + routeHint,
  } });
}

/**
 * T5：Anthropic Messages 协议（Claude Code 等客户端）。
 * - 端点 POST /v1/messages，鉴权 x-api-key（authorized() 已支持）
 * - 转发到上游 {upstreamBase}/messages（agentrouter 等的 Anthropic 端点与 OpenAI 同享 /v1 前缀）
 * - 响应（JSON/SSE）原样透传——上游本身输出 Anthropic 格式
 * - 模型名清洗：Claude Code 选择器会显示 "glm-5.3[1m]" 这类带 [标记] 的名字，
 *   匹配与转发时剥离 [xxx] 后缀（T5 宽容匹配）
 */
async function handleMessages(cfg, req, res, body) {
  dumpBodyDigest(body, 'messages');   // R8/R10：诊断 dump（env 控制）
  const rawModel = body && body.model;
  if (!rawModel) return json(res, 400, { type: 'error', error: { type: 'invalid_request_error', message: 'model is required' } });
  const model = String(rawModel).replace(/\[[^\]]*\]\s*$/, '').trim() || String(rawModel);
  if (model !== String(rawModel)) log(`model name cleaned: "${rawModel}" -> "${model}"`);

  const reqStart = Date.now();
  const client = req.socket?.remoteAddress || 'local';
  const stream = !!(body && body.stream);
  const logCall = (via, status) =>
    log(`[call] ${model} ${via} status=${status} stream=${stream ? 1 : 0} dur=${Date.now() - reqStart}ms from=${client} proto=anthropic`);

  // body.model 替换为清洗后的名字（上游按真实模型 ID 路由）
  // R9：Anthropic content blocks 的 text 字段同样做密钥打码（与 OpenAI 路径一致）
  let outBody;
  if (body && Array.isArray(body.messages)) {
    let changed = false;
    const msgs = body.messages.map((m) => {
      if (!m) return m;
      // content 为字符串
      if (typeof m.content === 'string') {
        const d = maskSecretTokens(m.content);
        if (d !== m.content) { changed = true; return { ...m, content: d }; }
        return m;
      }
      // content 为 blocks 数组（[{type:'text',text:'…'}]）
      if (Array.isArray(m.content)) {
        let bc = false;
        const blocks = m.content.map((b) => {
          if (b && b.type === 'text' && typeof b.text === 'string') {
            const d = maskSecretTokens(b.text);
            if (d !== b.text) { bc = true; return { ...b, text: d }; }
          }
          return b;
        });
        if (bc) { changed = true; return { ...m, content: blocks }; }
      }
      return m;
    });
    outBody = changed ? { ...body, messages: msgs, model } : { ...body, model };
  } else {
    outBody = { ...body, model };
  }

  const candidates = providersForModel(cfg, model);
  if (candidates.length === 0) {
    logCall('no-provider', 'fail');
    return json(res, 404, { type: 'error', error: { type: 'invalid_request_error', message: `model "${model}" is not configured on this gateway` } });
  }

  // 候选收敛（**配置列表为唯一权威**，见 selectCandidates）：只探测"没配模型"的 provider
  const catalogResults = await Promise.all(candidates.map((p) => (needsCatalog(p)
    ? fetchCatalog(p, false, cfg.clientUA, effectiveClientProfile(cfg, p), cfg)
    : null)));
  let { eligible, reasons, tierSizes } = selectCandidates(candidates, catalogResults, model);
  // 多模态（2026-09-16）：请求里带图片时，只保留声明了图片能力的候选
  const imgStats = imageBlockStats(body);
  // 审计修复（s07）：判定结果只算一次，路由过滤与模型映射共用（旧版每候选/每次 attempt 都重扫整个 messages）
  const hasImage = imgStats.total > 0;
  if (hasImage) {
    const vf = filterVisionCandidates(eligible, reasons, model);
    if (vf.dropped > 0) {
      log(`[route] ${model}: 请求含图片（本轮 ${imgStats.lastTurn} 张 / 历史 ${imgStats.history} 张）`
        + ` → 跳过未声明图片能力的 ${vf.dropped} 家`);
      eligible = vf.eligible;
      reasons = vf.reasons;
    }
  }
  const reasonsText = routeReasonsText(reasons);
  // 选路决策日志（2026-09-15 加）：**每次请求都记**——"为什么发给了这家"必须能在日志里
  // 直接看到（此前只在失败时才记原因，用户遇到"该走 A 却走了 B"时无从判断）。
  log(`[route] ${model}: ${eligible.length} 个候选（配置声明 ${tierSizes[0]} / 未配置按目录兜底 ${tierSizes[1]}）｜${reasonsText}`);

  // V1 防封：跳过熔断中的 provider（连续失败保护期，不发起上游请求）
  const breakerOpen = (p) => { if (breakerIsOpen(p.id, model)) { log(`skip ${p.id} (breaker open)`); return true; } return false; };
  const ordered = eligible.filter((p) => !breakerOpen(p));
  if (ordered.length === 0) {
    if (eligible.length === 0 && candidates.length > 0 && candidates.every((p) => breakerIsOpen(p.id, model))) {
      // 全部候选都熔断中（catalog 因熔断未探测 → 归属无法判定）：暂时状态 → 503（R20），不再误报 404
      log(`[route] ${model}: 全部候选熔断，归属无法判定（${reasonsText}）`);
      logCall('breaker-all', 'fail');
      return json(res, 503, { type: 'error', error: { type: 'api_error', message: breakerAllMessage(candidates, model) } });
    }
    if (eligible.length === 0) {
      // catalog 未收录且 models 列表不含 → 404 + 排查提示（只回网关自身的判定码，不回显上游内容）
      log(`[route] ${model}: 无候选 provider（${reasonsText}）`);
      logCall('no-provider', 'fail');
      return json(res, 404, { type: 'error', error: {
        type: 'invalid_request_error',
        message: `model "${model}" is not offered by any configured provider — ${MODEL_NOT_OFFERED_HINT}`,
        details: routeReasonsDetail(reasons),
      } });
    }
    // 候选存在但全部处于熔断冷却：暂时状态 → 503（R20）
    log(`[route] ${model}: 候选全部熔断（${reasonsText}）`);
    logCall('breaker-all', 'fail');
    return json(res, 503, { type: 'error', error: { type: 'api_error', message: breakerAllMessage(eligible, model) } });
  }

  let tryOrder = ordered;
  // 2026-10-15：本轮的"确定性 4xx"记忆（见下方 `out.deterministic4xx` 分支）。
  // 只有全部候选都失败时才用它回客户端 —— 它比泛化的 503 更有诊断价值。
  let lastDeterministic4xx = null;
  if (cfg.routing === 'round-robin' && ordered.length > 1) {
    // 审计修复（P3）：rrCounters 的 key 是**客户端可控**的 model 字符串——无界增长。
    // 加一个粗粒度上限（超限即整体重置，轮询起点偏差可忽略）。
    if (rrCounters.size > 1000) rrCounters.clear();
    let n = rrCounters.get(model) || 0;
    rrCounters.set(model, n + 1);
    const start = n % ordered.length;
    if (start > 0) tryOrder = [...ordered.slice(start), ...ordered.slice(0, start)];
  }

  // 会话亲和（缓存友好）：与 handleCompletion 同一套语义（2026-11 审计 s03-①：这条路径
  // 原来完全没接亲和，于是 Claude Code / DSH 最常走的 /v1/messages 永远命中不了上游缓存）。
  // ⚠ 必须传**打码前**的原始 body：亲和键由 system + 首条用户消息哈希而成，
  //   用 outBody 会让同一段对话在"含密钥"与"不含密钥"两轮之间换键。
  // 位置在 roomy 之前：与 handleCompletion 的"亲和 → roomy"顺序一致，
  // 且亲和表达的是"最好回这家"，语义强于体积。
  const sessKey = sessionAffinityEnabled(cfg) ? sessionKeyOf(body, req) : null;
  if (sessKey) {
    const owner = sessionAffinityGet(sessKey);
    if (owner) {
      const i = tryOrder.findIndex((x) => x.id === owner);
      if (i > 0) {
        tryOrder = [tryOrder[i], ...tryOrder.slice(0, i), ...tryOrder.slice(i + 1)];
        log(`[route] ${model}: 会话亲和 → ${owner} 提到首位（缓存热度；失败仍照常 failover）`);
      } else if (i < 0) {
        // 上次成功的那家这次不在候选里（被停用 / 不再声明该模型）→ 本轮重新学习即可
        log(`[route] ${model}: 会话亲和的 ${owner} 已不在候选中 → 本轮重新选路`);
      }
    }
  }

  // ── 整体预算（2026-10-17）：见 requestBudgetMs 上方的事故说明 ──
  //
  // ⚠ 这条路径（/v1/messages）正是 **Claude Code / DSH 最常走的**，
  //   也是用户报 "Gateway was unreachable: aborted due to timeout" 的那条。
  //   实测 claude-haiku-5-5 三个候选的超时预算合计 260 秒、deepseek-v4.1-flash 七个合计 405 秒，
  //   而客户端自己的超时约 60–120 秒 —— 客户端先断开，后面试的都是白费。
  const budgetMs = requestBudgetMs(cfg);
  const deadline = reqStart + budgetMs;
  let budgetExhausted = false;
  // 实际**开始过**的候选数（不是"轮到第几个"）—— 见 handleCompletion 里同名变量说明。
  let triedCount = 0;

  // ── roomy / tool_loop（2026-10-25，吸收自 magpie）──
  // 与 handleCompletion 同一套判据，但这里是 **Anthropic 客户端协议**，
  // 所以本地作答必须写成 Anthropic 的 message 形状（见 localWholeBody）。
  // ⚠ 本项目老坑：同一判定在两条路径各写一份，改一处必须同时改另一处。
  if (ACTIVE_ROOMY) {
    const rm = roomyOrder(tryOrder, model, outBody);
    if (rm) {
      tryOrder = rm.order;
      guardStats.roomy += 1;
      log(`[route] ${model}: 约 ${rm.est} tokens，装不下的候选排到最后：${rm.moved.join('、')}`
        + '（不删除 —— 全都失败时仍会轮到它们）');
    }
  }
  // 2026-10-29：先前明确回过"这家不提供该模型"的候选**排到最后**（不删除，见 demoteNotOffered）。
  // ⚠ 与 handleCompletion 同一处逻辑，改一处必须同时改另一处（本项目老坑）。
  tryOrder = demoteNotOffered(tryOrder, model);
  if (ACTIVE_TOOL_LOOP) {
    const loop = detectToolLoop(outBody, 'anthropic-messages');
    if (loop) {
      const text = toolLoopNotice(loop);
      guardStats.toolLoop += 1;
      log(`[loop] ${model}: 工具死循环 —— 连续 ${loop.repeats} 轮相同调用（${loop.names.filter(Boolean).slice(0, 3).join('、')}）`
        + '→ 本地作答，不发给任何上游（anthropic 路径）');
      recordUsage({
        model, provider: '(local)', endpoint: '/v1/messages',
        status: 'ok', durMs: Date.now() - reqStart, inTok: 0, outTok: estimateTokens(text),
      });
      logCall('local-loop', 'ok');
      if (stream) return serveLocalAnswer(res, 'anthropic-messages', model, text);
      return json(res, 200, localWholeBody('anthropic-messages', model, text));
    }
  }

  for (const p of tryOrder) {
    if (Date.now() >= deadline) {
      budgetExhausted = true;
      log(`failover 总预算 ${Math.round(budgetMs / 1000)}s 已用尽（已试 ${triedCount}/${tryOrder.length} 家）`
        + `→ 不再开始新的候选，立刻收口（anthropic 路径）`);
      break;
    }
    triedCount++;
    // 模型映射：逻辑名 → 该供应商的上游真实 ID（Anthropic 路径同样处理）；
    // 带图片时优先选声明了 vision 的那条上游 ID（见 upstreamIdFor）
    const attemptBody = bodyForProvider(outBody, p, model, hasImage);
    const upModel = attemptBody.model;
    // 上游线协议：**逐模型 `api`** → 供应商 `protocol` → 跟随客户端（即 Anthropic 直通）。
    // 逐模型这一层是协议矩阵的前提：同一个供应商里不同模型可能分属不同协议
    //（实测 opencode-go：29 个 chat + 2 个 anthropic + 4 个 responses）。
    const upWire = resolveUpstreamWire(p, model, hasImage) || 'anthropic-messages';
    const toOpenAI = upWire === 'openai-chat';
    const toResponses = upWire === 'openai-responses';
    // 日志措辞刻意保持原样：直通时仍是 `(anthropic)`，只有真的跨协议才加 `→xxx`。
    // 已有用例与用户的排查习惯都建立在这行日志上，措辞churn 没有收益。
    const wireLabel = toOpenAI ? 'anthropic→openai' : (toResponses ? 'anthropic→responses' : 'anthropic');
    log(`try ${p.id} for ${model} (${wireLabel})${upModel !== model ? ' → ' + upModel : ''}`);
    // 认证头按**上游协议**选：Anthropic 路径发 x-api-key，chat/responses 发 Bearer
    const baseHeaders = upstreamRequestHeaders(req.headers, p.apiKey, cfg.clientUA, !toOpenAI && !toResponses, effectiveClientProfile(cfg, p), cfg);
    // OpenCode 车道的动态会话头：**两条路径共用这一份 headers，就必须在这里补**
    //（只在 forward() 里补会让声明了 openai-chat 的那批模型全部 400 MissingSessionID）。
    applyOpencodeLaneHeaders(baseHeaders, attemptBody, p.id);
    let out;
    // 预算剩余 **÷ 剩余候选数** —— 见 effectiveTimeoutMs 的事故说明：只压剩余预算会让
    // 第一个慢候选独占几乎全部预算（实测 amd 一家吃 66 秒 → 后面本可成功的家没机会上场）。
    // 三个分支全都要传，漏一个那条路径就仍然会等满该家 timeoutMs。
    const budgetOpts = {
      remainingBudgetMs: Math.max(0, deadline - Date.now()),
      remainingCandidates: tryOrder.length - tryOrder.indexOf(p),
    };
    if (toResponses) {
      // 协议矩阵：Anthropic 客户端 ← Responses 上游。
      // 请求体 Anthropic→chat→Responses 在这里翻；响应由 forward 里的矩阵分支翻回 Anthropic
      //（客户端仍收到标准的 message_start / content_block_delta 事件序列）。
      out = await forwardWithAccounts(p, '/responses',
        baseHeaders,
        translateMatrixRequest(attemptBody, 'anthropic-messages', 'openai-responses', p),
        res,
        {
          ...budgetOpts,
          matrix: {
            clientWire: 'anthropic-messages',
            upstreamWire: 'openai-responses',
            model,
            inputTokens: estimateTokens(JSON.stringify(attemptBody.messages || '')),
            clientStream: !!body.stream,
          },
        });
    } else if (toOpenAI) {
      out = await forwardAnthropicViaOpenAI(p, baseHeaders, attemptBody, res, { ...budgetOpts });
    } else {
      out = await forwardWithAccounts(p, '/messages', baseHeaders, attemptBody, res, { ...budgetOpts });
    }
    if (out === true) {
      log(`served ${model} via ${viaTag(p.id)} (anthropic)`);
      // 成功即自愈：撤掉可能存在的"这家不提供该模型"记忆（2026-10-29）。
      clearModelNotOffered(p.id, model);
      // 写回会话亲和（与 handleCompletion 同一处语义）：下轮同会话优先回到这家。
      if (sessKey) sessionAffinitySet(sessKey, p.id);
      logCall(`via=${viaTag(p.id)}`, 'ok');
      return;
    }
    // 审计修复（P1，本次）：确定性 4xx → 立即终止 failover，按映射后的状态码回复客户端
    //（Anthropic 错误体形状：{type:'error',error:{type,message}}；不回显上游原文）
    if (out && out.stop) {
      log(`failover stopped (${model} via ${p.id} HTTP ${out.stop.upstreamStatus} → ${out.stop.status}, anthropic)`);
      logCall(`via=${viaTag(p.id)}`, 'fail:' + out.stop.status);
      return json(res, out.stop.status, { type: 'error', error: {
        // 与 handleCompletion 对齐：矩阵分支会带 `reason`（如"上游返回的不是 JSON"）。
        // 那种情况下 `stopFailoverMessage` 的"请求本身有问题"是**错的**文案 ——
        // 会把用户引向反复排查自己的请求，而真正的问题在上游前面的反代。
        type: out.stop.status >= 500 ? 'api_error' : 'invalid_request_error',
        message: out.stop.reason
          ? `${out.stop.reason}（上游 ${p.id} 返回 HTTP ${out.stop.upstreamStatus}）`
          : stopFailoverMessage(p.id, model, out.stop.upstreamStatus),
      } });
    }
    // 2026-10-15（用户明确要求）：确定性 4xx 只**记住**，不终止 —— 继续走完剩余候选。
    // 与 handleCompletion 同一处修正（详见那里的注释）：commandcode 的瞬时 400
    // 曾被当成"请求本身有错"而就地终止，用户整轮任务拿到 400 而死。
    // ⚠ 这条路是 Anthropic 客户端 → OpenAI 上游，**DSH 走得最多的那条**。
    if (out && out.deterministic4xx) {
      if (!lastDeterministic4xx) lastDeterministic4xx = { ...out.deterministic4xx, providerId: p.id };
      log(`upstream ${p.id} 确定性 4xx HTTP ${out.deterministic4xx.upstreamStatus}`
        + ` → 已记下并继续尝试其余候选（不终止本轮任务）`);
    }
    // R25（审计修复）：响应头已发出（流中途失败/客户端断开）→ failover 无意义
    if (res.headersSent || res.destroyed) {
      logCall('stream-broken', 'fail');
      return;
    }
  }
  // 走完全部候选仍无一家成功：见过确定性 4xx 就优先回它（与旧行为的状态码保持兼容）。
  if (lastDeterministic4xx) {
    log(`failover exhausted (${model})：全部候选失败，回最后一次确定性 4xx`
      + `（via ${lastDeterministic4xx.providerId} HTTP ${lastDeterministic4xx.upstreamStatus}`
      + ` → ${lastDeterministic4xx.status}, anthropic）`);
    logCall(`via=${lastDeterministic4xx.providerId}`, 'fail:' + lastDeterministic4xx.status);
    return json(res, lastDeterministic4xx.status, { type: 'error', error: {
      type: lastDeterministic4xx.status >= 500 ? 'api_error' : 'invalid_request_error',
      message: stopFailoverMessage(lastDeterministic4xx.providerId, model, lastDeterministic4xx.upstreamStatus, {
        budgetExhausted, tried: triedCount, total: tryOrder.length, budgetMs,
        wireUnsupported: lastDeterministic4xx.wireUnsupported,
        wireHint: lastDeterministic4xx.wireHint,
      }),
    } });
  }
  logCall('all-providers', 'fail');
  // 预算用尽 ≠ 所有家都坏了。两者诊断方向完全不同，措辞必须分开（见 requestBudgetMs 注释）。
  json(res, 503, { type: 'error', error: {
    type: 'api_error',
    message: budgetExhausted
      ? `all providers for model "${model}" failed within the ${Math.round(budgetMs / 1000)}s request budget`
        + ` —— the gateway stopped trying early instead of piling up per-provider timeouts`
        + ` (raise requestBudgetMs in the gateway config, or lower the slow providers' timeoutMs)`
      : `all providers for model "${model}" are unavailable`,
  } });
}

async function handleModels(cfg, req, res) {
  const seen = new Set();
  const rows = [];
  const push = (id, owner) => {
    const name = String(id || '').trim();
    if (!name || seen.has(name)) return;
    seen.add(name);
    // T5：同时携带 Anthropic 模型发现字段（display_name/type）——Claude Code 等
    // Anthropic 客户端可读；OpenAI 客户端忽略多余字段，互不影响
    rows.push({ id: name, object: 'model', created: Math.floor(Date.now() / 1000), owned_by: owner, type: 'model', display_name: name, created_at: new Date().toISOString() });
  };
  const providers = providersForModel(cfg).filter((p) => {
    // 门槛：没有凭据来源的家**不列模型**（见 providerHasCredential 的注释与实测依据）。
    // 列出去只会让用户选中一个必然 503 的模型 —— 比不显示更糟。
    if (providerHasCredential(p)) return true;
    log(`/v1/models 跳过 ${p.id}：没有任何凭据来源（未填 apiKey / apiKeys / accounts）`);
    return false;
  });
  // 1) 先列**配置里声明的逻辑模型名**（模型映射后，dsh 请求的是逻辑名，目录里可能根本没有它）
  for (const p of providers) for (const as of logicalModelNames(p)) push(as, p.id);
  // 2) 只对**一个模型都没配**的服务商补目录（配置列表是权威：配了就不看目录，
  //    否则会列出网关根本不会路由的模型——dsh 选中后才 404，体验更差）
  await Promise.all(providers.filter((p) => needsCatalog(p)).map((p) => fetchCatalog(p, false, cfg.clientUA, effectiveClientProfile(cfg, p), cfg)));
  for (const p of providers) {
    if (!needsCatalog(p)) continue;
    const entry = catalogCache.get(p.id);
    // 失败冷却期（models=null）或无缓存：跳过（R10：不能对 null models 迭代）
    if (!entry || !entry.models) continue;
    const alias = new Map(modelEntries(p).map((e) => [e.up, e.as]));
    for (const id of entry.models) push(alias.get(id) || id, p.id);
  }
  // 2026-09-16：按模型名排序输出（选择器/客户端列表不再杂乱无章；此前是"供应商配置顺序+去重"）
  rows.sort((a, b) => String(a.id).localeCompare(String(b.id), 'en', { numeric: true, sensitivity: 'base' }));
  json(res, 200, { object: 'list', data: rows });
}

/* ---------------- server ---------------- */
function trimSlash(u) { return u.replace(/\/+$/, ''); }

/**
 * 规范化供应商 baseURL（P1 修复）：
 * - 允许带 /v1（OpenAI SDK 惯例）或不带（用户常直接填域名）
 * - 不带时自动补 /v1；带其他后缀（如 /v1/chat/completions 误填）则收敛到 /v1
 * 返回以 /v1 结尾的 base（不含尾斜杠）
 */
function upstreamBase(baseURL) {
  let b = trimSlash(String(baseURL || ''));
  if (!b) return b;
  // ⚠ Codex 订阅后端**不能**补 `/v1`。
  //
  // 它的端点是 `https://chatgpt.com/backend-api/codex/responses`，路径里没有版本段。
  // 实测（2026-10-09）后端对此很严格：
  //   /backend-api/codex/responses     → 200 ✓
  //   /backend-api/codex/v1/responses  → 404
  //   /backend-api/v1/responses        → 404
  // 所以配置里 baseURL 写 `…/backend-api/codex`，这里原样返回，由 responses 协议拼上
  // `/responses` 得到正确路径。判据用 `/codex` 结尾 —— 足够窄，不会误伤普通供应商。
  if (/\/codex$/i.test(b)) return b;
  // 2026-09-16：泛化到任意 /vN —— WorkBuddy 的接口在 /v2（旧实现只认 /v1，会拼成 /v1/chat/completions）。
  // 带版本号（/v1、/v2…）→ 收敛到该版本；不带 → 补 /v1（OpenAI SDK 惯例，保持旧行为）。
  const m = b.match(/\/(v\d+)(?:\/.*)?$/i);
  if (m) return b.slice(0, b.length - m[0].length + m[1].length + 1);
  return b + '/v1';
}

function startServer(cfg) {
  // 2026-11 审计 s02-② 的告警半边：authorized() 已经把占位 Key 判伪（fail-closed），
  // 但那样用户只会看到"所有请求莫名 401" —— 必须在启动时**明说**原因。
  // 只告警、不拒绝启动：宿主首启会拿示例配置播种（其中就是该占位值），
  // 拒绝启动会让全新安装的网关永远起不来。网关照常起来供界面展示状态即可。
  {
    const k = typeof cfg.apiKey === 'string' ? cfg.apiKey.trim() : '';
    if (!k || PLACEHOLDER_UPSTREAM_KEYS.has(k.toLowerCase())) {
      const msg = (!k
        ? 'apiKey 未设置'
        : `apiKey 仍是示例占位值 ${k}`)
        + ' → 所有 /v1 请求都会返回 401（该值是公开的，不能作为网关口令）。'
        + '请编辑 ' + CONFIG_PATH + ' 里的 apiKey 后重启网关。';
      try { log('[auth] ' + msg); } catch (_) { /* 日志本身失败不影响启动 */ }
      try { console.error('[gateway] ' + msg); } catch (_) { /* 忽略 */ }
    }
  }
  // 工具数上限（见 trimToolsForUpstream 的说明）。顶层 `maxTools`：>0 启用裁剪、0 关闭、未设用缺省值。
  {
    const raw = Number(cfg && cfg.maxTools);
    ACTIVE_MAX_TOOLS = (cfg && cfg.maxTools !== undefined && Number.isFinite(raw) && raw > 0)
      ? Math.floor(raw) : DEFAULT_MAX_TOOLS;
    if (ACTIVE_MAX_TOOLS > 0) {
      log(`工具裁剪上限 = ${ACTIVE_MAX_TOOLS}（**非默认**，说明配置里显式写了 maxTools；`
        + `超出时保留全部内置工具、按序补 MCP 工具；改回默认关闭：删掉 maxTools 或在设置页关掉开关）`);
    } else {
      log('工具裁剪已关闭（默认状态，maxTools 未设或为 0）—— 客户端声明的工具会**全部**发给上游');
    }
  }
  // magpie 三项（loopGuard / toolLoop / roomy）：默认全开，见 DEFAULT_* 的说明。
  // 顶层键名与 magpie 的设置项同名（stopLoopingReplies / stopToolLoops / roomy），便于对照。
  // 配置优先、env 次之、缺省值最后 —— 留 env 是因为 out/data 下的配置会被界面保存整份覆写，
  // 临时关掉一项不必改配置（与 DSH_GATEWAY_BREAKER_* 等既有开关同一套习惯）。
  ACTIVE_LOOP_GUARD = cfgBool(cfg && cfg.loopGuard, cfgBool(process.env.DSH_GATEWAY_LOOP_GUARD, DEFAULT_LOOP_GUARD));
  ACTIVE_TOOL_LOOP = cfgBool(cfg && cfg.toolLoop, cfgBool(process.env.DSH_GATEWAY_TOOL_LOOP, DEFAULT_TOOL_LOOP));
  ACTIVE_ROOMY = cfgBool(cfg && cfg.roomy, cfgBool(process.env.DSH_GATEWAY_ROOMY, DEFAULT_ROOMY));
  ACTIVE_ROOMY_LEARN = cfgBool(cfg && cfg.roomyLearn, cfgBool(process.env.DSH_GATEWAY_ROOMY_LEARN, DEFAULT_ROOMY_LEARN));
  log(`magpie 三项：循环守卫=${ACTIVE_LOOP_GUARD ? 'on' : 'off'}`
    + ` 工具死循环拦截=${ACTIVE_TOOL_LOOP ? 'on' : 'off'}`
    + ` 上下文窗口过滤=${ACTIVE_ROOMY ? 'on' : 'off'}`
    + `（窗口学自上游目录=${ACTIVE_ROOMY_LEARN ? 'on' : 'off'}）`
    + ' ｜顶层 loopGuard / toolLoop / roomy / roomyLearn 可单独关闭，'
    + '或 env DSH_GATEWAY_LOOP_GUARD / _TOOL_LOOP / _ROOMY / _ROOMY_LEARN=0');
  // ── roomy 的窗口来源（2026-10-25）──
  // roomy 需要"这家这个模型能装多少"。最权威的是用户在配置里填的 contextWindow；
  // 没填的那部分**可选**去上游 `/models` 学（`roomyLearn`，默认关 —— 理由见 DEFAULT_ROOMY_LEARN）。
  // 学不到就保持"不可知"：此时 roomy 对这家不动作，**绝不猜数字**（猜大了会把请求发给装不下的家，
  // 猜小了会把好模型永久排到最后，两种都比不做更糟）。
  //
  // 开了也严格后台、不阻塞启动：learnCatalogMeta 自带 10s 超时 + 熔断期不探测 + 30 分钟缓存，
  // 失败只在日志留一行，任何异常都不许影响路由。
  if (ACTIVE_ROOMY && ACTIVE_ROOMY_LEARN) {
    const need = (cfg.providers || []).filter((p) => p && p.enabled !== false
      && modelEntries(p).some((e) => !(Number.isFinite(e.contextWindow) && e.contextWindow > 0)));
    if (need.length) {
      log(`[roomy] ${need.length} 家有模型条目未声明上下文窗口 → 稍后后台向上游目录学（学不到就保持不可知，不影响路由）`);
      const delayMs = (() => {
        const v = Number(process.env.DSH_GATEWAY_ROOMY_LEARN_MS);
        return Number.isFinite(v) && v >= 0 ? v : 1500;
      })();
      const t = setTimeout(() => {
        for (const p of need) {
          try { learnCatalogMeta(p, cfg); } catch { /* 纯优化，绝不影响路由 */ }
        }
      }, delayMs);
      if (t && typeof t.unref === 'function') t.unref();
    }
  }
  const server = http.createServer((req, res) => {
    // 审计修复（P2）：路由整体兜底。旧版 handler 是 async 但返回的 promise 被丢弃——
    // 任何未预期抛出（畸形 Host 让 new URL 抛错、提供应商条目非法等）只进
    // unhandledRejection 日志，**客户端永远收不到响应**（requestTimeout=0 无兜底）。
    routeRequest(cfg, req, res).catch((err) => {
      log(`request handler error: ${err && err.message ? err.message : err}`);
      try {
        if (!res.headersSent) json(res, 500, { error: { message: 'gateway internal error' } });
        else res.destroy();
      } catch { /* 忽略 */ }
    });
  });
  installShutdown(server);

  // R7 强壮性：SSE 流可能持续数十秒（sensenova 等上游慢时 30-60s），
  // 关闭 Node 默认的 requestTimeout(300s 内请求必须结束) 上限，避免长流被掐断导致 dsh 重连；
  // headersTimeout 保留 60s（防慢速头攻击）。
  server.requestTimeout = 0;
  server.headersTimeout = 60_000;
  server.keepAliveTimeout = 65_000;
  server.listen(cfg.port, '127.0.0.1', () => {
    log(`gateway listening on http://127.0.0.1:${cfg.port}`);
    // 代理状态自述（v1.8.2）：每次启动都留一行"走不走代理 / 哪些域名直连"，
    // 于是"上游 ECONNREFUSED 到底是代理挂了还是上游挂了"一眼可判。
    {
      const st = proxyStatus();
      log(`proxy: ${st.url ? '走 ' + st.url + (st.envProxy ? '（NODE_USE_ENV_PROXY=1）' : '') : '直连（未注入代理）'}；NO_PROXY=${st.noProxy || '(空)'}`);
      // 出口轮换（2026-10-20）：见 rotateOutlet 上方注释
      const info = initOutlets(cfg.proxy, st.envProxy);
      if (info.count > 1) {
        if (!info.envProxy) {
          log(`[egress] ⚠ 配了 ${info.count} 个出口，但本进程没有 NODE_USE_ENV_PROXY=1`
            + ' → Node 不会使用 env 代理，轮换不会生效（需要宿主注入该变量）');
        } else {
          // s05-①：log() 不脱敏，这里对出口 URL 再兜一层（info.active 已经脱敏，双保险）
          log(`[egress] 出口轮换已启用：${info.count} 个出口，当前 ${maskOutletUrl(info.active)}，`
            + `失败冷却 ${Math.round(outletCooldownMs / 60_000)} 分钟`);
        }
      }
    }
    console.log(`[gateway] listening on http://127.0.0.1:${cfg.port}`);
  });
  server.on('error', (e) => {
    log(`server error: ${e.message}`);
    console.error(`[gateway] server error: ${e.message}`);
    // 端口占用等致命错误：直接退出，让宿主(助手)能明确感知进程终止（C2）
    process.exit(1);
  });

  // R17（假死自愈）：进程内自检 watchdog——每 60s 自请求 /health；事件循环卡死或
  // server 假死（表现：无调用一段时间后无法连接，重启才恢复）时自检超时，连续 3 次
  // 失败即自杀退出（宿主 gateway-manager 的 exit 处理会自动重启，清空全部状态复活）。
  //
  // v1.8.2 加固（2026-09-16 事故：**健康进程自杀**）：
  //   旧实现用 http.get 探 127.0.0.1——而 NODE_USE_ENV_PROXY=1 时 Node 连回环请求也走代理，
  //   clash 端口一没监听就 8ms ECONNREFUSED，三次自检全败 → 自杀 → 宿主当崩溃重启（19:22:40）。
  //   两处修正：① 改成**裸 socket 发最小 HTTP 请求**，不经过任何代理层——自检只测"本进程
  //   server 是否还能应答"，代理死活与此无关；② 每次自检**最多记一次失败**（旧实现
  //   timeout 后 destroy 又触发 error，一次超时记两笔，两分钟就能凑够 3 次）；并把失败
  //   原因/耗时写进日志，不再只写"连续 3 次失败"。
  {
    let fails = 0;
    const probe = () => new Promise((resolve) => {
      const t0 = Date.now();
      let done = false;
      const finish = (ok, why) => {
        if (done) return;
        done = true;
        try { sock.destroy(); } catch (_) { /* 已关 */ }
        if (ok) { fails = 0; return; }
        fails += 1;
        log(`self-watchdog: /health ${why}（${Date.now() - t0}ms，连续失败 ${fails}/3）`);
        if (fails >= 3) {
          log('self-watchdog: 连续 3 次自检失败，进程自杀重启（宿主会自动拉起，属自愈行为）。');
          process.exit(1);
        }
      };
      const sock = net.connect({ host: '127.0.0.1', port: cfg.port });
      sock.setTimeout(8000);
      let buf = '';
      sock.on('connect', () => sock.write('GET /health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n'));
      sock.on('data', (d) => {
        buf += d.toString('utf8');
        const m = /^HTTP\/1\.[01] (\d{3})/.exec(buf);
        if (m) finish(m[1] === '200', `返回 HTTP ${m[1]}`);
      });
      sock.on('timeout', () => finish(false, '超时 8s（事件循环疑似卡死）'));
      sock.on('error', (e) => finish(false, `连接错误 ${e && e.code ? e.code : e.message}`));
      sock.on('close', () => finish(false, '连接被关闭且无响应'));
    });
    setInterval(() => {
    probe().catch(() => { /* 自检本身绝不抛 */ });
    // 规则 1 的自动恢复：代理活过来就把运行期直连清单清掉（切回代理）。
    // 搭这个 60s 的定时器，不再单独开一个（empty 时是零开销的 early return）。
    maybeRestoreProxy().catch(() => { /* 恢复探测本身绝不抛 */ });
  }, 60_000);
  }
  return server;
}

/** 请求路由（独立函数：由 createServer 的 handler 兜底 catch，见 startServer） */
async function routeRequest(cfg, req, res) {
    // ⚠ DNS rebinding 防护 —— 必须在**任何路由/鉴权之前**（见 LOOPBACK_HOSTS 的注释）。
    // 放在这里而不是各 handler 里：这是一条"整个面"的性质，漏掉任何一个 handler
    //（尤其免鉴权的 /health）就等于没有。
    if (!hostIsLoopback(req.headers.host)) {
      log(`rejected non-loopback Host: ${JSON.stringify(String(req.headers.host || ''))}（DNS rebinding 防护）`);
      json(res, 403, { error: { message: 'gateway only accepts requests addressed to loopback (Host must be 127.0.0.1 / localhost / ::1)' } });
      return;
    }
    if (!originIsLoopback(req.headers.origin)) {
      log(`rejected non-loopback Origin: ${JSON.stringify(String(req.headers.origin || ''))}（DNS rebinding 防护）`);
      json(res, 403, { error: { message: 'gateway only accepts browser requests from loopback origins' } });
      return;
    }
    // 绝对形式 request-URI（`GET http://evil.com/... HTTP/1.1`）里的 host 也要检查。
    //
    // 这不是一条**在野**漏洞：浏览器永远发 origin-form（`GET /path`），
    // 绝对形式只出现在"客户端以为自己在跟代理说话"时 —— 能构造它的客户端已经
    // 能直接对 127.0.0.1 发原始 HTTP 了，本来就在本机权限内。
    // 但一个请求同时声明两个不同的 host（Host 头说回环、request-target 说 evil.com）
    // 本就是自相矛盾的，**放行它只会让"守卫到底信哪个"变成需要推理的事**。
    // 5 行换掉这个歧义，值。（实测：bash 构造该请求能拿到 200，加这条后 403。）
    if (/^[a-z][a-z0-9+.-]*:\/\//i.test(String(req.url || ''))) {
      let absHost = '';
      try { absHost = new URL(req.url).host; } catch (_) { absHost = ''; }
      if (!hostIsLoopback(absHost)) {
        log(`rejected absolute-form request-target with non-loopback host: ${JSON.stringify(String(req.url || '').slice(0, 120))}（DNS rebinding 防护）`);
        json(res, 403, { error: { message: 'gateway only accepts requests addressed to loopback' } });
        return;
      }
    }
    let url;
    try {
      url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    } catch (_) {
      // `Host: [` 或畸形绝对形式 request-URI 会让 new URL 抛 ERR_INVALID_URL
      json(res, 400, { error: { message: 'bad request target' } });
      try { req.destroy(); } catch { /* 忽略 */ }
      return;
    }
    const p = url.pathname;
    if (p === '/health') {
      // 账户池可见性（2026-09-16）：WorkBuddy 这类按账户计费/限流的供应商，出问题时必须能
      // 一眼看出"哪个账户在冷却、为什么"。无账户池时该字段为空数组，不影响旧客户端解析。
      // 代理可见性（v1.8.2）：把"是否走代理 / 哪些域名直连"也放进来——2026-09-16 事故里
      // 上游 ECONNREFUSED 的真凶是 clash 端口没在监听，而 /health 当时只有 accounts。
      // egress（2026-10-20）：多出口轮换的状态（当前用哪个、哪些在冷却）。
      // guards（2026-10-25，审计 R11）：magpie 三项防护在本进程内**实际生效的次数**。
      // 只放三个整数：这里免鉴权，不能出现任何可能与具体会话关联的信息。
      // 也顺带把开关状态带出来 —— 用户看到 0 时至少要能分清"没触发"和"已关闭"。
      json(res, 200, {
        ok: true,
        accounts: accountPoolSnapshot(cfg),
        // 模型级熔断（2026-11-12 审计 M4）：账户池那一段只覆盖账户级/供应商级，
        // 模型级冷却此前在 /health 完全不可见 —— 于是"某模型全不通"在界面上
        // 看起来像"一切正常但请求 503"。这里只读、只列当前真在冷却的条目。
        modelBreaker: modelBreakerSnapshot(50),
        proxy: proxyStatus(),
        egress: outletStatus(),
        guards: {
          loopGuard: guardStats.loopGuard,
          toolLoop: guardStats.toolLoop,
          roomy: guardStats.roomy,
          enabled: {
            loopGuard: !!ACTIVE_LOOP_GUARD,
            toolLoop: !!ACTIVE_TOOL_LOOP,
            roomy: !!ACTIVE_ROOMY,
            roomyLearn: !!ACTIVE_ROOMY_LEARN,
          },
        },
      });
      return;
    }

    // CORS 预检（OPTIONS）：**必须放在鉴权之前**。
    // 按 CORS 规范，浏览器的预检请求**不携带凭据**（没有 Authorization / x-api-key），
    // 所以把它放在 authorized() 后面必然 401 → 任何浏览器端客户端都永远发不出请求。
    // 实测（2026-10-08 全面测试）：OPTIONS 无凭据 → 401 invalid x-api-key；
    // 带凭据 → 落在 404（根本没写 OPTIONS 分支）—— 两种都不是合法的预检响应。
    // 另外原来所有响应只回了 `access-control-allow-origin`，没有 `allow-headers`，
    // 于是即使预检侥幸过了，浏览器也不会允许发 `anthropic-version` 这类自定义头。
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-methods': 'GET, POST, DELETE, OPTIONS',
        // 回显客户端声明的头最省事也最不容易漏（本地网关，不存在跨站滥用面）
        'access-control-allow-headers': req.headers['access-control-request-headers']
          || 'authorization, x-api-key, anthropic-version, anthropic-beta, content-type, accept',
        'access-control-max-age': '86400',
      });
      // ⚠ **必须 end**。只 writeHead 不 end 的话响应永不结束 —— 客户端一路挂到超时
      //（实测：OPTIONS 拿到 st=0 / TIMEOUT，而 POST 正常 401，很容易误判成"预检被拒"）。
      // 204 本身不能带 body，所以 end() 不带参数，也不要手写 content-length。
      res.end();
      return;
    }

    // 一键恢复（2026-10-29）：清空所有"冷却/熔断/受限"的自保状态，见 resetAllCooldowns 的注释。
    //
    // ⚠ 必须鉴权。`/health` 免鉴权是**只读**的（进程内 watchdog 自检要用），而这个端点改状态：
    //   一条免鉴权的"把所有人的冷却清掉"接口，等于把用户交的学费（上游限流/封禁保护）一键作废，
    //   而且会让任何本机进程都能反复把网关推到"刚被限流就接着打"的滥用画像上。
    // ⚠ 只认 POST。GET 会被浏览器地址栏/预取/反代日志顺手触发，改状态的端点不该有 GET 语义。
    if (p === '/reset-cooldowns') {
      if (req.method !== 'POST') {
        return json(res, 405, { error: { message: 'use POST /reset-cooldowns (this endpoint changes state)' } });
      }
      if (!authorized(req, cfg)) {
        return json(res, 401, { error: { message: 'invalid or missing API key' } });
      }
      let cleared;
      try {
        cleared = resetAllCooldowns();
      } catch (e) {
        log(`[reset] 一键恢复失败：${e && e.message}`);
        return json(res, 500, { error: { message: 'reset failed: ' + (e && e.message) } });
      }
      log(`[reset] 一键恢复：清空 账户冷却 ${cleared.accounts} 条、模型级账户冷却 ${cleared.modelAccounts} 条、`
        + `供应商熔断 ${cleared.providers} 个、模型熔断 ${cleared.models} 个、`
        + `"不提供该模型"记忆 ${cleared.notOffered} 条、出口冷却 ${cleared.egress} 个`);
      return json(res, 200, { ok: true, cleared });
    }

    if (p.startsWith('/v1/')) {
      const anthropicRoute = (p === '/v1/messages');
      if (!authorized(req, cfg)) {
        return anthropicRoute
          ? json(res, 401, { type: 'error', error: { type: 'authentication_error', message: 'invalid x-api-key' } })
          : json(res, 401, { error: { message: 'invalid or missing API key' } });
      }
      if (req.method === 'GET' && p === '/v1/models') return await handleModels(cfg, req, res);
      if (req.method === 'POST' && p === '/v1/messages') {
        // T5：Anthropic Messages 协议（Claude Code 等）
        try {
          const body = await bodyOf(req);
          return await handleMessages(cfg, req, res, body);
        } catch (e) {
          return replyBodyError(res, req, e, true);
        }
      }
      if (req.method === 'POST' && (p === '/v1/chat/completions' || p === '/v1/responses')) {
        try {
          const body = await bodyOf(req);
          // Responses 与 chat/completions 共用同一个处理器（同一家上游的两种协议）：
          // Responses 走自己的体翻译（instructions/input/reasoning.effort）与亲和路由
          return await handleCompletion(cfg, req, res, body, p, {
            responses: p === '/v1/responses',
            search: url.search || '',
          });
        } catch (e) {
          return replyBodyError(res, req, e, false);
        }
      }
      // Responses 资源子路由（有状态协议：客户端用 response.id 取回/删除/取消/取输入）
      if (p.startsWith('/v1/responses/')) {
        return await handleResponsesResource(cfg, req, res, url, p.slice('/v1/responses/'.length));
      }
      return json(res, 404, { error: { message: `unsupported route ${p}` } });
    }

    json(res, 404, { error: { message: 'not found' } });
}

// —— 进程级优雅关停（审计 P3）：宿主 taskkill /T /F 之前会先尝试正常终止；
// 这里停止接收新请求并让在途请求有机会收尾，避免 SSE 直接被硬杀截断。 ——
function installShutdown(server) {
  let closing = false;
  const bye = (sig) => {
    if (closing) return;
    closing = true;
    try { log(`received ${sig}, shutting down gracefully`); } catch { /* 忽略 */ }
    try { server.close(() => process.exit(0)); } catch { /* 忽略 */ }
    setTimeout(() => process.exit(0), 5000).unref?.();
  };
  process.on('SIGTERM', () => bye('SIGTERM'));
  process.on('SIGINT', () => bye('SIGINT'));
}

/* ---------------- write-dsh: register gateway into dsh host config ---------------- */
/**
 * 在 settings.yaml 中「按层级」upsert `llm-pi-ai.providers.gateway`（审计修复 P1-7）。
 *
 * 只动 llm-pi-ai → providers → gateway 这一条路径，绝不触碰文件里其它位置同名/同缩进的键。
 * 返回新文本（无改动时返回原文本）。
 */
/**
 * 宽松判断"某个键已在该层级出现过"（允许尾随注释 / flow 风格 `{}` / 引号别名）。
 *
 * 第四轮审计修复：写 settings.yaml 时的定位正则都要求"键独占一行、无尾随内容"
 *（`/^ {2}providers:\s*$/` 之类）。命中不了时旧实现会**追加第二个同名键**，而 YAML 解析器
 * 默认 `uniqueKeys: true`，重复键直接报错；宿主是"先 rename 再 parse"，一抛错则该文件
 * **所有 section 都不导入**（模型全丢）。这里用宽松匹配兜底：既然存在却改不动，就明确中止，
 * 而不是写出一个必然解析失败的文件。
 *
 * @param {string[]} lines - 文件行。
 * @param {number} from - 起（含）。
 * @param {number} to - 止（不含）。
 * @param {number} indent - 期望缩进空格数。
 * @param {string} name - 键名。
 * @returns {boolean} true = 该层级已存在同名键。
 */
function hasLooseKey(lines, from, to, indent, name) {
  const re = new RegExp('^' + ' '.repeat(indent) + name + '\\s*:');
  for (let i = from; i < to; i++) {
    if (re.test(lines[i])) return true;
  }
  return false;
}

function upsertGatewayInSettings(settings, block) {
  const lines = settings.split('\n');
  const at = (i) => lines[i].replace(/\r$/, '');
  // 1) 顶层 llm-pi-ai: 块范围（第 0 列的键，块到下一个第 0 列非空行为止）
  let pi = -1;
  let piEnd = -1;
  for (let i = 0; i < lines.length; i++) {
    if (/^llm-pi-ai:\s*$/.test(at(i))) {
      pi = i;
      piEnd = i + 1;
      for (; piEnd < lines.length; piEnd++) {
        const l = at(piEnd);
        if (l.trim() !== '' && !/^\s/.test(l)) break;
      }
      break;
    }
  }
  if (pi < 0) {
    // 整个 llm-pi-ai 段都不存在 → 追加（但若它以改不动的形式存在，宁可中止，见 hasLooseKey）
    if (hasLooseKey(lines, 0, lines.length, 0, 'llm-pi-ai')) {
      throw new Error('settings.yaml 已含 llm-pi-ai，但不是可安全改写的形式（需该键独占一行、无尾随内容）。已中止，以免写出重复键导致整份配置无法解析。');
    }
    const suffix = settings.trimEnd().length > 0 ? '\n' : '';
    return settings + suffix + 'llm-pi-ai:\n  providers:\n' + block + '\n';
  }
  // 2) 块内的 `  providers:`（缩进 2）
  let pIdx = -1;
  for (let i = pi + 1; i < piEnd; i++) {
    if (/^ {2}providers:\s*$/.test(at(i))) { pIdx = i; break; }
  }
  if (pIdx < 0) {
    if (hasLooseKey(lines, pi + 1, piEnd, 2, 'providers')) {
      throw new Error('settings.yaml 的 llm-pi-ai 段已含 providers，但不是可安全改写的形式。已中止，以免写出重复键。');
    }
    lines.splice(piEnd, 0, '  providers:', ...block.split('\n'));
    return lines.join('\n');
  }
  // 3) providers 子块范围（缩进 > 2 的行）
  let pEnd = pIdx + 1;
  for (; pEnd < piEnd; pEnd++) {
    const l = at(pEnd);
    if (l.trim() === '') continue;
    if (/^ {0,2}\S/.test(l)) break;
  }
  // 4) 子块内的 `    gateway:`（缩进 4）
  let g = -1;
  let gEnd = -1;
  for (let i = pIdx + 1; i < pEnd; i++) {
    if (/^ {4}gateway:\s*$/.test(at(i))) {
      g = i;
      gEnd = i + 1;
      for (; gEnd < pEnd; gEnd++) {
        const l = at(gEnd);
        if (l.trim() === '') continue;
        if (/^ {0,4}\S/.test(l)) break;      // 缩进 ≤4 → 该 provider 条目结束
      }
      while (gEnd > g + 1 && at(gEnd - 1).trim() === '') gEnd--;   // 尾部空行留在块外
      break;
    }
  }
  const blockLines = block.split('\n');
  if (g >= 0) {
    if (lines.slice(g, gEnd).join('\n') === blockLines.join('\n')) return settings;   // 内容一致 → 不动
    lines.splice(g, gEnd - g, ...blockLines);
  } else {
    if (hasLooseKey(lines, pIdx + 1, pEnd, 4, 'gateway')) {
      throw new Error('settings.yaml 的 llm-pi-ai.providers 段已含 gateway，但不是可安全改写的形式。已中止，以免写出重复键。');
    }
    let ins = pEnd;
    while (ins > pIdx + 1 && at(ins - 1).trim() === '') ins--;
    lines.splice(ins, 0, ...blockLines);
  }
  return lines.join('\n');
}

/**
 * Usage: node model-gateway.mjs --write-dsh [--config <cfg>] [--settings <settings.yaml>] [--credentials <credentials.yaml>] [--port <n>] [--key <unified key>]
 *
 * Inserts/updates an `llm-pi-ai.providers.gateway` entry in the dsh settings.yaml
 * (models merged from the gateway config) and ensures `DSH_GATEWAY_API_KEY` exists
 * in the credentials refs so dsh's llm layer can resolve apiKeyEnv.
 */
/**
 * 原子写文件 + 首次备份 + 自动建目录（第四轮审计修复）。
 *
 * 为什么必须原子：write-dsh 直接覆写 dsh 的 `settings.yaml` / `.credentials.yaml`，而宿主是
 * **先 rename 再 parse**（dsh-settings 的 importLegacyDocument）——半截写入会让 YAML 解析抛错，
 * 后果是**该文件所有 section 一个都不导入**（模型全丢），且原文件已被改名，不会自愈。
 * 同项目的 gateway-manager.saveConfig 早已用 tmp+rename，这里对齐。
 * 顺带修掉"父目录不存在即 ENOENT"（新机器上 `~/.dsh` 还没被 dsh 创建时点「写入 dsh 配置」）。
 *
 * @param {string} file - 目标文件。
 * @param {string} text - 完整内容。
 * @param {string} [backupSuffix] - 首次备份后缀（`.bak-gateway`）；备份已存在则不覆盖，保留最原始那份。
 */
function writeFileAtomicDsh(file, text, backupSuffix) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (backupSuffix && fs.existsSync(file)) {
    const bak = file + backupSuffix;
    // 铁律①（对齐 src/writers/util.js）：**备份失败就中止写入**。
    // 旧实现 `catch { /* 备份失败不阻断主流程 */ }` 会在一份"备份没建成"的文件上继续覆写 ——
    // 而这份备份恰恰是用户唯一的回退路径（settings.yaml 会被 dsh 自己改名成 .imported）。
    if (!fs.existsSync(bak)) {
      try {
        fs.copyFileSync(file, bak);
      } catch (e) {
        throw new Error('备份失败，已中止写入（' + (e && e.message ? e.message : e) + '）：' + bak);
      }
    }
  }
  // 铁律②：临时名必须带 pid + 随机后缀。旧实现固定 `.tmp-write-dsh`，
  // 两个 --write-dsh 并发（界面连点保存、或 GUI 与脚本同时写）会互相覆盖临时文件，
  // rename 之后的可能是"另一份内容"，而两边都报成功。
  const tmp = file + '.tmp-write-dsh-' + process.pid + '-' + Math.random().toString(36).slice(2, 10);
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    // 铁律③：rename 失败时**必须清掉临时文件**。它里面是刚合成的完整配置
    //（含明文 apiKey），留在用户目录里既是垃圾也是泄漏面。
    try { fs.unlinkSync(tmp); } catch (_) { /* 忽略 */ }
    throw e;
  }
}

/**
 * 把一段 YAML 块整体缩进 `n` 个空格（每行都加，空行不加）。
 * settings.yaml 里 `gateway:` 在 4 空格，profile patch 里在 6 空格（多一层 `- id:` 数组项）。
 */
function reindentBlock(block, n) {
  const pad = ' '.repeat(n);
  return String(block).split('\n').map((l) => (l.trim() === '' ? l : pad + l)).join('\n');
}

/**
 * 在 dsh **profile patch**（`<profiles>/<name>/cordis.patch.yml`）里 upsert
 * `- id: llm-pi-ai` 这一项的 `config.providers.gateway`。
 *
 * 为什么需要它（2026-10-07 实测）：官方 dsh 已经把 `settings.yaml` 标记为 **removed** ——
 * 启动时只把它**导入一次**然后改名成 `settings.yaml.imported`，而且必须重启才生效。
 * 当前真正生效的载体是 profile 的 patch 文件（`cordis.patch.yml`），文件头自己写着
 * "Your patch layer for this dsh profile, applied after every bundle layer"，
 * Web 界面的 Models 页也是写这里。只写 settings.yaml 的话，用户会遇到
 * "命令报成功、dsh 里却看不到网关"，而且**过一段时间还会凭空消失**（导入失败只在改名后的文件里留痕）。
 *
 * 定位方式与 upsertGatewayInSettings 同款：**逐行、按缩进层级**，不用全局正则 ——
 * 数组里可能有别的项也叫 gateway，全局正则会把它们一起改掉。
 *
 * @param {string} text  patch 文件原文（可为空 = 文件不存在）
 * @param {string} block 要写入的 `gateway:` 块（缩进按 patch 层级，6 空格起）
 * @returns {string} 改写后的文本
 */
function upsertGatewayInPatch(text, block) {
  const src = String(text == null ? '' : text);
  const lines = src.split(/\r?\n/);
  const indentOf = (l) => (/^(\s*)/.exec(l) || ['', ''])[1].length;
  const isBlank = (l) => String(l).trim() === '';

  // 找顶层数组项 `- id: llm-pi-ai`（引号可选，id 后可跟注释）
  const idRe = /^(\s*)-\s*id:\s*['"]?llm-pi-ai['"]?\s*(?:#.*)?$/;
  let start = -1;
  let itemIndent = '';
  for (let i = 0; i < lines.length; i++) {
    const m = idRe.exec(lines[i]);
    if (m) { start = i; itemIndent = m[1]; break; }
  }

  // 找"属于某个块"的结束位置：从 from 行往下，第一行**非空且缩进 <= indent** 的就结束
  const blockEnd = (from, indent) => {
    let end = lines.length;
    for (let i = from; i < lines.length; i++) {
      if (!isBlank(lines[i]) && indentOf(lines[i]) <= indent) { end = i; break; }
    }
    // 不要吞掉块尾的空行（那是与下一项之间的分隔）
    while (end > from && isBlank(lines[end - 1])) end--;
    return end;
  };

  if (start < 0) {
    // 文件里没有这一项（或文件根本不存在）→ 追加一个**完整的数组项**。
    // ⚠ 不能只追加 `gateway:` 那个块：patch 的顶层是 YAML **数组**，
    // 光有 providers 块的话整份文件会变成一个 mapping，dsh 直接加载不了
    //（实测：只写块时 js-yaml 解析出来的不是数组，`- id:` 项全丢）。
    const entry = [
      '- id: llm-pi-ai',
      '  name: "@deepseek-ai/dsh-llm-pi-ai"',
      '  config:',
      '    providers:',
      block,
    ].join('\n');
    const body = src.trim() === '' ? entry : src.replace(/\s*$/, '') + '\n' + entry;
    return body.replace(/\s*$/, '') + '\n';
  }

  const pad = ' '.repeat(indentOf(lines[start]));
  // 本项的结束：下一个同缩进的 `- ` 项
  let itemEnd = lines.length;
  for (let i = start + 1; i < lines.length; i++) {
    if (/^\s*-\s/.test(lines[i]) && indentOf(lines[i]) === pad.length) { itemEnd = i; break; }
  }

  // 在本项内找 `config:`（缩进 = pad + 2）
  const cfgIndent = pad.length + 2;
  let cfgLine = -1;
  for (let i = start + 1; i < itemEnd; i++) {
    if (/^\s*config:\s*(?:#.*)?$/.test(lines[i]) && indentOf(lines[i]) === cfgIndent) { cfgLine = i; break; }
  }

  // 在 config 内找 `providers:`（缩进 = pad + 4）
  const provIndent = pad.length + 4;
  const gwIndent = provIndent + 2;

  // 把 gateway 块并进 providers —— **只动 gateway 这一个键**。
  // ⚠ 绝不能整段替换 providers：用户可能在里面配了别的供应商（实测踩到：
  // 整段替换会把它们全部抹掉，那是不可逆的数据丢失）。
  const mergeIntoProviders = (provLine, provEnd) => {
    // providers 带内联值（`providers: {}`）时先展开成块形式，否则后面插缩进行会写出非法 YAML。
    const inline = lines[provLine].replace(/^\s*providers:\s*/, '').replace(/#.*$/, '').trim();
    if (inline) {
      if (inline !== '{}') {
        // 有内容的内联表无法在文本层面安全合并 → 拒绝改写，交给上层如实报告
        throw new Error('patch 里 llm-pi-ai.config.providers 是带内容的内联映射（' + inline
          + '），无法安全合并。请手工把 gateway 加进去，或把它改写成块形式后重试。');
      }
      lines[provLine] = ' '.repeat(provIndent) + 'providers:';
      provEnd = provLine + 1;
    }
    // providers 里已经有 gateway 吗
    let gwLine = -1;
    for (let i = provLine + 1; i < provEnd; i++) {
      if (/^\s*gateway:\s*(?:#.*)?$/.test(lines[i]) && indentOf(lines[i]) === gwIndent) { gwLine = i; break; }
    }
    if (gwLine >= 0) {
      const gwEnd = Math.min(blockEnd(gwLine + 1, gwIndent), provEnd);
      lines.splice(gwLine, gwEnd - gwLine, ...block.split('\n'));
    } else {
      // 插到 providers 段末尾（跳过尾部的空行，别把分隔空行顶开）
      const ins = (provEnd > provLine + 1 && isBlank(lines[provEnd - 1])) ? provEnd - 1 : provEnd;
      lines.splice(ins, 0, ...block.split('\n'));
    }
    return lines.join('\n');
  };

  if (cfgLine >= 0) {
    const cfgEnd = Math.min(blockEnd(cfgLine + 1, cfgIndent), itemEnd);
    let provLine = -1;
    for (let i = cfgLine + 1; i < cfgEnd; i++) {
      if (/^\s*providers:/.test(lines[i]) && indentOf(lines[i]) === provIndent) { provLine = i; break; }
    }
    if (provLine < 0) {
      // 有 config 但没有 providers → 在 config 下建一个
      lines.splice(cfgLine + 1, 0, ' '.repeat(provIndent) + 'providers:', ...block.split('\n'));
      return lines.join('\n');
    }
    return mergeIntoProviders(provLine, Math.min(blockEnd(provLine + 1, provIndent), itemEnd));
  }

  // 连 config 都没有 → 在本项末尾补一个
  const ins = (isBlank(lines[itemEnd - 1]) ? itemEnd - 1 : itemEnd);
  lines.splice(ins, 0, ' '.repeat(cfgIndent) + 'config:', ' '.repeat(provIndent) + 'providers:', ...block.split('\n'));
  return lines.join('\n');
}

function writeDshConfig(args) {
  // ⚠ 与模块级 argvGet 同一套校验（2026-11 审计 s02-⑤）：
  // `--write-dsh --config --settings X` 这种漏传值时，旧写法会把 `--settings` 当成配置路径。
  const get = (flag) => {
    const i = args.indexOf(flag);
    if (i < 0) return undefined;
    const v = args[i + 1];
    if (v === undefined || v === '' || v.startsWith('-')) return undefined;
    return v;
  };
  const cfgPath = get('--config') || CONFIG_PATH;
  // 第四轮审计修复：尊重 DSH_HOME（与 plugin-snapshot / default-plugins / market / watchdog 一致）。
  // 旧实现硬编码 `os.homedir()/.dsh` —— 用户设了 DSH_HOME 时配置会被写进**另一个目录**，
  // 命令报告成功、dsh 却完全不认（宿主侧 dsh-credentials-local 同样按 DSH_HOME 解析）。
  const dshHome = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  const settingsPath = get('--settings') || process.env.DSH_SETTINGS || path.join(dshHome, 'settings.yaml');
  const credsPath = get('--credentials') || process.env.DSH_CREDENTIALS || path.join(dshHome, '.credentials.yaml');
  if (!fs.existsSync(cfgPath)) {
    console.error(`[write-dsh] gateway config not found: ${cfgPath}`);
    process.exit(1);
  }
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  // R25（审计修复）：端口优先级 --port > cfg.port > 3091——旧版硬编码 3091，
  // 该文件随应用原样分发，直跑不传 --port 且配置为其他端口（如桌面助手 3090）时写错 baseURL
  const port = Number(get('--port') || cfg.port || 3091);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error(`[write-dsh] invalid port: ${get('--port') || cfg.port}`);
    process.exit(1);
  }
  const key = get('--key') || '';

  const apiKey = key || cfg.apiKey || '';
  if (!apiKey || apiKey === 'dsh-gateway-change-me') {
    console.error('[write-dsh] unified apiKey is not set (edit gateway.config.json first)');
    process.exit(1);
  }
  // R11：协议与仿真一致——clientProfile=claude → Anthropic 协议（与 Claude Code 同形态，
  // 经实测可避开 new-api 对 OpenAI 超长请求的内容拦截）；codex/缺省 → OpenAI 协议。
  // 写入 dsh 的 api 字段必须与网关服务路径一致：
  //   anthropic-messages → dsh 调 /v1/messages（网关 T5 转发 /messages + x-api-key）
  //   openai-completions → dsh 调 /v1/chat/completions（Bearer）
  // R12：baseURL 惯例按协议——anthropic-messages 的 SDK 期望 baseURL 不含 /v1
  // （SDK 自拼 /v1/messages；否则会出现 /v1/v1/messages 双前缀 404）。
  const clientProfile = String(cfg.clientProfile || '').trim();
  const wireApi = clientProfile === 'claude' ? 'anthropic-messages' : 'openai-completions';
  const baseURL = wireApi === 'anthropic-messages'
    ? `http://127.0.0.1:${port}`
    : `http://127.0.0.1:${port}/v1`;
  console.log(`[write-dsh] clientProfile="${clientProfile}" → api=${wireApi} baseURL=${baseURL}`);

  // merge models across enabled providers, dedup, keep order
  // 模型映射（2026-09-11）：写进 dsh 的必须是**逻辑模型名**（dsh 请求用它，网关按它路由并改写为
  // 各供应商的上游真实 ID）；配置里 `{id, as}` 时取 as，字符串则取本身。
  const modelMap = new Map();
  for (const p of cfg.providers || []) {
    if (p.enabled === false) continue;
    for (const as of logicalModelNames(p)) if (!modelMap.has(as)) modelMap.set(as, as);
  }
  const models = [...modelMap.values()].sort((a, b) => String(a).localeCompare(String(b), 'en', { numeric: true, sensitivity: 'base' }));
  if (models.length === 0) {
    console.error('[write-dsh] no models in gateway config providers');
    process.exit(1);
  }

  // YAML 安全转义：模型 ID / key 可能含特殊字符（#、冒号、引号等），
  // 统一用单引号包裹并把内部单引号加倍（YAML 单引号语法），防注入/破坏配置。
  //
  // 第四轮审计修复：**换行必须压掉**。单引号标量里不允许裸换行，而值可能来自 JSON 转义
  // （key 或模型名含 \n）——直接写会得到一个跨行标量，续行落在第 0 列（远小于节点缩进），
  // 结果是 YAML 报错或被折叠成别的值。凭据文件被写坏影响面尤其大（dsh 解析不出任何 key）。
  // 换行在 key/模型名里没有任何合法用途，压成空格即可（与 settings.html 的请求头处理一致）。
  const yamlQuote = (s) => `'${String(s).replace(/[\r\n]+/g, ' ').replace(/'/g, "''")}'`;
  const apiKeyYaml = yamlQuote(apiKey);

  // R12：模型条目统一声明 reasoningEfforts（否则 pi-ai 回退已安装目录能力——
  // glm-5.3 等无 max 档会报 "does not support reasoning effort max"）。
  // off=null（不发字段）、其余档位 wire 值同档名；声明后选择器提供全部档位。
  // 2026-09-16 实测修复（air-outer / agentrouter 的 thinking 回传 400）：
  // 上游对"带 tool_use 的 assistant 轮"要求必须回传 thinking 块。pi-ai 在 thinking **无签名**
  // 时（上游不回 signature_delta，或流被中断）默认把该块降级成普通 text，于是下一轮请求里
  // 只剩 text+tool_use → 上游 400「content[].thinking ... must be passed back」。
  // compat.allowEmptySignature: true 让 pi-ai 保留为 thinking 块（签名为空），实测上游接受。
  // 该字段由 dsh-llm-pi-ai 的 COMPAT_GATES["anthropic-messages"] 门控为 "offer"（本版本支持）。
  const compatLines = wireApi === 'anthropic-messages'
    ? `\n          compat:\n            allowEmptySignature: true`
    : '';
  // 2026-09-16 用户反馈修复（图片输入被拦）：harness 按模型条目的 input 判断能否收图，
  // 未声明即按纯文本处理 → 附件入口直接提示"当前模型不支持图片，请切换支持图片的模型"。
  // 这里对**任一启用供应商声明了图片能力（vision: true / input: ['text','image']）**的逻辑模型
  // 写出 input: [text, image]；其余不写（保持纯文本，避免"声称能收图但上游不支持"）。
  const inputLines = (m) => (logicalModelSupportsVision(cfg, m)
    ? `\n          input:\n            - text\n            - image`
    : '');
  // 2026-09-16：模型条目可显式声明 contextWindow / maxTokens —— 各家上游实际窗口差异很大
  //（WorkBuddy 实测：hy3 192K、minimax-m3 512K、glm-5.3 1M…）。对全部模型统一写 1M 属于**虚报**，
  // 会让 dsh 以为还能塞很多 → 长对话在上游直接报上下文超限。取该逻辑模型在所有启用供应商里的
  // **最小值**（保守：任一家装不下就按装不下的算），没声明才退回默认。
  const modelLimits = (() => {
    const ctx = new Map();
    const out = new Map();
    for (const p of cfg.providers || []) {
      if (!p || p.enabled === false) continue;
      for (const e of modelEntries(p)) {
        const c = Number(e.contextWindow) > 0 ? Number(e.contextWindow) : 0;
        const o = Number(e.maxTokens) > 0 ? Number(e.maxTokens) : 0;
        if (c) ctx.set(e.as, ctx.has(e.as) ? Math.min(ctx.get(e.as), c) : c);
        if (o) out.set(e.as, out.has(e.as) ? Math.min(out.get(e.as), o) : o);
      }
    }
    return { ctx, out };
  })();
  const modelLines = models
    .map((m) => {
      const ctxWin = modelLimits.ctx.get(m) || 1024000;
      const maxTok = modelLimits.out.get(m);
      return `        - id: ${yamlQuote(m)}\n          name: ${yamlQuote(m)}\n          contextWindow: ${ctxWin}`
        + (maxTok ? `\n          maxTokens: ${maxTok}` : '')
        + `\n          reasoningEfforts:\n            off: null\n            low: low\n            medium: medium\n            high: high\n            max: max${inputLines(m)}${compatLines}`;
    })
    .join('\n');
  const block =
`    gateway:
      displayName: DSH Model Gateway
      apiKeyEnv: DSH_GATEWAY_API_KEY
      api: ${wireApi}
      baseURL: ${baseURL}
      models:
${modelLines}`;

  // settings.yaml: insert/replace the gateway provider under llm-pi-ai.providers
  // 审计修复（P1-7）：旧实现用两条**全局**正则（`/\n    gateway:…/s` 与 `/\n  providers:…/s`）
  // 定位——文件里任何位置出现 4 空格缩进的 `gateway:`（例如某个 MCP server 就叫 gateway）
  // 都会被整段替换掉；`providers:` 后面跟同级键时还会把网关块插进那个键内部（层级错误，
  // dsh 看不到）。现在改为**逐行、按层级定位**：先找顶层 `llm-pi-ai:` 块，再在其内找
  // `  providers:`，再在其内找 `    gateway:`。写前留一份首次备份。
  let settings = fs.existsSync(settingsPath) ? fs.readFileSync(settingsPath, 'utf8') : '';
  const before = settings;
  settings = upsertGatewayInSettings(settings, block);
  if (settings === before) console.log('[write-dsh] settings.yaml: no change needed');
  else {
    // 第四轮审计修复：原子写 + 建目录（见 writeFileAtomicDsh 注释）
    writeFileAtomicDsh(settingsPath, settings, '.bak-gateway');
    console.log('[write-dsh] settings.yaml: llm-pi-ai.providers.gateway upserted');
  }

  // profile patch：**当前官方版本真正生效的载体**。settings.yaml 已被官方标记为 removed
  // （启动时导入一次就改名），只写它的话用户会遇到"报成功但 dsh 里看不到"。
  // 两个都写：老版本认 settings.yaml，新版本认 patch，互相兜底。
  // ⚠ 只在 profile 目录**真实存在**时才写 —— 否则会凭空造出一个 dsh 根本不加载的 profile 目录。
  //
  // ⚠⚠ `--settings` 一旦显式给出，**它所在目录就是本次操作的 dsh home**，profile 必须从这里派生，
  // 不能再回退去读 `DSH_PROFILES_DIR` / `DSH_PROFILE` / `DSH_PROFILE_DIR` 环境变量。
  // 实测事故（2026-10-07）：单元测试把 `--settings` 指向临时目录，但开发机 shell 里带着
  // `DSH_PROFILE_DIR=C:\Users\<user>\.dsh\profiles\desktop` —— 于是测试**往用户的真实 DSH
  // profile 里写了夹具模型**。调用方既然指明了 home，环境变量就必须让位。
  const explicitSettings = get('--settings') || process.env.DSH_SETTINGS || '';
  const homeDir = explicitSettings ? path.dirname(explicitSettings) : dshHome;
  const envProfilesRoot = explicitSettings ? '' : (process.env.DSH_PROFILES_DIR || '');
  const envProfileName = explicitSettings ? '' : (process.env.DSH_PROFILE || '');
  // DSH_PROFILE_DIR 给的是绝对目录，只在"没显式指定 home"时才认（同上）
  const envProfileDir = explicitSettings ? '' : String(process.env.DSH_PROFILE_DIR || '').trim();
  const profilesRoot = get('--profiles-dir') || envProfilesRoot || path.join(homeDir, 'profiles');
  const profileName = get('--profile') || envProfileName || 'desktop';
  const patchPath = get('--patch') || (envProfileDir
    ? path.join(envProfileDir, 'cordis.patch.yml')
    : path.join(profilesRoot, profileName, 'cordis.patch.yml'));
  const profileDir = path.dirname(patchPath);
  // 审计 R9-M2：profile patch 是 **dsh 0.1.7+ 真正加载的载体**（settings.yaml 已退化成
  // 一次性导入源）。旧实现 patch 失败时只打 stderr 就继续，函数正常返回 →
  // 退出码 0 → target-dsh.js 只看 settings/credentials 是否落盘 → 界面弹"写入成功"，
  // 而 dsh 的模型选择器里根本没有 gateway，stderr 文案还被塞进成功弹窗的日志块里。
  // 现在记下失败原因，等三份文件都尝试过之后**统一抛错**（走到最外层 exit 2）。
  let patchFailure = '';
  if (fs.existsSync(profileDir)) {
    let patch = fs.existsSync(patchPath) ? fs.readFileSync(patchPath, 'utf8') : '';
    const patchBefore = patch;
    try {
      // patch 比 settings.yaml 多一层（`- id:` 数组项 → config → providers），整体 +2 缩进
      patch = upsertGatewayInPatch(patch, reindentBlock(block, 2));
    } catch (e) {
      patchFailure = (e && e.message ? e.message : String(e)) + '（文件：' + patchPath + '）';
      console.error(`[write-dsh] ⚠ profile patch 未写入：${e && e.message ? e.message : e}`);
      console.error(`[write-dsh]   文件：${patchPath}`);
      console.error('[write-dsh]   settings.yaml 已写入；新版 dsh 还需把 gateway 加进 profile patch。');
      patch = patchBefore;
    }
    if (patch !== patchBefore) {
      // 写入本身也可能抛（备份失败 / rename 失败），同样记为 patch 失败 ——
      // 它在 settings.yaml 之后、credentials 之前，不能让它中断后两份的写入，
      // 但必须让最终退出码非零，否则界面依然报"成功"。
      try {
        writeFileAtomicDsh(patchPath, patch, '.bak-gateway');
        console.log(`[write-dsh] profile patch (${profileName}): llm-pi-ai.config.providers.gateway upserted → ${patchPath}`);
      } catch (e) {
        patchFailure = (e && e.message ? e.message : String(e)) + '（文件：' + patchPath + '）';
        console.error(`[write-dsh] ⚠ profile patch 写入失败：${e && e.message ? e.message : e}`);
      }
    } else {
      console.log(`[write-dsh] profile patch (${profileName}): no change needed`);
    }
  } else {
    console.log(`[write-dsh] profile patch skipped: ${profileDir} 不存在（只写了 settings.yaml）`);
  }

  // credentials.yaml: upsert DSH_GATEWAY_API_KEY under refs（key 使用 YAML 转义）
  let creds = fs.existsSync(credsPath) ? fs.readFileSync(credsPath, 'utf8') : '';
  const keyRe = new RegExp('^  DSH_GATEWAY_API_KEY:.*$', 'm');
  if (keyRe.test(creds)) {
    creds = creds.replace(keyRe, `  DSH_GATEWAY_API_KEY: ${apiKeyYaml}`);
  } else {
    if (/^refs:\s*$/m.test(creds)) {
      creds = creds.replace(/^refs:\s*$/m, `refs:\n  DSH_GATEWAY_API_KEY: ${apiKeyYaml}`);
    } else if (creds.trim().length > 0) {
      creds = creds.trimEnd() + `\nrefs:\n  DSH_GATEWAY_API_KEY: ${apiKeyYaml}\n`;
    } else {
      creds = `version: 1\nrefs:\n  DSH_GATEWAY_API_KEY: ${apiKeyYaml}\n`;
    }
  }
  // 第四轮审计修复：原子写 + 建目录 + 首次备份（credentials 此前**完全没有备份**，
  // 而它装着用户全部供应商密钥）
  writeFileAtomicDsh(credsPath, creds, '.bak-gateway');
  console.log(`[write-dsh] credentials.yaml: DSH_GATEWAY_API_KEY set`);
  // 三份都尝试过之后再决定成败：patch 失败 = 新版 dsh 里看不到网关，必须非零退出，
  // 否则 target-dsh 的"只看 settings/credentials"判定会把它当成成功。见上面 patchFailure 的说明。
  if (patchFailure) {
    throw new Error('profile patch 写入失败，dsh 0.1.7+ 不会加载网关配置：' + patchFailure
      + '。settings.yaml / credentials.yaml 已写入，可先用老版本 dsh，或按上面提示手工补 patch。');
  }
  console.log(`[write-dsh] OK — gateway registered at ${baseURL} with ${models.length} models`);
}

/* ---------------- main ---------------- */
// 进程级兜底：任何未捕获的异步/同步异常都记录日志而非崩溃（H3）
process.on('unhandledRejection', (reason) => {
  log(`unhandledRejection: ${reason instanceof Error ? reason.stack || reason.message : String(reason)}`);
});
process.on('uncaughtException', (err) => {
  log(`uncaughtException: ${err.stack || err.message}`);
});
// 有条件退出前再落一次日志
process.on('exit', (code) => {
  try { fs.appendFileSync(LOG_PATH, `[${localStamp()}] exit code=${code}\n`); } catch { }
});

if (process.argv.includes('--write-dsh')) {
  // 第四轮审计修复（严重）：失败必须**以非零退出码结束**。
  // 旧实现里 writeDshConfig 的裸抛（配置被手改坏/BOM → JSON.parse 抛；写文件 ENOENT/EACCES/
  // 被编辑器独占 → writeFileSync 抛）会冒泡到上面那个只记日志、既不 exit 也不设 exitCode 的
  // uncaughtException 处理器 → 进程"正常"收尾、**退出码 0、stdout 为空**。
  // 而调用方正是按退出码判定成败（gateway-manager.js: `if (code === 0)`）→ UI 弹
  // "已写入 dsh 配置"，实际一个字节都没写。这里捕获取代兜底，明确返回 2。
  try {
    writeDshConfig(process.argv.slice(2));
  } catch (err) {
    const msg = err && err.stack ? err.stack : String(err);
    log(`[write-dsh] 失败：${msg}`);
    console.error(`[write-dsh] FAILED: ${err && err.message ? err.message : err}`);
    process.exit(2);
  }
} else {
  // 服务启动：--config / --log 可覆盖默认的 %APPDATA%\DSHDesktop 路径，
  // 使 dsh-app/桌面助手能把配置与日志指向自己的数据目录（否则误读/写旧位置）
  //
  // ⚠ 2026-11 审计 s02-⑤：**区分"没传开关"与"传了但没给值"**。
  // 实验：`model-gateway.mjs --config --log x.log` 会在 cwd 里生成一个名叫 `--log` 的
  // 配置模板，然后报"配置无法加载（--config --log）"—— 用户看到的是一个莫名的文件名，
  // 而真正的原因是启动脚本里的变量展开成了空串、参数顺序拼错。这类"参数没写对"
  // 绝不能降级成"配置文件坏了"，更不能带着默认路径继续跑、在别处写出垃圾文件。
  const usage = '用法：model-gateway.mjs [--config <path>] [--log <path>]（或用 --write-dsh 写 dsh 配置）';
  for (const flag of ['--config', '--log']) {
    if (argvHas(flag) && argvGet(flag) === undefined) {
      const msg = flag + ' 需要一个路径 —— ' + usage;
      try { log(msg); } catch (_) { /* 日志本身失败也要退出 */ }
      try { console.error('[gateway] ' + msg); } catch (_) { /* 忽略 */ }
      process.exit(2);
    }
    // 不支持 `--config=<path>` 这种 `=` 形态（历史上就没支持过）。若不专门拦，
    // argvGet 找不到该 token 会**静默回落到默认路径** —— 用户以为已指定，实际在写别处。
    // 与其猜，不如直接说清楚该写成什么样子。
    const eq = process.argv.find((a) => typeof a === 'string' && a.startsWith(flag + '='));
    if (eq) {
      const msg = '不支持 "' + eq + '" 这种写法，请改成 ' + flag + ' <path> —— ' + usage;
      try { log(msg); } catch (_) { /* 日志本身失败也要退出 */ }
      try { console.error('[gateway] ' + msg); } catch (_) { /* 忽略 */ }
      process.exit(2);
    }
  }
  const cfgFromArg = argvGet('--config');
  if (cfgFromArg) CONFIG_PATH = cfgFromArg;
  const logFromArg = argvGet('--log');
  if (logFromArg) LOG_PATH = logFromArg;
  // s02-④：LOG_PATH 到这里才是最终值（--log 会改掉它）→ 此时建目录，
  // 否则默认的 `<APP_DIR>/logs/` 根本不存在，所有日志会被静默丢弃。
  logDirReady = false;
  ensureLogDir();
  const cfg = loadConfig();
  // 2026-11 审计 s02-①③：**三支**，不能再用"真值/假值"二分。
  // 旧实现把"刚生成模板"和"配置解析失败"挤进同一个 else，于是首次运行明明成功了，
  // 却以 exit 2 + "配置无法加载"上报，stdout 与 stderr 自相矛盾，
  // 宿主也把它记成"命令行/配置错误"（describeExitCode(2)）。
  if (cfg && cfg.__created) {
    // 模板已落盘：这不是故障，但也**不能改成 exit 0** ——
    // describeExitCode(0) = "正常退出"，宿主会认为网关自己退了（M13 那个静默问题的反面）。
    // 保持非 0，用专门文案说清"接下来该做什么"。
    const msg = '已生成配置模板 ' + CONFIG_PATH + ' —— 请编辑 apiKey 与 providers 后重启网关（本次未启动服务）。';
    try { log(msg); } catch (_) { /* 日志本身失败也要退出 */ }
    try { console.error('[gateway] ' + msg); } catch (_) { /* 忽略 */ }
    process.exit(2);
  }
  if (cfg && cfg.__error === 'config-template-write-failed') {
    const msg = '无法写入配置模板 ' + CONFIG_PATH + '：' + (cfg.detail || '未知错误')
      + ' → 请检查该路径的父目录是否可写（父路径指向已存在的文件时必然失败），或用 --config 指定其它位置。';
    try { log(msg); } catch (_) { /* 日志本身失败也要退出 */ }
    try { console.error('[gateway] ' + msg); } catch (_) { /* 忽略 */ }
    process.exit(2);
  }
  if (cfg) startServer(cfg);
  else {
    // ⚠⚠ 配置读不出来时**必须**以非 0 退出（2026-11-12 审计 M13）。
    //
    // 旧实现是 `if (cfg) startServer(cfg);` 就完事 —— 没有 else。于是配置里少一个逗号时：
    // loadConfig 记一条 log 后 return null，startServer 从未调用，**事件循环里没有任何
    // 句柄** → 进程"自然结束"，Node 以 **exit code 0** 退出。
    //
    // 后果链（已用真实引擎复现）：
    //   宿主看到 exit 0 → describeExitCode(0) = "正常退出（exit 0）"，
    //   但 _appQuitting/stopping 都是 false → 归因写 "触发方=**非预期**"
    //   → 同一行里既说"正常"又说"非预期"；然后 self-heal 每 3 秒重拉一次，
    //   10 分钟内满 5 次放弃。用户看到的是"网关自己不停重启/闪退"，
    //   而日志里**没有任何错误**（只有一行 config parse error），也没有 crash dump。
    //   这正是历史"闪退查不出根因"的一条真实来源。
    //
    // 现在：明确以 exit 2 退出（宿主侧 describeExitCode 已把 2 映射为
    // "命令行/配置错误（引擎的 exit 2）"），并且不再让宿主进入"看起来是正常退出"的歧义。
    //
    // 注意 stderr 也写一遍：宿主把引擎的 stderr 收进 app.log 的 pushLog，
    // 这一行会直接出现在界面的日志页里，用户能立刻看到"配置文件坏了"。
    const msg = '配置无法加载（--config ' + CONFIG_PATH + '）→ 拒绝以"空配置"启动，进程退出码 2。';
    try { log(msg); } catch (_) { /* 日志本身失败也要退出 */ }
    try { console.error('[gateway] ' + msg); } catch (_) { /* 忽略 */ }
    process.exit(2);
  }
}

// 来源：dsh-desktop-github/gateway/model-gateway.mjs（DSH 桌面助手模型网关，随本应用原样分发）
