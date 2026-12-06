//! 上游请求头构造 —— 对齐 Node 版 `upstreamRequestHeaders`。

use crate::config::{Config, Provider};
use std::collections::BTreeMap;

/// 逐跳头 + 网关自己管理的头，一律不透传。
const SKIP: &[&str] = &[
    "authorization",
    "host",
    "content-length",
    "connection",
    "transfer-encoding",
    "keep-alive",
    "proxy-connection",
    "upgrade",
    "te",
    "trailer",
    "content-type",
    "accept",
    "accept-encoding",
    "x-api-key",
    "x-forwarded-for",
    "x-forwarded-host",
    "x-forwarded-proto",
    "cookie",
    "origin",
    "referer",
    // 车道选择标记：网关自己补，客户端带来的必须丢掉
    "x-opencode-client",
    "x-opencode-session",
    "x-opencode-request",
    "x-opencode-project",
    "x-session-id",
    "x-session-affinity",
];

/// Claude Code 的 beta flag（对齐 Node 版 CC_BETA_FLAGS）。
pub const CC_BETA_FLAGS: &str = "claude-code-20250219,oauth-2025-04-20,interleaved-thinking-2025-05-14,context-1m-2025-08-07,context-management-2025-06-27,extended-cache-ttl-2025-04-11";

fn stainless_headers() -> BTreeMap<String, String> {
    // Claude Code 用的是 @anthropic-ai/sdk，它会带这些头
    let mut h = BTreeMap::new();
    h.insert(
        "x-stainless-lang".to_string(),
        "js".to_string(),
    );
    h.insert(
        "x-stainless-package-version".to_string(),
        "0.68.0".to_string(),
    );
    h.insert("x-stainless-os".to_string(), "Windows".to_string());
    h.insert(
        "x-stainless-arch".to_string(),
        "x64".to_string(),
    );
    h.insert("x-stainless-runtime".to_string(), "node".to_string());
    h.insert(
        "x-stainless-runtime-version".to_string(),
        "v22.11.0".to_string(),
    );
    h.insert("x-stainless-retry-count".to_string(), "0".to_string());
    h.insert(
        "x-stainless-timeout".to_string(),
        "600".to_string(),
    );
    h
}

fn claude_client_headers(cfg: &Config) -> BTreeMap<String, String> {
    let mut h = BTreeMap::new();
    h.insert("accept".to_string(), "application/json".to_string());
    h.insert(
        "user-agent".to_string(),
        "claude-cli/2.0.0 (external, cli)".to_string(),
    );
    h.insert(
        "anthropic-version".to_string(),
        "2023-06-01".to_string(),
    );
    h.insert("x-app".to_string(), "cli".to_string());
    h.extend(stainless_headers());
    let beta_off = std::env::var("DSH_GATEWAY_CC_BETA").ok().as_deref() == Some("0");
    if !beta_off {
        h.insert("anthropic-beta".to_string(), CC_BETA_FLAGS.to_string());
    }
    let _ = cfg;
    h
}

fn opencode_client_headers() -> BTreeMap<String, String> {
    let mut h = BTreeMap::new();
    h.insert(
        "user-agent".to_string(),
        "opencode/1.18.31".to_string(),
    );
    h.insert("x-opencode-client".to_string(), "desktop".to_string());
    h
}

fn now_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

/// opencode 的「车道」标头：上游用它做会话粘性与路由，缺了就回
/// `MissingSessionID`（400）——光有 `x-opencode-client` 不够。
///
/// Node 版按对话内容派生 session（同一段对话尽量落到同一台机器）；
/// 这里对前两条消息做哈希，拿不到内容时退化成进程级常量。
pub fn opencode_lane_headers(body: &serde_json::Value) -> Vec<(&'static str, String)> {
    use sha2::{Digest, Sha256};
    static FALLBACK: std::sync::OnceLock<String> = std::sync::OnceLock::new();

    let seed = body
        .get("messages")
        .and_then(|m| m.as_array())
        .map(|arr| {
            arr.iter()
                .take(2)
                .map(|m| m.get("content").cloned().unwrap_or_default().to_string())
                .collect::<Vec<_>>()
                .join("\u{1}")
        })
        .unwrap_or_default();

    let session = if seed.is_empty() {
        FALLBACK
            .get_or_init(|| {
                let mut h = Sha256::new();
                h.update(format!("{}:{}", std::process::id(), now_ms()).as_bytes());
                hex::encode(h.finalize())[..32].to_string()
            })
            .clone()
    } else {
        let mut h = Sha256::new();
        h.update(seed.as_bytes());
        hex::encode(h.finalize())[..32].to_string()
    };

    let request = {
        let mut h = Sha256::new();
        h.update(format!("{}:{}", std::process::id(), now_ms()).as_bytes());
        hex::encode(h.finalize())[..16].to_string()
    };

    vec![
        ("x-opencode-session", session),
        ("x-opencode-request", request),
        ("x-opencode-project", "llm-gateway".to_string()),
    ]
}

fn codex_client_headers() -> BTreeMap<String, String> {
    let mut h = BTreeMap::new();
    h.insert(
        "user-agent".to_string(),
        "codex_cli_rs/0.44.0 (Windows 10.0.26100; x86_64) codex-cli".to_string(),
    );
    h.insert("originator".to_string(), "codex_cli_rs".to_string());
    h
}

fn cline_client_headers() -> BTreeMap<String, String> {
    let mut h = BTreeMap::new();
    h.insert(
        "user-agent".to_string(),
        "Cline/3.30.6".to_string(),
    );
    h.insert("x-client".to_string(), "cline".to_string());
    h
}

/// 构造发往上游的请求头。
///
/// - `inbound`：客户端进来的头（透传档用）
/// - `api_key`：该供应商的 Key
/// - `anthropic`：true = 用 x-api-key + anthropic-version，false = Bearer
pub fn upstream_request_headers(
    inbound: &BTreeMap<String, String>,
    api_key: &str,
    cfg: &Config,
    provider: &Provider,
    anthropic: bool,
) -> BTreeMap<String, String> {
    let profile = provider.effective_profile(cfg);
    let client_ua = cfg.client_ua.clone().unwrap_or_default();
    let mut out: BTreeMap<String, String> = BTreeMap::new();

    match profile.as_str() {
        "cline" => {
            out.extend(cline_client_headers());
            if !client_ua.is_empty() {
                out.insert("user-agent".to_string(), client_ua);
            }
        }
        "codex" => {
            out.extend(codex_client_headers());
            if !client_ua.is_empty() {
                out.insert("user-agent".to_string(), client_ua);
            }
        }
        "opencode" => {
            out.extend(opencode_client_headers());
            // UA 只在本身是 opencode/* 时才允许覆盖（车道身份契约）
            if client_ua.to_ascii_lowercase().starts_with("opencode/") {
                out.insert("user-agent".to_string(), client_ua);
            }
        }
        "claude" => {
            out.extend(claude_client_headers(cfg));
            if !client_ua.is_empty() {
                out.insert("user-agent".to_string(), client_ua);
            }
        }
        _ if !profile.is_empty() => {
            out.extend(claude_client_headers(cfg));
            if !client_ua.is_empty() {
                out.insert("user-agent".to_string(), client_ua);
            }
        }
        _ => {
            // 透传模式：保留客户端标识，去掉逐跳头与网关管理的头
            for (k, v) in inbound {
                let lk = k.to_ascii_lowercase();
                if SKIP.contains(&lk.as_str()) {
                    continue;
                }
                if lk.starts_with("sec-") || lk.starts_with("proxy-") || lk.starts_with("cf-") {
                    continue;
                }
                out.insert(lk, v.clone());
            }
            // 没有 clientUA 也只有仿真档才覆盖 UA；透传档原样保留（已在上面带上）
            if !client_ua.is_empty() {
                out.insert("user-agent".to_string(), client_ua);
            }
        }
    }

    // 供应商自己声明的头（WorkBuddy 的 X-Product 等）覆盖在上面
    for (k, v) in &provider.headers {
        out.insert(k.to_ascii_lowercase(), v.clone());
    }

    if anthropic {
        out.insert("x-api-key".to_string(), api_key.to_string());
        out.entry("anthropic-version".to_string())
            .or_insert_with(|| "2023-06-01".to_string());
        out.remove("authorization");
    } else {
        out.insert(
            "authorization".to_string(),
            format!("Bearer {api_key}"),
        );
        // 仿真档（claude 一类）走 OpenAI 兼容端点时，上游网关往往按 `x-api-key`
        // 认身份：只发 Bearer 会被丢到兜底分支，回一个「body 里没有 model」的
        // ZodError（amd 实测）。两把头同时带上，谁认哪个都能过。
        if !profile.is_empty() && !matches!(profile.as_str(), "cline" | "codex" | "opencode") {
            out.entry("x-api-key".to_string())
                .or_insert_with(|| api_key.to_string());
            out.entry("accept-language".to_string())
                .or_insert_with(|| "*".to_string());
            out.entry("sec-fetch-mode".to_string())
                .or_insert_with(|| "cors".to_string());
        }
    }

    out.entry("accept".to_string())
        .or_insert_with(|| "application/json, text/event-stream".to_string());
    out.insert("content-type".to_string(), "application/json".to_string());

    let encoding = cfg
        .upstream_accept_encoding
        .clone()
        .or_else(|| std::env::var("DSH_GATEWAY_ENCODING").ok())
        .unwrap_or_else(|| "gzip, deflate, br, zstd".to_string());
    // 只声明**真能解码**的编码。reqwest 这里没开 `zstd` feature（zstd-sys 要 C 编译器，
    // 本机 MSVC 是坏的），而默认值里带了 zstd —— 上游（Cloudflare 那几家）就真回 zstd，
    // 我们拿到的是 `28 B5 2F FD` 开头的二进制，再当 JSON 解析就变成
    // 「上游返回非 JSON：(�/�…」，lizhiapi / x666 的 502 就是这么来的。
    let encoding = encoding
        .split(',')
        .map(str::trim)
        .filter(|t| !t.is_empty() && !t.eq_ignore_ascii_case("zstd"))
        .collect::<Vec<_>>()
        .join(", ");
    let encoding = if encoding.is_empty() {
        "gzip, deflate, br".to_string()
    } else {
        encoding
    };
    out.insert("accept-encoding".to_string(), encoding);

    if cfg.upstream_keep_alive == Some(true) {
        out.remove("connection");
    } else {
        out.insert("connection".to_string(), "close".to_string());
    }

    out
}

/// 规范化 baseURL：允许带或不带 /vN，统一收敛到 `…/vN`（无尾斜杠）。
pub fn upstream_base(base_url: &str) -> String {
    let b = base_url.trim_end_matches('/').to_string();
    if b.is_empty() {
        return b;
    }
    // Codex 订阅后端路径里没有版本段，原样返回
    if b.to_ascii_lowercase().ends_with("/codex") {
        return b;
    }
    // 带版本号（/v1、/v2…）→ 收敛到该版本；否则补 /v1
    if let Some(idx) = find_version_segment(&b) {
        return b[..idx].to_string();
    }
    format!("{b}/v1")
}

/// 找到 `/vN` 段的结束位置（含该段），返回截断点。
fn find_version_segment(b: &str) -> Option<usize> {
    let bytes = b.as_bytes();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'/' {
            let rest = &b[i + 1..];
            if rest.len() >= 2 && (rest.as_bytes()[0] == b'v' || rest.as_bytes()[0] == b'V') {
                let mut j = 1;
                while j < rest.len() && rest.as_bytes()[j].is_ascii_digit() {
                    j += 1;
                }
                if j > 1 {
                    // /vN 之后必须是结尾或 '/'
                    let after = &rest[j..];
                    if after.is_empty() || after.starts_with('/') {
                        return Some(i + 1 + j);
                    }
                }
            }
        }
        i += 1;
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base_normalization() {
        assert_eq!(upstream_base("https://a.com"), "https://a.com/v1");
        assert_eq!(upstream_base("https://a.com/v1"), "https://a.com/v1");
        assert_eq!(upstream_base("https://a.com/v1/"), "https://a.com/v1");
        assert_eq!(
            upstream_base("https://a.com/v1/chat/completions"),
            "https://a.com/v1"
        );
        assert_eq!(
            upstream_base("https://copilot.tencent.com/v2"),
            "https://copilot.tencent.com/v2"
        );
        assert_eq!(
            upstream_base("https://chatgpt.com/backend-api/codex"),
            "https://chatgpt.com/backend-api/codex"
        );
        assert_eq!(
            upstream_base("https://opencode.ai/zen/go"),
            "https://opencode.ai/zen/go/v1"
        );
    }
}
