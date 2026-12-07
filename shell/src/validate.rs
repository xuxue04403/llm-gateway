// validate.rs — gateway.config.json 的保存前校验
//
// 对照 desktop/src/gateway-manager.js 的 validateConfigText() 逐条移植。
//
// 为什么要在外壳侧再校验一遍（引擎自己也会校验）：引擎多是「悄悄回退默认值」，
// 用户保存后看到的界面与自己填的不一致，却没有任何提示。这里把每一处「会被静默忽略」
// 的字段都变成保存前的明示错误 —— 规则与引擎实现逐字段对齐，改一处必须同步改引擎。
use serde_json::Value;

pub const MAX_TIMEOUT_MS: f64 = 600_000.0;
pub const MAX_CONTEXT_WINDOW: f64 = 10_000_000.0;
pub const MAX_MAX_TOKENS: f64 = 1_000_000.0;

pub const PROTOCOL_VALUES: [&str; 9] = [
    "openai-chat",
    "openai-completions",
    "openai",
    "chat",
    "anthropic",
    "anthropic-messages",
    "messages",
    "openai-responses",
    "responses",
];
pub const KNOWN_AUTH: [&str; 3] = ["workbuddy", "codex", "freebuff"];
pub const KNOWN_QUIRKS: [&str; 4] =
    ["force-stream", "stringify-tool-choice", "prepend-system", "drop-thinking"];

pub struct Verdict {
    pub ok: bool,
    pub error: Option<String>,
}

fn ok() -> Verdict {
    Verdict { ok: true, error: None }
}

fn bad(msg: impl Into<String>) -> Verdict {
    Verdict { ok: false, error: Some(msg.into()) }
}

fn j(v: &Value) -> String {
    serde_json::to_string(v).unwrap_or_else(|_| "null".into())
}

/// 是不是有限数（对应 Number.isFinite）
fn is_finite(v: &Value) -> Option<f64> {
    v.as_f64().filter(|f| f.is_finite())
}

/// 对应 Number(x)：null → 0? 不，JS 的 Number(null)=0，Number(true)=1。
/// 校验里用的都是配置项，按 JSON 语义取数即可，但显式处理字符串数字（Number("3")===3）。
fn num_of(v: &Value) -> Option<f64> {
    match v {
        Value::Number(n) => n.as_f64().filter(|f| f.is_finite()),
        Value::String(s) => {
            let t = s.trim();
            if t.is_empty() {
                Some(0.0)
            } else {
                t.parse::<f64>().ok().filter(|f| f.is_finite())
            }
        }
        Value::Bool(b) => Some(if *b { 1.0 } else { 0.0 }),
        Value::Null => Some(0.0),
        _ => None,
    }
}

fn is_int(f: f64) -> bool {
    f.fract() == 0.0
}

pub fn validate_config_text(text: &str) -> Verdict {
    let cfg: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(e) => return bad(format!("JSON 解析失败：{e}")),
    };
    let root = match &cfg {
        Value::Object(o) => o,
        _ => return bad("配置根必须是对象（port / apiKey / providers）"),
    };

    // providers
    let providers = match root.get("providers") {
        Some(Value::Array(a)) if !a.is_empty() => a,
        _ => return bad("缺少 providers 数组（至少一个供应商）"),
    };

    // port：缺失/非法时引擎会静默回退 3091
    match root.get("port").and_then(num_of) {
        Some(p) if is_int(p) && p >= 1.0 && p <= 65535.0 => {}
        _ => return bad("缺少或非法 port（必须是 1-65535 整数）"),
    }

    // apiKey 三态
    match root.get("apiKey") {
        None | Some(Value::Null) => {}
        Some(v) => {
            let k = match v {
                Value::String(s) => s.trim().to_string(),
                other => other.to_string(),
            };
            if k.is_empty() {
                return bad(
                    "apiKey 被显式设成了空值：网关能启动、/health 返回 200，但每个模型请求都会 401。\
请填一个 ≥16 字符的随机 Key，或者**把 apiKey 字段整个删掉**——注意删掉不等于\"关闭鉴权\"：\
引擎对缺失的 apiKey 同样是 fail-closed（密钥不足 16 字符时一律返回 false），\
删掉之后仍然是每个请求 401。**想真正不校验就得换个大于等于 16 字符的 Key 并用它调用**，\
本程序不提供\"无鉴权\"模式。",
                );
            }
            if k == "dsh-gateway-change-me" {
                return bad("apiKey 仍是示例占位值（dsh-gateway-change-me）：本机任何进程都能白用你的上游额度，请改成自己的随机 Key");
            }
            if k.chars().count() < 16 {
                return bad(format!(
                    "apiKey 太短（{} 字符）：网关鉴权要求 ≥16 字符，否则所有请求都会 401",
                    k.chars().count()
                ));
            }
        }
    }

    // routing
    if let Some(v) = root.get("routing") {
        if !v.is_null() {
            let r = match v {
                Value::String(s) => s.trim().to_string(),
                other => other.to_string(),
            };
            if !r.is_empty() && r != "failover" && r != "round-robin" {
                return bad(format!("routing 非法（可选：failover / round-robin），当前：{}", j(v)));
            }
        }
    }

    // clientProfile
    if let Some(v) = root.get("clientProfile") {
        if !v.is_null() {
            let c = match v {
                Value::String(s) => s.trim().to_string(),
                other => other.to_string(),
            };
            if !c.is_empty() && !crate::gateway::CLIENT_PROFILES.contains(&c.as_str()) {
                return bad(format!(
                    "clientProfile 非法（可选：{}，留空=关闭）当前：{}",
                    crate::gateway::CLIENT_PROFILES.join(" / "),
                    j(v)
                ));
            }
        }
    }

    // maxTools
    if let Some(v) = root.get("maxTools") {
        if !v.is_null() {
            match num_of(v) {
                Some(n) if is_int(n) && n >= 0.0 && n <= 2000.0 => {}
                _ => {
                    return bad(format!(
                        "maxTools 必须是 0-2000 的整数（0 = 关闭裁剪，缺省即关闭），当前：{}",
                        j(v)
                    ))
                }
            }
        }
    }

    // proxy
    if let Some(proxy) = root.get("proxy") {
        if !proxy.is_object() {
            return bad("proxy 必须是对象（{ enabled, url, noProxy: [] }）");
        }
        let p = proxy.as_object().unwrap();
        if let Some(en) = p.get("enabled") {
            if !en.is_boolean() {
                return bad(format!(
                    "proxy.enabled 必须是布尔值（true / false），当前：{}",
                    j(en)
                ));
            }
        }
        let enabled = p.get("enabled").and_then(|e| e.as_bool()).unwrap_or(true);
        let url = p
            .get("url")
            .and_then(|u| u.as_str())
            .unwrap_or("")
            .trim()
            .to_string();
        if enabled && !url.is_empty() {
            let low = url.to_ascii_lowercase();
            if !low.starts_with("http://") && !low.starts_with("https://") {
                return bad(format!(
                    "proxy.url 必须以 http:// 或 https:// 开头，当前：{}",
                    j(&Value::String(url.clone()))
                ));
            }
            if low.starts_with("https://") {
                return bad(
                    "proxy.url 暂不支持 https:// 代理（本程序的代理通道是明文 CONNECT）。请填 http:// 开头的地址；\
若代理强制 TLS，请在本机跑一个明文入口（如 clash 的混合端口）。",
                );
            }
        }
        if enabled && url.is_empty() && p.get("enabled").and_then(|e| e.as_bool()) == Some(true) {
            return bad(
                "proxy.enabled 为 true 时 proxy.url 不能为空（留空会回退到自动探测，等于没指定）。想直连请把 enabled 设为 false。",
            );
        }
        if enabled && !url.is_empty() {
            let u = match crate::gateway::normalize_proxy_url(&url).parse::<url::Url>() {
                Ok(u) => u,
                Err(_) => {
                    return bad(format!(
                        "proxy.url 不是合法 URL：{}",
                        j(&Value::String(url.clone()))
                    ))
                }
            };
            if u.host_str().unwrap_or("").is_empty() {
                return bad(format!(
                    "proxy.url 缺少主机名：{}",
                    j(&Value::String(url.clone()))
                ));
            }
            let port = u.port_or_known_default().unwrap_or(80);
            if port < 1 {
                return bad(format!("proxy.url 端口非法（应在 1–65535）：{}", j(&Value::String(url.clone()))));
            }
        }
        for k in ["noProxy", "forceProxy"] {
            if let Some(v) = p.get(k) {
                if !v.is_string() && !v.is_array() {
                    return bad(format!("proxy.{k} 必须是数组或逗号分隔字符串"));
                }
            }
        }
    }

    // breaker
    if let Some(b) = root.get("breaker") {
        if !b.is_object() {
            return bad("breaker 必须是对象（{ threshold, cooldownMs }）");
        }
        let o = b.as_object().unwrap();
        if let Some(th) = o.get("threshold") {
            match num_of(th) {
                Some(n) if is_int(n) && n >= 1.0 && n <= 100.0 => {}
                _ => {
                    return bad(format!(
                        "breaker.threshold 必须是 1–100 的整数（连续失败多少次后冷却该模型），当前：{}",
                        j(th)
                    ))
                }
            }
        }
        if let Some(cd) = o.get("cooldownMs") {
            match num_of(cd) {
                Some(n) if n >= 1000.0 && n <= 86_400_000.0 => {}
                _ => {
                    return bad(format!(
                        "breaker.cooldownMs 必须是 1000–86400000 之间的毫秒数（1 秒–24 小时），当前：{}",
                        j(cd)
                    ))
                }
            }
        }
    }

    // providers
    let mut seen: Vec<String> = Vec::new();
    for p in providers {
        let po = match p {
            Value::Object(o) => o,
            _ => return bad("providers 中存在非对象条目"),
        };
        let id = match po.get("id").and_then(|v| v.as_str()) {
            Some(s) if !s.is_empty() => s.to_string(),
            _ => return bad("供应商缺少 id（字符串）"),
        };
        if seen.contains(&id) {
            return bad(format!(
                "供应商 id 重复：\"{id}\"（熔断/目录/亲和状态按 id 共享，必须唯一）"
            ));
        }
        seen.push(id.clone());

        let base = match po.get("baseURL").and_then(|v| v.as_str()) {
            Some(s) => s,
            None => return bad(format!("供应商 {id} 缺少 baseURL")),
        };
        match base.trim().parse::<url::Url>() {
            Ok(u) if u.scheme() == "http" || u.scheme() == "https" => {}
            _ => {
                return bad(format!(
                    "供应商 {id} 的 baseURL 必须是 http(s) 绝对地址（如 https://api.example.com/v1），当前：{}",
                    j(&Value::String(base.to_string()))
                ))
            }
        }

        // baseURLs（备用接入点）：同一家的其它地址，失败时自动切换。
        // 与 baseURL 一样必须是 http(s) 绝对地址；重复地址会让"冷却一个、换到同一个"
        // 变成空转，所以直接拦下。
        if let Some(extra) = po.get("baseURLs") {
            let arr = match extra {
                Value::Array(a) => a,
                _ => {
                    return bad(format!(
                        "供应商 {id} 的 baseURLs 必须是字符串数组（每项一个完整地址），当前：{}",
                        j(extra)
                    ))
                }
            };
            for (k, item) in arr.iter().enumerate() {
                let s = match item.as_str() {
                    Some(s) => s,
                    None => {
                        return bad(format!(
                            "供应商 {id} 的 baseURLs 第 {} 项不是字符串：{}",
                            k + 1,
                            j(item)
                        ))
                    }
                };
                match s.trim().parse::<url::Url>() {
                    Ok(u) if u.scheme() == "http" || u.scheme() == "https" => {}
                    _ => {
                        return bad(format!(
                            "供应商 {id} 的 baseURLs 第 {} 项必须是 http(s) 绝对地址，当前：{}",
                            k + 1,
                            j(item)
                        ))
                    }
                }
                if s.trim().trim_end_matches('/') == base.trim().trim_end_matches('/') {
                    return bad(format!(
                        "供应商 {id} 的 baseURLs 第 {} 项与 baseURL 相同（{}）—— 首选地址已经在用，不用重复",
                        k + 1,
                        j(item)
                    ));
                }
            }
        }

        // models
        if let Some(models) = po.get("models") {
            let who = format!("供应商 {id} 的 models");
            let arr = match models {
                Value::Array(a) => a,
                _ => return bad(format!("{who} 必须是数组")),
            };
            for m in arr {
                if m.is_string() {
                    continue;
                }
                let up = if m.is_object() {
                    ["id", "up", "upstream", "model"]
                        .iter()
                        .find_map(|k| m.get(*k).and_then(|v| v.as_str()))
                        .map(|s| s.trim().to_string())
                        .filter(|s| !s.is_empty())
                } else {
                    None
                };
                let up = match up {
                    Some(u) => u,
                    None => {
                        return bad(format!(
                            "{who} 存在非法条目——每项应为字符串，或形如 {{ \"id\": \"上游真实ID\", \"as\": \"逻辑模型名\" }} 的对象"
                        ))
                    }
                };
                if let Some(vis) = m.get("vision") {
                    if !vis.is_boolean() {
                        return bad(format!(
                            "{who} 的条目 \"{up}\" 的 vision 必须是布尔值（字符串会被忽略 → 图片能力静默丢失）"
                        ));
                    }
                }
                for nk in ["contextWindow", "maxTokens", "timeoutMs"] {
                    let v = match m.get(nk) {
                        None => continue,
                        Some(v) => v,
                    };
                    let n = match num_of(v) {
                        Some(n) if n > 0.0 => n,
                        _ => {
                            return bad(format!(
                                "{who} 的条目 \"{up}\" 的 {nk} 必须是正数（当前：{}）",
                                j(v)
                            ))
                        }
                    };
                    let cap = match nk {
                        "timeoutMs" => MAX_TIMEOUT_MS,
                        "contextWindow" => MAX_CONTEXT_WINDOW,
                        _ => MAX_MAX_TOKENS,
                    };
                    if n > cap {
                        return bad(format!(
                            "{who} 的条目 \"{up}\" 的 {nk} 太大了（{n}），上限 {cap}"
                        ));
                    }
                }
                if let Some(t) = m.get("timeoutMs").and_then(num_of) {
                    if t < 1000.0 {
                        return bad(format!(
                            "{who} 的条目 \"{up}\" 的 timeoutMs 太小（{t}ms），至少 1000ms"
                        ));
                    }
                }
                for fk in ["api", "protocol", "wire"] {
                    let v = match m.get(fk) {
                        None | Some(Value::Null) => continue,
                        Some(v) => v,
                    };
                    let fv = match v {
                        Value::String(s) => s.trim().to_ascii_lowercase(),
                        other => other.to_string().trim().to_ascii_lowercase(),
                    };
                    if fv.is_empty() {
                        continue;
                    }
                    if !PROTOCOL_VALUES.contains(&fv.as_str()) {
                        return bad(format!(
                            "{who} 的条目 \"{up}\" 的 {fk} 非法（{}）—— 该字段会被引擎静默忽略、退回跟随供应商协议。\
可选：openai-chat / anthropic-messages / openai-responses（以及简写 chat / messages / responses）",
                            j(v)
                        ));
                    }
                }
            }
        }

        let who = format!("供应商 {id}");
        if let Some(en) = po.get("enabled") {
            if !en.is_boolean() {
                return bad(format!(
                    "{who} 的 enabled 必须是布尔值（字符串 \"false\" 会被运行期当成\"启用\"，语义相反）"
                ));
            }
        }
        if let Some(proto) = po.get("protocol") {
            let pv = match proto {
                Value::String(s) => s.trim().to_ascii_lowercase(),
                other => other.to_string().trim().to_ascii_lowercase(),
            };
            if !PROTOCOL_VALUES.contains(&pv.as_str()) {
                return bad(format!(
                    "{who} 的 protocol 非法（可选：openai-chat / anthropic-messages / openai-responses，\
以及引擎认的简写 chat / messages / responses）"
                ));
            }
        }
        if let Some(q) = po.get("quirks") {
            let list: Option<Vec<String>> = match q {
                Value::Array(a) => Some(
                    a.iter()
                        .map(|x| match x {
                            Value::String(s) => s.trim().to_ascii_lowercase(),
                            other => other.to_string().trim().to_ascii_lowercase(),
                        })
                        .collect(),
                ),
                Value::String(s) => Some(s.split(',').map(|x| x.trim().to_ascii_lowercase()).collect()),
                _ => None,
            };
            let list = match list {
                Some(l) => l,
                None => return bad(format!("{who} 的 quirks 必须是数组或逗号分隔字符串")),
            };
            for item in list {
                if item.is_empty() {
                    continue;
                }
                if !KNOWN_QUIRKS.contains(&item.as_str()) {
                    return bad(format!(
                        "{who} 的 quirks 含未知项 \"{item}\"（可用：{}）",
                        KNOWN_QUIRKS.join(" / ")
                    ));
                }
            }
        }
        if let Some(h) = po.get("headers") {
            if !h.is_object() {
                return bad(format!("{who} 的 headers 必须是对象（如 {{ \"User-Agent\": \"…\" }}）"));
            }
        }
        if let Some(t) = po.get("timeoutMs") {
            let n = match num_of(t) {
                Some(n) if n > 0.0 => n,
                _ => return bad(format!("{who} 的 timeoutMs 必须是正数（毫秒）")),
            };
            if n > MAX_TIMEOUT_MS {
                return bad(format!("{who} 的 timeoutMs 太大了（{n}），上限 {MAX_TIMEOUT_MS}"));
            }
        }
        if let Some(c) = po.get("clientProfile") {
            let cv = match c {
                Value::String(s) => s.trim().to_string(),
                other => other.to_string().trim().to_string(),
            };
            if !cv.is_empty() && !crate::gateway::CLIENT_PROFILES.contains(&cv.as_str()) {
                return bad(format!(
                    "{who} 的 clientProfile 非法（可选：{}）",
                    crate::gateway::CLIENT_PROFILES.join(" / ")
                ));
            }
        }
        if let Some(accs) = po.get("accounts") {
            let arr = match accs {
                Value::Array(a) => a,
                _ => return bad(format!("{who} 的 accounts 必须是数组（账户池）")),
            };
            let auth = po
                .get("auth")
                .and_then(|a| a.as_str())
                .unwrap_or("")
                .trim()
                .to_ascii_lowercase();
            let credential_free = auth == "workbuddy" || auth == "freebuff";
            for a in arr {
                if !a.is_object() {
                    return bad(format!("{who} 的 accounts 存在非对象条目"));
                }
                let has_file = a
                    .get("authFile")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
                let has_key = a
                    .get("apiKey")
                    .and_then(|v| v.as_str())
                    .map(|s| !s.trim().is_empty())
                    .unwrap_or(false);
                if !has_file && !has_key && !credential_free {
                    return bad(format!(
                        "{who} 的 accounts 条目缺少 authFile 或 apiKey：{}（若该供应商 auth 为 workbuddy / freebuff，可只写 {{ \"id\": \"…\" }}，凭据按默认位置自动发现）",
                        j(a)
                    ));
                }
            }
        }
        if let Some(keys) = po.get("apiKeys") {
            match keys {
                Value::Array(a) => {
                    for k in a {
                        if !k.is_string() {
                            return bad(format!("{who} 的 apiKeys 只能包含字符串"));
                        }
                    }
                }
                Value::String(_) => {}
                _ => return bad(format!("{who} 的 apiKeys 必须是字符串数组（同一供应商的多把 Key）")),
            }
        }
        if let Some(a) = po.get("auth") {
            let av = match a {
                Value::String(s) => s.trim().to_ascii_lowercase(),
                other => other.to_string().trim().to_ascii_lowercase(),
            };
            if !KNOWN_AUTH.contains(&av.as_str()) {
                return bad(format!("{who} 的 auth 非法（当前支持：{}）", KNOWN_AUTH.join(" / ")));
            }
        }
    }

    ok()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base() -> serde_json::Value {
        serde_json::json!({
            "port": 3091,
            "apiKey": "0123456789abcdef0123",
            "providers": [{ "id": "p1", "baseURL": "https://api.example.com/v1", "models": ["m1"] }]
        })
    }

    fn check(v: &serde_json::Value) -> Verdict {
        validate_config_text(&serde_json::to_string(v).unwrap())
    }

    #[test]
    fn base_passes() {
        assert!(check(&base()).ok);
    }

    #[test]
    fn missing_port_rejected() {
        let mut v = base();
        v.as_object_mut().unwrap().remove("port");
        let r = check(&v);
        assert!(!r.ok);
        assert!(r.error.unwrap().contains("port"));
    }

    #[test]
    fn empty_api_key_rejected_but_missing_allowed() {
        let mut v = base();
        v["apiKey"] = serde_json::json!("");
        assert!(!check(&v).ok);
        let mut v2 = base();
        v2.as_object_mut().unwrap().remove("apiKey");
        assert!(check(&v2).ok);
    }

    #[test]
    fn short_api_key_rejected() {
        let mut v = base();
        v["apiKey"] = serde_json::json!("short");
        assert!(!check(&v).ok);
    }

    #[test]
    fn https_proxy_rejected_but_allowed_when_disabled() {
        let mut v = base();
        v["proxy"] = serde_json::json!({"enabled": true, "url": "https://127.0.0.1:7890"});
        assert!(!check(&v).ok);
        v["proxy"] = serde_json::json!({"enabled": false, "url": "https://127.0.0.1:7890"});
        assert!(check(&v).ok);
    }

    #[test]
    fn duplicate_provider_id_rejected() {
        let mut v = base();
        v["providers"] = serde_json::json!([
            {"id": "a", "baseURL": "https://x/v1"},
            {"id": "a", "baseURL": "https://y/v1"}
        ]);
        let r = check(&v);
        assert!(!r.ok);
        assert!(r.error.unwrap().contains("重复"));
    }

    #[test]
    fn timeout_overflow_rejected() {
        let mut v = base();
        v["providers"][0]["models"] = serde_json::json!([{"id": "m", "timeoutMs": 1e308}]);
        let r = check(&v);
        assert!(!r.ok);
        assert!(r.error.unwrap().contains("上限"));
    }

    #[test]
    fn unknown_quirk_rejected() {
        let mut v = base();
        v["providers"][0]["quirks"] = serde_json::json!(["nope"]);
        assert!(!check(&v).ok);
        v["providers"][0]["quirks"] = serde_json::json!(["force-stream"]);
        assert!(check(&v).ok);
    }

    #[test]
    fn accounts_require_credential_unless_credential_free() {
        let mut v = base();
        v["providers"][0]["accounts"] = serde_json::json!([{"id": "a1"}]);
        assert!(!check(&v).ok);
        v["providers"][0]["auth"] = serde_json::json!("workbuddy");
        assert!(check(&v).ok);
        v["providers"][0]["auth"] = serde_json::json!("bogus");
        assert!(!check(&v).ok);
    }

    #[test]
    fn model_protocol_alias_accepted() {
        let mut v = base();
        v["providers"][0]["models"] = serde_json::json!([{"id": "m", "wire": "messages"}]);
        assert!(check(&v).ok);
        v["providers"][0]["models"] = serde_json::json!([{"id": "m", "wire": "nonsense"}]);
        assert!(!check(&v).ok);
    }

    #[test]
    fn base_urls_accepts_http_list_and_rejects_junk() {
        let mut v = base();
        v["providers"][0]["baseURLs"] = serde_json::json!(["https://backup.example.com/v1"]);
        assert!(check(&v).ok);

        // 不是数组
        v["providers"][0]["baseURLs"] = serde_json::json!("https://backup.example.com/v1");
        let r = check(&v);
        assert!(!r.ok);
        assert!(r.error.unwrap().contains("必须是字符串数组"));

        // 项不是字符串
        v["providers"][0]["baseURLs"] = serde_json::json!([123]);
        assert!(!check(&v).ok);

        // 非 http(s)
        v["providers"][0]["baseURLs"] = serde_json::json!(["ftp://backup.example.com"]);
        assert!(!check(&v).ok);
    }

    #[test]
    fn base_urls_duplicating_primary_is_rejected() {
        let mut v = base();
        // base() 的首选是 https://api.example.com/v1；末尾斜杠不同也算重复。
        v["providers"][0]["baseURLs"] = serde_json::json!(["https://api.example.com/v1/"]);
        let r = check(&v);
        assert!(!r.ok);
        assert!(r.error.unwrap().contains("与 baseURL 相同"));
    }
}
