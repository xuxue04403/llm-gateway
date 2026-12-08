//! 账户池 —— 凭据解析与轮换（WorkBuddy / Freebuff 的专用鉴权）。

use crate::config::{Account, Provider};
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 账户冷却时长（默认与 Node 版 workbuddy 的 3600s 一致）。
const ACCOUNT_COOLDOWN: Duration = Duration::from_secs(3600);
/// 限流冷却：Node 对 429 只做短冷却（上游限流通常是分钟级），用 3600s 会把
/// "刚恢复的账户"关一小时，反而逼着流量全压到剩余账户上。这里取 120s。
const RATE_COOLDOWN: Duration = Duration::from_secs(120);
/// 一次请求内最多换几个账户（借鉴 dsh-xdpool shim 的每请求换号上限 8 次）：
/// 超过就说明这家整体有问题，再换只是把一次用户请求拖成一次全账户扫描，
/// 时延不可接受 —— 剩下的账户留给下一个请求（冷却/重试机制会接管）。
pub const MAX_ACCOUNT_SWITCHES: usize = 8;

#[derive(Debug, Clone)]
struct Cooldown {
    until: Instant,
    /// 冷却类型，直接进 `/health.accounts[].state`，取值与渲染层 `COOL_KIND` 对齐：
    /// `auth` / `rate` / `credit` / `network` / `session` / `restricted` / `breaker`。
    state: String,
    reason: String,
}

/// 按冷却类型给时长：限流短冷却，其余走默认。
fn cooldown_len(state: &str) -> Duration {
    match state {
        "rate" => RATE_COOLDOWN,
        _ => ACCOUNT_COOLDOWN,
    }
}

pub struct AccountPool {
    /// key = "providerId#accountId"
    cooldowns: Mutex<std::collections::HashMap<String, Cooldown>>,
}

impl AccountPool {
    pub fn new() -> Self {
        Self {
            cooldowns: Mutex::new(std::collections::HashMap::new()),
        }
    }

    fn key(provider: &str, account: &str) -> String {
        format!("{provider}#{account}")
    }

    pub fn in_cooldown(&self, provider: &str, account: &str) -> Option<Duration> {
        let mut g = match self.cooldowns.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let k = Self::key(provider, account);
        let e = g.get(&k)?;
        let now = Instant::now();
        if e.until <= now {
            g.remove(&k);
            None
        } else {
            Some(e.until - now)
        }
    }

    /// 标记某账户进入冷却。`state` 是冷却类型（进 `/health.accounts[].state`）。
    pub fn mark_cooldown(&self, provider: &str, account: &str, state: &str, reason: &str) {
        let mut g = match self.cooldowns.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.insert(
            Self::key(provider, account),
            Cooldown {
                until: Instant::now() + cooldown_len(state),
                state: state.to_string(),
                reason: reason.to_string(),
            },
        );
    }

    pub fn reset(&self) -> usize {
        let mut g = match self.cooldowns.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let n = g.len();
        g.clear();
        n
    }

    /// 给 `/health` 的账户池快照。
    ///
    /// **不是"只列冷却中的"**：按配置把每家启用供应商的每个账户都列出来，`state:"ok"` 就是可用。
    /// 这与 Node `accountPoolSnapshot()` 的语义一致 —— 概览页要回答的是
    /// "一共几个账户、哪个被限流、还剩多久"，只列冷却中的等于正常情况下永远空白
    /// （2026-12-06 用户实测：概览页账户池全空，根因就是这里）。
    ///
    /// 顺带把"配置里已删除、但进程内仍有冷却"的孤儿条目也列出来（`orphan:true`），
    /// 否则改了配置仍被冷却时无从解释。
    pub fn snapshot(&self, providers: &[Provider]) -> Vec<Value> {
        let mut g = match self.cooldowns.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let now = Instant::now();
        // 顺手清过期：否则 /health（免鉴权）的响应体会随冷却历史无限增长。
        g.retain(|_, c| c.until > now);

        let mut out: Vec<Value> = Vec::new();
        let mut seen: std::collections::HashSet<String> = std::collections::HashSet::new();

        for p in providers.iter().filter(|p| p.enabled != Some(false)) {
            let creds = credentials_of(p);
            if creds.is_empty() {
                continue;
            }
            // 单 Key（只有顶层 apiKey，没有 accounts[] / apiKeys[]）：前端据此把这一行标成
            // "单 Key / 供应商级"，与真正的多账户池区分开。
            // Node 把「只有顶层 apiKey 的供应商」标成 singleKey（展示与调度解耦）。
            // freebuff 那种「无 apiKey、凭据来自本机登录态」的 auto 账户不算单 Key。
            let single_key = creds.len() == 1
                && p.accounts.is_empty()
                && p.api_keys.is_empty()
                && p.api_key.is_some();
            for c in &creds {
                let key = Self::key(&p.id, &c.account_id);
                seen.insert(key.clone());
                let mut row = json!({
                    "key": key,
                    "provider": p.id,
                    "id": c.account_id,
                    "state": "ok",
                    "remainMs": 0,
                });
                if let Some(cd) = g.get(&key) {
                    row["state"] = json!(cd.state);
                    row["remainMs"] =
                        json!(cd.until.saturating_duration_since(now).as_millis() as u64);
                    row["reason"] = json!(cd.reason);
                }
                if single_key {
                    row["singleKey"] = json!(true);
                }
                out.push(row);
            }
        }

        let mut orphans: Vec<Value> = g
            .iter()
            .filter(|(k, _)| !seen.contains(*k))
            .map(|(k, cd)| {
                json!({
                    "key": k,
                    "provider": k.split('#').next().unwrap_or(""),
                    "state": cd.state,
                    "remainMs": cd.until.saturating_duration_since(now).as_millis() as u64,
                    "reason": cd.reason,
                    "orphan": true,
                })
            })
            .collect();
        orphans.sort_by(|a, b| a["key"].as_str().cmp(&b["key"].as_str()));
        out.append(&mut orphans);
        out
    }

    /// 当前"可用"（不在冷却中）的凭据，顺序与 `credentials_of` 一致。
    /// 全部冷却时返回空 —— 调用方应把这家当"暂时不可用"跳过，
    /// 而不是硬用一把已知失效的 Key（那正是把短期限流升级成封号的路径）。
    pub fn usable_creds(&self, provider: &Provider) -> Vec<Credential> {
        // workbuddy 的账户本来就没有明文 value（凭据在桌面端加密文件里，
        // 由 `workbuddy` 模块解封），这条车道的空 value 是**正常状态**，
        // 过滤掉它就等于把整家关掉。
        let byo = provider
            .auth
            .as_deref()
            .map(|a| a.eq_ignore_ascii_case("workbuddy"))
            .unwrap_or(false)
            || provider.id.eq_ignore_ascii_case("workbuddy");
        credentials_of(provider)
            .into_iter()
            // 其它车道：空 value 说明只有加密 authFile 而解不开，绝不拿空 Key
            // 去撞上游 —— 那只会换来一次 401，把账户打进认证冷却。
            .filter(|c| byo || !c.value.is_empty())
            .filter(|c| self.in_cooldown(&provider.id, &c.account_id).is_none())
            .collect()
    }
}

/// 一个可用的凭据。
#[derive(Debug, Clone)]
pub struct Credential {
    pub account_id: String,
    pub value: String,
    /// 额外请求头（Freebuff 的 device-key 签名等由供应商逻辑补）
    pub extra: Vec<(String, String)>,
}

/// 解析某供应商的全部可用凭据。
///
/// 口径与 Node 的 `providerAccounts()` **逐条对齐**（很重要：面板上的账户 id 就是冷却键，
/// 两边不一致会出现"显示 amd#key1 冷却中，但请求走的是另一把 key"）：
///   1. `accounts[]` 非空 → **只用** accounts（顶层 `apiKey` 被忽略）
///   2. 否则 `apiKeys[]` → `key1..keyN`（去重、去空白）
///   3. 否则顶层 `apiKey` → `key1`
///   4. 都没有但属于 freebuff 车道 → 单个 `auto` 账户（凭据来自本机登录态）
///
/// `authFile` 指向的静态加密凭据**不在这里解封**（Rust 引擎不内嵌 Electron），
/// 只认明文 keyfile；解不开时返回空并让调用方给出可诊断的 503。
pub fn credentials_of(provider: &Provider) -> Vec<Credential> {
    let lane = crate::freebuff_client::Lane::matches(provider);
    // workbuddy 允许账户只写 `{ id }`：凭据由本机登录态/加密 authFile 提供。
    // Node 的 providerAccounts 对此有同样的豁免，否则 workbuddy#acct1 这一行会凭空消失。
    let byo = provider
        .auth
        .as_deref()
        .map(|a| a.eq_ignore_ascii_case("workbuddy"))
        .unwrap_or(false);

    if !provider.accounts.is_empty() {
        let mut out: Vec<Credential> = Vec::new();
        for (i, a) in provider.accounts.iter().enumerate() {
            if a.enabled == Some(false) {
                continue;
            }
            let id = a.id.clone().unwrap_or_else(|| format!("acct{}", i + 1));
            if let Some(k) = a.api_key.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                out.push(Credential {
                    account_id: id,
                    value: k.to_string(),
                    extra: Vec::new(),
                });
                continue;
            }
            // authFile：读出来的若是明文 Key 就用（加密格式留给供应商专用逻辑）
            if let Some(path) = a.auth_file.as_deref() {
                if let Some(v) = read_plain_keyfile(path) {
                    out.push(Credential {
                        account_id: id,
                        value: v,
                        extra: Vec::new(),
                    });
                    continue;
                }
            }
            // workbuddy / freebuff 的账户允许只写 `{id}`：凭据走本机登录态
            if lane || byo {
                out.push(Credential {
                    account_id: id,
                    value: String::new(),
                    extra: Vec::new(),
                });
            }
        }
        return out;
    }

    let mut keys: Vec<String> = Vec::new();
    for k in provider.api_keys.iter() {
        let t = k.trim();
        if !t.is_empty() && !keys.iter().any(|x| x == t) {
            keys.push(t.to_string());
        }
    }
    if !keys.is_empty() {
        return keys
            .into_iter()
            .enumerate()
            .map(|(i, k)| Credential {
                account_id: format!("key{}", i + 1),
                value: k,
                extra: Vec::new(),
            })
            .collect();
    }

    // workbuddy / freebuff 没写 accounts：造**一个** auto 账户（Node 同口径），
    // 顶层 `apiKey` 有就带上——丢掉它会让 `{ auth:'workbuddy', apiKey:'sk-xx' }`
    // 这种写法在没有本机登录态的机器上必然 503。
    // 必须排在「顶层 apiKey → key1」之前：这两个车道在面板上叫 `auto`，
    // 换成 `key1` 会让冷却键与 Node 快照对不上。
    if lane || byo {
        return vec![Credential {
            account_id: "auto".to_string(),
            value: provider
                .api_key
                .as_deref()
                .map(str::trim)
                .unwrap_or("")
                .to_string(),
            extra: Vec::new(),
        }];
    }

    if let Some(k) = provider
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return vec![Credential {
            // 与 Node 的快照口径一致：顶层单 Key 展示成 `key1`（不是 "default"），
            // 否则账户池里这一行和冷却记录用的键对不上。
            account_id: "key1".to_string(),
            value: k.to_string(),
            extra: Vec::new(),
        }];
    }
    Vec::new()
}

/// 读明文 Key 文件（JSON 里的 access_token / apiKey / token，或裸文本）。
fn read_plain_keyfile(path: &str) -> Option<String> {
    let raw = std::fs::read_to_string(path).ok()?;
    let t = raw.trim();
    if t.is_empty() {
        return None;
    }
    // 静态加密格式：不是 JSON 也不是裸 token，交给供应商专用逻辑
    if t.starts_with('{') {
        if let Ok(v) = serde_json::from_str::<Value>(t) {
            for k in ["apiKey", "api_key", "access_token", "token", "key"] {
                if let Some(s) = v.get(k).and_then(Value::as_str) {
                    let s = s.trim();
                    if !s.is_empty() {
                        return Some(s.to_string());
                    }
                }
            }
        }
        return None;
    }
    if t.len() > 512 || t.contains('\u{0}') {
        return None;
    }
    Some(t.to_string())
}

/// 该供应商是否至少有一份可用凭据（没有就不该把模型列进 /v1/models）。
pub fn has_credential(provider: &Provider) -> bool {
    !credentials_of(provider).is_empty()
}

/// Key 是否是"公开占位值"（这类值一律当没填）。
pub fn is_missing_key(key: &str) -> bool {
    matches!(
        key.trim().to_lowercase().as_str(),
        "" | "dsh-gateway-change-me" | "change-me" | "dsh-gateway-xxxxxxxx"
    )
}

/// 该供应商是否配了非占位的 apiKey / apiKeys / accounts[].apiKey。
///
/// 与 `has_credential` 的区别：这里**不读文件**（authFile 不参与），
/// 供 `/v1/models` 判断"这家到底有没有真的 Key"。Freebuff 这类走本机登录态
/// 的车道由调用方另行判断。
pub fn has_inline_key(provider: &Provider) -> bool {
    if provider
        .api_key
        .as_deref()
        .map(|k| !is_missing_key(k))
        .unwrap_or(false)
    {
        return true;
    }
    if provider.api_keys.iter().any(|k| !is_missing_key(k)) {
        return true;
    }
    provider
        .accounts
        .iter()
        .filter(|a| a.enabled != Some(false))
        .any(|a| {
            a.api_key
                .as_deref()
                .map(|k| !is_missing_key(k))
                .unwrap_or(false)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider(v: Value) -> Provider {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn picks_api_key_then_keylist() {
        let p = provider(json!({"id":"a","apiKey":"k1","apiKeys":["k2","k3"]}));
        let c = credentials_of(&p);
        // apiKeys[] 优先于顶层 apiKey（Node providerAccounts 同口径），否则 amd 这种
        // 既写了 apiKey 又写了 accounts/apiKeys 的配置会列出重复账户。
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].account_id, "key1");
        assert_eq!(c[0].value, "k2");
        assert_eq!(c[1].account_id, "key2");
        assert_eq!(c[1].value, "k3");
    }

    #[test]
    fn single_api_key_becomes_key1() {
        let p = provider(json!({"id":"a","apiKey":"solo"}));
        let c = credentials_of(&p);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].account_id, "key1");
        assert_eq!(c[0].value, "solo");
    }

    #[test]
    fn accounts_before_provider_key() {
        let p = provider(json!({"id":"a","apiKey":"k0","accounts":[{"id":"acct1","apiKey":"ka"}]}));
        let c = credentials_of(&p);
        // 有 accounts 就只用 accounts，顶层 apiKey 不再额外补一行。
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].account_id, "acct1");
        assert_eq!(c[0].value, "ka");
    }

    #[test]
    fn workbuddy_account_without_key_is_still_listed() {
        // 真实配置里的 workbuddy#acct1 只有加密 authFile，读不出明文 Key；
        // Node 依然把它列进账户池，Rust 侧漏掉就会让面板少一行。
        let p = provider(json!({
            "id":"workbuddy","auth":"workbuddy",
            "accounts":[{"id":"acct1","authFile":"C:\\nope\\workbuddy-desktop.info"}]
        }));
        let c = credentials_of(&p);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].account_id, "acct1");
        assert!(c[0].value.is_empty());
    }

    #[test]
    fn workbuddy_without_accounts_uses_top_level_key() {
        let p = provider(json!({"id":"workbuddy","auth":"workbuddy","apiKey":"sk-inline"}));
        let c = credentials_of(&p);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].account_id, "auto");
        assert_eq!(c[0].value, "sk-inline");
    }

    #[test]
    fn disabled_account_skipped() {
        let p = provider(json!({"id":"a","accounts":[{"id":"x","apiKey":"k","enabled":false}]}));
        assert!(credentials_of(&p).is_empty());
        assert!(!has_credential(&p));
    }

    #[test]
    fn missing_authfile_yields_nothing() {
        let p = provider(json!({"id":"a","accounts":[{"id":"x","authFile":"C:/nope/x.info"}]}));
        assert!(credentials_of(&p).is_empty());
    }

    /// 用户实测的 bug：概览页账户池全空。快照必须**按配置列出全部账户**，
    /// 即使一个都没冷却（旧实现只列冷却中的，于是正常时就返回 []）。
    #[test]
    fn snapshot_lists_all_accounts_even_when_none_cooling() {
        let pool = AccountPool::new();
        let p = provider(json!({"id":"a","accounts":[{"id":"acct1","apiKey":"k1"},{"id":"acct2","apiKey":"k2"}]}));
        let s = pool.snapshot(&[p]);
        assert_eq!(s.len(), 2, "应当列出两个账户，实际 {s:?}");
        assert_eq!(s[0]["id"], "acct1");
        assert_eq!(s[0]["state"], "ok");
        assert_eq!(s[0]["remainMs"], 0);
        assert_eq!(s[0]["provider"], "a");
        assert_eq!(s[0]["key"], "a#acct1");
        assert!(s[0].get("singleKey").is_none());
    }

    #[test]
    fn snapshot_marks_single_key_provider() {
        let pool = AccountPool::new();
        let p = provider(json!({"id":"b","apiKey":"k1"}));
        let s = pool.snapshot(&[p]);
        assert_eq!(s.len(), 1);
        assert_eq!(s[0]["id"], "key1");
        assert_eq!(s[0]["singleKey"], true);
    }

    #[test]
    fn snapshot_reports_cooldown_state_and_remain() {
        let pool = AccountPool::new();
        let p = provider(json!({"id":"a","accounts":[{"id":"acct1","apiKey":"k1"}]}));
        pool.mark_cooldown("a", "acct1", "rate", "upstream 429");
        let s = pool.snapshot(&[p]);
        assert_eq!(s[0]["state"], "rate");
        assert_eq!(s[0]["reason"], "upstream 429");
        let remain = s[0]["remainMs"].as_u64().unwrap();
        assert!(remain > 0 && remain <= 120_000, "限流冷却应 ≈120s，实际 {remain}ms");
    }

    #[test]
    fn snapshot_skips_disabled_provider_and_lists_orphan() {
        let pool = AccountPool::new();
        let off = provider(json!({"id":"off","apiKey":"k","enabled":false}));
        pool.mark_cooldown("gone", "acct9", "auth", "401");
        let s = pool.snapshot(&[off]);
        assert_eq!(s.len(), 1, "停用的供应商不该出现，孤儿条目要出现：{s:?}");
        assert_eq!(s[0]["orphan"], true);
        assert_eq!(s[0]["key"], "gone#acct9");
    }

    #[test]
    fn usable_creds_skips_cooling_account() {
        let pool = AccountPool::new();
        let p = provider(json!({"id":"a","accounts":[{"id":"acct1","apiKey":"k1"},{"id":"acct2","apiKey":"k2"}]}));
        pool.mark_cooldown("a", "acct1", "auth", "401");
        let c = pool.usable_creds(&p);
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].account_id, "acct2");
    }
}
