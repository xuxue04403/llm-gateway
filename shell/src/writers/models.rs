// models.rs — 模型清单与「上游名 → 逻辑名」归并
//
// 对应 `desktop/src/writers/models.js`（225 行）。这个模块是引擎
// `modelEntries` / `logicalModelNames` 的镜像：`tests/writers.test.js` 把两者锁死，
// 任何一边改了字段名、`-free` 后缀处理或排序规则，写入客户端的模型名就会与网关
// 实际认的名字对不上（表现是客户端启动后 404「模型不存在」）。

#![allow(dead_code)]

use serde_json::{Map, Value};
use std::collections::HashMap;

/// 一个模型的"逻辑名"（客户端看到的、网关认的名字）与它的上游名。
#[derive(Debug, Clone, PartialEq)]
pub struct Entry {
    /// 上游模型名（真正发给上游的）
    pub up: String,
    /// 逻辑名（写进客户端配置的）
    pub as_: String,
    pub vision: bool,
    pub context_window: Option<f64>,
    pub max_tokens: Option<f64>,
    pub timeout_ms: Option<f64>,
}

/// 去掉结尾的 `-free`（大小写不敏感）。
///
/// 免费额度渠道常见 `deepseek-v4-free` 这种上游名，而逻辑名统一是 `deepseek-v4`：
/// 客户端只该看到一套模型名，不该因为"这轮走的是免费渠道"就看见另一个名字。
pub fn strip_free_suffix(upstream_id: &str) -> String {
    let s = upstream_id.trim();
    let low = s.to_ascii_lowercase();
    if low.len() > 5 && low.ends_with("-free") {
        // 至少要保留一个字符，否则 "-free" 本身会被削成空串
        s[..s.len() - 5].trim_end().to_string()
    } else {
        s.to_string()
    }
}

fn num(v: Option<&Value>) -> Option<f64> {
    match v? {
        Value::Number(n) => n.as_f64().filter(|x| x.is_finite() && *x > 0.0),
        Value::String(s) => s.trim().parse::<f64>().ok().filter(|x| x.is_finite() && *x > 0.0),
        _ => None,
    }
}

fn str_of(v: Option<&Value>) -> Option<String> {
    match v? {
        Value::String(s) if !s.trim().is_empty() => Some(s.clone()),
        _ => None,
    }
}

/// 取供应商的模型条目。
///
/// 支持两种写法：`"models": ["a", "b-free"]` 与
/// `"models": [{"id":"a","as":"x","vision":true,"contextWindow":128000}]`。
pub fn model_entries(provider: &Value) -> Vec<Entry> {
    let mut out = Vec::new();
    let list = match provider.get("models") {
        Some(Value::Array(a)) => a.clone(),
        _ => return out,
    };
    for m in list {
        let e = match &m {
            Value::String(s) => Entry {
                up: s.clone(),
                as_: strip_free_suffix(s),
                vision: false,
                context_window: None,
                max_tokens: None,
                timeout_ms: None,
            },
            Value::Object(o) => {
                let up = ["id", "up", "upstream", "model"]
                    .iter()
                    .find_map(|k| str_of(o.get(*k)));
                let up = match up {
                    Some(u) => u,
                    None => continue, // 没有上游名的条目无法写进客户端
                };
                let declared = ["as", "alias", "model", "name"]
                    .iter()
                    .find_map(|k| str_of(o.get(*k)));
                let as_ = match declared {
                    Some(d) if !d.trim().is_empty() => d,
                    _ => strip_free_suffix(&up),
                };
                let vision = o.get("vision").map(|v| v == &Value::Bool(true)).unwrap_or(false)
                    || o.get("input")
                        .and_then(|v| v.as_array())
                        .map(|a| a.iter().any(|x| x.as_str() == Some("image")))
                        .unwrap_or(false);
                Entry {
                    up,
                    as_,
                    vision,
                    context_window: num(o.get("contextWindow"))
                        .or_else(|| num(o.get("context")))
                        .or_else(|| num(o.get("ctx"))),
                    max_tokens: num(o.get("maxTokens"))
                        .or_else(|| num(o.get("maxOutputTokens")))
                        .or_else(|| num(o.get("max_output_tokens"))),
                    timeout_ms: num(o.get("timeoutMs")),
                }
            }
            _ => continue,
        };
        out.push(e);
    }
    out
}

pub fn provider_enabled(provider: &Value) -> bool {
    !matches!(provider.get("enabled"), Some(Value::Bool(false)))
}

fn providers_of(cfg: &Value) -> Vec<Value> {
    cfg.get("providers")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter(|p| provider_enabled(p)).cloned().collect())
        .unwrap_or_default()
}

/// 逻辑模型名去重保序（同一供应商内部）。
pub fn logical_model_names(provider: &Value) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for e in model_entries(provider) {
        if seen.insert(e.as_.clone()) {
            out.push(e.as_);
        }
    }
    out
}

/// 一个模型的汇总信息（跨供应商合并）。
#[derive(Debug, Clone)]
pub struct ModelInfo {
    pub id: String,
    pub vision: bool,
    /// 所有家声明值的**最小值**：保守取小，宁可在客户端侧早点截断，
    /// 也不要因为某一家写了 1M 而让请求被别家 400。
    pub context_window: Option<f64>,
    pub max_tokens: Option<f64>,
    pub providers: Vec<String>,
    pub upstream_ids: Vec<String>,
}

impl ModelInfo {
    pub fn to_json(&self) -> Value {
        let mut m = Map::new();
        m.insert("id".into(), Value::String(self.id.clone()));
        m.insert("vision".into(), Value::Bool(self.vision));
        if let Some(c) = self.context_window {
            m.insert("contextWindow".into(), Value::from(c));
        }
        if let Some(x) = self.max_tokens {
            m.insert("maxTokens".into(), Value::from(x));
        }
        m.insert(
            "providers".into(),
            Value::Array(self.providers.iter().cloned().map(Value::String).collect()),
        );
        m.insert(
            "upstreamIds".into(),
            Value::Array(self.upstream_ids.iter().cloned().map(Value::String).collect()),
        );
        Value::Object(m)
    }
}

/// 汇总所有启用供应商的模型。
pub fn collect_models(cfg: &Value) -> Vec<ModelInfo> {
    let mut by: HashMap<String, ModelInfo> = HashMap::new();
    let mut order: Vec<String> = Vec::new();
    for p in providers_of(cfg) {
        let pid = p.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        for e in model_entries(&p) {
            let id = e.as_.clone();
            let info = by.entry(id.clone()).or_insert_with(|| {
                order.push(id.clone());
                ModelInfo {
                    id: id.clone(),
                    vision: false,
                    context_window: None,
                    max_tokens: None,
                    providers: Vec::new(),
                    upstream_ids: Vec::new(),
                }
            });
            info.vision |= e.vision;
            info.context_window = match (info.context_window, e.context_window) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (None, b) => b.or(None),
                (a, None) => a,
            };
            info.max_tokens = match (info.max_tokens, e.max_tokens) {
                (Some(a), Some(b)) => Some(a.min(b)),
                (None, b) => b.or(None),
                (a, None) => a,
            };
            if !pid.is_empty() && !info.providers.contains(&pid) {
                info.providers.push(pid.clone());
            }
            if !info.upstream_ids.contains(&e.up) {
                info.upstream_ids.push(e.up);
            }
        }
    }
    let mut list: Vec<ModelInfo> = order.into_iter().filter_map(|k| by.remove(&k)).collect();
    // 与 JS 的 `localeCompare(a,b,'en',{numeric:true,sensitivity:'base'})` 等价：
    // 数字段按数值比（`m2` 在 `m10` 前），否则按不区分大小写比。
    list.sort_by(|a, b| natural_cmp(&a.id, &b.id));
    list
}

/// 带数字感知的比较（对齐 `localeCompare(..., {numeric:true})`）。
pub fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let av: Vec<char> = a.chars().collect();
    let bv: Vec<char> = b.chars().collect();
    let (mut i, mut j) = (0usize, 0usize);
    while i < av.len() && j < bv.len() {
        let (ca, cb) = (av[i], bv[j]);
        if ca.is_ascii_digit() && cb.is_ascii_digit() {
            let mut ei = i;
            while ei < av.len() && av[ei].is_ascii_digit() {
                ei += 1;
            }
            let mut ej = j;
            while ej < bv.len() && bv[ej].is_ascii_digit() {
                ej += 1;
            }
            let na: String = av[i..ei].iter().collect();
            let nb: String = bv[j..ej].iter().collect();
            let ta = na.trim_start_matches('0');
            let tb = nb.trim_start_matches('0');
            let by_len = ta.len().cmp(&tb.len());
            if by_len != std::cmp::Ordering::Equal {
                return by_len;
            }
            let by_val = ta.cmp(tb);
            if by_val != std::cmp::Ordering::Equal {
                return by_val;
            }
            i = ei;
            j = ej;
            continue;
        }
        let la = ca.to_ascii_lowercase();
        let lb = cb.to_ascii_lowercase();
        if la != lb {
            return la.cmp(&lb);
        }
        i += 1;
        j += 1;
    }
    (av.len() - i).cmp(&(bv.len() - j))
}

pub fn collect_model_names(cfg: &Value) -> Vec<String> {
    collect_models(cfg).into_iter().map(|m| m.id).collect()
}

/// 选择默认模型：优先用调用方指定的（若它还在清单里），否则取第一个。
pub fn pick_default_model(cfg: &Value, preferred: Option<&str>) -> String {
    let names = collect_model_names(cfg);
    if let Some(p) = preferred {
        if !p.trim().is_empty() && names.iter().any(|n| n == p) {
            return p.to_string();
        }
    }
    names.into_iter().next().unwrap_or_default()
}

/// 所选模型已不在清单里时，给出可读的原因。
///
/// 这一条常常是"写进去之后客户端 404「模型不存在」"的根因：用户改了网关配置里的
/// 模型别名，但客户端接入页还是旧选择。
pub fn chosen_model_problem(cfg: &Value, chosen: &str) -> String {
    if chosen.trim().is_empty() {
        return String::new();
    }
    let names = collect_model_names(cfg);
    if names.iter().any(|n| n == chosen) {
        return String::new();
    }
    format!(
        "选择的模型「{chosen}」已不在网关的模型清单里（可能被改名或删除了）—— 请在「客户端接入」里重新选择"
    )
}

pub fn logical_model_supports_vision(cfg: &Value, logical: &str) -> bool {
    collect_models(cfg).iter().any(|m| m.id == logical && m.vision)
}

/// 「供应商 → 上游名 → 逻辑名」三级表。
///
/// ⚠ 必须按供应商分表：同一个上游名（比如 `gpt-4o`）在不同供应商下可能被映射成
/// 不同的逻辑名，全局表的结果取决于插入顺序 —— 那是不可复现的 bug。
#[derive(Debug, Clone, Default)]
pub struct AliasMap {
    pub by_provider: HashMap<String, HashMap<String, String>>,
    pub lower: HashMap<String, String>,
    pub logical_set: std::collections::HashSet<String>,
}

impl AliasMap {
    /// 把上游名翻译成逻辑名。三步，任何一步命中就返回：
    /// ① 本身就是逻辑名（保证幂等）② 按供应商查上游名 ③ 不区分大小写查。
    /// 都没有则**原样返回**（宁可不动也不猜）。
    pub fn logical_of(&self, provider: &str, name: &str) -> String {
        if self.logical_set.contains(name) {
            return name.to_string();
        }
        if let Some(m) = self.by_provider.get(provider) {
            if let Some(v) = m.get(name) {
                return v.clone();
            }
        }
        if let Some(v) = self.lower.get(&name.to_ascii_lowercase()) {
            return v.clone();
        }
        name.to_string()
    }
}

pub fn build_upstream_alias_map(cfg: &Value) -> AliasMap {
    let mut out = AliasMap::default();
    for p in providers_of(cfg) {
        let pid = p.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if pid.is_empty() {
            continue;
        }
        let entry = out.by_provider.entry(pid).or_default();
        for e in model_entries(&p) {
            entry.entry(e.up.clone()).or_insert_with(|| e.as_.clone());
            out.logical_set.insert(e.as_.clone());
        }
    }
    for m in collect_models(cfg) {
        out.logical_set.insert(m.id.clone());
    }
    out.lower = build_lower_index(&out.logical_set);
    out
}

pub fn build_lower_index(names: &std::collections::HashSet<String>) -> HashMap<String, String> {
    let mut out = HashMap::new();
    // 先出现者胜：这里用有序遍历保证结果稳定（HashSet 迭代顺序随机）。
    let mut sorted: Vec<&String> = names.iter().collect();
    sorted.sort();
    for n in sorted {
        out.entry(n.to_ascii_lowercase()).or_insert_with(|| n.clone());
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cfg() -> Value {
        json!({
            "providers": [
                {"id":"a","models":["deepseek-v4-free", {"id":"gpt-4o","contextWindow":128000,"vision":true}]},
                {"id":"b","enabled":false,"models":["hidden"]},
                {"id":"c","models":[{"id":"gpt-4o","contextWindow":200000}]}
            ]
        })
    }

    #[test]
    fn strip_free_only_trailing() {
        assert_eq!(strip_free_suffix("deepseek-v4-free"), "deepseek-v4");
        assert_eq!(strip_free_suffix("free-model"), "free-model");
        assert_eq!(strip_free_suffix("-free"), "-free");
    }

    #[test]
    fn disabled_provider_excluded() {
        let names = collect_model_names(&cfg());
        assert!(!names.contains(&"hidden".to_string()));
    }

    #[test]
    fn min_window_wins_and_sorted_naturally() {
        let models = collect_models(&cfg());
        let gpt = models.iter().find(|m| m.id == "gpt-4o").unwrap();
        assert_eq!(gpt.context_window, Some(128000.0));
        assert!(gpt.vision);
        assert_eq!(gpt.providers.len(), 2);
        let names: Vec<&str> = models.iter().map(|m| m.id.as_str()).collect();
        assert_eq!(names, vec!["deepseek-v4", "gpt-4o"]);
    }

    #[test]
    fn alias_is_per_provider_and_idempotent() {
        let a = build_upstream_alias_map(&cfg());
        assert_eq!(a.logical_of("a", "deepseek-v4-free"), "deepseek-v4");
        assert_eq!(a.logical_of("a", "deepseek-v4"), "deepseek-v4");
        assert_eq!(a.logical_of("zzz", "unknown"), "unknown");
    }

    #[test]
    fn chosen_model_problem_only_when_missing() {
        let c = cfg();
        assert!(chosen_model_problem(&c, "gpt-4o").is_empty());
        assert!(!chosen_model_problem(&c, "gone").is_empty());
        assert!(chosen_model_problem(&c, "").is_empty());
    }

    #[test]
    fn natural_order_puts_m2_before_m10() {
        let mut v = vec!["m10".to_string(), "m2".to_string(), "m1".to_string()];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, vec!["m1", "m2", "m10"]);
    }
}
