//! sticky 会话亲和 —— 同一对话尽量固定走同一供应商（借鉴 dsh-xdpool 的
//! sticky-affinity 设计：多轮对话不走马灯，"同一模型不同家质量不一"时尤其重要）。
//!
//! ## 对话键（conversationKey）怎么算
//!
//! 客户端不会告诉我们"这是哪个对话"，只能从请求体启发式推导，按可靠性取第一个命中的：
//!   1. OpenAI Responses 协议的 `previous_response_id`（最可靠：有状态续聊）
//!   2. OpenAI `metadata.conversation_id` / Anthropic `metadata.user_id`
//!   3. 消息首条 system 块的 sha256 前 16 位（同一 agent 会话的 system 通常是稳定的
//!      长前缀；把整条对话折叠成键会随每轮增长而变化，起反作用）
//!   4. user 消息里形如 `<task_id>…</task_id>` / `session:xxx` 的显式标识（截前 64 字符）
//!   5. 都没有 → 无键，不做亲和（一次性请求不值得绑）
//!
//! ## 存储与生命周期
//!
//! 进程内 `Mutex<HashMap<String, Entry>>`，TTL 2 小时（xdpool 同款），
//! 超 4096 条整表清空（防客户端可控键撑爆内存，与 `state.rs next_rr` 同一策略）。
//! **只做软亲和**：绑定的供应商不在候选里/已熔断/全冷却时照常走正常路由，
//! 亲和只在"能走"时生效 —— 绝不因为亲和把请求拖死。
//!
//! ## 缓存保护（1.1.18）
//!
//! `provider` 是会话第一次成功时记住的**主供应商**，不会因为一次失败被兜底通道覆盖；
//! `fallback` 只记录"主供应商不可用、由别家顶上成功"的临时通道，排在主供应商之后。
//! 主供应商成功一次就清掉 `fallback`（自动回切）；主供应商不在候选里（配置删除/停用）
//! 才整条解绑。这样 502/520 或慢降级不会把整段对话的上游前缀缓存永久迁走。

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 亲和记忆时长：2 小时（对齐 xdpool sticky-affinity）。
const TTL: Duration = Duration::from_secs(2 * 3600);
/// 键数量上限，超过就整体清空（防撑爆，宁可丢亲和也不能丢内存）。
const MAX_KEYS: usize = 4096;

struct Entry {
    /// 原主供应商：会话第一次成功时记住，失败走兜底时**不被覆盖**。
    provider: String,
    /// 临时兜底通道：主供应商失败、由别家顶上成功时记录；主供应商再次成功后清除。
    /// 它只排在主供应商之后，不会变成新的长期绑定。
    fallback: Option<String>,
    seen: Instant,
}

/// 一次路由要用到的亲和信息。
/// `primary` 是长期主供应商；`fallback` 是主供应商不可用时的临时兜底（可为空）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AffinityHint {
    pub primary: String,
    pub fallback: Option<String>,
}

pub struct Affinity {
    map: Mutex<HashMap<String, Entry>>,
}

impl Affinity {
    pub fn new() -> Self {
        Self {
            map: Mutex::new(HashMap::new()),
        }
    }

    fn lock_map(&self) -> std::sync::MutexGuard<'_, HashMap<String, Entry>> {
        match self.map.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        }
    }

    /// 直接设置主供应商（覆盖原绑定与临时兜底）。给初始化/测试用；
    /// 正常请求成功路径请用 `record_success`，以免兜底通道把原主供应商覆盖掉。
    pub fn bind(&self, key: &str, provider: &str) {
        if key.is_empty() || provider.is_empty() {
            return;
        }
        let mut g = self.lock_map();
        if g.len() >= MAX_KEYS && !g.contains_key(key) {
            g.clear();
        }
        g.insert(
            key.to_string(),
            Entry {
                provider: provider.to_string(),
                fallback: None,
                seen: Instant::now(),
            },
        );
    }

    /// 记一次成功。规则：
    /// - 第一次成功 → 成为该会话的主供应商；
    /// - 原主供应商成功 → 刷新时间并清掉临时兜底（回切完成）；
    /// - 其它供应商成功 → 只记为临时兜底，**主供应商保持不变**，下次仍先试原主。
    pub fn record_success(&self, key: &str, provider: &str) {
        if key.is_empty() || provider.is_empty() {
            return;
        }
        let mut g = self.lock_map();
        let now = Instant::now();
        if let Some(e) = g.get_mut(key) {
            e.seen = now;
            if e.provider == provider {
                e.fallback = None;
            } else {
                e.fallback = Some(provider.to_string());
            }
            return;
        }
        if g.len() >= MAX_KEYS {
            g.clear();
        }
        g.insert(
            key.to_string(),
            Entry {
                provider: provider.to_string(),
                fallback: None,
                seen: now,
            },
        );
    }

    /// 记一次失败。主供应商失败时**保留原绑定**（等它恢复后自动回切，避免热缓存被永久迁走）；
    /// 如果失败的是临时兜底，则清掉兜底标记，按正常候选顺序继续找可用通道。
    pub fn note_failure(&self, key: &str, provider: &str) {
        if key.is_empty() || provider.is_empty() {
            return;
        }
        let mut g = self.lock_map();
        if let Some(e) = g.get_mut(key) {
            if e.fallback.as_deref() == Some(provider) {
                e.fallback = None;
            }
        }
    }

    /// 查这个对话上次走的供应商；过期/没记过返回 None。
    /// 调用方必须再校验这家是否在本次候选里，校验通过后才轮到它优先。
    pub fn lookup(&self, key: &str) -> Option<String> {
        self.lookup_hint(key).map(|h| h.primary)
    }

    /// 查这个对话的路由提示（主供应商 + 临时兜底）。
    pub fn lookup_hint(&self, key: &str) -> Option<AffinityHint> {
        if key.is_empty() {
            return None;
        }
        let mut g = self.lock_map();
        let e = g.get(key)?;
        if e.seen.elapsed() > TTL {
            g.remove(key);
            return None;
        }
        Some(AffinityHint {
            primary: e.provider.clone(),
            fallback: e.fallback.clone().filter(|p| p != &e.provider),
        })
    }

    /// 解绑：主供应商不在候选里（比如配置删了它）时整条移除；
    /// 传入的是临时兜底时只清兜底，不影响主绑定。
    pub fn unbind(&self, key: &str, provider: &str) {
        let mut g = self.lock_map();
        let Some(e) = g.get_mut(key) else { return };
        if e.provider == provider {
            g.remove(key);
        } else if e.fallback.as_deref() == Some(provider) {
            e.fallback = None;
        }
    }

    pub fn len(&self) -> usize {
        self.lock_map().len()
    }
}

/// 从请求体推导对话键。规则见模块注释；返回空串 = 无键。
pub fn conversation_key(wire: &str, body: &serde_json::Value) -> String {
    use serde_json::Value;

    // 1/2：显式标识
    let explicit = body
        .get("previous_response_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .or_else(|| {
            body.get("metadata")
                .and_then(|m| m.get("conversation_id"))
                .and_then(Value::as_str)
        })
        .or_else(|| {
            body.get("metadata")
                .and_then(|m| m.get("user_id"))
                .and_then(Value::as_str)
        });
    if let Some(s) = explicit {
        return format!("{wire}:{})", s.get(0..64).unwrap_or(s));
    }

    // 4：user 消息里的显式 session 标记（`session:xxx` / `<task_id>…</task_id>`）
    if let Some(msgs) = body.get("messages").and_then(Value::as_array) {
        for m in msgs.iter().rev() {
            if m.get("role").and_then(Value::as_str) != Some("user") {
                continue;
            }
            let text = m.get("content").and_then(Value::as_str).unwrap_or("");
            if let Some(pos) = text.find("session:") {
                let tail = &text[pos + 8..].trim_start();
                let id: String = tail
                    .chars()
                    .take_while(|c| c.is_alphanumeric() || *c == '-' || *c == '_')
                    .take(64)
                    .collect();
                if !id.is_empty() {
                    return format!("{wire}:sess:{id}");
                }
            }
            if let (Some(a), Some(b)) = (text.find("<task_id>"), text.find("</task_id>")) {
                if a < b {
                    let id = &text[a + 9..b];
                    if !id.is_empty() {
                        return format!("{wire}:task:{}", id.get(0..64).unwrap_or(id));
                    }
                }
            }
        }
    }

    // 3：system 首块稳定哈希（同一 agent 会话的 system 前缀不变）
    if let Some(msgs) = body.get("messages").and_then(Value::as_array) {
        if let Some(sys) = msgs.iter().find(|m| {
            m.get("role").and_then(Value::as_str) == Some("system")
        }) {
            let text = serde_json::to_string(sys).unwrap_or_default();
            if !text.is_empty() {
                let h = sha16(text.as_bytes());
                return format!("{wire}:sys:{h}");
            }
        }
    }

    // Anthropic 的 system 是顶层字段
    if wire == "anthropic-messages" {
        if let Some(sys) = body.get("system") {
            let text = serde_json::to_string(sys).unwrap_or_default();
            if !text.is_empty() {
                let h = sha16(text.as_bytes());
                return format!("{wire}:sys:{h}");
            }
        }
    }
    String::new()
}

/// sha256 前 16 hex。fnv 足够（这里只求"同一前缀映射同一键"的稳定性，
/// 不承担抗碰撞/密码学职责 —— 键空间单进程内、量级 ≤4096）。
fn sha16(data: &[u8]) -> String {
    // 简易 FNV-1a 64，再补一段第二哈希（不同种子）凑 16 hex，降低碰撞概率。
    let mut h1: u64 = 0xcbf29ce484222325;
    let mut h2: u64 = 0x84222325cbf29ce4;
    for &b in data {
        h1 ^= b as u64;
        h1 = h1.wrapping_mul(0x100000001b3);
        h2 ^= (b as u64).rotate_left(3);
        h2 = h2.wrapping_mul(0x9e3779b97f4a7c15);
    }
    format!("{h1:016x}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn key_from_previous_response_id() {
        let b = json!({"previous_response_id":"resp_9","model":"m"});
        assert_eq!(conversation_key("openai-responses", &b), "openai-responses:resp_9)");
    }

    #[test]
    fn key_from_metadata() {
        let b = json!({"metadata":{"conversation_id":"c-123"},"messages":[]});
        assert_eq!(conversation_key("openai-chat", &b), "openai-chat:c-123)");
    }

    #[test]
    fn key_from_session_marker() {
        let b = json!({"messages":[{"role":"user","content":"session:abc-def 请继续"}]});
        assert_eq!(conversation_key("openai-chat", &b), "openai-chat:sess:abc-def");
    }

    #[test]
    fn key_from_task_id() {
        let b = json!({"messages":[{"role":"user","content":"<task_id>t42</task_id> go"}]});
        assert_eq!(conversation_key("anthropic-messages", &b), "anthropic-messages:task:t42");
    }

    #[test]
    fn key_from_system_hash_stable() {
        let b = json!({"messages":[
            {"role":"system","content":"You are helpful."},
            {"role":"user","content":"round 1"}]});
        let b2 = json!({"messages":[
            {"role":"system","content":"You are helpful."},
            {"role":"user","content":"round 2 differs"}]});
        let k1 = conversation_key("openai-chat", &b);
        let k2 = conversation_key("openai-chat", &b2);
        assert_eq!(k1, k2, "同 system 不同 user 轮 → 同键（这是亲和的主要场景）");
        assert!(k1.starts_with("openai-chat:sys:"));
    }

    #[test]
    fn no_key_for_plain_chat() {
        let b = json!({"messages":[{"role":"user","content":"hi"}]});
        assert_eq!(conversation_key("openai-chat", &b), "");
    }

    #[test]
    fn bind_lookup_unbind_roundtrip() {
        let a = Affinity::new();
        a.bind("k", "prov-a");
        assert_eq!(a.lookup("k").as_deref(), Some("prov-a"));
        a.unbind("k", "prov-b"); // 不是绑的那家，不解绑
        assert_eq!(a.lookup("k").as_deref(), Some("prov-a"));
        a.unbind("k", "prov-a");
        assert_eq!(a.lookup("k"), None);
    }

    #[test]
    fn max_keys_clears() {
        let a = Affinity::new();
        for i in 0..(MAX_KEYS + 10) {
            a.bind(&format!("k{i}"), "p");
        }
        assert!(a.len() <= MAX_KEYS);
    }

    #[test]
    fn fallback_success_keeps_primary_and_clears_on_primary_recovery() {
        let a = Affinity::new();
        // 首次成功绑定主供应商 a。
        a.record_success("k", "a");
        assert_eq!(a.lookup("k").as_deref(), Some("a"));
        assert_eq!(a.lookup_hint("k").unwrap().fallback, None);
        // a 失败期间由 b 兜底成功：主仍是 a，b 只是临时兜底。
        a.note_failure("k", "a");
        a.record_success("k", "b");
        let h = a.lookup_hint("k").unwrap();
        assert_eq!(h.primary, "a", "兜底成功不能覆盖原主供应商");
        assert_eq!(h.fallback.as_deref(), Some("b"));
        // a 恢复成功：临时兜底自动清除，回切原主。
        a.record_success("k", "a");
        let h = a.lookup_hint("k").unwrap();
        assert_eq!(h.primary, "a");
        assert_eq!(h.fallback, None);
    }

    #[test]
    fn failed_fallback_is_cleared_without_losing_primary() {
        let a = Affinity::new();
        a.record_success("k", "a");
        a.record_success("k", "b");
        assert_eq!(a.lookup_hint("k").unwrap().fallback.as_deref(), Some("b"));
        // 兜底 b 也失败：清掉兜底标记，但主供应商 a 的绑定保留待回切。
        a.note_failure("k", "b");
        let h = a.lookup_hint("k").unwrap();
        assert_eq!(h.primary, "a");
        assert_eq!(h.fallback, None);
        // 显式 unbind 兜底同样不动主绑定。
        a.record_success("k", "b");
        a.unbind("k", "b");
        assert_eq!(a.lookup("k").as_deref(), Some("a"));
        // 配置移除主供应商时整条解除。
        a.unbind("k", "a");
        assert_eq!(a.lookup("k"), None);
    }

    #[test]
    fn record_success_first_binds_new_primary() {
        let a = Affinity::new();
        a.record_success("new", "p1");
        assert_eq!(a.lookup("new").as_deref(), Some("p1"));
        a.record_success("new", "p2");
        assert_eq!(a.lookup("new").as_deref(), Some("p1"));
    }
}
