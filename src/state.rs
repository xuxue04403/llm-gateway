//! 进程内共享状态：熔断器、冷却、轮询计数。

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 熔断阈值：连续失败 N 次后打开，冷却 T 秒。
const BREAKER_THRESHOLD: u32 = 3;
const BREAKER_COOLDOWN: Duration = Duration::from_secs(60);
/// 429 单独的冷却（限流要更久）
const RATE_LIMIT_COOLDOWN: Duration = Duration::from_secs(30);

#[derive(Debug, Clone)]
struct BreakerEntry {
    failures: u32,
    open_until: Option<Instant>,
    last_reason: String,
}

pub struct State {
    breakers: Mutex<HashMap<String, BreakerEntry>>,
    rr_counters: Mutex<HashMap<String, u64>>,
    pub started_at: Instant,
    pub requests_total: AtomicU64,
    pub requests_ok: AtomicU64,
    pub requests_fail: AtomicU64,
    /// 三项防护的运行期计数（进程内累计，重启归零 —— 与 Node 一致：
    /// 这三个数回答的是"这个进程替你做了什么"，不是"历史上做过多少"）。
    pub guard_loop: AtomicU64,
    pub guard_tool_loop: AtomicU64,
    pub guard_roomy: AtomicU64,
    /// `previous_response_id` 模式下"死循环无法判定"的提示：同一 response.id 只记一次。
    loop_undetectable: Mutex<std::collections::HashSet<String>>,
    /// 多 baseURL 的地址级健康状态：key = `provider\u{1}url`。
    ///
    /// 与熔断器分开维护，理由：
    ///   · 熔断器的 key 是 `provider+model`，一个模型挂了不代表这家的**地址**挂了；
    ///   · 地址级状态要能独立于模型判断（换地址只跟"这个 URL 通不通"有关）。
    base_health: Mutex<HashMap<String, BaseHealth>>,
    /// 慢自适应降级状态：key 同熔断器（`provider\u{1}model`）。
    slow: Mutex<HashMap<String, SlowEntry>>,
}

/// 慢判定阈值（不是绝对标准，只抓「明显拖后腿」的）：
/// 首字等多久 / 生成速度多慢算一次慢样本。
const SLOW_WINDOW: usize = 5;
const SLOW_TTFB_MS: u64 = 25_000;
const SLOW_SPEED_TPS: f64 = 30.0;
/// 生成太短（段时间/输出太少）时速度测不准，不参与速度判定。
const SLOW_SPEED_MIN_GEN_MS: u64 = 8_000;
const SLOW_SPEED_MIN_OUT_TOK: u64 = 100;
/// 最近 `SLOW_WINDOW` 次成功里至少几次慢样本才降级。
const SLOW_HITS_TO_DEMOTE: usize = 3;
const SLOW_MIN_SAMPLES: usize = 3;
/// 降级冷却：首次 15 分钟，之后每探测失败一次翻倍，最多 1 小时。
const SLOW_BASE_COOLDOWN: Duration = Duration::from_secs(900);
const SLOW_MAX_COOLDOWN: Duration = Duration::from_secs(3600);

// ───────────────────────── P2-3：prompt 长度感知的显式成本权重 ─────────────────────────
//
// 为什么需要：25s 的固定「首字慢」阈值对 5k prompt 与 150k prompt 是同一个数，
// 但上游预填充的时间本来就跟 prompt 长度近似成正比。prompt 越大，同样的首字等待
// 越是正常成本；不区分就会把「只是上下文长」的健康供应商误降级。
//
// 口径：costFactor = 1 + (promptTokens / 100k) × promptCostWeight；
//   · 只放宽「首字慢」的阈值（SLOW_TTFB_MS × costFactor），不改生成速度阈值；
//   · 权重由配置 `promptCostWeight` 显式声明（缺省 0.5），不隐式自适应；
//   · prompt = 上游真实看到的全部输入 token（含缓存读/写，见 usage::Record::prompt_tokens）。
pub const PROMPT_COST_UNIT_TOK: f64 = 100_000.0;
pub const DEFAULT_PROMPT_COST_WEIGHT: f64 = 0.5;
pub const MAX_PROMPT_COST_WEIGHT: f64 = 5.0;

static PROMPT_COST_WEIGHT_BITS: AtomicU64 =
    AtomicU64::new(DEFAULT_PROMPT_COST_WEIGHT.to_bits());

/// 设置进程级 prompt 成本权重（每 100k prompt token 对首字阈值放宽的倍数）。
/// 非有限或 ≤0 视为 0（关闭，阈值固定 25s）；超过上限收敛到 `MAX_PROMPT_COST_WEIGHT`。
pub fn set_prompt_cost_weight(w: f64) {
    let w = if w.is_finite() && w > 0.0 {
        w.min(MAX_PROMPT_COST_WEIGHT)
    } else {
        0.0
    };
    PROMPT_COST_WEIGHT_BITS.store(w.to_bits(), Ordering::Relaxed);
}

/// 当前生效的 prompt 成本权重。
pub fn prompt_cost_weight() -> f64 {
    f64::from_bits(PROMPT_COST_WEIGHT_BITS.load(Ordering::Relaxed))
}

/// 计算一次请求的显式成本权重：`1 + promptTokens/100k × weightPerUnit`。
/// 只影响「首字慢」阈值；生成速度判定不乘这个系数。
pub fn prompt_cost_factor(prompt_tokens: u64, weight_per_unit: f64) -> f64 {
    let w = if weight_per_unit.is_finite() && weight_per_unit > 0.0 {
        weight_per_unit.min(MAX_PROMPT_COST_WEIGHT)
    } else {
        0.0
    };
    1.0 + (prompt_tokens as f64 / PROMPT_COST_UNIT_TOK) * w
}

/// 首字慢阈值（毫秒）= 25s × 成本权重。
pub fn slow_ttfb_limit_ms(cost_factor: f64) -> u64 {
    (SLOW_TTFB_MS as f64 * cost_factor).round() as u64
}

/// 一个 `provider + model` 的慢状态。
#[derive(Debug, Clone)]
struct SlowEntry {
    /// 最近 `SLOW_WINDOW` 条成功样本（true = 慢）。
    samples: Vec<bool>,
    /// 连续降级次数（也是冷却翻倍的指数）；半开探测成功清零。
    strikes: u32,
    cooldown_until: Option<Instant>,
    last_reason: String,
    last_ttfb_ms: u64,
    last_out_tok: u64,
    last_dur_ms: u64,
}

impl SlowEntry {
    fn fresh() -> Self {
        Self {
            samples: Vec::new(),
            strikes: 0,
            cooldown_until: None,
            last_reason: String::new(),
            last_ttfb_ms: 0,
            last_out_tok: 0,
            last_dur_ms: 0,
        }
    }
}

/// 判定一次样本是否算「慢」。`stall=true` 是请求中断/超时 → 最坏样本。
/// `cost_factor` 是 P2-3 的 prompt 长度感知成本权重：只放宽首字阈值 25s × cost_factor。
fn slow_sample_reason(
    ttfb_ms: u64,
    out_tok: u64,
    dur_ms: u64,
    stall: bool,
    cost_factor: f64,
) -> Option<String> {
    if stall {
        return Some("请求中断/超时（中断越晚越糟）".to_string());
    }
    let limit_ms = slow_ttfb_limit_ms(cost_factor);
    if ttfb_ms >= limit_ms {
        return Some(format!(
            "首字慢（{:.1}s ≥ {:.1}s，成本权重 {:.2}）",
            ttfb_ms as f64 / 1000.0,
            limit_ms as f64 / 1000.0,
            cost_factor
        ));
    }
    let gen_ms = dur_ms.saturating_sub(ttfb_ms);
    if gen_ms >= SLOW_SPEED_MIN_GEN_MS && out_tok >= SLOW_SPEED_MIN_OUT_TOK {
        let tps = out_tok as f64 / (gen_ms as f64 / 1000.0);
        if tps < SLOW_SPEED_TPS {
            return Some(format!("生成慢（{:.1} tok/s < {:.0}）", tps, SLOW_SPEED_TPS));
        }
    }
    None
}

fn slow_cooldown_for(strikes: u32) -> Duration {
    let exp = strikes.saturating_sub(1).min(4);
    let secs = SLOW_BASE_COOLDOWN
        .as_secs()
        .saturating_mul(1u64 << exp)
        .min(SLOW_MAX_COOLDOWN.as_secs());
    Duration::from_secs(secs)
}

/// 单个上游地址的健康状态。
#[derive(Debug, Clone)]
struct BaseHealth {
    failures: u32,
    /// 冷却到什么时候；None = 正常可用。
    cooldown_until: Option<Instant>,
    last_reason: String,
    /// 最近一次成功的时间（给 /health 展示"这个地址还能用"）。
    last_ok: Option<Instant>,
}

impl BaseHealth {
    fn fresh() -> Self {
        Self {
            failures: 0,
            cooldown_until: None,
            last_reason: String::new(),
            last_ok: None,
        }
    }
}

impl State {
    pub fn new() -> Self {
        Self {
            breakers: Mutex::new(HashMap::new()),
            rr_counters: Mutex::new(HashMap::new()),
            started_at: Instant::now(),
            requests_total: AtomicU64::new(0),
            requests_ok: AtomicU64::new(0),
            requests_fail: AtomicU64::new(0),
            guard_loop: AtomicU64::new(0),
            guard_tool_loop: AtomicU64::new(0),
            guard_roomy: AtomicU64::new(0),
            loop_undetectable: Mutex::new(std::collections::HashSet::new()),
            base_health: Mutex::new(HashMap::new()),
            slow: Mutex::new(HashMap::new()),
        }
    }

    /// 记一次防护命中（loop / toolLoop / roomy）。
    pub fn bump_guard(&self, which: crate::config::GuardKind) {
        use crate::config::GuardKind::*;
        let a = match which {
            LoopGuard => &self.guard_loop,
            ToolLoop => &self.guard_tool_loop,
            Roomy => &self.guard_roomy,
        };
        a.fetch_add(1, Ordering::Relaxed);
    }

    pub fn guard_counts(&self) -> (u64, u64, u64) {
        (
            self.guard_loop.load(Ordering::Relaxed),
            self.guard_tool_loop.load(Ordering::Relaxed),
            self.guard_roomy.load(Ordering::Relaxed),
        )
    }

    /// 同一个 `previous_response_id` 是否已经提示过（第一次返回 true 并记住）。
    pub fn mark_loop_undetectable(&self, rid: &str) -> bool {
        let mut g = match self.loop_undetectable.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        if g.len() >= 256 {
            g.clear();
        }
        g.insert(rid.to_string())
    }

    fn key(provider: &str, model: &str) -> String {
        format!("{provider}\u{1}{model}")
    }

    // ───────────────────────── 多 baseURL 的地址级健康 ─────────────────────────

    fn base_key(provider: &str, url: &str) -> String {
        format!("{provider}\u{1}{url}")
    }

    /// 这个地址现在能不能用。
    ///
    /// 与熔断器一样是"惰性恢复"：冷却到期就顺手清掉状态，不需要后台定时器。
    pub fn base_usable(&self, provider: &str, url: &str) -> bool {
        let mut g = match self.base_health.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let k = Self::base_key(provider, url);
        match g.get_mut(&k) {
            Some(e) => match e.cooldown_until {
                Some(until) if Instant::now() < until => false,
                Some(_) => {
                    // 冷却结束 → 半开：允许再试一次，失败会重新计时。
                    e.cooldown_until = None;
                    e.failures = 0;
                    true
                }
                None => true,
            },
            None => true,
        }
    }

    pub fn base_record_success(&self, provider: &str, url: &str) {
        let mut g = match self.base_health.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let e = g
            .entry(Self::base_key(provider, url))
            .or_insert_with(BaseHealth::fresh);
        e.failures = 0;
        e.cooldown_until = None;
        e.last_reason.clear();
        e.last_ok = Some(Instant::now());
    }

    /// 记一次地址级失败。`rate_limited` 时冷却更久（被限流的地址换掉通常立刻有用）。
    ///
    /// 阈值比模型熔断器低一档的直觉理由：地址级失败是"这条链路不通"，
    /// 不像模型级失败可能只是这个模型这次排队；但太激进会让抖动放大成频繁切换，
    /// 所以仍要求连续 2 次。
    pub fn base_record_failure(&self, provider: &str, url: &str, reason: &str, rate_limited: bool) {
        const BASE_FAIL_THRESHOLD: u32 = 2;
        const BASE_COOLDOWN: Duration = Duration::from_secs(120);
        const BASE_RATE_COOLDOWN: Duration = Duration::from_secs(60);

        let mut g = match self.base_health.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        // 粗粒度上限：provider×url 的组合是配置决定的，正常不会很大，
        // 但配置文件可能被反复导入，加个上限防止无限增长。
        if g.len() > 512 {
            g.retain(|_, v| v.cooldown_until.map(|u| u > Instant::now()).unwrap_or(false));
        }
        let e = g
            .entry(Self::base_key(provider, url))
            .or_insert_with(BaseHealth::fresh);
        e.failures += 1;
        e.last_reason = reason.to_string();
        if rate_limited {
            e.cooldown_until = Some(Instant::now() + BASE_RATE_COOLDOWN);
            e.failures = 0;
        } else if e.failures >= BASE_FAIL_THRESHOLD {
            e.cooldown_until = Some(Instant::now() + BASE_COOLDOWN);
        }
    }

    /// 这家还有几个地址可用（用于判断"是不是全挂了"）。
    pub fn usable_base_count(&self, provider: &str, urls: &[String]) -> usize {
        urls.iter().filter(|u| self.base_usable(provider, u)).count()
    }

    /// 给 /health 用：这家的地址级状态。
    pub fn base_snapshot(&self, provider: &str, urls: &[String]) -> Vec<serde_json::Value> {
        let g = match self.base_health.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let now = Instant::now();
        urls.iter()
            .map(|u| {
                let e = g.get(&Self::base_key(provider, u));
                let cooling_sec = e
                    .and_then(|x| x.cooldown_until)
                    .filter(|until| *until > now)
                    .map(|until| until.saturating_duration_since(now).as_secs())
                    .unwrap_or(0);
                serde_json::json!({
                    "url": u,
                    "coolingSec": cooling_sec,
                    "failures": e.map(|x| x.failures).unwrap_or(0),
                    "reason": e.map(|x| x.last_reason.as_str()).unwrap_or(""),
                })
            })
            .collect()
    }

    /// 一键恢复时同时清空地址级冷却（否则界面上"恢复"了但地址还在冷却）。
    pub fn reset_bases(&self) -> usize {
        let mut g = match self.base_health.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let n = g.values().filter(|e| e.cooldown_until.is_some()).count();
        g.clear();
        n
    }

    // ───────────────────────── 慢自适应降级 ─────────────────────────

    /// 这家这个模型现在是否处于「慢降级」冷却中。
    ///
    /// 惰性恢复：冷却到期即返回 false（半开），让一次探测请求去判定它是否真的恢复。
    pub fn slow_is_demoted(&self, provider: &str, model: &str) -> bool {
        let g = match self.slow.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        match g.get(&Self::key(provider, model)) {
            Some(e) => e.cooldown_until.map(|u| Instant::now() < u).unwrap_or(false),
            None => false,
        }
    }

    /// 记一次结果样本（成功或中断），返回 `Some(原因)` 表示这次触发了降级。
    ///
    /// `stall=true`：请求超时 / 流中断 / 读失败 —— 最坏样本。
    /// 规则：
    ///   · 正常：最近 5 次成功里 ≥3 次慢、且至少有 3 条样本 → 进冷却 15 分钟；
    ///   · 冷却到期后的第一次结果是探测：快 → 立即恢复；慢 → 冷却翻倍（最多 1 小时）。
    pub fn slow_record(
        &self,
        provider: &str,
        model: &str,
        ttfb_ms: u64,
        out_tok: u64,
        dur_ms: u64,
        stall: bool,
        cost_factor: f64,
    ) -> Option<String> {
        if provider.is_empty() || model.is_empty() {
            return None;
        }
        let reason = slow_sample_reason(ttfb_ms, out_tok, dur_ms, stall, cost_factor);
        let mut g = match self.slow.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        if g.len() > 1000 {
            let now = Instant::now();
            g.retain(|_, v| v.cooldown_until.map(|u| u > now).unwrap_or(false) || v.strikes > 0);
        }
        let e = g
            .entry(Self::key(provider, model))
            .or_insert_with(SlowEntry::fresh);
        let now = Instant::now();
        let in_cooldown = e.cooldown_until.map(|u| now < u).unwrap_or(false);
        e.samples.push(reason.is_some());
        if e.samples.len() > SLOW_WINDOW {
            let extra = e.samples.len() - SLOW_WINDOW;
            e.samples.drain(0..extra);
        }
        e.last_ttfb_ms = ttfb_ms;
        e.last_out_tok = out_tok;
        e.last_dur_ms = dur_ms;
        if in_cooldown {
            return None;
        }
        let Some(reason) = reason else {
            // 快样本：若之前在等半开探测结果，这次成功就是「确实恢复了」。
            if e.strikes > 0 {
                e.strikes = 0;
                e.cooldown_until = None;
                e.samples.clear();
                e.last_reason.clear();
            }
            return None;
        };
        if e.strikes > 0 {
            // 半开探测仍慢：不是重新数样本，而是立刻翻倍冷却。
            e.strikes = e.strikes.saturating_add(1);
            let cool = slow_cooldown_for(e.strikes);
            e.cooldown_until = Some(now + cool);
            e.last_reason = format!(
                "{}（半开探测仍慢，第 {} 次降级，冷却 {}s）",
                reason,
                e.strikes,
                cool.as_secs()
            );
            return Some(e.last_reason.clone());
        }
        let slow_n = e.samples.iter().filter(|x| **x).count();
        if e.samples.len() >= SLOW_MIN_SAMPLES && slow_n >= SLOW_HITS_TO_DEMOTE {
            e.strikes = 1;
            let cool = slow_cooldown_for(1);
            e.cooldown_until = Some(now + cool);
            e.last_reason = format!(
                "最近 {} 次里有 {} 次慢（{}），冷却 {}s",
                e.samples.len(),
                slow_n,
                reason,
                cool.as_secs()
            );
            return Some(e.last_reason.clone());
        }
        None
    }

    /// 请求超时 / 流中断 / 读取失败：记一条最坏样本。
    pub fn slow_record_stall(&self, provider: &str, model: &str) -> Option<String> {
        self.slow_record(provider, model, 0, 0, 0, true, 1.0)
    }

    /// 一键恢复：清空所有慢降级状态，返回清掉时仍在冷却中的条数。
    pub fn slow_reset(&self) -> usize {
        let mut g = match self.slow.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let now = Instant::now();
        let n = g
            .values()
            .filter(|e| e.cooldown_until.map(|u| u > now).unwrap_or(false))
            .count();
        g.clear();
        n
    }

    /// 当前慢降级冷却中的条目（给 /health）。
    pub fn slow_snapshot(&self) -> Vec<serde_json::Value> {
        let g = match self.slow.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let now = Instant::now();
        let mut out = Vec::new();
        for (k, e) in g.iter() {
            let Some(until) = e.cooldown_until else { continue };
            if until <= now {
                continue;
            }
            let mut parts = k.splitn(2, '\u{1}');
            let provider = parts.next().unwrap_or("");
            let model = parts.next().unwrap_or("");
            let slow_n = e.samples.iter().filter(|x| **x).count();
            out.push(serde_json::json!({
                "provider": provider,
                "model": model,
                "cooldownSec": until.saturating_duration_since(now).as_secs(),
                "strikes": e.strikes,
                "samples": e.samples.len(),
                "slowSamples": slow_n,
                "lastTtfbMs": e.last_ttfb_ms,
                "lastOutTok": e.last_out_tok,
                "lastDurMs": e.last_dur_ms,
                "reason": e.last_reason,
            }));
        }
        out.sort_by(|a, b| {
            a["provider"]
                .as_str()
                .unwrap_or("")
                .cmp(b["provider"].as_str().unwrap_or(""))
                .then(
                    a["model"]
                        .as_str()
                        .unwrap_or("")
                        .cmp(b["model"].as_str().unwrap_or("")),
                )
        });
        out.truncate(50);
        out
    }

    pub fn breaker_is_open(&self, provider: &str, model: &str) -> bool {
        let mut g = match self.breakers.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let k = Self::key(provider, model);
        match g.get_mut(&k) {
            Some(e) => {
                if let Some(until) = e.open_until {
                    if Instant::now() >= until {
                        // 冷却结束 → 半开：清掉打开状态，允许再试一次
                        e.open_until = None;
                        e.failures = 0;
                        return false;
                    }
                    return true;
                }
                false
            }
            None => false,
        }
    }

    pub fn record_success(&self, provider: &str, model: &str) {
        let mut g = match self.breakers.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let k = Self::key(provider, model);
        if let Some(e) = g.get_mut(&k) {
            e.failures = 0;
            e.open_until = None;
            e.last_reason.clear();
        }
    }

    pub fn record_failure(&self, provider: &str, model: &str, reason: &str, rate_limited: bool) {
        let mut g = match self.breakers.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let k = Self::key(provider, model);
        let e = g.entry(k).or_insert(BreakerEntry {
            failures: 0,
            open_until: None,
            last_reason: String::new(),
        });
        e.failures += 1;
        e.last_reason = reason.to_string();
        let hit_rate_limit = rate_limited || e.failures >= BREAKER_THRESHOLD;
        if hit_rate_limit {
            let cool = if rate_limited {
                RATE_LIMIT_COOLDOWN
            } else {
                BREAKER_COOLDOWN
            };
            e.open_until = Some(Instant::now() + cool);
        }
    }

    /// 轮询起点：同一模型每次请求 +1。
    pub fn next_rr(&self, model: &str) -> u64 {
        let mut g = match self.rr_counters.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        // 粗粒度上限，防客户端可控的 model 串撑爆内存
        if g.len() > 1000 {
            g.clear();
        }
        let e = g.entry(model.to_string()).or_insert(0);
        let n = *e;
        *e = n + 1;
        n
    }

    /// 一键恢复：清空所有模型熔断（地址级冷却由 `reset_bases` 单独清）。
    ///
    /// ⚠ 这里**只**返回模型熔断条数：调用方要把它显示成「模型」那一栏，
    /// 混进地址数会让界面报出一个对不上的数字。
    pub fn reset_all(&self) -> usize {
        let mut g = match self.breakers.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let n = g.values().filter(|e| e.open_until.is_some()).count();
        g.clear();
        n
    }

    /// 当前真在冷却的条目（给 /health）。
    pub fn breaker_snapshot(&self) -> Vec<serde_json::Value> {
        let g = match self.breakers.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let now = Instant::now();
        let mut out = Vec::new();
        for (k, e) in g.iter() {
            let Some(until) = e.open_until else { continue };
            if until <= now {
                continue;
            }
            let mut parts = k.splitn(2, '\u{1}');
            out.push(serde_json::json!({
                "provider": parts.next().unwrap_or(""),
                "model": parts.next().unwrap_or(""),
                "failures": e.failures,
                "cooldownSec": until.saturating_duration_since(now).as_secs(),
                "reason": e.last_reason,
            }));
        }
        out.sort_by(|a, b| {
            a["provider"]
                .as_str()
                .unwrap_or("")
                .cmp(b["provider"].as_str().unwrap_or(""))
        });
        out.truncate(50);
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 冷却时长必须真的随时间走：`base_usable` 是惰性恢复的，
    /// 若它只清 `cooldown_until` 而不清 `failures`，阈值 2 次很快又会被触发。
    #[test]
    fn base_success_clears_failures_and_cooldown() {
        let st = State::new();
        let p = "prov";
        let u = "https://a.example.com";
        st.base_record_failure(p, u, "boom1", false);
        assert!(st.base_usable(p, u), "一次失败不该立刻冷却（阈值 2）");
        st.base_record_failure(p, u, "boom2", false);
        assert!(!st.base_usable(p, u), "连续两次失败应进冷却");
        st.base_record_success(p, u);
        assert!(st.base_usable(p, u), "成功一次应立刻清掉冷却");
    }

    #[test]
    fn rate_limited_cools_down_immediately() {
        let st = State::new();
        let u = "https://b.example.com";
        st.base_record_failure("prov", u, "429", true);
        assert!(!st.base_usable("prov", u), "限流应一次就冷却");
    }

    #[test]
    fn reset_all_clears_breakers_and_bases_separately() {
        let st = State::new();
        for i in 0..3 {
            let u = format!("https://c{i}.example.com");
            st.base_record_failure("prov", &u, "429", true);
        }
        st.record_failure("prov", "m1", "boom", true);
        st.record_failure("prov", "m1", "boom", true);
        st.record_failure("prov", "m1", "boom", true);
        assert!(st.breaker_is_open("prov", "m1"));
        // 模型熔断条数与地址冷却条数是两张表，reset_all 只报前者，
        // 否则界面「模型」那一栏会显示一个对不上的数字。
        assert_eq!(st.reset_all(), 1, "只应报模型熔断条数");
        assert!(!st.breaker_is_open("prov", "m1"));
        assert_eq!(st.reset_bases(), 3, "地址冷却要能被单独清掉");
        assert_eq!(st.usable_base_count("prov", &[]), 0);
    }

    /// 全部地址都坏时，pick_base 必须挑"失败最少/冷却最快结束"的那个，
    /// 而不是直接放弃 —— 这条逻辑依赖 snapshot 的字段顺序，单独锁住。
    #[test]
    fn snapshot_reports_cooling_seconds() {
        let st = State::new();
        let urls = vec![
            "https://d1.example.com".to_string(),
            "https://d2.example.com".to_string(),
        ];
        st.base_record_failure("prov", &urls[0], "429", true);
        let snap = st.base_snapshot("prov", &urls);
        assert_eq!(snap.len(), 2);
        assert_eq!(snap[0]["url"].as_str().unwrap(), urls[0]);
        assert!(snap[0]["coolingSec"].as_u64().unwrap() > 0);
        assert_eq!(snap[1]["coolingSec"].as_u64().unwrap(), 0);
        assert_eq!(st.usable_base_count("prov", &urls), 1);
    }

    #[test]
    fn slow_three_slow_samples_demote_and_snapshot_reports_it() {
        let st = State::new();
        // 30s 首字 → 慢样本
        assert!(st.slow_record("opencode", "m", 30_000, 10, 35_000, false, 1.0).is_none());
        assert!(st.slow_record("opencode", "m", 25_000, 10, 30_000, false, 1.0).is_none());
        assert!(!st.slow_is_demoted("opencode", "m"), "两条慢样本还不能降级");
        let reason = st.slow_record("opencode", "m", 28_000, 10, 30_000, false, 1.0);
        assert!(reason.is_some(), "第三条慢样本应触发降级");
        assert!(st.slow_is_demoted("opencode", "m"));
        let snap = st.slow_snapshot();
        assert_eq!(snap.len(), 1);
        assert_eq!(snap[0]["provider"], "opencode");
        assert_eq!(snap[0]["model"], "m");
        assert_eq!(snap[0]["strikes"], 1);
        assert!(snap[0]["cooldownSec"].as_u64().unwrap() > 800);
        assert!(snap[0]["reason"].as_str().unwrap().contains("首字慢"));
        // 别家、别的模型不受影响
        assert!(!st.slow_is_demoted("amd", "m"));
        assert!(!st.slow_is_demoted("opencode", "m2"));
    }

    #[test]
    fn slow_speed_rule_ignores_short_generations_and_fast_samples_reset() {
        let st = State::new();
        // 生成 12s、输出 100 tok → 8.3 tok/s < 30 → 慢
        for _ in 0..2 {
            assert!(st.slow_record("p", "m", 5_000, 100, 17_000, false, 1.0).is_none());
        }
        // 生成只有 5s（< 8s 下限，测不准）→ 不算慢，且不会把前面样本的势头直接推成降级
        assert!(st.slow_record("p", "m", 5_000, 100, 10_000, false, 1.0).is_none());
        assert!(!st.slow_is_demoted("p", "m"));
        // 再来一条真慢样本 → 5 条窗口里 3 条慢 → 降级
        assert!(st.slow_record("p", "m", 5_000, 100, 17_000, false, 1.0).is_some());
        assert!(st.slow_is_demoted("p", "m"));

        // 另一组：正常快样本永远不该降级
        let st = State::new();
        for _ in 0..10 {
            assert!(st.slow_record("p", "m", 2_000, 100, 4_000, false, 1.0).is_none());
        }
        assert!(!st.slow_is_demoted("p", "m"));
        assert!(st.slow_snapshot().is_empty());
    }

    #[test]
    fn slow_stall_counts_as_slow_and_probe_failure_doubles_cooldown() {
        let st = State::new();
        for _ in 0..2 {
            assert!(st.slow_record_stall("amd", "m").is_none());
        }
        assert!(st.slow_record_stall("amd", "m").is_some());
        assert!(st.slow_is_demoted("amd", "m"));
        {
            // 把冷却拨到过去，模拟 15 分钟到期。
            let mut g = st.slow.lock().unwrap();
            let e = g.get_mut(&State::key("amd", "m")).unwrap();
            assert_eq!(e.strikes, 1);
            e.cooldown_until = Some(Instant::now() - Duration::from_secs(1));
        }
        // 到期即半开：不再降级，允许一次探测。
        assert!(!st.slow_is_demoted("amd", "m"));
        // 探测仍慢 → 立即再次降级并翻倍冷却（strikes=2 → 1800s）。
        let reason = st.slow_record("amd", "m", 40_000, 10, 41_000, false, 1.0);
        assert!(reason.is_some());
        assert!(reason.as_deref().unwrap().contains("半开探测仍慢"));
        let g = st.slow.lock().unwrap();
        let e = g.get(&State::key("amd", "m")).unwrap();
        assert_eq!(e.strikes, 2);
        let left = e.cooldown_until.unwrap().saturating_duration_since(Instant::now());
        assert!(left.as_secs() > 1_700 && left.as_secs() <= 1_800, "冷却应翻倍到 1800s，实际 {left:?}");
        drop(g);
        // 再到期，一次快样本就恢复，并清掉 strikes。
        {
            let mut g = st.slow.lock().unwrap();
            let e = g.get_mut(&State::key("amd", "m")).unwrap();
            e.cooldown_until = Some(Instant::now() - Duration::from_secs(1));
        }
        assert!(!st.slow_is_demoted("amd", "m"));
        assert!(st.slow_record("amd", "m", 2_000, 200, 5_000, false, 1.0).is_none());
        assert!(!st.slow_is_demoted("amd", "m"));
        let g = st.slow.lock().unwrap();
        assert_eq!(g.get(&State::key("amd", "m")).unwrap().strikes, 0);
    }

    #[test]
    fn slow_reset_clears_demotions() {
        let st = State::new();
        for _ in 0..3 {
            st.slow_record("p", "m", 40_000, 10, 41_000, false, 1.0);
        }
        assert!(st.slow_is_demoted("p", "m"));
        assert_eq!(st.slow_reset(), 1);
        assert!(!st.slow_is_demoted("p", "m"));
        assert!(st.slow_snapshot().is_empty());
    }

    #[test]
    fn prompt_cost_factor_is_explicit_and_clamped() {
        // 无 prompt → 无放宽
        assert!((prompt_cost_factor(0, 0.5) - 1.0).abs() < 1e-9);
        // 100k prompt、权重 0.5 → 1.5×（25s → 37.5s）
        assert!((prompt_cost_factor(100_000, 0.5) - 1.5).abs() < 1e-9);
        // 200k prompt、权重 0.5 → 2.0×
        assert!((prompt_cost_factor(200_000, 0.5) - 2.0).abs() < 1e-9);
        // 0 / 负数 / 非有限权重 → 当作 0（关闭）
        assert!((prompt_cost_factor(200_000, 0.0) - 1.0).abs() < 1e-9);
        assert!((prompt_cost_factor(200_000, -1.0) - 1.0).abs() < 1e-9);
        assert!((prompt_cost_factor(200_000, f64::NAN) - 1.0).abs() < 1e-9);
        // 上限 5×/100k
        assert!((prompt_cost_factor(100_000, 1000.0) - 6.0).abs() < 1e-9);
        assert_eq!(slow_ttfb_limit_ms(1.5), 37_500);
        assert_eq!(slow_ttfb_limit_ms(1.0), 25_000);
        // 全局权重：设置/读取 + 非法值收敛到 0、上限收敛到 5
        set_prompt_cost_weight(0.5);
        assert!((prompt_cost_weight() - 0.5).abs() < 1e-9);
        set_prompt_cost_weight(-3.0);
        assert_eq!(prompt_cost_weight(), 0.0);
        set_prompt_cost_weight(f64::INFINITY);
        assert_eq!(prompt_cost_weight(), 0.0);
        set_prompt_cost_weight(100.0);
        assert_eq!(prompt_cost_weight(), MAX_PROMPT_COST_WEIGHT);
        // 复位，避免影响同进程其它测试
        set_prompt_cost_weight(DEFAULT_PROMPT_COST_WEIGHT);
    }

    #[test]
    fn long_prompt_relaxes_ttfb_threshold_but_not_generation_speed() {
        let st = State::new();
        // 100k prompt、权重 0.5 → 阈值 37.5s：30s 首字不再算慢。
        let cost = prompt_cost_factor(100_000, 0.5);
        for _ in 0..4 {
            assert!(st.slow_record("p", "m", 30_000, 10, 31_000, false, cost).is_none());
        }
        assert!(!st.slow_is_demoted("p", "m"), "长 prompt 的 30s 首字不应触发慢降级");
        // 超过放宽后的阈值（40s ≥ 37.5s）仍算慢；3 次才降级。
        assert!(st.slow_record("p", "m", 40_000, 10, 41_000, false, cost).is_none());
        assert!(st.slow_record("p", "m", 40_000, 10, 41_000, false, cost).is_none());
        let r = st.slow_record("p", "m", 40_000, 10, 41_000, false, cost);
        assert!(r.as_deref().unwrap().contains("成本权重 1.50"), "原因应带上成本权重：{r:?}");
        assert!(st.slow_is_demoted("p", "m"));

        // 权重 0（显式关闭）== 固定 25s：30s 首字 3 次即降级。
        let st = State::new();
        let cost0 = prompt_cost_factor(100_000, 0.0);
        for _ in 0..2 {
            assert!(st.slow_record("q", "m", 30_000, 10, 31_000, false, cost0).is_none());
        }
        assert!(st.slow_record("q", "m", 30_000, 10, 31_000, false, cost0).is_some());
        assert!(st.slow_is_demoted("q", "m"));

        // 生成速度阈值不乘成本权重：长 prompt 下 100 tok / 12s 仍算慢。
        let st = State::new();
        for _ in 0..2 {
            assert!(st.slow_record("r", "m", 5_000, 100, 17_000, false, cost).is_none());
        }
        assert!(st.slow_record("r", "m", 5_000, 100, 17_000, false, cost).is_some());
        assert!(st.slow_is_demoted("r", "m"));
    }
}

