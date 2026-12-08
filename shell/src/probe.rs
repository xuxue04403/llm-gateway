//! 探测：连通性测试 / 目录拉取 / 模型列表 / 测速（移植 `desktop/src/probe.js`）。
//!
//! 这个模块的全部复杂度都来自"**不要把不是故障的东西报成故障**"：
//!   - 429 / TPM / RPM 是限流，不是凭据错；
//!   - "该模型对这个账号不可用" 是模型作用域问题，不是 Key 错；
//!   - 代理连不上是本机网络问题，不是上游挂了；
//!   - 试生成被 `max_tokens` 卡住是探测请求太小，不是模型不能用。
//! 每一条都对应原版里一次误诊，所以分类表必须照抄，不能简化。

use crate::model_meta;
use serde_json::{json, Map, Value};
use std::time::{Duration, Instant};

// ── 基础工具 ──

/// `baseURL` → 真正的 API 根。与引擎 `headers::upstream_base` 同规则：
/// Codex 的 `/codex` 后端**不能**再补 `/v1`；带 `/v1`/`/v2` 的收敛到该版本；其余补 `/v1`。
pub fn upstream_base(base_url: &str) -> String {
    let s = base_url.trim().trim_end_matches('/');
    if s.is_empty() {
        return String::new();
    }
    if s.to_ascii_lowercase().ends_with("/codex") {
        return s.to_string();
    }
    // 已经是 .../vN 或 .../vN/... 形态：收敛到 `/vN` 为止（`/vN` 本身要保留）
    if let Some(end) = find_version_segment(s) {
        return s[..end].to_string();
    }
    format!("{s}/v1")
}

/// 返回 `/vN` 段**结束后**的字节下标（即保留 `/v1` 本身）。
fn find_version_segment(s: &str) -> Option<usize> {
    let bytes = s.as_bytes();
    let mut i = 0usize;
    while i < bytes.len() {
        if bytes[i] == b'/' && i + 2 < bytes.len() && bytes[i + 1] == b'v' {
            let mut j = i + 2;
            while j < bytes.len() && bytes[j].is_ascii_digit() {
                j += 1;
            }
            if j > i + 2 && (j == bytes.len() || bytes[j] == b'/') {
                return Some(j);
            }
        }
        i += 1;
    }
    None
}

/// 主机是否在清单里（大小写不敏感，支持父域：`a.example.com` 命中 `example.com`）。
pub fn host_in_list(host: &str, list: &[String]) -> bool {
    let h = host.trim().to_ascii_lowercase();
    if h.is_empty() {
        return false;
    }
    list.iter().any(|raw| {
        let e = raw.trim().trim_start_matches('.').to_ascii_lowercase();
        !e.is_empty() && (h == e || h.ends_with(&format!(".{e}")))
    })
}

pub struct HttpOpts {
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Option<String>,
    pub timeout_ms: u64,
    pub limit: usize,
    pub proxy: Option<String>,
    pub no_proxy: Vec<String>,
}

impl Default for HttpOpts {
    fn default() -> Self {
        Self {
            method: "GET".into(),
            headers: Vec::new(),
            body: None,
            timeout_ms: 12_000,
            limit: 64 * 1024,
            proxy: None,
            no_proxy: Vec::new(),
        }
    }
}

pub struct HttpResult {
    pub ms: u64,
    pub via: String,
    pub ok: bool,
    pub status: u16,
    pub body: String,
    pub bytes: usize,
    pub truncated: bool,
    pub error: String,
}

impl HttpResult {
    fn fail(via: &str, ms: u64, error: String) -> Self {
        Self {
            ms,
            via: via.to_string(),
            ok: false,
            status: 0,
            body: String::new(),
            bytes: 0,
            truncated: false,
            error,
        }
    }
}

/// 按**字节**上限截断，且不劈开多字节字符（按字符数截断会让中文超限）。
fn clamp_bytes(buf: &[u8], limit: usize) -> (String, bool) {
    if buf.len() <= limit {
        return (String::from_utf8_lossy(buf).to_string(), false);
    }
    let mut cut = limit;
    while cut > 0 && !is_utf8_boundary(buf, cut) {
        cut -= 1;
    }
    (String::from_utf8_lossy(&buf[..cut]).to_string(), true)
}

fn is_utf8_boundary(buf: &[u8], i: usize) -> bool {
    i == buf.len() || (buf[i] & 0xC0) != 0x80
}

fn build_client(opts: &HttpOpts, use_proxy: bool) -> Result<reqwest::Client, String> {
    let mut b = reqwest::Client::builder()
        .timeout(Duration::from_millis(opts.timeout_ms))
        .connect_timeout(Duration::from_millis(opts.timeout_ms.min(30_000)))
        .redirect(reqwest::redirect::Policy::limited(5))
        // 探测必须看到真实状态码，不能被自动重试掩盖
        .pool_max_idle_per_host(0);
    if use_proxy {
        let url = opts.proxy.as_deref().unwrap_or("");
        let p = reqwest::Proxy::all(url).map_err(|e| format!("代理地址无法解析：{url}（{e}）"))?;
        b = b.proxy(p);
    } else {
        b = b.no_proxy();
    }
    b.build().map_err(|e| format!("HTTP 客户端构建失败：{e}"))
}

/// 一次 HTTP 调用。**不抛错**：所有失败都折进 `HttpResult.error`，
/// 否则上层就得在"连不上"和"上游拒绝"之间做二次猜测。
pub fn http_call(url: &str, opts: &HttpOpts) -> HttpResult {
    let started = Instant::now();
    let u = match url::Url::parse(url) {
        Ok(u) => u,
        Err(e) => return HttpResult::fail("直连", 0, format!("URL 无法解析：{e}")),
    };
    let host = u.host_str().unwrap_or("").to_string();
    let mut loopback = vec!["127.0.0.1".to_string(), "localhost".to_string(), "::1".to_string()];
    loopback.extend(opts.no_proxy.iter().cloned());
    let use_proxy = opts.proxy.is_some() && !host_in_list(&host, &loopback);
    let via = if use_proxy { "代理" } else { "直连" };

    let client = match build_client(opts, use_proxy) {
        Ok(c) => c,
        Err(e) => return HttpResult::fail(via, started.elapsed().as_millis() as u64, e),
    };

    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(r) => r,
        Err(e) => {
            return HttpResult::fail(via, 0, format!("运行时创建失败：{e}"));
        }
    };

    match rt.block_on(do_call(&client, url, opts, via, started)) {
        Ok(r) => r,
        Err(e) => HttpResult::fail(via, started.elapsed().as_millis() as u64, e),
    }
}

async fn do_call(
    client: &reqwest::Client,
    url: &str,
    opts: &HttpOpts,
    via: &str,
    started: Instant,
) -> Result<HttpResult, String> {
    let method = reqwest::Method::from_bytes(opts.method.to_ascii_uppercase().as_bytes())
        .map_err(|e| format!("HTTP 方法不合法：{e}"))?;
    let mut req = client.request(method, url);
    for (k, v) in &opts.headers {
        req = req.header(k.as_str(), v.as_str());
    }
    if let Some(body) = &opts.body {
        // 显式给长度：部分中转对 chunked 处理不好。
        req = req
            .header("content-length", body.len().to_string())
            .body(body.clone());
    }

    let mut got_status = false;
    let resp = match req.send().await {
        Ok(r) => {
            got_status = true;
            r
        }
        Err(e) => {
            let ms = started.elapsed().as_millis() as u64;
            let msg = if e.is_timeout() {
                format!("超时 {ms}ms：连响应头都没收到（上游或代理没有回话）")
            } else if e.is_connect() {
                format!("连接失败：{e}")
            } else {
                format!("请求失败：{e}")
            };
            return Ok(HttpResult::fail(via, ms, msg));
        }
    };

    let status = resp.status().as_u16();
    let mut buf: Vec<u8> = Vec::new();
    let mut truncated = false;
    let mut r = resp;
    loop {
        match r.chunk().await {
            Ok(Some(chunk)) => {
                let remain = opts.limit.saturating_sub(buf.len());
                if chunk.len() >= remain {
                    buf.extend_from_slice(&chunk[..remain]);
                    truncated = true;
                    break;
                }
                buf.extend_from_slice(&chunk);
            }
            Ok(None) => break,
            Err(e) => {
                let ms = started.elapsed().as_millis() as u64;
                if got_status {
                    let mut out = HttpResult::fail(
                        via,
                        ms,
                        format!("已收到响应头但读不完响应体：{e}"),
                    );
                    out.status = status;
                    let (body, _) = clamp_bytes(&buf, opts.limit);
                    out.body = body;
                    out.bytes = buf.len();
                    return Ok(out);
                }
                return Ok(HttpResult::fail(via, ms, format!("请求失败：{e}")));
            }
        }
    }

    let (body, cut2) = clamp_bytes(&buf, opts.limit);
    Ok(HttpResult {
        ms: started.elapsed().as_millis() as u64,
        via: via.to_string(),
        ok: (200..300).contains(&status),
        status,
        body,
        bytes: buf.len(),
        truncated: truncated || cut2,
        error: String::new(),
    })
}

// ── 归因分类 ──

fn re_any(hay: &str, pats: &[&str]) -> bool {
    let h = hay.to_ascii_lowercase();
    pats.iter().any(|p| h.contains(&p.to_ascii_lowercase()))
}

pub fn is_rate_limit(text: &str) -> bool {
    let h = text.to_ascii_lowercase();
    h.contains("429")
        || re_any(
            text,
            &[
                "rate limit",
                "rate-limit",
                "tpm",
                "rpm",
                "too many requests",
                "concurrenc",
                "限流",
                "请求过于频繁",
            ],
        )
        || (h.contains("exceeds") && h.contains("limit"))
}

pub fn is_model_scoped(text: &str) -> bool {
    let t = text.to_ascii_lowercase();
    t.contains("not found for account")
        || t.contains("not found for")
        || (t.contains("model")
            && (t.contains("not support") || t.contains("not available") || t.contains("not found")))
        || re_any(
            text,
            &[
                "no available channel",
                "under group",
                "free tier",
                "contributor",
                "only available via",
                "product surface",
                "not available in the current token plan",
                "deprecated",
                "ModelDeprecated",
                "ModelProtocolUnsupported",
                "MissingSessionID",
            ],
        )
}

pub fn proxy_link_down(text: &str) -> bool {
    re_any(
        text,
        &[
            "连接代理失败",
            "连接代理超时",
            "代理拒绝 CONNECT",
            "代理地址无法解析",
            "ECONNREFUSED",
            "EAI_AGAIN",
            "ENOTFOUND",
        ],
    )
}

pub fn is_proxy_failure(r: &HttpResult) -> bool {
    r.via == "代理" && r.status == 0 && proxy_link_down(&r.error)
}

/// 试生成失败的归因。返回 `conn|proxy|rate|model|cred|pay|busy|limit|other`。
pub fn classify_gen_failure(status: u16, blob: &str, via: &str) -> &'static str {
    if status == 0 {
        if via == "代理" && proxy_link_down(blob) {
            return "proxy";
        }
        return "conn";
    }
    if re_any(blob, &["max_tokens", "max_output_tokens", "model output limit", "output limit was reached"]) {
        return "limit";
    }
    if status == 429 || is_rate_limit(blob) {
        return "rate";
    }
    if is_model_scoped(blob) {
        return "model";
    }
    if status == 401 || status == 403 {
        return "cred";
    }
    if status == 402
        || re_any(
            blob,
            &[
                "insufficient balance",
                "insufficient credit",
                "quota exceeded",
                "exceeded your current quota",
                "余额不足",
                "额度已用尽",
                "欠费",
            ],
        )
    {
        return "pay";
    }
    if status >= 500
        || re_any(
            blob,
            &[
                "high demand",
                "overloaded",
                "temporarily unavailable",
                "service unavailable",
                "try again later",
                "请稍后重试",
            ],
        )
    {
        return "busy";
    }
    "other"
}

/// 分类 → (ok, 人话)。`None` = 判不出来，**不能**当成失败。
pub fn kind_of_gen(kind: &str) -> (Option<bool>, &'static str) {
    match kind {
        "rate" => (None, "被限流（TPM/RPM）"),
        "model" => (None, "该模型对这个账号不可用"),
        "proxy" => (None, "本机代理连不上"),
        "conn" => (None, "连接失败"),
        "limit" => (None, "试生成被输出额度卡住（模型把 token 花在推理上）"),
        "busy" => (None, "上游繁忙/临时故障"),
        "other" => (None, "没看懂原因的拒绝（请以真实调用为准）"),
        "pay" => (Some(false), "余额/额度不足"),
        _ => (Some(false), "凭据被上游拒绝"),
    }
}

/// 多 Key 汇总。`rows` 每项含 `index`(1 起) / `ok` / `kind` / `err`。
pub fn summarize_key_results(total: usize, rows: &[Value], model_count: Option<usize>) -> Value {
    let mut good = 0usize;
    let mut bad = Vec::new();
    let mut unknown = Vec::new();
    let mut throttled = Vec::new();
    for r in rows {
        let idx = r.get("index").and_then(Value::as_u64).unwrap_or(0);
        match r.get("ok") {
            Some(Value::Bool(true)) => good += 1,
            Some(Value::Bool(false)) => bad.push(idx),
            _ => {
                let kind = r.get("kind").and_then(Value::as_str).unwrap_or("");
                if kind == "rate" {
                    throttled.push(idx);
                } else {
                    unknown.push(idx);
                }
            }
        }
    }
    let idx_list = |v: &[u64]| {
        v.iter()
            .map(|x| x.to_string())
            .collect::<Vec<_>>()
            .join("、")
    };
    let first_err = |v: &[u64]| -> String {
        for r in rows {
            let i = r.get("index").and_then(Value::as_u64).unwrap_or(0);
            if v.contains(&i) {
                if let Some(e) = r.get("err").and_then(Value::as_str) {
                    if !e.trim().is_empty() {
                        return e.to_string();
                    }
                }
            }
        }
        "连接失败".into()
    };

    let mut parts = vec![format!("{total} 把 Key：{good} 把可用于生成")];
    if !throttled.is_empty() {
        parts.push(format!(
            "{} 把被限流（第 {} 把：{}）",
            throttled.len(),
            idx_list(&throttled),
            first_err(&throttled)
        ));
    }
    if !bad.is_empty() {
        parts.push(format!(
            "{} 把被拒（第 {} 把：{}）",
            bad.len(),
            idx_list(&bad),
            first_err(&bad)
        ));
    }
    if !unknown.is_empty() {
        parts.push(format!(
            "{} 把无法判定（第 {} 把：{}）",
            unknown.len(),
            idx_list(&unknown),
            first_err(&unknown)
        ));
    }
    let key_summary = parts.join(" · ");
    let catalog = model_count
        .map(|n| n.to_string())
        .unwrap_or_else(|| "?".into());

    let (ok, verdict) = if good > 0 {
        (
            Some(true),
            format!("凭据可用于生成（{key_summary}）；目录 {catalog} 个模型"),
        )
    } else if bad.is_empty() && !throttled.is_empty() {
        (
            None,
            format!(
                "**{total} 把 Key 全部被限流**（TPM/RPM 或并发上限），不是凭据问题 —— \
                 过一两分钟再测，或降低并发"
            ),
        )
    } else if bad.is_empty() {
        (
            None,
            format!("无法判定这几把 Key 是否可用（{key_summary}）—— 多是限流/连接/模型级限制，请以网关日志里的真实调用为准"),
        )
    } else if !throttled.is_empty() || !unknown.is_empty() {
        (
            None,
            format!("**有 Key 确实被拒，但整家还不能判死** —— {key_summary}。先把被拒的换掉，剩下的过一会儿再测"),
        )
    } else {
        (
            Some(false),
            format!("**{total} 把 Key 都无法生成** —— {key_summary}"),
        )
    };

    json!({
        "ok": ok.map(Value::Bool).unwrap_or(Value::Null),
        "keySummary": key_summary,
        "verdict": verdict,
    })
}

/// 试生成用哪个端点。
pub fn gen_path_for(protocol: &str) -> &'static str {
    match protocol {
        "anthropic" | "anthropic-messages" | "messages" => "/messages",
        "openai-responses" | "responses" => "/responses",
        _ => "/chat/completions",
    }
}

/// 试生成请求体。
///
/// ⚠ `max_tokens` 必须是 **16**，不能是 1：带推理的模型会把 1 个 token 花在思考上，
/// 上游于是回 400 `Could not finish the message because max_tokens or model output limit
/// was reached` —— 这跟"凭据无效"看起来一模一样。
pub fn gen_body_for(path: &str, model: &str) -> String {
    if path == "/responses" {
        // Codex 订阅后端只收数组形态的 input。
        json!({
            "model": model,
            "max_output_tokens": 16,
            "instructions": "You are a helpful assistant.",
            "input": [{
                "type": "message",
                "role": "user",
                "content": [{"type": "input_text", "text": "hi"}],
            }],
            "store": false,
            "stream": true,
        })
        .to_string()
    } else {
        json!({
            "model": model,
            "messages": [{"role": "user", "content": "hi"}],
            "max_tokens": 16,
            "stream": false,
        })
        .to_string()
    }
}

/// 从上游响应体里挖出最像"原因"的那一段，压成一行。
pub fn extract_upstream_error(body: &str) -> String {
    fn squish(s: &str) -> String {
        s.split_whitespace().collect::<Vec<_>>().join(" ")
    }
    fn pick(v: &Value) -> Option<String> {
        match v {
            Value::String(s) => {
                let t = s.trim();
                (!t.is_empty()).then(|| t.to_string())
            }
            Value::Object(o) => {
                for k in ["message", "detail", "type", "code"] {
                    if let Some(x) = o.get(k) {
                        if let Some(s) = pick(x) {
                            return Some(s);
                        }
                    }
                }
                None
            }
            _ => None,
        }
    }

    let raw = body.trim();
    if raw.is_empty() {
        return "(上游未给原因)".into();
    }
    let mut parts: Vec<String> = Vec::new();
    if let Ok(v) = serde_json::from_str::<Value>(raw) {
        let detail = v
            .get("detail")
            .and_then(pick)
            .or_else(|| v.get("error").and_then(pick))
            .or_else(|| pick(&v));
        if let Some(d) = detail {
            parts.push(d);
        }
        if let Some(t) = v.get("title").and_then(|x| x.as_str()) {
            let t = t.trim().to_string();
            if !t.is_empty() && !parts.iter().any(|p| p.contains(&t)) {
                parts.push(t);
            }
        }
    } else {
        parts.push(raw.chars().take(120).collect());
    }
    if parts.is_empty() {
        return "(上游未给原因)".into();
    }
    let joined = squish(&parts.join(" — "));
    joined.chars().take(160).collect()
}

// ── 客户端身份头 ──

pub struct Identity {
    pub claude_version: String,
    pub claude_entrypoint: String,
    pub stainless: String,
    pub codex_version: String,
    pub codex_originator: String,
    pub cline_version: String,
    pub cline_core: String,
}

impl Default for Identity {
    fn default() -> Self {
        Self {
            claude_version: "2.1.270".into(),
            claude_entrypoint: "sdk-cli".into(),
            stainless: "0.112.1".into(),
            codex_version: "0.159.1".into(),
            codex_originator: "codex_cli_rs".into(),
            cline_version: "3.0.65".into(),
            cline_core: "0.0.87".into(),
        }
    }
}

impl Identity {
    pub fn from_cfg(cfg: &Value) -> Self {
        let mut id = Identity::default();
        let env = |k: &str| std::env::var(k).ok().filter(|v| !v.trim().is_empty());
        let conf = cfg.get("clientVersions");
        let pick = |key: &str, envk: &str, cur: &mut String| {
            if let Some(v) = conf.and_then(|c| c.get(key)).and_then(Value::as_str) {
                if !v.trim().is_empty() {
                    *cur = v.trim().to_string();
                    return;
                }
            }
            if let Some(v) = env(envk) {
                *cur = v.trim().to_string();
            }
        };
        pick("claude", "DSH_GATEWAY_CC_VERSION", &mut id.claude_version);
        pick("claudeEntrypoint", "DSH_GATEWAY_CC_ENTRYPOINT", &mut id.claude_entrypoint);
        pick("stainless", "DSH_GATEWAY_STAINLESS_VERSION", &mut id.stainless);
        pick("codex", "DSH_GATEWAY_CODEX_VERSION", &mut id.codex_version);
        pick("codexOriginator", "DSH_GATEWAY_CODEX_ORIGINATOR", &mut id.codex_originator);
        pick("cline", "DSH_GATEWAY_CLINE_VERSION", &mut id.cline_version);
        pick("clineCore", "DSH_GATEWAY_CLINE_CORE_VERSION", &mut id.cline_core);
        id
    }
}

pub fn effective_profile(cfg: &Value, provider: &Value) -> String {
    if let Some(p) = provider.get("clientProfile").and_then(Value::as_str) {
        if !p.trim().is_empty() {
            return p.trim().to_string();
        }
    }
    let host = provider
        .get("baseURL")
        .and_then(Value::as_str)
        .and_then(|u| url::Url::parse(u).ok())
        .and_then(|u| u.host_str().map(|h| h.to_ascii_lowercase()))
        .unwrap_or_default();
    if host.contains("cline.bot") {
        return "cline".into();
    }
    cfg.get("clientProfile")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

/// 构造探测用的请求头。与引擎的 `upstream_request_headers` 保持同一套身份，
/// 否则"探测通过"但真实调用 401 这种矛盾会反复出现。
pub fn probe_headers(
    cfg: &Value,
    provider: &Value,
    api_key: &str,
    anthropic: bool,
    is_json: bool,
) -> Vec<(String, String)> {
    let id = Identity::from_cfg(cfg);
    let profile = effective_profile(cfg, provider);
    let mut h: Vec<(String, String)> = Vec::new();
    // 闭包必须活在自己的作用域里：后面要用 `h.retain()` 去重，
    // 闭包持着 `h` 的可变借用会一路占到函数末尾（E0499）。
    {
        let mut push = |k: &str, v: String| h.push((k.to_string(), v));

        match profile.as_str() {
        "cline" => {
            push("user-agent", format!("Cline/{}", id.cline_version));
            push("x-core-version", id.cline_core.clone());
            push("x-client-type", "vscode".into());
        }
        "codex" => {
            push(
                "user-agent",
                format!(
                    "{}/{} (Windows 10; x64)",
                    id.codex_originator, id.codex_version
                ),
            );
            push("originator", id.codex_originator.clone());
        }
        "claude" => {
            push(
                "user-agent",
                format!("claude-cli/{} (external, cli)", id.claude_version),
            );
            push("x-app", "cli".into());
            push("anthropic-dangerous-direct-browser-access", "true".into());
        }
            _ => {}
        }
    }
    // 用户显式配置的 UA 优先于身份自带的 UA。
    if let Some(ua) = cfg.get("clientUA").and_then(Value::as_str) {
        if !ua.trim().is_empty() {
            h.retain(|(k, _)| k != "user-agent");
            h.push(("user-agent".to_string(), ua.to_string()));
        }
    }

    if anthropic {
        h.retain(|(k, _)| k != "authorization");
        if !api_key.is_empty() {
            h.push(("x-api-key".to_string(), api_key.to_string()));
        }
        h.push(("anthropic-version".to_string(), "2023-06-01".to_string()));
    } else if !api_key.is_empty() {
        h.push(("authorization".to_string(), format!("Bearer {api_key}")));
    }
    h.push(("accept".to_string(), "application/json".to_string()));
    if is_json {
        h.push(("content-type".to_string(), "application/json".to_string()));
    }
    h
}

// ── 供应商探测 ──

pub struct ProbeCtx<'a> {
    pub cfg: &'a Value,
    pub proxy: Option<String>,
    pub no_proxy: Vec<String>,
    pub deep: bool,
    pub gen_model: Option<String>,
    pub gen_timeout_ms: u64,
    pub proxy_note: Value,
}

pub fn declared_models(p: &Value) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    if let Some(arr) = p.get("models").and_then(Value::as_array) {
        for m in arr {
            let s = match m {
                Value::String(s) => s.trim().to_string(),
                _ => m
                    .get("id")
                    .or_else(|| m.get("up"))
                    .or_else(|| m.get("as"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string(),
            };
            if !s.is_empty() && !out.contains(&s) {
                out.push(s);
            }
        }
    }
    out
}

fn provider_api_key(p: &Value) -> String {
    if let Some(k) = p.get("apiKey").and_then(Value::as_str) {
        if !k.trim().is_empty() {
            return k.trim().to_string();
        }
    }
    p.get("apiKeys")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string()
}

fn protocol_of(p: &Value) -> String {
    p.get("protocol")
        .or_else(|| p.get("wire"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_ascii_lowercase()
}

/// 探测一家。返回渲染层直接可用的对象（含 `ok` / `verdict` / `via` / `ms` / `gen`）。
pub fn probe_provider(p: &Value, ctx: &ProbeCtx<'_>) -> Value {
    let id = p.get("id").and_then(Value::as_str).unwrap_or("").to_string();
    let base_raw = p.get("baseURL").and_then(Value::as_str).unwrap_or("");
    if base_raw.trim().is_empty() {
        return json!({"id": id, "ok": false, "verdict": "配置里没有 baseURL", "error": "missing baseURL"});
    }
    let auth = p.get("auth").and_then(Value::as_str).unwrap_or("");
    if auth == "workbuddy" || auth == "freebuff" {
        return json!({
            "id": id,
            "ok": Value::Null,
            "skipped": true,
            "verdict": format!("这一家用的是内置凭据（{auth}），不走 API Key —— 请改用 /health 的账户池状态判断"),
        });
    }

    let key = provider_api_key(p);
    let direct_only = p.get("proxy").and_then(Value::as_bool) == Some(false)
        || p.get("noProxy").and_then(Value::as_bool) == Some(true);
    let base = upstream_base(base_raw);
    let proto = protocol_of(p);
    let anthropic = matches!(proto.as_str(), "anthropic" | "anthropic-messages" | "messages");
    let via_proxy = if direct_only { None } else { ctx.proxy.clone() };

    let headers = probe_headers(ctx.cfg, p, &key, anthropic, false);
    let url = format!("{base}/models");
    let r = http_call(
        &url,
        &HttpOpts {
            method: "GET".into(),
            headers,
            body: None,
            timeout_ms: 12_000,
            limit: 64 * 1024,
            proxy: via_proxy.clone(),
            no_proxy: ctx.no_proxy.clone(),
        },
    );

    let mut out = Map::new();
    out.insert("id".into(), json!(id));
    out.insert("via".into(), json!(r.via));
    out.insert("ms".into(), json!(r.ms));

    if r.status == 0 {
        if is_proxy_failure(&r) {
            out.insert("ok".into(), Value::Null);
            out.insert("proxyDown".into(), json!(true));
            out.insert(
                "verdict".into(),
                json!(format!(
                    "本机代理连不上（{}）—— 这是**本机网络环境**问题，不是这一家的问题。请检查代理是否在运行，或在「设置 → 网络代理」里改为直连。",
                    r.error
                )),
            );
            return Value::Object(out);
        }
        out.insert("ok".into(), json!(false));
        out.insert("verdict".into(), json!(format!("连不上（{}）：{}", r.via, r.error)));
        let hint = if re_any(&r.error, &["ENOTFOUND", "EAI_AGAIN", "域名"]) {
            "域名解析失败——检查 baseURL 是否写错"
        } else if re_any(&r.error, &["ECONNREFUSED", "ETIMEDOUT", "超时", "连接失败"]) {
            "该地址不可达——若这家需要代理，请在「设置 → 网络代理」里启用并填地址"
        } else {
            ""
        };
        if !hint.is_empty() {
            out.insert("hint".into(), json!(hint));
        }
        return Value::Object(out);
    }

    let (verdict, ok) = if r.status == 401 || r.status == 403 {
        (
            format!("凭据被拒绝（HTTP {}）—— 这一家的 API Key 不对或没有权限", r.status),
            Some(false),
        )
    } else if r.status == 404 {
        (
            format!(
                "该地址没有 /models 端点（HTTP 404）——**这不一定代表不可用**，有些中转只开放生成接口"
            ),
            None,
        )
    } else if r.status >= 500 {
        (format!("上游故障（HTTP {}）—— 多半是临时的", r.status), None)
    } else if r.ok {
        let n = count_models(&r.body);
        (
            format!("可达，目录 {n} 个模型（HTTP {}，{}ms）", r.status, r.ms),
            Some(true),
        )
    } else {
        (format!("HTTP {}（{}ms）", r.status, r.ms), Some(false))
    };
    out.insert("ok".into(), ok.map(Value::Bool).unwrap_or(Value::Null));
    out.insert("verdict".into(), json!(verdict));
    out.insert("status".into(), json!(r.status));
    let model_count = if r.ok { Some(count_models(&r.body)) } else { None };
    if let Some(n) = model_count {
        out.insert("modelCount".into(), json!(n));
    }

    // 深探：只有目录接口成功时才值得真的生成一次。
    if r.ok && ctx.deep {
        let mut candidates: Vec<String> = Vec::new();
        if let Some(g) = &ctx.gen_model {
            if !g.trim().is_empty() {
                candidates.push(g.trim().to_string());
            }
        }
        for m in declared_models(p) {
            if !candidates.contains(&m) {
                candidates.push(m);
            }
        }
        candidates.truncate(3);
        if candidates.is_empty() {
            out.insert("genSkipped".into(), json!(true));
            out.insert(
                "verdict".into(),
                json!(format!(
                    "{}；**未验证生成**：这家没声明任何模型",
                    out.get("verdict").and_then(Value::as_str).unwrap_or("可达")
                )),
            );
        } else {
            let mut attempts: Vec<Value> = Vec::new();
            let mut gen_ok: Option<Value> = None;
            for cand in &candidates {
                let g = probe_one_key_gen(p, ctx, &base, &key, &proto, cand, ctx.gen_timeout_ms);
                let good = g.get("ok").and_then(Value::as_bool) == Some(true);
                attempts.push(g.clone());
                if good {
                    gen_ok = Some(g);
                    break;
                }
            }
            out.insert("gen".into(), json!(gen_ok));
            out.insert("genAttempts".into(), json!(attempts));
            if let Some(g) = out.get("gen").and_then(|v| v.as_object()).cloned() {
                let failed: Vec<String> = attempts
                    .iter()
                    .filter(|a| a.get("ok").and_then(Value::as_bool) != Some(true))
                    .filter_map(|a| a.get("detail").and_then(Value::as_str).map(|s| s.to_string()))
                    .collect();
                let base_v = out.get("verdict").and_then(Value::as_str).unwrap_or("可达").to_string();
                let mut v = format!(
                    "{base_v}；试生成 {} 成功，HTTP {}，{}ms",
                    g.get("model").and_then(Value::as_str).unwrap_or("?"),
                    g.get("status").and_then(Value::as_u64).unwrap_or(0),
                    g.get("ms").and_then(Value::as_u64).unwrap_or(0)
                );
                if !failed.is_empty() {
                    v.push_str(&format!("（先试的 {} 个模型未通过：{}）", failed.len(), failed.join("；")));
                }
                out.insert("verdict".into(), json!(v));
                out.insert("ok".into(), json!(true));
            } else {
                // 生成失败：按**最后一个**尝试的归因决定整家结论。
                let last = out
                    .get("genAttempts")
                    .and_then(|v| v.as_array())
                    .and_then(|a| a.last())
                    .cloned()
                    .unwrap_or(Value::Null);
                let kind = last.get("kind").and_then(Value::as_str).unwrap_or("other");
                let (gok, label) = kind_of_gen(kind);
                let base_v = out.get("verdict").and_then(Value::as_str).unwrap_or("可达").to_string();
                out.insert(
                    "verdict".into(),
                    json!(format!(
                        "{base_v}；但试生成失败：{} —— {}",
                        label,
                        last.get("detail").and_then(Value::as_str).unwrap_or("(无原因)")
                    )),
                );
                out.insert("ok".into(), gok.map(Value::Bool).unwrap_or(Value::Null));
            }
        }
    } else if r.ok && !ctx.deep {
        out.insert("genSkipped".into(), json!(true));
        out.insert(
            "verdict".into(),
            json!(format!(
                "{}；**未验证生成**（整体时间预算不足，可单独测这一家）",
                out.get("verdict").and_then(Value::as_str).unwrap_or("可达")
            )),
        );
    }

    let mut v = Value::Object(out);
    if let Some(o) = v.as_object_mut() {
        o.insert("proxyNote".into(), ctx.proxy_note.clone());
    }
    v
}

fn count_models(body: &str) -> usize {
    let Ok(v) = serde_json::from_str::<Value>(body) else {
        return 0;
    };
    v.get("data")
        .or_else(|| v.get("models"))
        .and_then(Value::as_array)
        .map(|a| a.len())
        .unwrap_or(0)
}

/// 用一把 Key 真的生成一次。`ok: null` = 判不出来（限流/连接/模型级限制）。
pub fn probe_one_key_gen(
    p: &Value,
    ctx: &ProbeCtx<'_>,
    base: &str,
    key: &str,
    proto: &str,
    model: &str,
    timeout_ms: u64,
) -> Value {
    let direct_only = p.get("proxy").and_then(Value::as_bool) == Some(false)
        || p.get("noProxy").and_then(Value::as_bool) == Some(true);
    let via_proxy = if direct_only { None } else { ctx.proxy.clone() };
    let anthropic = matches!(proto, "anthropic" | "anthropic-messages" | "messages");
    let path = gen_path_for(if anthropic { "anthropic-messages" } else { proto });
    let url = format!("{base}{path}");
    let body = gen_body_for(path, model);
    let headers = probe_headers(ctx.cfg, p, key, anthropic, true);
    let r = http_call(
        &url,
        &HttpOpts {
            method: "POST".into(),
            headers,
            body: Some(body),
            timeout_ms,
            limit: 256 * 1024,
            proxy: via_proxy,
            no_proxy: ctx.no_proxy.clone(),
        },
    );
    if r.ok {
        return json!({
            "model": model, "ok": true, "status": r.status, "ms": r.ms,
            "via": r.via, "detail": "", "kind": "ok", "label": "可用于生成",
        });
    }
    let blob = format!("{} {}", r.error, r.body);
    let kind = classify_gen_failure(r.status, &blob, &r.via);
    let (ok, label) = kind_of_gen(kind);
    json!({
        "model": model,
        "ok": ok.map(Value::Bool).unwrap_or(Value::Null),
        "status": r.status,
        "ms": r.ms,
        "via": r.via,
        "kind": kind,
        "label": label,
        "detail": if r.status == 0 { r.error.clone() } else { extract_upstream_error(&r.body) },
    })
}

// ── 目录 / 模型列表 / 测速 ──

/// 从配置里挑出「这次要用的那个供应商对象」。
///
/// ⚠ 回退到 `needle` 本身是**必须的**，不是宽容：渲染层的「一键获取全部模型」/
/// 「仅拉取 ID 列表」传的是编辑器表单拼出来的**临时对象**（`id` 可能是 `__probe__`，
/// 或者用户刚改完还没保存的新 id），配置里当然找不到。若在这里报错返回，
/// 就变成「所有供应商点一下全部失败」——这是 JS 原版没有的缺陷，因为原版
/// 根本不查配置，直接拿传入的 baseURL/apiKey 建请求。
fn provider_ref<'a>(cfg: &'a Value, needle: &'a Value) -> Option<&'a Value> {
    let by_id = |id: &str| -> Option<&'a Value> {
        cfg.get("providers")?
            .as_array()?
            .iter()
            .find(|p| p.get("id").and_then(Value::as_str) == Some(id))
    };
    if let Some(id) = needle.as_str() {
        return by_id(id).or_else(|| {
            // 纯 id 字符串且配置里没有：没法当对象用，只能认失败。
            None
        });
    }
    if let Some(id) = needle.get("id").and_then(Value::as_str) {
        if let Some(p) = by_id(id) {
            return Some(p);
        }
    }
    // 配置里没这个人（新加/改名/临时探测）→ 就用传进来的对象本身。
    // 只要它带 baseURL 就能正常发请求；其余字段（protocol/proxy/apiKey）
    // 缺失时各自有合理默认值。
    if needle
        .get("baseURL")
        .and_then(Value::as_str)
        .map(|s| !s.trim().is_empty())
        .unwrap_or(false)
    {
        return Some(needle);
    }
    None
}

pub struct Endpoint<'a> {
    pub provider: &'a Value,
    pub base: String,
    pub proto: String,
    pub key: String,
    pub proxy: Option<String>,
    pub no_proxy: Vec<String>,
}

impl<'a> Endpoint<'a> {
    pub fn resolve(cfg: &'a Value, needle: &'a Value, proxy: Option<String>, no_proxy: Vec<String>) -> Result<Self, String> {
        let p = provider_ref(cfg, needle).ok_or_else(|| {
            format!(
                "既没有可用的 baseURL，配置里也找不到这个供应商（{}）",
                needle.get("id").and_then(Value::as_str)
                    .or_else(|| needle.as_str())
                    .unwrap_or("id 缺失")
            )
        })?;
        let base_raw = p.get("baseURL").and_then(Value::as_str).unwrap_or("");
        if base_raw.trim().is_empty() {
            return Err("该供应商没有 baseURL".into());
        }
        // 与渲染层/Electron 原版同一判据：必须是 http(s) 绝对地址。
        // 否则 `upstream_base("api.x.com")` 会拼出 `api.x.com/models`，
        // reqwest 报 `builder error`，用户只看到一句「HTTP 0」。
        if !base_raw.trim().to_ascii_lowercase().starts_with("http://")
            && !base_raw.trim().to_ascii_lowercase().starts_with("https://")
        {
            return Err(format!(
                "Base URL 必须是 http(s) 绝对地址（当前是「{}」）",
                base_raw.trim()
            ));
        }
        let direct_only = p.get("proxy").and_then(Value::as_bool) == Some(false)
            || p.get("noProxy").and_then(Value::as_bool) == Some(true);
        Ok(Self {
            base: upstream_base(base_raw),
            proto: protocol_of(p),
            key: provider_api_key(p),
            proxy: if direct_only { None } else { proxy },
            no_proxy,
            provider: p,
        })
    }

    fn headers(&self, cfg: &Value, anthropic: bool, json_body: bool) -> Vec<(String, String)> {
        probe_headers(cfg, self.provider, &self.key, anthropic, json_body)
    }
}

/// 拉 `/models` 原始响应。返回 `(HttpResult, 是否被截断)`。
pub fn fetch_models_raw(cfg: &Value, ep: &Endpoint<'_>, timeout_ms: u64) -> HttpResult {
    let anthropic = matches!(
        ep.proto.as_str(),
        "anthropic" | "anthropic-messages" | "messages"
    );
    let url = format!("{}/models", ep.base);
    http_call(
        &url,
        &HttpOpts {
            method: "GET".into(),
            headers: ep.headers(cfg, anthropic, false),
            body: None,
            timeout_ms,
            limit: 4 * 1024 * 1024,
            proxy: ep.proxy.clone(),
            no_proxy: ep.no_proxy.clone(),
        },
    )
}

/// 解析目录响应里的模型条目（`data[]` 或 `models[]`）。
pub fn models_from_body(body: &str) -> Result<Vec<Value>, String> {
    let v: Value = serde_json::from_str(body).map_err(|_| "上游返回的不是 JSON".to_string())?;
    let arr = v
        .get("data")
        .or_else(|| v.get("models"))
        .and_then(Value::as_array)
        .ok_or_else(|| "响应里没有 data[] / models[] 数组".to_string())?;
    Ok(arr.clone())
}

/// 测速：逐模型发一次最小请求，返回建议超时（4 倍实测，夹在 10s–120s）。
pub struct MeasureOpts {
    pub spacing_ms: u64,
    pub budget_ms: u64,
    pub per_timeout_ms: u64,
    pub max_models: usize,
}

impl Default for MeasureOpts {
    fn default() -> Self {
        Self {
            // ≈17 请求/分钟，卡在 opencode 类上游 15–20 RPM 的安全线内。
            spacing_ms: std::env::var("DSH_GATEWAY_MEASURE_SPACING_MS")
                .ok()
                .and_then(|v| v.parse().ok())
                .unwrap_or(3500),
            budget_ms: 180_000,
            per_timeout_ms: 40_000,
            max_models: 60,
        }
    }
}

pub fn measure_models(
    cfg: &Value,
    ep: &Endpoint<'_>,
    models: &[Value],
    opts: &MeasureOpts,
    log: &dyn Fn(&str),
) -> (Vec<Value>, usize) {
    let started = Instant::now();
    // 哨兵「一小时前」。不能写 `started - Duration`：Instant 的零点在 Windows 上是开机时刻，
    // 开机不足一小时的机器上这个减法会直接 panic（真机实测过，测速点一下整个 App 崩）。
    let mut last_req = started
        .checked_sub(Duration::from_secs(3600))
        .unwrap_or(started);
    let mut results: Vec<Value> = Vec::new();
    let mut skipped = 0usize;

    let list: Vec<String> = models
        .iter()
        .take(opts.max_models)
        .filter_map(|m| {
            // 只接受真正的字符串 id：旧写法会产出 "[object Object]" 并真的打上游。
            let s = match m {
                Value::String(s) => s.trim().to_string(),
                _ => m
                    .get("id")
                    .or_else(|| m.get("up"))
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string(),
            };
            (!s.is_empty()).then_some(s)
        })
        .collect();
    let total = list.len();

    for (i, up) in list.iter().enumerate() {
        let elapsed = started.elapsed().as_millis() as u64;
        let need_wait = opts
            .spacing_ms
            .saturating_sub(last_req.elapsed().as_millis() as u64);
        if elapsed + need_wait > opts.budget_ms {
            skipped = total - i;
            log(&format!(
                "测速：为守住 {}ms 防封间隔会超出整体预算，停止；剩余 {} 个未测。",
                opts.spacing_ms, skipped
            ));
            break;
        }
        if need_wait > 0 {
            std::thread::sleep(Duration::from_millis(need_wait));
        }
        last_req = Instant::now();

        let anthropic = matches!(
            ep.proto.as_str(),
            "anthropic" | "anthropic-messages" | "messages"
        );
        let path = gen_path_for(if anthropic { "anthropic-messages" } else { &ep.proto });
        let url = format!("{}{}", ep.base, path);
        let body = gen_body_for(path, up);
        let r = http_call(
            &url,
            &HttpOpts {
                method: "POST".into(),
                headers: ep.headers(cfg, anthropic, true),
                body: Some(body),
                timeout_ms: opts.per_timeout_ms,
                limit: 64 * 1024,
                proxy: ep.proxy.clone(),
                no_proxy: ep.no_proxy.clone(),
            },
        );
        let usable = r.ok;
        let suggested = if usable {
            let raw = (r.ms as f64 * 4.0 / 1000.0).round() as u64 * 1000;
            raw.clamp(10_000, 120_000)
        } else {
            0
        };
        log(&format!(
            "测速 {up} → HTTP {} {}ms → 建议超时 {}ms",
            r.status, r.ms, suggested
        ));
        results.push(json!({
            "model": up,
            "upstream": up,
            "ok": usable,
            "status": r.status,
            "ms": r.ms,
            "via": r.via,
            "suggestedTimeoutMs": suggested,
            "error": if usable { String::new() } else { extract_upstream_error(&r.body) },
        }));
    }
    (results, skipped)
}

/// 把上游目录变成可写进配置的模型条目（带 `_src` 来源标注，落盘前由渲染层剔除）。
/// `gw_fetch_catalog` 的返回体：**纯字符串 id**，去重后按字典序。
///
/// 与 `catalog_entries`（富化对象，给 `gw_fetch_models` 用）是两套契约，刻意分开：
/// 渲染层的「拉取目录」按钮直接把这些 id 当成 `up` 填进模型行，而「一键获取全部模型」
/// 的弹窗只认对象行。两个命令曾经把返回值装反，结果就是"所有供应商一键获取都失败"。
pub fn catalog_ids(list: &[Value]) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    for m in list {
        let id = match m {
            Value::String(x) => x.trim().to_string(),
            _ => m
                .get("id")
                .or_else(|| m.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_string(),
        };
        if !id.is_empty() && !ids.contains(&id) {
            ids.push(id);
        }
    }
    ids.sort();
    ids
}

pub fn catalog_entries(list: &[Value], keep_vendor: bool) -> (Vec<Value>, Vec<String>) {
    model_meta::enrich_all(list, keep_vendor)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_ids_are_plain_strings_but_entries_are_objects() {
        // 回归：两个探测命令的返回体曾经装反 —— catalog 回对象、models 回字符串，
        // 于是「⚡ 一键获取全部模型」拿到字符串数组被 openModelPicker 全部过滤掉，
        // 界面报「上游目录里没有可用的模型条目」，看起来像"所有供应商都失败"。
        let raw = vec![
            json!({"id": "deepseek-ai/deepseek-v4.1-flash", "context_length": 1048576}),
            json!({"name": "zen/model-b"}),
            json!({"id": "deepseek-ai/deepseek-v4.1-flash"}),
            json!({"id": ""}),
            json!("plain-id"),
        ];
        let ids = catalog_ids(&raw);
        assert_eq!(ids, vec!["deepseek-ai/deepseek-v4.1-flash", "plain-id", "zen/model-b"]);
        assert!(ids.iter().all(|v| !v.is_empty()));

        let (models, _unknown) = catalog_entries(&raw, false);
        assert!(!models.is_empty());
        assert!(
            models.iter().all(Value::is_object),
            "gw_fetch_models 必须回对象，否则弹窗过滤后 0 行"
        );
    }

    #[test]
    fn upstream_base_rules() {
        assert_eq!(upstream_base("https://api.x.com"), "https://api.x.com/v1");
        assert_eq!(upstream_base("https://api.x.com/"), "https://api.x.com/v1");
        assert_eq!(upstream_base("https://api.x.com/v1"), "https://api.x.com/v1");
        assert_eq!(upstream_base("https://api.x.com/v2/chat"), "https://api.x.com/v2");
        assert_eq!(
            upstream_base("https://chatgpt.com/backend-api/codex"),
            "https://chatgpt.com/backend-api/codex"
        );
    }

    #[test]
    fn host_list_matches_subdomains_only() {
        let l = vec!["example.com".to_string(), ".internal".to_string()];
        assert!(host_in_list("api.example.com", &l));
        assert!(host_in_list("EXAMPLE.COM", &l));
        assert!(host_in_list("a.internal", &l));
        assert!(!host_in_list("notexample.com", &l));
        assert!(!host_in_list("example.com.evil.net", &l));
    }

    #[test]
    fn gen_body_never_uses_tiny_max_tokens() {
        let b: Value = serde_json::from_str(&gen_body_for("/chat/completions", "m")).unwrap();
        assert_eq!(b["max_tokens"], 16);
        let r: Value = serde_json::from_str(&gen_body_for("/responses", "m")).unwrap();
        assert_eq!(r["max_output_tokens"], 16);
        assert!(r["input"].is_array(), "Codex 订阅后端只收数组形态 input");
        assert_eq!(r["stream"], true);
    }

    #[test]
    fn classification_matches_original() {
        assert_eq!(classify_gen_failure(429, "", "直连"), "rate");
        assert_eq!(classify_gen_failure(400, "rate limit exceeded", "直连"), "rate");
        assert_eq!(classify_gen_failure(400, "model not supported", "直连"), "model");
        assert_eq!(classify_gen_failure(401, "", "直连"), "cred");
        assert_eq!(classify_gen_failure(402, "", "直连"), "pay");
        assert_eq!(classify_gen_failure(503, "", "直连"), "busy");
        assert_eq!(classify_gen_failure(400, "max_tokens or model output limit was reached", "直连"), "limit");
        assert_eq!(classify_gen_failure(0, "连接代理失败：ECONNREFUSED", "代理"), "proxy");
        assert_eq!(classify_gen_failure(0, "boom", "直连"), "conn");
        assert_eq!(classify_gen_failure(418, "teapot", "直连"), "other");
    }

    #[test]
    fn kind_of_gen_marks_only_real_failures() {
        assert_eq!(kind_of_gen("rate").0, None);
        assert_eq!(kind_of_gen("model").0, None);
        assert_eq!(kind_of_gen("pay").0, Some(false));
        assert_eq!(kind_of_gen("cred").0, Some(false));
    }

    #[test]
    fn summarize_does_not_kill_a_provider_over_throttling() {
        let rows = vec![
            json!({"index":1,"ok":Value::Null,"kind":"rate","err":"tpm exceeded"}),
            json!({"index":2,"ok":Value::Null,"kind":"rate","err":"tpm exceeded"}),
        ];
        let s = summarize_key_results(2, &rows, Some(10));
        assert_eq!(s["ok"], Value::Null);
        assert!(s["verdict"].as_str().unwrap().contains("全部被限流"));

        let rows2 = vec![
            json!({"index":1,"ok":true}),
            json!({"index":2,"ok":false,"kind":"cred","err":"401"}),
        ];
        let s2 = summarize_key_results(2, &rows2, Some(3));
        assert_eq!(s2["ok"], true);
        assert!(s2["keySummary"].as_str().unwrap().contains("2 把 Key：1 把可用于生成"));
    }

    #[test]
    fn upstream_error_extraction_prefers_detail() {
        let b = r#"{"detail":"model not found","title":"Error"}"#;
        assert_eq!(extract_upstream_error(b), "model not found — Error");
        let b2 = r#"{"error":{"message":{"a":1}}}"#;
        assert!(!extract_upstream_error(b2).is_empty());
        assert_eq!(extract_upstream_error("   "), "(上游未给原因)");
    }

    #[test]
    fn profile_inference_from_host() {
        let cfg = json!({});
        let p = json!({"baseURL": "https://api.cline.bot/x"});
        assert_eq!(effective_profile(&cfg, &p), "cline");
        let p2 = json!({"baseURL":"https://x.com","clientProfile":"claude"});
        assert_eq!(effective_profile(&cfg, &p2), "claude");
        let cfg3 = json!({"clientProfile":"codex"});
        assert_eq!(effective_profile(&cfg3, &json!({"baseURL":"https://x.com"})), "codex");
    }

    #[test]
    fn resolve_accepts_editor_temp_provider_not_in_config() {
        // 回归：渲染层「一键获取全部模型」传的是编辑器表单拼的临时对象，
        // id 常常是 `__probe__` 或用户刚改还没保存的新 id。旧实现只按 id 查
        // 已保存配置，查不到就报「配置里找不到这个供应商」→ 所有供应商都失败。
        let cfg = json!({"providers":[{"id":"saved","baseURL":"https://saved.example/v1","apiKey":"k-saved"}]});
        let temp = json!({"id":"__probe__","baseURL":"https://draft.example/v1/","apiKey":"k-draft"});
        let ep = Endpoint::resolve(&cfg, &temp, None, vec![]).expect("临时对象必须能解析");
        assert_eq!(ep.base, "https://draft.example/v1");
        assert_eq!(ep.key, "k-draft");
        assert_eq!(ep.provider.get("id").and_then(Value::as_str), Some("__probe__"));
    }

    #[test]
    fn resolve_prefers_saved_config_over_temp_copy() {
        // 已保存的 id 命中时，仍然以配置为准（探测结果必须反映真实转发行为）。
        let cfg = json!({"providers":[{"id":"p1","baseURL":"https://cfg.example/v1","apiKey":"k-cfg"}]});
        let temp = json!({"id":"p1","baseURL":"https://form.example/v1","apiKey":"k-form"});
        let ep = Endpoint::resolve(&cfg, &temp, None, vec![]).unwrap();
        assert_eq!(ep.base, "https://cfg.example/v1");
        assert_eq!(ep.key, "k-cfg");
    }

    #[test]
    fn resolve_rejects_non_absolute_base_url() {
        let cfg = json!({});
        let e = match Endpoint::resolve(&cfg, &json!({"id":"x","baseURL":"api.example.com"}), None, vec![]) {
            Ok(_) => panic!("裸域名不该被接受"),
            Err(e) => e,
        };
        assert!(e.contains("http(s)"), "实际报错：{e}");
        let e2 = match Endpoint::resolve(&cfg, &json!({"id":"x"}), None, vec![]) {
            Ok(_) => panic!("没有 baseURL 不该被接受"),
            Err(e) => e,
        };
        assert!(e2.contains("baseURL"), "实际报错：{e2}");
    }

    #[test]
    fn measure_skips_objects_without_string_id() {
        // 只有能取到字符串 id 的条目才该真的打上游
        let cfg = json!({});
        let ep = Endpoint {
            provider: &json!({}),
            base: "http://127.0.0.1:1/v1".into(),
            proto: "openai-chat".into(),
            key: String::new(),
            proxy: None,
            no_proxy: vec![],
        };
        let opts = MeasureOpts {
            spacing_ms: 0,
            budget_ms: 1,
            per_timeout_ms: 100,
            max_models: 60,
        };
        let (res, skipped) = measure_models(
            &cfg,
            &ep,
            &[json!({"nope": 1}), json!(""), json!(123)],
            &opts,
            &|_| {},
        );
        assert!(res.is_empty());
        let _ = skipped;
    }
}
