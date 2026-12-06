//! HTTP 服务：路由、鉴权、回环守卫。

use crate::accounts::{has_credential, AccountPool, Credential};
use crate::config::Config;
use crate::headers::{upstream_base, upstream_request_headers};
use crate::freebuff;
use crate::log::gwlog;
use crate::models::{logical_model_names, needs_catalog, supports_vision};
use crate::router::candidates_for;
use crate::sse::AnthropicStream;
use crate::state::State;
use crate::translate;
use crate::usage;
use axum::body::Body;
use axum::extract::State as AxState;
use axum::http::{header, HeaderMap, Method, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::Router;
use bytes::Bytes;
use futures_util::StreamExt;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// 请求体上限：16MB
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
/// `dsh-gateway-change-me` 这类公开占位值一律判伪
const PLACEHOLDER_KEYS: &[&str] = &["dsh-gateway-change-me", "change-me", "dsh-gateway-xxxxxxxx"];

pub struct App {
    pub cfg: Config,
    pub state: State,
    pub accounts: AccountPool,
    pub http: reqwest::Client,
}

pub type Shared = Arc<App>;

pub fn build(cfg: Config) -> Shared {
    let mut builder = reqwest::Client::builder()
        .timeout(Duration::from_secs(600))
        .connect_timeout(Duration::from_secs(30))
        .pool_idle_timeout(Duration::from_secs(30));

    // 代理决策必须与 Electron 外壳一致，否则会出现"外壳判定代理不可达→直连，
    // 引擎却仍把请求发给一个不存在的端口"，表现为**所有供应商同时 ECONNREFUSED**，
    // 而 /health 一切正常（自检走回环）。
    //
    // 权威顺序：
    //   1. `HTTP(S)_PROXY` 环境变量 —— 外壳 resolveProxy() 探测通过（或自动探测到可用代理）
    //      后才会注入；它判定直连时会**主动删掉**这些变量。
    //   2. 都没有 → 回落到配置里的 `proxy`，但**必须先做 TCP 探测**，
    //      探不通就当直连（配置文件里写死一个已失效的代理是最常见的现场）。
    //   3. 独立运行（runtest / 不开外壳）时同样走第 2 条，因此配置代理仍然可用。
    let mut no_proxy: Vec<String> = Vec::new();
    if let Some(p) = cfg.proxy.as_ref() {
        no_proxy.extend(p.no_proxy.iter().cloned());
    }
    for key in ["NO_PROXY", "no_proxy"] {
        if let Ok(v) = std::env::var(key) {
            no_proxy.extend(v.split(',').map(|s| s.trim().to_string()));
        }
    }
    no_proxy.retain(|s| !s.is_empty());

    let env_proxy = ["HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"]
        .iter()
        .filter_map(|k| std::env::var(k).ok())
        .map(|v| v.trim().to_string())
        .find(|v| !v.is_empty());

    let proxy_url = match env_proxy {
        Some(u) => Some(u),
        None => cfg
            .proxy
            .as_ref()
            .filter(|p| p.enabled.unwrap_or(true))
            .and_then(|p| p.url.as_deref().map(str::trim).filter(|s| !s.is_empty()))
            .map(str::to_string)
            .and_then(|u| {
                if proxy_reachable(&u, Duration::from_millis(800)) {
                    Some(u)
                } else {
                    gwlog!(
                        "⚠ 配置的代理 {} 连不上（代理没启动 / 端口不对 / 地址写错）→ **不再使用它**。\
                         不这样做的话，一个不存在的代理会让网关\"健康\"但所有未标记直连的供应商请求全部失败。",
                        mask_proxy(&u)
                    );
                    gwlog!(
                        "没有可用的代理 → **直连**（供应商请求不经过任何代理）。若确实需要代理：\
                         先启动它，或到「设置 → 网络代理」改地址 / 关掉代理开关。"
                    );
                    None
                }
            }),
    };

    if let Some(u) = proxy_url {
        match reqwest::Proxy::all(&u) {
            Ok(p) => {
                let p = if no_proxy.is_empty() {
                    p
                } else {
                    p.no_proxy(reqwest::NoProxy::from_string(&no_proxy.join(",")))
                };
                builder = builder.proxy(p);
                gwlog!("代理已启用：{}", mask_proxy(&u));
            }
            Err(e) => gwlog!("代理地址无效，将直连：{e}"),
        }
    }

    let http = builder.build().unwrap_or_default();
    Arc::new(App {
        cfg,
        state: State::new(),
        accounts: AccountPool::new(),
        http,
    })
}

/// 代理地址是否**至少能建立 TCP 连接**。
///
/// 只探端口，不发 HTTP：HTTP 代理对 CONNECT 的响应、SOCKS 握手各不相同，探测本身反而
/// 会引入误判；"端口没人监听"已经覆盖了绝大多数现场（代理没启动/端口写错/机器换了）。
fn proxy_reachable(u: &str, timeout: Duration) -> bool {
    use std::net::ToSocketAddrs;
    let (scheme, rest) = match u.split_once("://") {
        Some((s, r)) => (s.to_ascii_lowercase(), r),
        None => (String::from("http"), u),
    };
    let authority = rest.split('/').next().unwrap_or(rest);
    let authority = authority.rsplit('@').next().unwrap_or(authority);
    let (host, port) = if let Some(stripped) = authority.strip_prefix('[') {
        match stripped.split_once(']') {
            Some((h, p)) => (h.to_string(), p.trim_start_matches(':').parse::<u16>().ok()),
            None => (stripped.to_string(), None),
        }
    } else {
        match authority.rsplit_once(':') {
            Some((h, p)) => (h.to_string(), p.parse::<u16>().ok()),
            None => (authority.to_string(), None),
        }
    };
    let port = port.unwrap_or(match scheme.as_str() {
        "https" => 443,
        "socks5" | "socks5h" | "socks4" | "socks" => 1080,
        _ => 80,
    });
    match (host.as_str(), port).to_socket_addrs() {
        Ok(addrs) => addrs.into_iter().any(|a| {
            std::net::TcpStream::connect_timeout(&a, timeout).is_ok()
        }),
        Err(_) => false,
    }
}

fn mask_proxy(u: &str) -> String {
    if let Some(at) = u.find('@') {
        if let Some(scheme_end) = u.find("://") {
            return format!("{}://***{}", &u[..scheme_end], &u[at..]);
        }
        return format!("***{}", &u[at..]);
    }
    u.to_string()
}

pub fn router(app: Shared) -> Router {
    Router::new()
        .route("/health", get(health))
        .route("/reset-cooldowns", post(reset_cooldowns))
        .route("/v1/models", get(models))
        .route("/v1/chat/completions", post(chat))
        .route("/v1/messages", post(messages))
        .route("/v1/responses", post(chat))
        .fallback(not_found)
        .with_state(app)
}

// ---------------- 守卫 ----------------

fn host_is_loopback(headers: &HeaderMap) -> bool {
    let host = headers
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    hostname_is_loopback(host)
}

fn hostname_is_loopback(host: &str) -> bool {
    let h = host.trim();
    if h.is_empty() {
        return false;
    }
    let name = if let Some(rest) = h.strip_prefix('[') {
        // [::1]:3091
        rest.split(']').next().unwrap_or("")
    } else {
        h.split(':').next().unwrap_or("")
    };
    matches!(
        name.to_ascii_lowercase().as_str(),
        "127.0.0.1" | "localhost" | "::1"
    )
}

fn origin_is_loopback(headers: &HeaderMap) -> bool {
    let o = headers
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .trim();
    if o.is_empty() {
        return true;
    }
    let host = o
        .split("://")
        .nth(1)
        .unwrap_or(o)
        .split('/')
        .next()
        .unwrap_or("");
    hostname_is_loopback(host)
}

fn authorized(cfg: &Config, headers: &HeaderMap) -> bool {
    let expect = cfg.api_key.as_deref().unwrap_or("").trim().to_string();
    if expect.len() < 16 {
        return false;
    }
    if PLACEHOLDER_KEYS
        .iter()
        .any(|p| p.eq_ignore_ascii_case(&expect))
    {
        return false;
    }
    let given = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| {
            let v = v.trim();
            if v.len() > 7 && v[..7].eq_ignore_ascii_case("bearer ") {
                Some(v[7..].trim().to_string())
            } else {
                None
            }
        })
        .or_else(|| {
            headers
                .get("x-api-key")
                .and_then(|v| v.to_str().ok())
                .map(|v| v.trim().to_string())
        })
        .unwrap_or_default();
    if given.is_empty() {
        return false;
    }
    constant_time_eq(given.as_bytes(), expect.as_bytes())
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (x, y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// 上游状态码是否说明「这一把 Key 不能用」——是的话只冷却该账户、换下一个账户重试，
/// 而不是把整家供应商打进熔断（那会把同家其它好 Key 一起关掉）。
///   401/403 —— Key 失效或被吊销（认证类）
///   429     —— 该 Key 的额度/速率被限（限流类，用短冷却）
///   402     —— 额度耗尽（额度类）
fn account_failure_state(status: StatusCode) -> Option<&'static str> {
    match status {
        StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN => Some("auth"),
        StatusCode::TOO_MANY_REQUESTS => Some("rate"),
        StatusCode::PAYMENT_REQUIRED => Some("credit"),
        _ => None,
    }
}

fn json_resp(status: StatusCode, body: &Value) -> Response {    let text = serde_json::to_string(body).unwrap_or_else(|_| "{}".into());
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Body::from(text))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn anthropic_error(status: StatusCode, kind: &str, message: &str) -> Response {
    json_resp(
        status,
        &json!({ "type": "error", "error": { "type": kind, "message": message } }),
    )
}

async fn read_body(body: Body) -> Result<Bytes, String> {
    let mut stream = body.into_data_stream();
    let mut buf = Vec::new();
    while let Some(chunk) = stream.next().await {
        let chunk = chunk.map_err(|e| format!("读请求体失败：{e}"))?;
        if buf.len() + chunk.len() > MAX_BODY_BYTES {
            return Err("BODY_TOO_LARGE".to_string());
        }
        buf.extend_from_slice(&chunk);
    }
    Ok(Bytes::from(buf))
}

fn inbound_headers(headers: &HeaderMap) -> std::collections::BTreeMap<String, String> {
    let mut out = std::collections::BTreeMap::new();
    for (k, v) in headers.iter() {
        if let Ok(s) = v.to_str() {
            out.insert(k.as_str().to_ascii_lowercase(), s.to_string());
        }
    }
    out
}

// ---------------- handlers ----------------

async fn health(AxState(app): AxState<Shared>) -> Response {
    let accounts = app.accounts.snapshot(&app.cfg.providers);
    let proxy = app
        .cfg
        .proxy
        .as_ref()
        .and_then(|p| p.url.as_deref().map(mask_proxy))
        .map(|u| json!({ "enabled": true, "url": u }))
        .unwrap_or_else(|| json!({ "enabled": false }));
    // egress：Node 版这里回 outletStatus()（多出口轮换状态）。Rust 版只支持单出口
    // （proxy.url），没有 outlets 列表也没有 outletCooldown —— 但字段**必须存在**：
    // dashboard.js:355 的 doResetCooldowns 会读 `cleared.egress`，缺字段会显示 undefined。
    //
    // ⚠ 形状必须与 Node 一致：{count, active, cooling[]}。
    // ⚠ `active` 必须已脱敏 —— /health 免鉴权，本机任意进程都能读；Node 曾漏掩 outletStatus().active，
    //   配 `http://user:SuperSecret123@…` 时明文口令直接外泄（见 model-gateway.mjs maskOutletUrl 注释）。
    //   这里复用同一个 mask_proxy，且没有 outlets 时回落到 proxy.url（Node 同款回落），
    //   否则会谎报"直连"。
    let egress_active = app
        .cfg
        .proxy
        .as_ref()
        .filter(|p| p.enabled.unwrap_or(true))
        .and_then(|p| p.url.as_deref())
        .map(mask_proxy);
    let egress = json!({
        "count": if egress_active.is_some() { 1 } else { 0 },
        "active": egress_active,
        "cooling": [],
    });
    json_resp(
        StatusCode::OK,
        &json!({
            "ok": true,
            "engine": "rust",
            "version": env!("CARGO_PKG_VERSION"),
            "uptimeSec": app.state.started_at.elapsed().as_secs(),
            "providers": app.cfg.providers_for_model().len(),
            "accounts": accounts,
            "modelBreaker": app.state.breaker_snapshot(),
            "proxy": proxy,
            "egress": egress,
            "usage": usage::totals(),
            "guards": {
                "loopGuard": 0,
                "toolLoop": 0,
                "roomy": 0,
                "enabled": { "loopGuard": false, "toolLoop": false, "roomy": false }
            }
        }),
    )
}

async fn reset_cooldowns(AxState(app): AxState<Shared>, headers: HeaderMap) -> Response {
    if !authorized(&app.cfg, &headers) {
        return json_resp(
            StatusCode::UNAUTHORIZED,
            &crate::quirks::error_body("invalid or missing API key"),
        );
    }
    let accounts = app.accounts.reset();
    let breakers = app.state.reset_all();
    gwlog!("[reset] 一键恢复：清空账户冷却 {accounts} 条、模型熔断 {breakers} 个");
    json_resp(
        StatusCode::OK,
        // 形状对齐 Node 的 resetAllCooldowns() 返回值（accounts/modelAccounts/providers/models/notOffered/egress）。
        // Rust 版只有账户级冷却与模型熔断两张表，其余恒为 0 —— 但键必须在，dashboard.js:350-355
        // 对所有键无条件 `Number(c[k] || 0)` 后按 >0 回显，缺键等同于 0，这里显式给出来更清楚。
        &json!({
            "ok": true,
            "cleared": {
                "accounts": accounts,
                "modelAccounts": 0,
                "providers": 0,
                "models": breakers,
                "notOffered": 0,
                "egress": 0
            }
        }),
    )
}

async fn not_found() -> Response {
    json_resp(
        StatusCode::NOT_FOUND,
        &crate::quirks::error_body("not found"),
    )
}

/// GET /v1/models —— 合并去重、按名字排序。
async fn models(AxState(app): AxState<Shared>, headers: HeaderMap) -> Response {
    if !host_is_loopback(&headers) {
        return json_resp(
            StatusCode::FORBIDDEN,
            &crate::quirks::error_body(
                "gateway only accepts requests addressed to loopback (Host must be 127.0.0.1 / localhost / [::1])",
            ),
        );
    }
    if !authorized(&app.cfg, &headers) {
        return json_resp(
            StatusCode::UNAUTHORIZED,
            &crate::quirks::error_body("invalid or missing API key"),
        );
    }

    let mut seen = std::collections::HashSet::new();
    let mut rows: Vec<Value> = Vec::new();
    let created = chrono::Utc::now().timestamp();
    for p in app.cfg.providers_for_model() {
        // Freebuff 走本机登录态 / FREEBUFF_TOKEN，不依赖配置里的 apiKey
        let ok = if crate::freebuff_client::Lane::matches(p) {
            crate::freebuff_client::has_credential(p)
        } else {
            has_credential(p)
        };
        if !ok {
            gwlog!(
                "/v1/models 跳过 {}：没有任何凭据来源（未填 apiKey / apiKeys / accounts）",
                p.id
            );
            continue;
        }
        for name in logical_model_names(p) {
            if !seen.insert(name.clone()) {
                continue;
            }
            let vision = supports_vision(p, &name);
            let mut row = json!({
                "id": name,
                "object": "model",
                "created": created,
                "owned_by": p.id,
                "type": "model",
                "display_name": name,
            });
            if vision {
                row["input"] = json!(["text", "image"]);
            }
            rows.push(row);
        }
        let _ = needs_catalog(p);
    }
    rows.sort_by(|a, b| {
        a["id"]
            .as_str()
            .unwrap_or("")
            .cmp(b["id"].as_str().unwrap_or(""))
    });
    json_resp(StatusCode::OK, &json!({ "object": "list", "data": rows }))
}

/// POST /v1/chat/completions 与 /v1/responses —— 原样转发（OpenAI 协议）。
async fn chat(AxState(app): AxState<Shared>, headers: HeaderMap, body: Body) -> Response {
    if !host_is_loopback(&headers) {
        return json_resp(
            StatusCode::FORBIDDEN,
            &crate::quirks::error_body("gateway only accepts requests addressed to loopback"),
        );
    }
    if !authorized(&app.cfg, &headers) {
        return json_resp(
            StatusCode::UNAUTHORIZED,
            &crate::quirks::error_body("invalid or missing API key"),
        );
    }
    let bytes = match read_body(body).await {
        Ok(b) => b,
        Err(e) if e == "BODY_TOO_LARGE" => {
            return json_resp(
                StatusCode::PAYLOAD_TOO_LARGE,
                &crate::quirks::error_body("request body too large"),
            )
        }
        Err(e) => {
            return json_resp(
                StatusCode::BAD_REQUEST,
                &crate::quirks::error_body(&e),
            )
        }
    };
    let req_body: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(e) => {
            return json_resp(
                StatusCode::BAD_REQUEST,
                &crate::quirks::error_body(&format!("invalid JSON body: {e}")),
            )
        }
    };
    forward_openai(&app, &headers, req_body, "/chat/completions").await
}

/// POST /v1/messages —— Anthropic 协议进、按候选供应商协议出。
async fn messages(AxState(app): AxState<Shared>, headers: HeaderMap, body: Body) -> Response {
    if !host_is_loopback(&headers) {
        return anthropic_error(
            StatusCode::FORBIDDEN,
            "invalid_request_error",
            "gateway only accepts requests addressed to loopback",
        );
    }
    if !authorized(&app.cfg, &headers) {
        return anthropic_error(
            StatusCode::UNAUTHORIZED,
            "authentication_error",
            "invalid x-api-key",
        );
    }
    let bytes = match read_body(body).await {
        Ok(b) => b,
        Err(e) if e == "BODY_TOO_LARGE" => {
            return anthropic_error(
                StatusCode::PAYLOAD_TOO_LARGE,
                "invalid_request_error",
                "request body too large",
            )
        }
        Err(e) => {
            return anthropic_error(
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                &e,
            )
        }
    };
    let body: Value = match serde_json::from_slice(&bytes) {
        Ok(v) => v,
        Err(e) => {
            return anthropic_error(
                StatusCode::BAD_REQUEST,
                "invalid_request_error",
                &format!("invalid JSON body: {e}"),
            )
        }
    };
    let raw_model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if raw_model.is_empty() {
        return anthropic_error(
            StatusCode::BAD_REQUEST,
            "invalid_request_error",
            "model is required",
        );
    }
    // 客户端可能带 "[1m]" 这类后缀，清掉
    let model = clean_model_name(&raw_model);
    let stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
    gwlog!("[call] {model} messages stream={stream}");

    let candidates = candidates_for(&app.cfg, &model, body_has_image(&body));
    let mut last_err: Option<(StatusCode, String)> = None;
    for cand in candidates {
        let Some(provider) = app
            .cfg
            .providers
            .iter()
            .find(|p| p.id == cand.provider_id)
            .cloned()
        else {
            continue;
        };
        if app.state.breaker_is_open(&provider.id, &model) {
            gwlog!("skip {} (breaker open)", provider.id);
            continue;
        }
        // 账户池轮换：优先用不在冷却里的账户；整家都冷却了就跳过这家，
        // 别拿一把已知失效的 Key 去撞（那是把短期限流升级成封号的路径）。
        let lane = crate::freebuff_client::Lane::matches(&provider);
        let mut creds = app.accounts.usable_creds(&provider);
        if creds.is_empty() && !lane {
            gwlog!("provider {} 凭据不可用（全部冷却或未配置）", provider.id);
            last_err = Some((
                StatusCode::SERVICE_UNAVAILABLE,
                format!("provider {} 没有可用凭据", provider.id),
            ));
            continue;
        }
        if creds.is_empty() {
            // freebuff 走本机登录态，没有 apiKey；放一个占位凭据让下面的循环统一处理。
            creds.push(Credential {
                account_id: "lane".to_string(),
                value: String::new(),
                extra: Vec::new(),
            });
        }
        let is_openai = provider
            .protocol
            .as_deref()
            .unwrap_or("openai-chat")
            .eq_ignore_ascii_case("openai-chat");

        let mut resp_opt: Option<axum::response::Response> = None;
        let mut account_err: Option<(StatusCode, String)> = None;
        for cred in &creds {
            let started = Instant::now();
            let result = if is_openai {
                forward_anthropic_via_openai(
                    &app,
                    &provider,
                    &cred.value,
                    &model,
                    &cand.upstream_model,
                    &body,
                    stream,
                )
                .await
            } else {
                forward_anthropic_passthrough(
                    &app,
                    &provider,
                    &cred.value,
                    &headers,
                    &model,
                    &body,
                    stream,
                )
                .await
            };
            match result {
                Ok(resp) => {
                    app.state.record_success(&provider.id, &model);
                    gwlog!(
                        "[call] {model} {} status=ok stream={} dur={}ms cred={}",
                        provider.id,
                        stream as u8,
                        started.elapsed().as_millis(),
                        cred.account_id
                    );
                    resp_opt = Some(resp);
                    break;
                }
                Err((status, msg)) => {
                    if let Some(st) = account_failure_state(status) {
                        // 账户级失败：只冷静这一把 Key，换下一个账户重试。
                        // 不能记供应商熔断 —— 否则一把坏 Key 会把整家关进熔断，好 Key 也一起废。
                        if cred.account_id != "lane" {
                            app.accounts
                                .mark_cooldown(&provider.id, &cred.account_id, st, &msg);
                        }
                        gwlog!(
                            "[call] {model} {} 账户 {} 进入冷却({st}) dur={}ms err={}",
                            provider.id,
                            cred.account_id,
                            started.elapsed().as_millis(),
                            msg
                        );
                        account_err = Some((status, msg));
                        continue;
                    }
                    let rate_limited = status == StatusCode::TOO_MANY_REQUESTS;
                    app.state
                        .record_failure(&provider.id, &model, &msg, rate_limited);
                    gwlog!(
                        "[call] {model} {} status={} dur={}ms err={}",
                        provider.id,
                        status.as_u16(),
                        started.elapsed().as_millis(),
                        msg
                    );
                    last_err = Some((status, msg));
                    break;
                }
            }
        }
        if let Some(resp) = resp_opt {
            return resp;
        }
        if let Some(e) = account_err {
            gwlog!(
                "[call] {model} {} 所有账户都失败（最后一个 {}）",
                provider.id,
                e.0.as_u16()
            );
            last_err = Some(e);
        }
    }

    let (status, msg) = last_err.unwrap_or((
        StatusCode::NOT_FOUND,
        format!(
            "model \"{model}\" is not offered by any configured provider — 请检查网关配置里该模型所属供应商的 models 列表"
        ),
    ));
    anthropic_error(status, "api_error", &msg)
}

fn clean_model_name(raw: &str) -> String {
    // 去掉尾部的 "[...]"
    if let Some(idx) = raw.rfind('[') {
        if raw.ends_with(']') {
            let cleaned = raw[..idx].trim();
            if !cleaned.is_empty() {
                return cleaned.to_string();
            }
        }
    }
    raw.trim().to_string()
}

fn body_has_image(body: &Value) -> bool {
    body.get("messages")
        .and_then(Value::as_array)
        .map(|msgs| {
            msgs.iter().any(|m| match m.get("content") {
                Some(Value::Array(blocks)) => blocks.iter().any(|b| {
                    b.get("type").and_then(Value::as_str) == Some("image")
                        || b.get("type").and_then(Value::as_str) == Some("image_url")
                }),
                _ => false,
            })
        })
        .unwrap_or(false)
}

// ---------------- 转发 ----------------

/// Anthropic 客户端 → OpenAI 上游。
async fn forward_anthropic_via_openai(
    app: &Shared,
    provider: &crate::config::Provider,
    api_key: &str,
    logical_model: &str,
    upstream_model: &str,
    body: &Value,
    want_stream: bool,
) -> Result<Response, (StatusCode, String)> {
    let mut oa = translate::anthropic_to_openai_request(body)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    oa["model"] = json!(upstream_model);
    if want_stream {
        oa["stream"] = json!(true);
        oa["stream_options"] = json!({ "include_usage": true });
    }

    // 供应商 quirks
    if provider.has_quirk("stringify-tool-choice") {
        if let Some(tc) = oa.get("tool_choice").cloned() {
            if tc.is_object() {
                if let Some(n) = tc.get("function").and_then(|f| f.get("name")) {
                    oa["tool_choice"] = json!({ "type": "function", "function": { "name": n } });
                }
            }
        }
    }

    // WorkBuddy 的 system 身份句必须改写，否则 400 / 11128
    if provider.id == "workbuddy" || provider.auth.as_deref() == Some("workbuddy") {
        let hits = crate::quirks::rewrite_host_identity(&mut oa);
        if hits > 0 {
            gwlog!("workbuddy 渠道身份改写：{hits} 处宿主身份句已替换");
        }
    }

    let base = upstream_base(provider.base_url.as_deref().unwrap_or(""));
    if base.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("provider {} 缺少 baseURL", provider.id),
        ));
    }
    let url = format!("{base}/chat/completions");

    let empty_inbound = std::collections::BTreeMap::new();
    let mut rb;
    if crate::freebuff_client::Lane::matches(provider) {
        // Freebuff：最后一公里装饰（注入 metadata + 设备签名 + 精确头集合）
        let decorated = crate::freebuff_client::decorate(provider, &app.http, "/chat/completions", &oa)
            .await
            .map_err(|e| (StatusCode::SERVICE_UNAVAILABLE, e))?;
        let url = format!(
            "{}{}",
            freebuff::host_of(provider.base_url.as_deref().unwrap_or("")),
            freebuff::api_path("/chat/completions")
        );
        rb = app.http.post(&url).json(&decorated.body);
        for (k, v) in &decorated.headers {
            rb = rb.header(k.as_str(), v.as_str());
        }
    } else {
        let hdrs = upstream_request_headers(&empty_inbound, api_key, &app.cfg, provider, false);
        rb = app.http.post(&url).json(&oa);
        for (k, v) in &hdrs {
            rb = rb.header(k.as_str(), v.as_str());
        }
        for (k, v) in crate::quirks::static_provider_headers(&provider.id) {
            rb = rb.header(k, v);
        }
    }

    let timeout = Duration::from_millis(provider.timeout_ms.unwrap_or(180_000));
    let resp = tokio::time::timeout(timeout, rb.send())
        .await
        .map_err(|_| (StatusCode::GATEWAY_TIMEOUT, format!("{} 超时", provider.id)))?
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("{} 连接失败：{e}", provider.id)))?;

    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err((
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
            format!(
                "upstream {} {}",
                provider.id,
                truncate(&text, 400)
            ),
        ));
    }

    if want_stream {
        let meter = usage::Record::new(
            logical_model.to_string(),
            provider.id.clone(),
            "/chat/completions",
        );
        Ok(anthropic_stream_response(resp, logical_model, meter))
    } else {
        let ctype = resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let text = resp
            .text()
            .await
            .map_err(|e| (StatusCode::BAD_GATEWAY, format!("读上游响应失败：{e}")))?;
        // 上游只给 SSE（freebuff 恒为流式）：先聚合回一条 chat.completion 再翻译。
        // 直接 serde 解析 SSE 文本会失败，客户端拿到 502 而日志只写"非 JSON"。
        let json_in: Value = if ctype.to_ascii_lowercase().contains("event-stream")
            || text.starts_with("data:")
        {
            translate::aggregate_openai_sse(&text).map_err(|e| {
                (
                    StatusCode::BAD_GATEWAY,
                    format!("上游流被截断：{e}"),
                )
            })?
        } else {
            serde_json::from_str(&text).map_err(|e| {
                (
                    StatusCode::BAD_GATEWAY,
                    format!("上游返回非 JSON：{e} / {}", truncate(&text, 200)),
                )
            })?
        };
        let fallback_in = body
            .get("messages")
            .and_then(Value::as_array)
            .map(|m| translate::estimate_tokens(&serde_json::to_string(m).unwrap_or_default()))
            .unwrap_or(0);
        let out = translate::openai_to_anthropic_message(&json_in, logical_model, fallback_in);
        let mut rec = usage::Record::new(
            logical_model.to_string(),
            provider.id.clone(),
            "/chat/completions",
        );
        if let Some(u) = out.get("usage") {
            rec.absorb_usage(u);
        }
        usage::record(&rec);
        Ok(json_resp(StatusCode::OK, &out))
    }
}

fn truncate(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// 把上游 OpenAI SSE 流包成 Anthropic SSE 响应。
///
/// `meter` 为旁路记账器：它**只读不改**字节，翻译逻辑看到的仍是原始 SSE。
/// 之所以包在翻译之前而不是之后：上游带 `include_usage`，用量分片在
/// OpenAI 格式里；翻译后 Anthropic 帧的 usage 语义已被改写，还得再反解一次。
fn anthropic_stream_response(resp: reqwest::Response, model: &str, meter: usage::Record) -> Response {
    let stream = resp.bytes_stream().map(move |chunk| {
        let chunk = match chunk {
            Ok(c) => c,
            Err(_) => return Err(std::io::Error::other("upstream stream error")),
        };
        Ok::<Bytes, std::io::Error>(chunk)
    });
    // Box::pin 是为了拿到 Unpin —— reqwest 的 bytes_stream 不保证 Unpin，
    // 而 MeteredStream 要靠 Pin::new(&mut inner) 转发。
    let stream = usage::MeteredStream::new(Box::pin(stream), meter);

    let mut translator = AnthropicStream::new(model);
    let body_stream = futures_util::stream::unfold(
        (stream, translator, String::new(), false),
        |(mut stream, mut tr, mut buf, done)| async move {
            if done {
                return None;
            }
            loop {
                // 先看缓冲区里有没有完整的一行
                if let Some(pos) = buf.find('\n') {
                    let line: String = buf.drain(..=pos).collect();
                    let line = line.trim_end_matches(['\r', '\n']).to_string();
                    if line.is_empty() {
                        continue;
                    }
                    if let Some(rest) = line.strip_prefix("data:") {
                        let data = rest.trim();
                        if data == "[DONE]" {
                            let tail = tr.finish();
                            return Some((
                                Ok::<Bytes, std::io::Error>(Bytes::from(tail)),
                                (stream, tr, buf, true),
                            ));
                        }
                        if let Ok(v) = serde_json::from_str::<Value>(data) {
                            let out = tr.push(&v);
                            if !out.is_empty() {
                                return Some((
                                    Ok(Bytes::from(out)),
                                    (stream, tr, buf, false),
                                ));
                            }
                        }
                    }
                    continue;
                }
                match stream.next().await {
                    Some(Ok(c)) => buf.push_str(&String::from_utf8_lossy(&c)),
                    Some(Err(e)) => {
                        let tail = tr.finish();
                        let _ = e;
                        return Some((
                            Ok(Bytes::from(tail)),
                            (stream, tr, buf, true),
                        ));
                    }
                    None => {
                        let tail = tr.finish();
                        return Some((
                            Ok(Bytes::from(tail)),
                            (stream, tr, buf, true),
                        ));
                    }
                }
            }
        },
    );

    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::CONNECTION, "keep-alive")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Body::from_stream(body_stream))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

/// Anthropic 客户端 → Anthropic 上游，原样透传。
async fn forward_anthropic_passthrough(
    app: &Shared,
    provider: &crate::config::Provider,
    api_key: &str,
    headers: &HeaderMap,
    logical_model: &str,
    body: &Value,
    want_stream: bool,
) -> Result<Response, (StatusCode, String)> {
    let base = upstream_base(provider.base_url.as_deref().unwrap_or(""));
    if base.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("provider {} 缺少 baseURL", provider.id),
        ));
    }
    let url = format!("{base}/messages");
    let mut out = body.clone();
    out["model"] = json!(logical_model);
    if want_stream {
        out["stream"] = json!(true);
    }
    let inbound = inbound_headers(headers);
    let hdrs = upstream_request_headers(&inbound, api_key, &app.cfg, provider, true);
    let mut rb = app.http.post(&url).json(&out);
    for (k, v) in &hdrs {
        rb = rb.header(k.as_str(), v.as_str());
    }
    let timeout = Duration::from_millis(provider.timeout_ms.unwrap_or(180_000));
    let resp = tokio::time::timeout(timeout, rb.send())
        .await
        .map_err(|_| (StatusCode::GATEWAY_TIMEOUT, format!("{} 超时", provider.id)))?
        .map_err(|e| (StatusCode::BAD_GATEWAY, format!("{} 连接失败：{e}", provider.id)))?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        return Err((
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
            format!("upstream {} {}", provider.id, truncate(&text, 400)),
        ));
    }
    if want_stream {
        Ok(Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-cache")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(Body::from_stream(resp.bytes_stream()))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()))
    } else {
        let text = resp.text().await.unwrap_or_default();
        let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        Ok(json_resp(StatusCode::OK, &v))
    }
}

/// OpenAI 客户端 → OpenAI 上游，原样转发（带 failover）。
async fn forward_openai(
    app: &Shared,
    headers: &HeaderMap,
    mut body: Value,
    upstream_path: &str,
) -> Response {
    let model = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if model.is_empty() {
        return json_resp(
            StatusCode::BAD_REQUEST,
            &crate::quirks::error_body("model is required"),
        );
    }
    let stream = body.get("stream").and_then(Value::as_bool).unwrap_or(false);
    let has_image = body_has_image_openai(&body);
    let started = Instant::now();

    let mut candidates = candidates_for(&app.cfg, &model, has_image);
    if app.cfg.routing.as_deref() == Some("round-robin") && candidates.len() > 1 {
        let n = app.state.next_rr(&model) as usize;
        let start = n % candidates.len();
        candidates.rotate_left(start);
    }
    if candidates.is_empty() {
        return json_resp(
            StatusCode::NOT_FOUND,
            &crate::quirks::error_body(&format!(
                "model \"{model}\" is not offered by any configured provider — 请检查网关配置里该模型所属供应商的 models 列表"
            )),
        );
    }

    let mut last: Option<(StatusCode, String)> = None;
    for cand in &candidates {
        let Some(provider) = app.cfg.providers.iter().find(|p| p.id == cand.provider_id) else {
            continue;
        };
        if app.state.breaker_is_open(&provider.id, &model) {
            gwlog!("skip {} (breaker open)", provider.id);
            continue;
        }
        body["model"] = json!(cand.upstream_model);
        let base = upstream_base(provider.base_url.as_deref().unwrap_or(""));
        if base.is_empty() {
            continue;
        }
        // Freebuff 的路径前缀是 /api/v1，不是 /v1
        let lane = crate::freebuff_client::Lane::matches(provider);
        let url = if lane {
            format!(
                "{}{}",
                freebuff::host_of(provider.base_url.as_deref().unwrap_or("")),
                freebuff::api_path(upstream_path)
            )
        } else {
            format!("{base}{upstream_path}")
        };
        let inbound = inbound_headers(headers);

        // 账户池轮换：跳过冷却中的账户；整家都冷却则换下一家。
        let mut creds = app.accounts.usable_creds(provider);
        if creds.is_empty() && !lane {
            gwlog!("provider {} 凭据不可用（全部冷却或未配置）", provider.id);
            continue;
        }
        if creds.is_empty() {
            creds.push(Credential {
                account_id: "lane".to_string(),
                value: String::new(),
                extra: Vec::new(),
            });
        }

        let timeout = Duration::from_millis(provider.timeout_ms.unwrap_or(180_000));
        let mut resp_opt: Option<reqwest::Response> = None;
        let mut account_err: Option<(StatusCode, String)> = None;
        for cred in &creds {
            let mut rb;
            if lane {
                let decorated =
                    match crate::freebuff_client::decorate(provider, &app.http, upstream_path, &body)
                        .await
                    {
                        Ok(d) => d,
                        Err(e) => {
                            gwlog!("freebuff 装饰失败：{e}");
                            app.state.record_failure(&provider.id, &model, &e, false);
                            last = Some((StatusCode::SERVICE_UNAVAILABLE, e));
                            break;
                        }
                    };
                rb = app.http.post(&url).json(&decorated.body);
                for (k, v) in &decorated.headers {
                    rb = rb.header(k.as_str(), v.as_str());
                }
            } else {
                let hdrs =
                    upstream_request_headers(&inbound, &cred.value, &app.cfg, provider, false);
                rb = app.http.post(&url).json(&body);
                for (k, v) in &hdrs {
                    rb = rb.header(k.as_str(), v.as_str());
                }
                for (k, v) in crate::quirks::static_provider_headers(&provider.id) {
                    rb = rb.header(k, v);
                }
            }

            let send = tokio::time::timeout(timeout, rb.send()).await;
            let resp = match send {
                Err(_) => {
                    let msg = format!("{} 超时", provider.id);
                    app.state.record_failure(&provider.id, &model, &msg, false);
                    last = Some((StatusCode::GATEWAY_TIMEOUT, msg));
                    break;
                }
                Ok(Err(e)) => {
                    let msg = format!("{} 连接失败：{e}", provider.id);
                    app.state.record_failure(&provider.id, &model, &msg, false);
                    last = Some((StatusCode::BAD_GATEWAY, msg));
                    break;
                }
                Ok(Ok(r)) => r,
            };

            let status = resp.status();
            if !status.is_success() {
                let text = resp.text().await.unwrap_or_default();
                let msg = format!("upstream {} {}", provider.id, truncate(&text, 400));
                let mapped = StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
                if let Some(st) = account_failure_state(status) {
                    // 账户级失败：只冷静这一把 Key，换下一个账户重试，不记供应商熔断。
                    if cred.account_id != "lane" {
                        app.accounts
                            .mark_cooldown(&provider.id, &cred.account_id, st, &msg);
                    }
                    gwlog!(
                        "[call] {model} {} 账户 {} 进入冷却({st}) err={}",
                        provider.id,
                        cred.account_id,
                        msg
                    );
                    account_err = Some((mapped, msg));
                    continue;
                }
                let rate = status.as_u16() == 429;
                app.state.record_failure(&provider.id, &model, &msg, rate);
                last = Some((mapped, msg));
                break;
            }
            resp_opt = Some(resp);
            break;
        }
        let Some(resp) = resp_opt else {
            if let Some(e) = account_err {
                gwlog!(
                    "[call] {model} {} 所有账户都失败（最后一个 {}）",
                    provider.id,
                    e.0.as_u16()
                );
                last = Some(e);
            }
            continue;
        };

        app.state.record_success(&provider.id, &model);
        app.state.requests_total.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        gwlog!(
            "[call] {} {} status=ok stream={} dur={}ms from={}",
            model,
            provider.id,
            stream as u8,
            started.elapsed().as_millis(),
            headers
                .get("x-forwarded-for")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("local")
        );
        // 记账分两条路：
        //   · 流式 —— token 数只有流末尾才知道，交给 MeteredStream 边转发边嗅探，
        //     这里**不能**先记一次，否则一次请求落两条账。
        //   · 非流式 —— 拿到完整 body 后再记，能带上真实 usage。
        if stream {
            let meter = usage::MeteredStream::new(
                resp.bytes_stream(),
                usage::Record::new(model.clone(), provider.id.clone(), upstream_path),
            );
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
                .header(header::CACHE_CONTROL, "no-cache")
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .body(Body::from_stream(meter))
                .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response());
        }
        // 客户端要非流式、上游却回 SSE（freebuff / opencode / codex 这类"只接受流式"的车道）：
        // 必须自己把流收完聚合成一条完整 JSON，否则原样透传会让客户端拿到 200 + 空 body。
        let ctype = resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let text = resp.text().await.unwrap_or_default();
        let mut rec = usage::Record::new(model.clone(), provider.id.clone(), upstream_path);
        rec.dur_ms = started.elapsed().as_millis() as u64;
        if ctype.to_ascii_lowercase().contains("event-stream") || text.starts_with("data:") {
            let agg = crate::translate::aggregate_openai_sse(&text);
            match &agg {
                Ok(v) => {
                    if let Some(u) = v.get("usage") {
                        rec.absorb_usage(u);
                    }
                }
                Err(_) => rec.status = "fail".into(),
            }
            usage::record(&rec);
            return match agg {
                Ok(v) => json_resp(StatusCode::OK, &v),
                Err(reason) => json_resp(
                    StatusCode::BAD_GATEWAY,
                    &json!({ "error": { "message": reason, "type": "upstream_truncated" } }),
                ),
            };
        }
        let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        if let Some(u) = v.get("usage") {
            rec.absorb_usage(u);
        }
        if v.is_null() {
            rec.status = "fail".into();
            usage::record(&rec);
            return json_resp(
                StatusCode::BAD_GATEWAY,
                &crate::quirks::error_body(&format!("上游返回非 JSON：{}", truncate(&text, 200))),
            );
        }
        usage::record(&rec);
        return json_resp(StatusCode::OK, &v);
    }

    let (status, msg) = last.unwrap_or((
        StatusCode::SERVICE_UNAVAILABLE,
        format!("model \"{model}\" 的所有候选都不可用"),
    ));
    usage::record(&usage::Record {
        status: "fail".into(),
        provider: "-".into(),
        dur_ms: started.elapsed().as_millis() as u64,
        ..usage::Record::new(model.clone(), "-", upstream_path)
    });
    json_resp(status, &crate::quirks::error_body(&msg))
}

fn body_has_image_openai(body: &Value) -> bool {
    body.get("messages")
        .and_then(Value::as_array)
        .map(|msgs| {
            msgs.iter().any(|m| match m.get("content") {
                Some(Value::Array(parts)) => parts
                    .iter()
                    .any(|p| p.get("type").and_then(Value::as_str) == Some("image_url")),
                _ => false,
            })
        })
        .unwrap_or(false)
}

#[allow(dead_code)]
fn method_of(m: &Method) -> &Method {
    m
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loopback_hosts() {
        assert!(hostname_is_loopback("127.0.0.1:3091"));
        assert!(hostname_is_loopback("localhost:3091"));
        assert!(hostname_is_loopback("[::1]:3091"));
        assert!(!hostname_is_loopback("evil.com"));
        assert!(!hostname_is_loopback(""));
    }

    #[test]
    fn proxy_reachability_probe() {
        use std::net::TcpListener;
        // 端口上有人监听 → 可达
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        assert!(proxy_reachable(&format!("http://127.0.0.1:{port}"), Duration::from_millis(500)));
        // 不带 scheme / 带账号密码 / 带尾斜杠都要能解析出同一个 host:port
        assert!(proxy_reachable(&format!("127.0.0.1:{port}/"), Duration::from_millis(500)));
        assert!(proxy_reachable(
            &format!("http://user:pass@127.0.0.1:{port}"),
            Duration::from_millis(500)
        ));
        // 端口关掉 → 不可达（用一个刚释放的端口，避免撞上别的服务）
        drop(l);
        assert!(!proxy_reachable(&format!("http://127.0.0.1:{port}"), Duration::from_millis(200)));
        // 语法完全不是地址 → 不可达，而不是 panic
        assert!(!proxy_reachable(":::", Duration::from_millis(100)));
    }

    #[test]
    fn clean_model_suffix() {
        assert_eq!(clean_model_name("deepseek-v4.1-flash[1m]"), "deepseek-v4.1-flash");
        assert_eq!(clean_model_name("glm-5.3"), "glm-5.3");
        // 整串都是 "[x]" 时没有可用的前缀，原样保留
        assert_eq!(clean_model_name("[x]"), "[x]");
    }

    #[test]
    fn auth_rejects_placeholder_and_short() {
        let mut cfg = Config::default();
        cfg.api_key = Some("dsh-gateway-change-me".into());
        let mut h = HeaderMap::new();
        h.insert(header::AUTHORIZATION, "Bearer dsh-gateway-change-me".parse().unwrap());
        assert!(!authorized(&cfg, &h));

        cfg.api_key = Some("short".into());
        assert!(!authorized(&cfg, &h));
    }

    #[test]
    fn auth_accepts_matching_key() {
        let mut cfg = Config::default();
        cfg.api_key = Some("0123456789abcdef0123".into());
        let mut h = HeaderMap::new();
        h.insert(
            header::AUTHORIZATION,
            "Bearer 0123456789abcdef0123".parse().unwrap(),
        );
        assert!(authorized(&cfg, &h));
        // x-api-key 也认
        let mut h2 = HeaderMap::new();
        h2.insert("x-api-key", "0123456789abcdef0123".parse().unwrap());
        assert!(authorized(&cfg, &h2));
        // 错的 Key 必须拒
        let mut h3 = HeaderMap::new();
        h3.insert(header::AUTHORIZATION, "Bearer wrong-key-here-000".parse().unwrap());
        assert!(!authorized(&cfg, &h3));
    }

    #[test]
    fn origin_check() {
        let mut h = HeaderMap::new();
        assert!(origin_is_loopback(&h)); // 没有 Origin = 不是浏览器
        h.insert(header::ORIGIN, "http://127.0.0.1:60162".parse().unwrap());
        assert!(origin_is_loopback(&h));
        h.insert(header::ORIGIN, "https://evil.com".parse().unwrap());
        assert!(!origin_is_loopback(&h));
    }
}
