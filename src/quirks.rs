//! 密钥打码 + WorkBuddy 渠道身份改写。
//!
//! 对齐 Node 版 `maskSecretTokens` 与 WorkBuddy 的 system 身份句替换。

use serde_json::{json, Value};

/// 疑似 ≥32 位长串的遮挡（保留长度标记，便于排查又不会泄漏）。
fn mask_long(s: &str) -> String {
    let is_hex = s.chars().all(|c| c.is_ascii_hexdigit());
    if is_hex {
        format!("[sha256:{}]", s.len())
    } else if s.contains('-') {
        format!("[slug:{}]", s.len())
    } else {
        format!("[token:{}]", s.len())
    }
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

/// 把会话里的真实密钥打码。语义基本无损，同时绕开上游平台的密钥泄露内容过滤。
pub fn mask_secret_tokens(text: &str) -> String {
    let bytes: Vec<char> = text.chars().collect();
    let mut out = String::with_capacity(text.len());
    let mut i = 0usize;
    while i < bytes.len() {
        // github_pat_*
        if text_at(&bytes, i).starts_with("github_pat_") {
            let start = i + "github_pat_".len();
            let mut j = start;
            while j < bytes.len() && is_token_char(bytes[j]) {
                j += 1;
            }
            if j - start >= 20 {
                let tail: String = bytes[j.saturating_sub(4)..j].iter().collect();
                out.push_str(&format!("github_pat_***{tail}"));
                i = j;
                continue;
            }
        }
        // gh[pousr]_*
        let gh_prefix = [
            ("ghp_", 4usize),
            ("gho_", 4),
            ("ghu_", 4),
            ("ghs_", 4),
            ("ghr_", 4),
        ];
        let mut matched_gh = false;
        for (p, plen) in gh_prefix {
            if text_at(&bytes, i).starts_with(p) {
                let mut j = i + plen;
                while j < bytes.len() && bytes[j].is_ascii_alphanumeric() {
                    j += 1;
                }
                if j - (i + plen) >= 30 {
                    let head: String = bytes[i..i + 4].iter().collect();
                    let tail: String = bytes[j.saturating_sub(4)..j].iter().collect();
                    out.push_str(&format!("{head}***{tail}"));
                    i = j;
                    matched_gh = true;
                    break;
                }
            }
        }
        if matched_gh {
            continue;
        }
        // sk-ant-* 必须在 sk-* 之前判（更长前缀）
        if text_at(&bytes, i).starts_with("sk-ant-") {
            let start = i + "sk-ant-".len();
            let mut j = start;
            while j < bytes.len() && is_token_char(bytes[j]) {
                j += 1;
            }
            if j - start >= 20 {
                let tail: String = bytes[j.saturating_sub(4)..j].iter().collect();
                out.push_str(&format!("sk-ant-***{tail}"));
                i = j;
                continue;
            }
        }
        if text_at(&bytes, i).starts_with("sk-") {
            let start = i + 3;
            let mut j = start;
            while j < bytes.len() && bytes[j].is_ascii_alphanumeric() {
                j += 1;
            }
            if j - start >= 16 {
                let tail: String = bytes[j.saturating_sub(4)..j].iter().collect();
                out.push_str(&format!("sk-***{tail}"));
                i = j;
                continue;
            }
        }
        // 通例：≥32 位连续 [A-Za-z0-9_-]
        if is_token_char(bytes[i]) {
            let mut j = i;
            while j < bytes.len() && is_token_char(bytes[j]) {
                j += 1;
            }
            if j - i >= 32 {
                let run: String = bytes[i..j].iter().collect();
                out.push_str(&mask_long(&run));
                i = j;
                continue;
            }
            // 不够长 → 原样吐出这一段
            out.extend(&bytes[i..j]);
            i = j;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    out
}

fn text_at(chars: &[char], i: usize) -> String {
    chars[i..].iter().take(12).collect()
}

/// 宿主身份句（WorkBuddy 会据此判定"非官方客户端"）。
const HOST_IDENTITY: &str = "You are an AI agent powered by DeepSeek Harness";
const HOST_IDENTITY_ALT: &str = "powered by DeepSeek Harness";
const NEUTRAL_OPENER: &str = "You are a helpful coding assistant.";

/// 递归改写所有 system/developer 消息里的宿主身份句。
///
/// 返回 (改写后的 body, 命中次数)。
pub fn rewrite_host_identity(body: &mut Value) -> usize {
    let mut hits = 0usize;
    if let Some(msgs) = body.get_mut("messages").and_then(Value::as_array_mut) {
        for m in msgs {
            let role = m.get("role").and_then(Value::as_str).unwrap_or("");
            if role != "system" && role != "developer" {
                continue;
            }
            if let Some(c) = m.get_mut("content") {
                hits += scrub_content(c);
            }
        }
    }
    if let Some(s) = body.get_mut("system") {
        hits += scrub_content(s);
    }
    hits
}

fn scrub_content(c: &mut Value) -> usize {
    match c {
        Value::String(s) => {
            let (new, hit) = scrub_text(s);
            if hit > 0 {
                *s = new;
            }
            hit
        }
        Value::Array(arr) => {
            let mut hits = 0;
            for b in arr {
                if b.get("type").and_then(Value::as_str) == Some("text") {
                    if let Some(Value::String(s)) = b.get_mut("text") {
                        let (new, hit) = scrub_text(s);
                        if hit > 0 {
                            *s = new;
                        }
                        hits += hit;
                    }
                }
            }
            hits
        }
        _ => 0,
    }
}

fn scrub_text(s: &str) -> (String, usize) {
    let mut hits = 0;
    let mut out = s.to_string();
    // 整句身份句 → 中性开场白
    while out.contains(HOST_IDENTITY) {
        out = out.replace(HOST_IDENTITY, NEUTRAL_OPENER);
        hits += 1;
    }
    // 残留的 "powered by DeepSeek Harness" 片段
    while out.contains(HOST_IDENTITY_ALT) {
        out = out.replace(HOST_IDENTITY_ALT, "running in a local assistant");
        hits += 1;
    }
    (out, hits)
}

/// 给供应商补的静态头（WorkBuddy 的渠道标记等）。
pub fn static_provider_headers(provider_id: &str) -> Vec<(&'static str, String)> {
    match provider_id {
        "workbuddy" => vec![
            ("x-product", "SaaS".to_string()),
            (
                "user-agent",
                "CLI/2.63.2 CodeBuddy/2.63.2".to_string(),
            ),
        ],
        _ => Vec::new(),
    }
}

/// 一个最小的 `{"error":{"message":…}}` 体。
pub fn error_body(message: &str) -> Value {
    json!({ "error": { "message": message } })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn masks_sk_keys() {
        let s = mask_secret_tokens("key sk-abcdefghijklmnop12345 end");
        assert!(s.contains("sk-***2345"), "{s}");
        assert!(!s.contains("abcdefghijklmnop"));
    }

    #[test]
    fn masks_github_pat() {
        let s = mask_secret_tokens("github_pat_11ABCDEFG012345678901234567890 tail");
        assert!(s.starts_with("github_pat_***"));
    }

    #[test]
    fn masks_long_hex_as_sha256() {
        let hex = "a".repeat(64);
        assert_eq!(mask_secret_tokens(&hex), "[sha256:64]");
    }

    #[test]
    fn masks_long_token_and_slug() {
        // 用非 hex 字符，避免落到 sha256 分支
        let tok = "Z".repeat(40);
        assert_eq!(mask_secret_tokens(&tok), "[token:40]");
        let slug = "my-very-long-slug-name-with-dashes-x".to_string();
        assert!(mask_secret_tokens(&slug).starts_with("[slug:"));
    }

    #[test]
    fn short_text_untouched() {
        assert_eq!(mask_secret_tokens("hello world"), "hello world");
    }

    #[test]
    fn url_prefix_survives() {
        // 带 :// 的 URL：协议头本身短，仍原样保留
        assert_eq!(
            mask_secret_tokens("see https://example.com/a now"),
            "see https://example.com/a now"
        );
    }

    #[test]
    fn host_identity_rewritten() {
        let mut body = json!({
            "messages": [
                {"role":"system","content":"You are an AI agent powered by DeepSeek Harness."},
                {"role":"system","content":[{"type":"text","text":"prefix powered by DeepSeek Harness suffix"}]},
                {"role":"user","content":"You are an AI agent powered by DeepSeek Harness"}
            ]
        });
        let hits = rewrite_host_identity(&mut body);
        assert!(hits >= 2);
        let s = body["messages"][0]["content"].as_str().unwrap();
        assert!(!s.contains("DeepSeek Harness"), "{s}");
        let s1 = body["messages"][1]["content"][0]["text"].as_str().unwrap();
        assert!(!s1.contains("DeepSeek Harness"), "{s1}");
        // 用户消息**不该**被改（只有 system/developer 走这条）
        assert!(body["messages"][2]["content"]
            .as_str()
            .unwrap()
            .contains("DeepSeek Harness"));
    }
}
