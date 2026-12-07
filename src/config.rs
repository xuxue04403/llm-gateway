//! 配置模型 —— 与 Node 版 `gateway.config.json` 逐字段兼容。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// 顶层配置。字段全部可缺省（旧配置只写一部分）。
#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct Config {
    #[serde(default)]
    pub port: Option<u16>,
    /// 统一网关 Key。所有 /v1 路由都要校验它。
    #[serde(rename = "apiKey", default)]
    pub api_key: Option<String>,
    /// 仿真 UA（claude-cli/… 等）。缺省时走透传。
    #[serde(rename = "clientUA", default)]
    pub client_ua: Option<String>,
    /// "failover"（缺省）或 "round-robin"
    #[serde(default)]
    pub routing: Option<String>,
    /// claude / codex / opencode / cline / 空（透传）
    #[serde(rename = "clientProfile", default)]
    pub client_profile: Option<String>,
    #[serde(default)]
    pub providers: Vec<Provider>,
    #[serde(default)]
    pub proxy: Option<ProxyConfig>,
    /// 上游 accept-encoding 覆盖
    #[serde(rename = "upstreamAcceptEncoding", default)]
    pub upstream_accept_encoding: Option<String>,
    /// true = 不复用上游连接（去掉 Connection: close）
    #[serde(rename = "upstreamKeepAlive", default)]
    pub upstream_keep_alive: Option<bool>,
    /// 整体请求预算（毫秒）
    #[serde(rename = "requestBudgetMs", default)]
    pub request_budget_ms: Option<u64>,
    /// 三项防护开关（缺省全开）。字段值可能是 true/false，也可能是 "on"/"off"/1/0，
    /// 故用 Value 承接，由 `guards::cfg_bool` 归一。
    #[serde(rename = "loopGuard", default)]
    pub loop_guard: Option<Value>,
    #[serde(rename = "toolLoop", default)]
    pub tool_loop: Option<Value>,
    #[serde(default)]
    pub roomy: Option<Value>,
    /// roomy 是否允许去上游 `/models` 学上下文窗口。默认关（不在请求关键路径上探测上游）。
    #[serde(rename = "roomyLearn", default)]
    pub roomy_learn: Option<Value>,
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, Value>,
}

#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct ProxyConfig {
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub url: Option<String>,
    #[serde(rename = "noProxy", default)]
    pub no_proxy: Vec<String>,
}

/// 单个账户（WorkBuddy 这类按账户计费的家用）。
#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct Account {
    #[serde(default)]
    pub id: Option<String>,
    /// 凭据文件路径（静态加密格式由供应商专用逻辑解封）
    #[serde(rename = "authFile", default)]
    pub auth_file: Option<String>,
    /// 直接写的 Key，优先于 authFile
    #[serde(rename = "apiKey", default)]
    pub api_key: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, Value>,
}

/// 供应商。`models` 里既可能是字符串也可能是对象，故用 Value 承接。
#[derive(Debug, Clone, Deserialize, Serialize, Default)]
pub struct Provider {
    #[serde(default)]
    pub id: String,
    #[serde(rename = "baseURL", default)]
    pub base_url: Option<String>,
    /// 同一家的备用上游地址（新增能力，Node 版没有）。
    ///
    /// 用途：一家供应商可能同时有多个接入点（镜像站、不同区域的网关、官方与中转），
    /// 主地址挂了不必等到熔断冷却，直接换下一个地址重试。
    ///
    /// 写法：`"baseURL": "主地址", "baseURLs": ["备用1", "备用2"]`。
    /// `baseURL` 保持字符串（不接受数组）—— 两种写法并存会让"哪个是主"变得含糊。
    #[serde(rename = "baseURLs", default, alias = "baseUrls", alias = "base_urls")]
    pub base_urls_extra: Vec<String>,
    #[serde(rename = "apiKey", default)]
    pub api_key: Option<String>,
    /// 多把 Key（轮换）
    #[serde(rename = "apiKeys", default)]
    pub api_keys: Vec<String>,
    #[serde(default)]
    pub models: Vec<Value>,
    #[serde(default)]
    pub priority: Option<f64>,
    #[serde(default)]
    pub enabled: Option<bool>,
    /// openai-chat / anthropic-messages
    #[serde(default)]
    pub protocol: Option<String>,
    /// 供应商专用鉴权方式：workbuddy / freebuff / 空
    #[serde(default)]
    pub auth: Option<String>,
    #[serde(default)]
    pub quirks: Vec<String>,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default)]
    pub accounts: Vec<Account>,
    /// 逐家仿真档
    #[serde(rename = "clientProfile", default)]
    pub client_profile: Option<String>,
    #[serde(rename = "timeoutMs", default)]
    pub timeout_ms: Option<u64>,
    #[serde(flatten, default)]
    pub extra: BTreeMap<String, Value>,
}

impl Provider {
    pub fn is_enabled(&self) -> bool {
        self.enabled.unwrap_or(true)
    }

    /// priority 归一化：缺省 / 非数字 / ≤0 → 1（与 Node 版一致）
    pub fn priority(&self) -> f64 {
        match self.priority {
            Some(n) if n.is_finite() && n > 0.0 => n,
            _ => 1.0,
        }
    }

    pub fn has_quirk(&self, q: &str) -> bool {
        self.quirks.iter().any(|x| x == q)
    }

    pub fn effective_profile(&self, cfg: &Config) -> String {
        self.client_profile
            .as_deref()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| {
                cfg.client_profile
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_string)
            })
            .unwrap_or_default()
    }

    /// 这家供应商所有可用的上游地址（去重、去空、保序）。
    ///
    /// `baseURL` 与 `baseURLs` 合在一起看：`baseURL` 永远排第一（保持旧配置行为不变），
    /// `baseURLs` 里与它重复的项跳过。只有 `baseURLs` 没写 `baseURL` 时也能工作。
    pub fn base_urls(&self) -> Vec<String> {
        let mut out: Vec<String> = Vec::new();
        let mut push = |raw: &str| {
            let v = raw.trim().trim_end_matches('/').to_string();
            if !v.is_empty() && !out.iter().any(|x| x == &v) {
                out.push(v);
            }
        };
        if let Some(b) = self.base_url.as_deref() {
            push(b);
        }
        for b in &self.base_urls_extra {
            push(b);
        }
        out
    }

    /// 只配了一个地址（或一个都没配）时不需要切换逻辑。
    pub fn has_multiple_bases(&self) -> bool {
        self.base_urls().len() > 1
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn provider(json: Value) -> Provider {
        serde_json::from_value(json).expect("provider 反序列化失败")
    }

    /// 向后兼容：老配置只有 `baseURL` 字符串，行为必须与改造前完全一致。
    #[test]
    fn single_base_url_unchanged() {
        let p = provider(serde_json::json!({
            "id": "a", "baseURL": "https://api.example.com/",
            "models": ["m1"]
        }));
        assert_eq!(p.base_urls(), vec!["https://api.example.com"]);
        assert!(!p.has_multiple_bases());
    }

    /// 新增：`baseURL` 打头，`baseURLs` 依次追加；重复项去重、尾部斜杠归一。
    #[test]
    fn base_urls_merge_and_dedupe() {
        let p = provider(serde_json::json!({
            "id": "a", "baseURL": "https://api.example.com",
            "baseURLs": ["https://api.example.com/", " https://b.example.com/ ", "", "https://c.example.com"],
            "models": ["m1"]
        }));
        assert_eq!(
            p.base_urls(),
            vec![
                "https://api.example.com",
                "https://b.example.com",
                "https://c.example.com"
            ]
        );
        assert!(p.has_multiple_bases());
    }

    /// 只写 `baseURLs` 不写 `baseURL` 也要能工作（用户从别处抄地址时常见）。
    #[test]
    fn base_urls_only_is_allowed() {
        let p = provider(serde_json::json!({
            "id": "a", "baseURLs": ["https://only.example.com"], "models": ["m1"]
        }));
        assert_eq!(p.base_urls(), vec!["https://only.example.com"]);
        assert!(!p.has_multiple_bases());
    }

    /// 别名与空配：`baseUrls`/`base_urls` 都认，不写时是空数组而不是报错。
    #[test]
    fn base_urls_aliases_and_default() {
        let p = provider(serde_json::json!({ "id": "a", "models": ["m1"] }));
        assert!(p.base_urls_extra.is_empty(), "缺省必须是空数组");
        for key in ["baseURLs", "baseUrls", "base_urls"] {
            let p = provider(serde_json::json!({
                "id": "a", key: ["https://x.example.com"], "models": ["m1"]
            }));
            assert_eq!(p.base_urls(), vec!["https://x.example.com"], "别名 {key} 未生效");
        }
    }
}

impl Config {
    pub fn effective_port(&self) -> u16 {
        self.port.unwrap_or(3091)
    }

    /// 三项防护是否开启。优先级（与 Node 对齐）：配置项 > 同名环境变量 > 缺省 true。
    pub fn guard_enabled(&self, which: GuardKind) -> bool {
        let (cfg_v, env_name) = match which {
            GuardKind::LoopGuard => (self.loop_guard.as_ref(), "DSH_GATEWAY_LOOP_GUARD"),
            GuardKind::ToolLoop => (self.tool_loop.as_ref(), "DSH_GATEWAY_TOOL_LOOP"),
            GuardKind::Roomy => (self.roomy.as_ref(), "DSH_GATEWAY_ROOMY"),
        };
        // Node 的 cfgBool(cfg && cfg.X, cfgBool(env, DEFAULT))：配置优先、其次环境、最后缺省。
        if cfg_v.is_some() {
            crate::guards::cfg_bool(cfg_v, true)
        } else {
            crate::guards::cfg_bool(
                std::env::var(env_name).ok().map(Value::String).as_ref(),
                true,
            )
        }
    }

    /// `roomyLearn`：允许 roomy 去上游目录学窗口（默认关）。
    pub fn roomy_learn_enabled(&self) -> bool {
        if let Some(v) = self.roomy_learn.as_ref() {
            return crate::guards::cfg_bool(Some(v), false);
        }
        // 临时变量必须先落具名 —— `env::var(..).ok().map(..).as_ref()` 会在表达式结束时
        // 释放 String，返回的引用指向已销毁的数据（E0515）。
        let env_v = std::env::var("DSH_GATEWAY_ROOMY_LEARN").ok().map(Value::String);
        crate::guards::cfg_bool(env_v.as_ref(), false)
    }

    /// 启用的供应商，按 priority 升序、同级按数组顺序（稳定排序）。
    pub fn providers_for_model(&self) -> Vec<&Provider> {
        let mut list: Vec<(usize, &Provider)> = self
            .providers
            .iter()
            .enumerate()
            .filter(|(_, p)| p.is_enabled())
            .collect();
        list.sort_by(|a, b| {
            a.1.priority()
                .partial_cmp(&b.1.priority())
                .unwrap_or(std::cmp::Ordering::Equal)
                .then(a.0.cmp(&b.0))
        });
        list.into_iter().map(|(_, p)| p).collect()
    }
}

/// 三项防护的标识。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GuardKind {
    LoopGuard,
    ToolLoop,
    Roomy,
}
