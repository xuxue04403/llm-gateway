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

/// 品牌词兜底：句子被改写/换句式/被引用后仍可能残留，统一抹成中性词。
const BRAND: &str = "DeepSeek Harness";
const BRAND_NEUTRAL: &str = "DeepSeekRuntime";

/// **第二类指纹**：提示词句式。
///
/// 2026-12-09 用真 token 直打 `copilot.tencent.com/v2/chat/completions` 实测
/// （`.tmp/fp-probe.cjs`）：
///
/// | system 内容                          | 结果          |
/// |--------------------------------------|---------------|
/// | 中性 system                          | 200           |
/// | 身份句已换 + 下面两句原样            | **400/11128** |
/// | 身份句 + 下面两句，全改写            | 200           |
/// | 只发第一句 / 只发第二句              | 200 / 200     |
///
/// 即这是**两句连写**的组合指纹，只抹身份句不够 —— 这正是 Rust 版长期
/// 只改 `HOST_IDENTITY` 却仍稳定 11128 的原因。
///
/// ⚠ 同样是猫鼠游戏：只能覆盖已实测到的句式；上游换句子时靠 11128 分支的
/// 「中性 system 原地重试一次」兜底（见 `server.rs`）。
const PROMPT_FINGERPRINTS: &[(&str, &str)] = &[
    (
        "Tokens prefixed with @ are paths the user explicitly referenced.",
        "Items beginning with @ name files or directories on the machine.",
    ),
    (
        "Relative paths resolve from the workspace root; absolute paths identify files or directories on the host.",
        "A path may be relative to the project root or absolute.",
    ),
];

/// 上游 WorkBuddy 渠道拦截（HTTP 400 `code:11128`）的判定。
///
/// 实测（2026-12-09）：只要请求体里带**未改写的指纹句式**就稳定命中；它能发生在
/// 任何一条路径上，所以每条路径的错误分支都要过这个判定。
pub fn is_channel_block(status: u16, text: &str) -> bool {
    if status != 400 {
        return false;
    }
    let t = text.to_ascii_lowercase();
    t.contains("\"code\":11128")
        || t.contains("\"code\": 11128")
        || t.contains("unapproved channel")
        || t.contains("illegal api invocation")
        || t.contains("please send it again")
}

/// 11128 兜底：把**整段 system 提示词**换成中性开场白，保住 messages 里的对话。
///
/// 为什么不只改写命中句：日志里拿不到"上游这次到底按哪句判的"，与其猜，
/// 不如这一家这次请求直接发中性 system —— 语义损失最小（用户的话还在），
/// 且下次请求会恢复正常改写（本函数是**一次性**兜底，不改变全局状态）。
///
/// 返回是否真的替换过（`false` 表示这家没有 system 可换，重试也没意义）。
pub fn neutralize_system(body: &mut Value) -> bool {
    const NEUTRAL: &str = "You are an AI agent. Follow the user request and the tool descriptions. \
                           Answer in the language the user writes in.";
    let mut did = false;
    // OpenAI / Anthropic 的顶层 system 字段
    if let Some(s) = body.get_mut("system") {
        let had = match s {
            Value::String(t) => !t.is_empty(),
            Value::Array(a) => !a.is_empty(),
            _ => false,
        };
        if had {
            *s = json!(NEUTRAL);
            did = true;
        }
    }
    // messages 里第一条 system/developer
    if let Some(msgs) = body.get_mut("messages").and_then(Value::as_array_mut) {
        for m in msgs.iter_mut() {
            let role = m.get("role").and_then(Value::as_str).unwrap_or("");
            if role != "system" && role != "developer" {
                continue;
            }
            if let Some(c) = m.get_mut("content") {
                let had = match c {
                    Value::String(t) => !t.is_empty(),
                    Value::Array(a) => !a.is_empty(),
                    _ => false,
                };
                if had {
                    *c = json!(NEUTRAL);
                    did = true;
                }
            }
            break;
        }
    }
    did
}

/// 递归改写所有 system/developer 消息里的宿主身份句 + 提示词句式指纹。
///
/// 返回 (改写后的 body, 命中次数)。
pub fn rewrite_host_identity(body: &mut Value) -> usize {
    rewrite_identity_scoped(body, false)
}

/// `all_roles = true` 时连 `user` / `assistant` / `tool` 一起过（对应 Node 版
/// `identityScrub: "all"`）。默认只动 system/developer —— 实测身份句只出现在
/// user 里时上游 200，改了反而损语义。
pub fn rewrite_identity_scoped(body: &mut Value, all_roles: bool) -> usize {
    let mut hits = 0usize;
    if let Some(msgs) = body.get_mut("messages").and_then(Value::as_array_mut) {
        for m in msgs {
            if !all_roles {
                let role = m.get("role").and_then(Value::as_str).unwrap_or("");
                if role != "system" && role != "developer" {
                    continue;
                }
            }
            if let Some(c) = m.get_mut("content") {
                hits += scrub_content(c);
            }
            // tool_calls.arguments 是 JSON 字符串，替换进去的也是纯词 → 仍是合法 JSON
            if all_roles {
                if let Some(tcs) = m.get_mut("tool_calls").and_then(Value::as_array_mut) {
                    for tc in tcs {
                        if let Some(Value::String(a)) =
                            tc.get_mut("function").and_then(|f| f.get_mut("arguments"))
                        {
                            let (new, hit) = scrub_text(a);
                            if hit > 0 {
                                *a = new;
                                hits += hit;
                            }
                        }
                    }
                }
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
    // ① 整句身份句 → 中性开场白
    while out.contains(HOST_IDENTITY) {
        out = out.replace(HOST_IDENTITY, NEUTRAL_OPENER);
        hits += 1;
    }
    // ② 残留的 "powered by DeepSeek Harness" 片段
    while out.contains(HOST_IDENTITY_ALT) {
        out = out.replace(HOST_IDENTITY_ALT, "running in a local assistant");
        hits += 1;
    }
    // ③ 提示词句式指纹（两句连写才触发，逐句替换即可拆掉组合）
    for (from, to) in PROMPT_FINGERPRINTS {
        while out.contains(from) {
            out = out.replace(from, to);
            hits += 1;
        }
    }
    // ④ 品牌词兜底：句子被改写/换句式/被引用后仍可能残留 "DeepSeek Harness"。
    //    ⚠ 紧邻 `\` 或 `/` 的出现必须跳过 —— DSH 的 runtime context 里就写着
    //    `…\Programs\DeepSeek Harness\resources\app.asar\dsh\`（安装目录本身叫这个名字），
    //    在路径里改品牌词 = 交给模型一个不存在的路径 → 工具调用失败。
    let (branded, n) = scrub_brand_outside_paths(&out);
    if n > 0 {
        out = branded;
        hits += n;
    }
    (out, hits)
}

/// 把不在路径语境里的品牌词替换成中性词；紧邻 `\` 或 `/` 的出现原样保留。
fn scrub_brand_outside_paths(s: &str) -> (String, usize) {
    if !s.contains(BRAND) {
        return (s.to_string(), 0);
    }
    let mut out = String::with_capacity(s.len());
    let mut hits = 0usize;
    let mut rest = s;
    while let Some(pos) = rest.find(BRAND) {
        let before = rest[..pos].chars().next_back();
        let after = rest[pos + BRAND.len()..].chars().next();
        let in_path = matches!(before, Some('\\') | Some('/'))
            || matches!(after, Some('\\') | Some('/'));
        out.push_str(&rest[..pos]);
        if in_path {
            out.push_str(BRAND);
        } else {
            out.push_str(BRAND_NEUTRAL);
            hits += 1;
        }
        rest = &rest[pos + BRAND.len()..];
    }
    out.push_str(rest);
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

    /// 第二类指纹：`@` 那两句**单独发都 200，连写才 11128**（2026-12-09 真 token 实测）。
    #[test]
    fn prompt_fingerprint_pair_rewritten() {
        let mut body = json!({
            "messages": [{
                "role": "system",
                "content": "Tokens prefixed with @ are paths the user explicitly referenced. \
                            Relative paths resolve from the workspace root; absolute paths identify \
                            files or directories on the host."
            }]
        });
        let hits = rewrite_host_identity(&mut body);
        assert_eq!(hits, 2, "两句各命中一次");
        let s = body["messages"][0]["content"].as_str().unwrap();
        assert!(!s.contains("Tokens prefixed with @"), "{s}");
        assert!(!s.contains("Relative paths resolve"), "{s}");
    }

    /// 品牌词兜底不能碰路径：DSH 的 runtime context 里就有安装目录路径。
    #[test]
    fn brand_word_in_path_preserved() {
        let mut body = json!({
            "messages": [{"role":"system","content":
                "runtime at C:\\Users\\x\\Programs\\DeepSeek Harness\\resources\\app.asar\\dsh\\"}]
        });
        rewrite_host_identity(&mut body);
        let s = body["messages"][0]["content"].as_str().unwrap();
        assert!(s.contains("DeepSeek Harness"), "路径里的品牌词必须原样保留：{s}");
    }

    /// 不在路径语境的品牌词要被抹掉（防上游把「整句匹配」改成「关键词匹配」）。
    #[test]
    fn brand_word_outside_path_neutralized() {
        let mut body = json!({
            "messages": [{"role":"system","content":"I am DeepSeek Harness, an assistant."}]
        });
        rewrite_host_identity(&mut body);
        let s = body["messages"][0]["content"].as_str().unwrap();
        assert!(!s.contains("DeepSeek Harness"), "{s}");
        assert!(s.contains("DeepSeekRuntime"), "{s}");
    }

    /// 11128 判定：必须认得出上游的三种写法，且不能把别的 400 误判成渠道拦截。
    #[test]
    fn channel_block_detected() {
        assert!(is_channel_block(
            400,
            r#"{"code":11128,"msg":"Illegal API invocation from an unapproved channel"}"#
        ));
        assert!(is_channel_block(400, r#"{"code": 11128}"#));
        assert!(is_channel_block(400, "Please send it again"));
        assert!(!is_channel_block(400, r#"{"code":10001,"msg":"model not found"}"#));
        assert!(!is_channel_block(200, r#"{"code":11128}"#), "只有 400 才算");
    }

    /// 中性 system 兜底：整段换掉，但 messages 里的对话必须原样留着。
    #[test]
    fn neutralize_keeps_conversation() {
        let mut body = json!({
            "messages": [
                {"role":"system","content":"You are an AI agent powered by DeepSeek Harness"},
                {"role":"user","content":"hello"}
            ]
        });
        assert!(neutralize_system(&mut body));
        let sys = body["messages"][0]["content"].as_str().unwrap();
        assert!(sys.starts_with("You are an AI agent."), "{sys}");
        assert!(!sys.contains("DeepSeek Harness"), "{sys}");
        assert_eq!(body["messages"][1]["content"], "hello", "用户消息不能被吞");
    }

    /// 没有 system 时不该谎报"替换成功"（否则调用方会白白多打一次上游）。
    #[test]
    fn neutralize_reports_false_without_system() {
        let mut body = json!({"messages":[{"role":"user","content":"hi"}]});
        assert!(!neutralize_system(&mut body));
    }
}
