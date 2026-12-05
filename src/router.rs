//! 路由核心 —— 模型 → 候选供应商链。

use crate::config::{Config, Provider};
use crate::models::{model_entries, needs_catalog, upstream_id_for};

/// 一个候选：供应商 + 该逻辑模型在这家的上游 ID。
#[derive(Debug, Clone)]
pub struct Candidate {
    pub provider_id: String,
    pub upstream_model: String,
    pub priority: f64,
}

/// 该 provider 是否声明了某逻辑模型（第一层候选的判据）。
pub fn declares(provider: &Provider, logical: &str) -> bool {
    model_entries(provider).iter().any(|e| e.logical == logical)
}

/// 某个模型的全部候选，按 priority 升序、同级按数组顺序。
///
/// 规则（对齐 Node 版）：
///   ① 配置声明了该逻辑名 → 第一层候选（唯一可信的归属声明）
///   ② 该 provider 一个模型都没配 → 第二层候选（靠上游目录兜底）
pub fn candidates_for(cfg: &Config, logical: &str, has_image: bool) -> Vec<Candidate> {
    let mut declared_hits = Vec::new();
    let mut catalog_hits = Vec::new();

    for p in cfg.providers_for_model() {
        if declares(p, logical) {
            if let Some(up) = upstream_id_for(p, logical, has_image) {
                declared_hits.push(Candidate {
                    provider_id: p.id.clone(),
                    upstream_model: up,
                    priority: p.priority(),
                });
            }
        } else if needs_catalog(p) {
            // 没配任何模型 → 目录兜底候选（上游 ID 与逻辑名相同）
            catalog_hits.push(Candidate {
                provider_id: p.id.clone(),
                upstream_model: logical.to_string(),
                priority: p.priority(),
            });
        }
    }

    if !declared_hits.is_empty() {
        declared_hits
    } else {
        catalog_hits
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn cfg_with(models: serde_json::Value) -> Config {
        serde_json::from_value(json!({
            "port": 3099,
            "apiKey": "0123456789abcdef0123",
            "providers": [
                { "id": "a", "baseURL": "https://a.test", "apiKey": "k1", "models": models, "priority": 1 },
                { "id": "b", "baseURL": "https://b.test", "apiKey": "k2", "models": ["m1"], "priority": 2 }
            ]
        }))
        .unwrap()
    }

    #[test]
    fn declared_wins_over_catalog() {
        let cfg = cfg_with(json!(["m1", "m2"]));
        let c = candidates_for(&cfg, "m1", false);
        assert_eq!(c.len(), 2);
        assert_eq!(c[0].provider_id, "a");
        assert_eq!(c[0].upstream_model, "m1");
        assert_eq!(c[1].provider_id, "b");
    }

    #[test]
    fn unknown_model_has_no_candidate() {
        let cfg = cfg_with(json!(["m1"]));
        assert!(candidates_for(&cfg, "nope", false).is_empty());
    }

    #[test]
    fn empty_models_falls_back_to_catalog() {
        let cfg = cfg_with(json!([]));
        let c = candidates_for(&cfg, "anything", false);
        // a 没配模型 → 目录兜底；b 只认 m1
        assert_eq!(c.len(), 1);
        assert_eq!(c[0].provider_id, "a");
    }
}
