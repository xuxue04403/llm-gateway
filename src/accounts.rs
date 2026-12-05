//! 账户池 —— 凭据解析与轮换（WorkBuddy / Freebuff 的专用鉴权）。

use crate::config::{Account, Provider};
use serde_json::{json, Value};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// 账户冷却时长（与 Node 版 workbuddy 的 3600s 一致）。
const ACCOUNT_COOLDOWN: Duration = Duration::from_secs(3600);

#[derive(Debug, Clone)]
struct Cooldown {
    until: Instant,
    reason: String,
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

    pub fn mark_cooldown(&self, provider: &str, account: &str, reason: &str) {
        let mut g = match self.cooldowns.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        g.insert(
            Self::key(provider, account),
            Cooldown {
                until: Instant::now() + ACCOUNT_COOLDOWN,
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

    /// 给 /health 的快照（只列真在冷却的）。
    pub fn snapshot(&self, providers: &[Provider]) -> Vec<Value> {
        let g = match self.cooldowns.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let now = Instant::now();
        let mut out = Vec::new();
        for p in providers {
            for a in &p.accounts {
                let id = a.id.clone().unwrap_or_else(|| "acct1".to_string());
                let k = Self::key(&p.id, &id);
                if let Some(c) = g.get(&k) {
                    if c.until > now {
                        out.push(json!({
                            "provider": p.id,
                            "account": id,
                            "cooldownSec": (c.until - now).as_secs(),
                            "reason": c.reason,
                        }));
                    }
                }
            }
        }
        out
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
/// 顺序：accounts[].apiKey → provider.apiKey → provider.apiKeys[]。
/// `authFile` 指向的静态加密凭据**不在这里解封**（Rust 引擎不内嵌 Electron），
/// 缺 Key 时返回空并让调用方给出可诊断的 503。
pub fn credentials_of(provider: &Provider) -> Vec<Credential> {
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
        // authFile：读出来的若是纯文本 Key 就用（加密格式留给供应商专用逻辑）
        if let Some(path) = a.auth_file.as_deref() {
            if let Some(v) = read_plain_keyfile(path) {
                out.push(Credential {
                    account_id: id,
                    value: v,
                    extra: Vec::new(),
                });
            }
        }
    }
    if let Some(k) = provider
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        out.push(Credential {
            account_id: "default".to_string(),
            value: k.to_string(),
            extra: Vec::new(),
        });
    }
    for (i, k) in provider.api_keys.iter().enumerate() {
        let t = k.trim();
        if !t.is_empty() {
            out.push(Credential {
                account_id: format!("key{}", i + 1),
                value: t.to_string(),
                extra: Vec::new(),
            });
        }
    }
    out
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
        assert_eq!(c.len(), 3);
        assert_eq!(c[0].account_id, "default");
        assert_eq!(c[1].value, "k2");
    }

    #[test]
    fn accounts_before_provider_key() {
        let p = provider(json!({"id":"a","apiKey":"k0","accounts":[{"id":"acct1","apiKey":"ka"}]}));
        let c = credentials_of(&p);
        assert_eq!(c[0].account_id, "acct1");
        assert_eq!(c[0].value, "ka");
        assert_eq!(c[1].value, "k0");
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
}
