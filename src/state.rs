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

    /// 一键恢复：清空所有熔断/冷却。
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
