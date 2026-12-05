//! 模型映射 —— 逐条对齐 Node 版 `modelEntries` / `logicalModelNames` / `needsCatalog`。

use crate::config::Provider;
use serde_json::Value;

/// 一个模型映射条目：`up` = 上游真实 ID，`as` = 逻辑名（客户端请求用的名字）。
#[derive(Debug, Clone, PartialEq)]
pub struct ModelEntry {
    pub up: String,
    pub logical: String,
    pub vision: bool,
    pub context_window: Option<u64>,
    pub max_tokens: Option<u64>,
}

/// `-free` 后缀归一：`deepseek-v4.1-flash-free` 的逻辑名是 `deepseek-v4.1-flash`。
/// 对齐 Node 版 `FREE_SUFFIX_RE = /^(.+?)-free$/i`（非贪婪，大小写不敏感）。
pub fn strip_free_suffix(s: &str) -> String {
    let lower = s.to_ascii_lowercase();
    if lower.ends_with("-free") {
        let head = &s[..s.len() - 5];
        if !head.is_empty() {
            return head.to_string();
        }
    }
    s.to_string()
}

fn str_of(v: Option<&Value>) -> String {
    match v {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn pick(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> String {
    for k in keys {
        let s = str_of(obj.get(*k));
        if !s.is_empty() {
            return s;
        }
    }
    String::new()
}

fn num_of(obj: &serde_json::Map<String, Value>, keys: &[&str]) -> Option<u64> {
    for k in keys {
        match obj.get(*k) {
            Some(Value::Number(n)) => {
                if let Some(u) = n.as_u64() {
                    return Some(u);
                }
            }
            Some(Value::String(s)) => {
                if let Ok(u) = s.trim().parse::<u64>() {
                    return Some(u);
                }
            }
            _ => {}
        }
    }
    None
}

/// 解析 `provider.models`：字符串 = 上游 ID 与逻辑名相同；对象 = 映射 + 可选能力声明。
pub fn model_entries(provider: &Provider) -> Vec<ModelEntry> {
    let mut out = Vec::new();
    for m in &provider.models {
        match m {
            Value::String(s) => {
                let up = s.trim().to_string();
                if up.is_empty() {
                    continue;
                }
                out.push(ModelEntry {
                    logical: strip_free_suffix(&up),
                    up,
                    vision: false,
                    context_window: None,
                    max_tokens: None,
                });
            }
            Value::Object(obj) => {
                // 上游 ID 的键优先级：id > up > upstream > model
                let up = pick(obj, &["id", "up", "upstream", "model"]);
                if up.is_empty() {
                    continue;
                }
                // 逻辑名的键优先级：as > alias > model > name（都为空则去掉 -free 后缀）
                let declared = pick(obj, &["as", "alias", "model", "name"]);
                let logical = if declared.is_empty() {
                    strip_free_suffix(&up)
                } else {
                    declared
                };
                // 多模态：vision: true 或 input 含 "image"
                let vision = obj.get("vision").and_then(Value::as_bool).unwrap_or(false)
                    || obj
                        .get("input")
                        .and_then(Value::as_array)
                        .map(|a| a.iter().any(|x| x.as_str() == Some("image")))
                        .unwrap_or(false);
                out.push(ModelEntry {
                    up,
                    logical,
                    vision,
                    context_window: num_of(obj, &["contextWindow", "context_window"]),
                    max_tokens: num_of(obj, &["maxTokens", "max_tokens"]),
                });
            }
            _ => {}
        }
    }
    out
}

/// 逻辑模型名（去重、保序）。
pub fn logical_model_names(provider: &Provider) -> Vec<String> {
    let mut seen = std::collections::HashSet::new();
    let mut out = Vec::new();
    for e in model_entries(provider) {
        if seen.insert(e.logical.clone()) {
            out.push(e.logical);
        }
    }
    out
}

/// 配置里一个模型都没配 → 需要靠上游目录兜底。
pub fn needs_catalog(provider: &Provider) -> bool {
    model_entries(provider).is_empty()
}

/// 该 provider 是否对某逻辑模型声明了图片能力。
pub fn supports_vision(provider: &Provider, logical: &str) -> bool {
    model_entries(provider)
        .iter()
        .any(|e| e.logical == logical && e.vision)
}

/// 逻辑名 → 上游 ID。带图片时优先选声明了 vision 的那条。
pub fn upstream_id_for(provider: &Provider, logical: &str, has_image: bool) -> Option<String> {
    let entries = model_entries(provider);
    if has_image {
        if let Some(e) = entries.iter().find(|e| e.logical == logical && e.vision) {
            return Some(e.up.clone());
        }
    }
    entries
        .iter()
        .find(|e| e.logical == logical)
        .map(|e| e.up.clone())
}
