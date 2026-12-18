//! 配置模型 —— 与 Node 版 `gateway.config.json` 逐字段兼容。

use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeMap;

/// 首字等待超时缺省值（毫秒）：从发车到收到上游响应头。
pub const DEFAULT_TTFB_TIMEOUT_MS: u64 = 30_000;
/// 流式空闲超时缺省值（毫秒）：两次收到数据之间的最长间隔。
pub const DEFAULT_STREAM_IDLE_TIMEOUT_MS: u64 = 60_000;
/// 非流式整包总预算缺省值（毫秒）：从发车到读完整个响应体。
pub const DEFAULT_NONSTREAM_BUDGET_MS: u64 = 180_000;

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
    /// 慢自适应降级开关（缺省开）：把近期慢/中断的候选排到同优先级队尾，而不是删掉。
    #[serde(rename = "slowDemote", default)]
    pub slow_demote: Option<Value>,
    /// P2-3：prompt 长度感知的显式成本权重（每 100k prompt token 对「首字慢」阈值
    /// 放宽的倍数）。缺省 0.5；0 = 关闭（固定 25s）；负数/非有限回退缺省；上限 5。
    #[serde(rename = "promptCostWeight", default)]
    pub prompt_cost_weight: Option<f64>,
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
    /// 首字超时（毫秒）：发车到收到上游响应头。缺省 30s；旧配置的 timeoutMs 会作为上限参考。
    #[serde(rename = "ttfbTimeoutMs", default)]
    pub ttfb_timeout_ms: Option<u64>,
    /// 流式空闲超时（毫秒）：两次收到数据之间的最长间隔。缺省 60s；显式写 0 = 关闭检测。
    #[serde(rename = "idleTimeoutMs", default)]
    pub idle_timeout_ms: Option<u64>,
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

    /// 首字超时（毫秒）。显式 `ttfbTimeoutMs` 优先；否则沿用 `timeoutMs`，
    /// 但最多用新缺省值 30s —— 旧配置里的 timeoutMs 往往是 180s/600s，那对「等首字」太宽了。
    pub fn effective_ttfb_ms(&self) -> u64 {
        match self.ttfb_timeout_ms.filter(|v| *v > 0) {
            Some(v) => v,
            None => self
                .timeout_ms
                .filter(|v| *v > 0)
                .map(|v| v.min(DEFAULT_TTFB_TIMEOUT_MS))
                .unwrap_or(DEFAULT_TTFB_TIMEOUT_MS),
        }
    }

    /// 流式空闲超时（毫秒）。缺省 60s；显式写 0 表示关闭空闲检测。
    pub fn effective_idle_ms(&self) -> u64 {
        self.idle_timeout_ms
            .unwrap_or(DEFAULT_STREAM_IDLE_TIMEOUT_MS)
    }

    /// 非流式请求的总预算（毫秒）：从发车到读完整个响应体。
    /// 顶层 `requestBudgetMs` 优先，其次本家 `timeoutMs`，都没有用缺省 180s。
    pub fn effective_budget_ms(&self, cfg: &Config) -> u64 {
        if let Some(v) = cfg.request_budget_ms.filter(|v| *v > 0) {
            return v;
        }
        self.timeout_ms
            .filter(|v| *v > 0)
            .unwrap_or(DEFAULT_NONSTREAM_BUDGET_MS)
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

    #[test]
    fn stage_timeouts_default_and_overrides() {
        let cfg: Config = serde_json::from_value(serde_json::json!({})).unwrap();
        let p = provider(serde_json::json!({ "id": "a", "models": ["m1"] }));
        assert_eq!(p.effective_ttfb_ms(), 30_000);
        assert_eq!(p.effective_idle_ms(), 60_000);
        assert_eq!(p.effective_budget_ms(&cfg), 180_000);

        // 旧 timeoutMs：首字被新缺省值 30s 收紧，总预算仍用 180s。
        let p = provider(serde_json::json!({ "id": "a", "models": ["m1"], "timeoutMs": 180000 }));
        assert_eq!(p.effective_ttfb_ms(), 30_000);
        assert_eq!(p.effective_budget_ms(&cfg), 180_000);
        // 小于缺省值时照旧收紧。
        let p = provider(serde_json::json!({ "id": "a", "models": ["m1"], "timeoutMs": 10000 }));
        assert_eq!(p.effective_ttfb_ms(), 10_000);
        assert_eq!(p.effective_budget_ms(&cfg), 10_000);
        // timeoutMs=600000 的老 opcode 配置：首字 30s，总预算 600s。
        let p = provider(serde_json::json!({ "id": "a", "models": ["m1"], "timeoutMs": 600000 }));
        assert_eq!(p.effective_ttfb_ms(), 30_000);
        assert_eq!(p.effective_budget_ms(&cfg), 600_000);

        // 显式配置优先。
        let p = provider(serde_json::json!({
            "id": "a", "models": ["m1"], "ttfbTimeoutMs": 12000, "idleTimeoutMs": 0
        }));
        assert_eq!(p.effective_ttfb_ms(), 12_000);
        assert_eq!(p.effective_idle_ms(), 0);
        // 顶层 requestBudgetMs 优先于 provider.timeoutMs。
        let cfg: Config = serde_json::from_value(serde_json::json!({ "requestBudgetMs": 120000 })).unwrap();
        let p = provider(serde_json::json!({ "id": "a", "models": ["m1"], "timeoutMs": 600000 }));
        assert_eq!(p.effective_budget_ms(&cfg), 120_000);
        // 0 视为未配置，不把首字超时变成「立即超时」。
        let p = provider(serde_json::json!({ "id": "a", "models": ["m1"], "ttfbTimeoutMs": 0 }));
        assert_eq!(p.effective_ttfb_ms(), 30_000);
    }

    #[test]
    fn slow_demote_defaults_on_and_can_be_disabled() {
        let cfg: Config = serde_json::from_value(serde_json::json!({})).unwrap();
        assert!(cfg.slow_demote_enabled());
        for v in [serde_json::json!(false), serde_json::json!("off"), serde_json::json!(0)] {
            let cfg: Config =
                serde_json::from_value(serde_json::json!({ "slowDemote": v })).unwrap();
            assert!(!cfg.slow_demote_enabled());
        }
    }

    #[test]
    fn prompt_cost_weight_defaults_and_overrides() {
        // 未配置 → 缺省 0.5
        let cfg: Config = serde_json::from_value(serde_json::json!({})).unwrap();
        assert_eq!(cfg.prompt_cost_weight(), crate::state::DEFAULT_PROMPT_COST_WEIGHT);
        assert!((cfg.prompt_cost_weight() - 0.5).abs() < 1e-9);
        // 显式值原样生效
        let cfg: Config =
            serde_json::from_value(serde_json::json!({"promptCostWeight": 1.25})).unwrap();
        assert!((cfg.prompt_cost_weight() - 1.25).abs() < 1e-9);
        // 0 表示关闭（固定 25s）
        let cfg: Config =
            serde_json::from_value(serde_json::json!({"promptCostWeight": 0})).unwrap();
        assert_eq!(cfg.prompt_cost_weight(), 0.0);
        // 负数 → 回退缺省（类型不对的字符串会直接解析失败，不做静默兜底）
        let cfg: Config =
            serde_json::from_value(serde_json::json!({"promptCostWeight": -1})).unwrap();
        assert!((cfg.prompt_cost_weight() - 0.5).abs() < 1e-9);
        // 超上限 → 收到 MAX
        let cfg: Config =
            serde_json::from_value(serde_json::json!({"promptCostWeight": 999})).unwrap();
        assert_eq!(cfg.prompt_cost_weight(), crate::state::MAX_PROMPT_COST_WEIGHT);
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

    /// `slowDemote`：慢自适应降级（默认开）。
    pub fn slow_demote_enabled(&self) -> bool {
        if let Some(v) = self.slow_demote.as_ref() {
            return crate::guards::cfg_bool(Some(v), true);
        }
        let env_v = std::env::var("DSH_GATEWAY_SLOW_DEMOTE").ok().map(Value::String);
        crate::guards::cfg_bool(env_v.as_ref(), true)
    }

    /// P2-3：prompt 成本权重。缺省 0.5；显式 0 = 关闭；负数/非有限回退缺省；超上限收敛。
    pub fn prompt_cost_weight(&self) -> f64 {
        self.prompt_cost_weight
            .filter(|v| v.is_finite() && *v >= 0.0)
            .map(|v| v.min(crate::state::MAX_PROMPT_COST_WEIGHT))
            .unwrap_or(crate::state::DEFAULT_PROMPT_COST_WEIGHT)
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

