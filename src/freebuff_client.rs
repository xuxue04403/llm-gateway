//! Freebuff 免费车道的 HTTP 客户端：目录、设备注册、会话、chat 装饰。
//!
//! 与 Node 版的对应关系：
//!   `freebuffCatalog` / `freebuffEnsureDeviceRegistered` / `freebuffAdmit` /
//!   `freebuffEnsureSession` / `freebuffDecorateRequest`。
//!
//! 并发模型：每个供应商一条 `Lane`，`Lane::inner` 是 tokio Mutex —— 同一家供应商的
//! 会话操作天然串行（对应 Node 的 `freebuffSerialize(lane, fn)` 链）。

use crate::config::Provider;
use crate::freebuff::{
    self, Catalog, CatalogRow, FreebuffCredential, Session, CLIENT_ENV, CLIENT_VERSION,
    ROOT_AGENT_ID,
};
use crate::log::log;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

/// 目录缓存时长（Node: FREEBUFF_CATALOG_TTL_MS = 600000）
const CATALOG_TTL: Duration = Duration::from_secs(600);
/// 会话提前量（Node: FREEBUFF_SESSION_SKEW_MS = 5000）
const SESSION_SKEW: Duration = Duration::from_secs(5);
/// 会话生命周期预留（上游给的是 1 小时窗口）
const SESSION_LIFETIME: Duration = Duration::from_secs(3600);

/// 一个供应商的车道状态。
pub struct Lane {
    pub provider_id: String,
    pub host: String,
    pub token: String,
    pub user_id: String,
    inner: tokio::sync::Mutex<LaneInner>,
}

struct LaneInner {
    cred: FreebuffCredential,
    catalog: Option<Catalog>,
    session: Option<Session>,
    registered: bool,
}

impl Lane {
    /// 该供应商是否走 Freebuff 免费车道（`auth == "freebuff"`，或 id 就是 freebuff）。
    pub fn matches(provider: &Provider) -> bool {
        provider
            .auth
            .as_deref()
            .map(|a| a.eq_ignore_ascii_case("freebuff"))
            .unwrap_or(false)
            || provider.id.eq_ignore_ascii_case("freebuff")
    }
}

static LANES: Mutex<Option<HashMap<String, Arc<Lane>>>> = Mutex::new(None);

/// 取（或新建）某供应商的车道。
pub fn lane_for(provider: &Provider) -> Result<Arc<Lane>, String> {
    let host = freebuff::host_of(provider.base_url.as_deref().unwrap_or_default());
    let inline = provider.api_key.as_deref().map(str::trim).unwrap_or_default();
    let env_token = std::env::var("FREEBUFF_TOKEN").unwrap_or_default();
    let env_token = env_token.trim();

    // 有内联 Key / 环境变量时，凭据文件缺失不算失败。
    let cred = match freebuff::read_credential() {
        Ok(c) => c,
        Err(e) if !inline.is_empty() || !env_token.is_empty() => FreebuffCredential {
            token: String::new(),
            user_id: String::new(),
            device: None,
            timezone: String::new(),
            last_error: Some(e),
        },
        Err(e) => return Err(e),
    };

    let token = if !inline.is_empty() {
        inline.to_string()
    } else if !env_token.is_empty() {
        env_token.to_string()
    } else {
        cred.token.clone()
    };
    if token.is_empty() {
        return Err("未找到 Freebuff 登录凭据：请先在 Freebuff CLI 里登录\
                    （生成 ~/.config/manicode/credentials.json），或在供应商配置里直接填 apiKey，\
                    或设环境变量 FREEBUFF_TOKEN"
            .into());
    }
    log(&format!(
        "freebuff 车道建立：host={host} token={} 位 inline={} env={}",
        token.chars().count(),
        inline.len(),
        env_token.len()
    ));

    let mut guard = LANES.lock().unwrap_or_else(|p| p.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    let lane = map
        .entry(provider.id.clone())
        .or_insert_with(|| {
            Arc::new(Lane {
                provider_id: provider.id.clone(),
                host,
                token,
                user_id: cred.user_id.clone(),
                inner: tokio::sync::Mutex::new(LaneInner {
                    cred,
                    catalog: None,
                    session: None,
                    registered: false,
                }),
            })
        })
        .clone();
    Ok(lane)
}

/// 免费车道是否有凭据（不建车道，仅供 `/v1/models` 判断是否列模型）。
pub fn has_credential(provider: &Provider) -> bool {
    if provider
        .api_key
        .as_deref()
        .map(|k| !crate::accounts::is_missing_key(k))
        .unwrap_or(false)
    {
        return true;
    }
    if provider
        .api_keys
        .iter()
        .any(|k| !crate::accounts::is_missing_key(k))
    {
        return true;
    }
    if !std::env::var("FREEBUFF_TOKEN")
        .unwrap_or_default()
        .trim()
        .is_empty()
    {
        return true;
    }
    freebuff::read_credential()
        .map(|c| !c.token.is_empty())
        .unwrap_or(false)
}

/// 一次已装饰完毕的请求：最终 body + 精确头集合。
pub struct Decorated {
    pub body: Value,
    pub headers: Vec<(String, String)>,
}

impl Lane {
    /// 目录 / admission 用的基础头（含 catalog 相关头）。
    fn base_headers(&self, fetch_id: &str) -> Vec<(String, String)> {
        let mut h = vec![
            ("authorization".to_string(), format!("Bearer {}", self.token)),
            ("x-freebuff-client-version".to_string(), CLIENT_VERSION.to_string()),
            ("user-agent".to_string(), freebuff::USER_AGENT.to_string()),
        ];
        if !fetch_id.is_empty() {
            h.push((
                "x-freebuff-catalog-fetch".to_string(),
                fetch_id.to_string(),
            ));
        }
        h
    }

    /// 目录 / admission 额外带的"CLI 身份"头。
    fn catalog_extra_headers(&self) -> Vec<(String, String)> {
        let mut h = vec![
            ("x-freebuff-catalog-protocol".to_string(), "1".to_string()),
            ("x-freebuff-env".to_string(), CLIENT_ENV.to_string()),
        ];
        if !self.user_id.is_empty() {
            h.push((
                "x-freebuff-acting-user-id".to_string(),
                self.user_id.clone(),
            ));
        }
        h
    }
}

/// 发一个 Freebuff 请求（自动补设备签名），返回 `(状态码, 原始文本, 解析后的 JSON)`。
#[allow(clippy::too_many_arguments)]
async fn send(
    http: &reqwest::Client,
    host: &str,
    method: &str,
    pathname: &str,
    body: Option<&Value>,
    base: &[(String, String)],
    extra: &[(String, String)],
    fetch_id: &str,
    cred: &FreebuffCredential,
    user_id: &str,
    timeout: Duration,
) -> (u16, String, Option<Value>) {
    let body_str = body.map(|b| b.to_string()).unwrap_or_default();
    let mut headers: Vec<(String, String)> = base.to_vec();
    headers.extend(freebuff::device_headers(
        cred,
        host,
        method,
        pathname,
        &body_str,
        fetch_id,
    ));
    if !user_id.is_empty()
        && !headers
            .iter()
            .any(|(k, _)| k == "x-freebuff-acting-user-id")
    {
        headers.push((
            "x-freebuff-acting-user-id".to_string(),
            user_id.to_string(),
        ));
    }
    headers.extend(extra.iter().cloned());

    let mut rb = http
        .request(
            method.parse().unwrap_or(reqwest::Method::GET),
            format!("{host}{pathname}"),
        )
        .timeout(timeout);
    for (k, v) in &headers {
        rb = rb.header(k.as_str(), sanitize_header_value(v).as_str());
    }
    // 落盘一份脱敏后的头快照，方便定位 InvalidHeaderValue 这类没有上下文的错误
    if std::env::var("DSH_GATEWAY_DEBUG_HEADERS").as_deref() == Ok("1") {
        let mut dump: Vec<String> = headers
            .iter()
            .map(|(k, v)| {
                format!(
                    "{k}: {}",
                    crate::quirks::mask_secret_tokens(&sanitize_header_value(v))
                )
            })
            .collect();
        dump.push(format!("> {method} {host}{pathname}"));
        crate::log::log(&format!("freebuff 请求头\n{}", dump.join("\n")));
    }
    if !body_str.is_empty() {
        rb = rb
            .header("content-type", "application/json")
            .body(body_str);
    }
    match rb.send().await {
        Ok(resp) => {
            let status = resp.status().as_u16();
            let text = resp.text().await.unwrap_or_default();
            let data = serde_json::from_str::<Value>(&text).ok();
            (status, text, data)
        }
        Err(e) => (0, format!("{e:?}"), None),
    }
}

/// 头值里出现控制字符或非 ASCII（keytar 存的值常带换行/BOM）会让 reqwest 报
/// `InvalidHeaderValue`，这里统一压成可见 ASCII。
fn sanitize_header_value(v: &str) -> String {
    v.trim()
        .chars()
        .map(|c| {
            if c.is_ascii_graphic() || c == ' ' {
                c
            } else {
                ' '
            }
        })
        .collect()
}

/// 网关自身的代理对 mock 无效，因此按供应商的 proxy 开关决定是否直连。
fn host_is_local(host: &str) -> bool {
    let h = host.trim().to_ascii_lowercase();
    h.contains("127.0.0.1") || h.contains("localhost") || h.contains("[::1]")
}

/// 该供应商的请求是否必须绕开代理。
fn bypass_proxy(provider: &Provider) -> bool {
    provider.extra.get("proxy").and_then(serde_json::Value::as_bool) == Some(false)
}

fn brief(text: &str, limit: usize) -> String {
    let cut: String = text.chars().take(limit).collect();
    crate::quirks::mask_secret_tokens(&cut)
}

impl LaneInner {
    /// 拉目录（拿 fetchId + key→handle 映射）。
    async fn catalog(
        &mut self,
        http: &reqwest::Client,
        lane: &Lane,
        force: bool,
    ) -> Result<Catalog, String> {
        if !force {
            if let Some(c) = self.catalog.as_ref() {
                if c.is_fresh() {
                    return Ok(c.clone());
                }
            }
        }
        let fetch_id = self
            .catalog
            .as_ref()
            .map(|c| c.fetch_id.clone())
            .unwrap_or_default();
        let base = lane.base_headers(&fetch_id);
        let cred = self.cred.clone();
        let (status, text, data) = send(
            http,
            &lane.host,
            "GET",
            "/api/v1/freebuff/models",
            None,
            &base,
            &[("x-freebuff-client".to_string(), "cli".to_string())],
            &fetch_id,
            &cred,
            &lane.user_id,
            Duration::from_secs(60),
        )
        .await;
        if status != 200 {
            return Err(format!(
                "freebuff 目录获取失败 HTTP {status}：{}",
                brief(&text, 200)
            ));
        }
        let Some(data) = data else {
            return Err("freebuff 目录返回的不是 JSON".into());
        };
        let mut rows = Vec::new();
        if let Some(arr) = data.get("rows").and_then(Value::as_array) {
            for r in arr {
                rows.push(CatalogRow {
                    key: str_of(r, "key"),
                    handle: str_of(r, "handle"),
                    display_name: str_of(r, "displayName"),
                    access: str_of(r, "access"),
                });
            }
        }
        let cat = Catalog {
            fetch_id: str_of(&data, "fetchId"),
            rows,
            at: Some(Instant::now()),
        };
        log(&format!(
            "freebuff 目录已更新：{} 个模型（fetchId {}）",
            cat.rows.len(),
            if cat.fetch_id.is_empty() {
                "-"
            } else {
                &cat.fetch_id
            }
        ));
        self.catalog = Some(cat.clone());
        Ok(cat)
    }

    /// 设备公钥注册（未注册时补一次；失败只记日志）。
    async fn ensure_device_registered(&mut self, http: &reqwest::Client, lane: &Lane) {
        if self.registered {
            return;
        }
        self.registered = true;
        let Some(device) = self.cred.device.clone() else {
            return;
        };
        if device.private_key.is_empty() || device.public_key.is_empty() {
            return;
        }
        if !freebuff::device_key_id(&device, &lane.host, &lane.user_id).is_empty() {
            return;
        }
        let body = json!({ "publicKey": device.public_key, "client": "cli" });
        let fetch_id = self
            .catalog
            .as_ref()
            .map(|c| c.fetch_id.clone())
            .unwrap_or_default();
        let base = lane.base_headers(&fetch_id);
        let cred = self.cred.clone();
        let (status, text, data) = send(
            http,
            &lane.host,
            "POST",
            "/api/v1/freebuff/device-keys",
            Some(&body),
            &base,
            &[],
            &fetch_id,
            &cred,
            &lane.user_id,
            Duration::from_secs(60),
        )
        .await;
        let key_id = data
            .as_ref()
            .map(|d| str_of(d, "keyId"))
            .unwrap_or_default();
        if status != 200 || key_id.is_empty() {
            log(&format!(
                "freebuff 设备注册失败 HTTP {status}：{}",
                brief(&text, 160)
            ));
            return;
        }
        let scope = format!("{} user:{}", lane.host.trim_end_matches('/'), lane.user_id);
        if let Some(d) = self.cred.device.as_mut() {
            d.registrations.insert(scope, key_id);
        }
        log("freebuff 设备公钥注册成功");
    }

    /// START 一个 run，拿 runId。
    async fn start_run(&self, http: &reqwest::Client, lane: &Lane) -> Result<String, String> {
        let body = json!({
            "action": "START",
            "agentId": ROOT_AGENT_ID,
            "ancestorRunIds": [],
        });
        let fetch_id = self
            .catalog
            .as_ref()
            .map(|c| c.fetch_id.clone())
            .unwrap_or_default();
        let base = lane.base_headers(&fetch_id);
        let cred = self.cred.clone();
        let (status, text, data) = send(
            http,
            &lane.host,
            "POST",
            "/api/v1/agent-runs",
            Some(&body),
            &base,
            &[],
            &fetch_id,
            &cred,
            &lane.user_id,
            Duration::from_secs(20),
        )
        .await;
        let run_id = data
            .as_ref()
            .map(|d| str_of(d, "runId"))
            .unwrap_or_default();
        if status != 200 || run_id.is_empty() {
            return Err(format!(
                "freebuff 取 runId 失败 HTTP {status}：{}",
                brief(&text, 160)
            ));
        }
        Ok(run_id)
    }

    /// FINISH 一个 run（失败不致命）。
    async fn finish_run(&self, http: &reqwest::Client, lane: &Lane, run_id: &str) {
        if run_id.is_empty() {
            return;
        }
        let body = json!({
            "action": "FINISH",
            "runId": run_id,
            "status": "completed",
            "totalSteps": 1,
            "directCredits": 0,
            "totalCredits": 0,
        });
        let fetch_id = self
            .catalog
            .as_ref()
            .map(|c| c.fetch_id.clone())
            .unwrap_or_default();
        let base = lane.base_headers(&fetch_id);
        let cred = self.cred.clone();
        let _ = send(
            http,
            &lane.host,
            "POST",
            "/api/v1/agent-runs",
            Some(&body),
            &base,
            &[],
            &fetch_id,
            &cred,
            &lane.user_id,
            Duration::from_secs(15),
        )
        .await;
    }

    /// 开一个会话并绑模型（409 时按 `currentInstanceId` 接管）。
    async fn admit(
        &self,
        http: &reqwest::Client,
        lane: &Lane,
        handle: &str,
    ) -> Result<Session, String> {
        let attempt_id = freebuff::uuid();
        let instance_id = format!("cli:{attempt_id}");

        // 开关：跳过 admission，纯本地生成实例（调试/无额度时用）
        if std::env::var("DSH_GATEWAY_FB_NO_ADMISSION").as_deref() == Ok("1") {
            return Ok(Session {
                instance_id,
                attempt_id: String::new(),
                handle: handle.to_string(),
                expires_at: Instant::now() + SESSION_LIFETIME,
                run_id: String::new(),
                local: true,
            });
        }

        let extra = vec![
            ("x-freebuff-model".to_string(), handle.to_string()),
            (
                "x-freebuff-wallet-spend-limit".to_string(),
                "session".to_string(),
            ),
            ("x-freebuff-instance-id".to_string(), instance_id.clone()),
            ("x-freebuff-purchase-continuity".to_string(), "1".to_string()),
            (
                "x-freebuff-desktop-attempt-id".to_string(),
                attempt_id.clone(),
            ),
            ("x-freebuff-multi-session".to_string(), "1".to_string()),
        ];
        let admission = |extra: Vec<(String, String)>| {
            let http = http.clone();
            let lane_host = lane.host.clone();
            let token = lane.token.clone();
            let user_id = lane.user_id.clone();
            let cred = self.cred.clone();
            let fetch_id = self
                .catalog
                .as_ref()
                .map(|c| c.fetch_id.clone())
                .unwrap_or_default();
            async move {
                let mut base = vec![
                    ("authorization".to_string(), format!("Bearer {token}")),
                    (
                        "x-freebuff-client-version".to_string(),
                        CLIENT_VERSION.to_string(),
                    ),
                    (
                        "user-agent".to_string(),
                        freebuff::USER_AGENT.to_string(),
                    ),
                    (
                        "x-freebuff-catalog-protocol".to_string(),
                        "1".to_string(),
                    ),
                    ("x-freebuff-env".to_string(), CLIENT_ENV.to_string()),
                ];
                if !fetch_id.is_empty() {
                    base.push((
                        "x-freebuff-catalog-fetch".to_string(),
                        fetch_id.clone(),
                    ));
                }
                send(
                    &http,
                    &lane_host,
                    "POST",
                    "/api/v1/freebuff/session/admission",
                    None,
                    &base,
                    &extra,
                    &fetch_id,
                    &cred,
                    &user_id,
                    Duration::from_secs(30),
                )
                .await
            }
        };

        let (status, text, data) = admission(extra.clone()).await;

        if status == 409 {
            let current = data
                .as_ref()
                .map(|d| str_of(d, "currentInstanceId"))
                .unwrap_or_default();
            if !current.is_empty() {
                log(&format!("freebuff 会话被 {current} 占用，尝试接管"));
                let mut takeover = extra;
                takeover.push(("x-freebuff-takeover-instance-id".to_string(), current));
                let (s2, t2, d2) = admission(takeover).await;
                let inst = d2
                    .as_ref()
                    .map(|d| str_of(d, "instanceId"))
                    .unwrap_or_default();
                if s2 == 200 && !inst.is_empty() {
                    return Ok(Session {
                        instance_id: inst,
                        attempt_id,
                        handle: handle.to_string(),
                        expires_at: Instant::now() + SESSION_LIFETIME,
                        run_id: String::new(),
                        local: false,
                    });
                }
                return Err(format!(
                    "freebuff 接管会话失败 HTTP {s2}：{}{}",
                    brief(&t2, 300),
                    freebuff::explain_status(s2, &t2)
                ));
            }
        }

        if status != 200 {
            return Err(format!(
                "freebuff 开会话失败 HTTP {status}：{}{}",
                brief(&text, 300),
                freebuff::explain_status(status, &text)
            ));
        }
        let inst = data
            .as_ref()
            .map(|d| str_of(d, "instanceId"))
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| instance_id.clone());
        let attempt = inst
            .strip_prefix("cli:")
            .map(str::to_string)
            .unwrap_or_else(|| attempt_id.clone());
        Ok(Session {
            instance_id: inst,
            attempt_id: attempt,
            handle: handle.to_string(),
            expires_at: Instant::now() + SESSION_LIFETIME,
            run_id: String::new(),
            local: false,
        })
    }

    /// 释放会话。有 attemptId 时必须走 `/session/attempt`。
    async fn end_session(&self, http: &reqwest::Client, lane: &Lane, session: &Session) {
        self.finish_run(http, lane, &session.run_id).await;
        if session.local || session.instance_id.is_empty() {
            return;
        }
        let fetch_id = self
            .catalog
            .as_ref()
            .map(|c| c.fetch_id.clone())
            .unwrap_or_default();
        let base = lane.base_headers(&fetch_id);
        let cred = self.cred.clone();
        if !session.attempt_id.is_empty() {
            let extra = vec![
                (
                    "x-freebuff-instance-id".to_string(),
                    session.instance_id.clone(),
                ),
                ("x-freebuff-multi-session".to_string(), "1".to_string()),
                (
                    "x-freebuff-desktop-attempt-id".to_string(),
                    session.attempt_id.clone(),
                ),
            ];
            let _ = send(
                http,
                &lane.host,
                "DELETE",
                "/api/v1/freebuff/session/attempt",
                None,
                &base,
                &extra,
                &fetch_id,
                &cred,
                &lane.user_id,
                Duration::from_secs(15),
            )
            .await;
        } else {
            let extra = vec![(
                "x-freebuff-instance-id".to_string(),
                session.instance_id.clone(),
            )];
            let _ = send(
                http,
                &lane.host,
                "DELETE",
                "/api/v1/freebuff/session",
                None,
                &base,
                &extra,
                &fetch_id,
                &cred,
                &lane.user_id,
                Duration::from_secs(15),
            )
            .await;
        }
    }

    /// 保证车道上有绑定 handle、且未过期的会话。
    async fn ensure_session(
        &mut self,
        http: &reqwest::Client,
        lane: &Lane,
        handle: &str,
    ) -> Result<Session, String> {
        let usable = self
            .session
            .as_ref()
            .map(|s| s.handle == handle && s.expires_at > Instant::now() + SESSION_SKEW)
            .unwrap_or(false);
        if usable {
            return Ok(self.session.clone().unwrap());
        }
        if let Some(old) = self.session.clone() {
            self.end_session(http, lane, &old).await;
            self.session = None;
        }
        let mut session = self.admit(http, lane, handle).await?;
        match self.start_run(http, lane).await {
            Ok(run_id) => session.run_id = run_id,
            Err(e) => log(&format!("{e}（继续，run_id 为空）")),
        }
        log(&format!(
            "freebuff 会话就绪：{} / {}",
            session.instance_id, session.handle
        ));
        self.session = Some(session.clone());
        Ok(session)
    }
}

fn str_of(v: &Value, key: &str) -> String {
    v.get(key)
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string()
}

/// Freebuff 的"最后一公里"：把 body 与 headers 改写成免费车道要求的样子。
///
/// **必须在最终 body 定型之后调用** —— 设备签名覆盖 body 的 sha256。
pub async fn decorate(
    provider: &Provider,
    http: &reqwest::Client,
    upstream_path: &str,
    body: &Value,
) -> Result<Decorated, String> {
    // 本机 mock / 显式关闭代理的供应商：另建一个不走代理的 client
    let local_http;
    let http = if host_is_local(provider.base_url.as_deref().unwrap_or("")) || bypass_proxy(provider)
    {
        local_http = reqwest::Client::builder()
            .no_proxy()
            .build()
            .map_err(|e| format!("freebuff 直连 client 创建失败：{e}"))?;
        &local_http
    } else {
        http
    };
    let lane = lane_for(provider)?;
    let mut inner = lane.inner.lock().await;

    inner.ensure_device_registered(http, &lane).await;
    let catalog = inner.catalog(http, &lane, false).await?;

    let requested = body
        .get("model")
        .and_then(Value::as_str)
        .unwrap_or_default()
        .trim()
        .to_string();
    if requested.is_empty() {
        return Err("freebuff 请求缺少 model".into());
    }
    let handle = catalog.resolve_handle(&requested);
    let session = inner.ensure_session(http, &lane, &handle).await?;

    let mut out_body = body.clone();
    freebuff::inject_body(&mut out_body, &session);

    let pathname = freebuff::api_path(upstream_path);
    let body_str = out_body.to_string();
    let fetch_id = catalog.fetch_id.clone();
    let mut headers = lane.base_headers(&fetch_id);
    headers.extend(freebuff::device_headers(
        &inner.cred,
        &lane.host,
        "POST",
        &pathname,
        &body_str,
        &fetch_id,
    ));
    if !lane.user_id.is_empty() {
        headers.push((
            "x-freebuff-acting-user-id".to_string(),
            lane.user_id.clone(),
        ));
    }
    // chat 不发 catalog-protocol / env / timezone（多一个头就被判非 CLI）
    headers.retain(|(k, _)| {
        !matches!(
            k.as_str(),
            "x-freebuff-catalog-protocol" | "x-freebuff-env" | "x-fb-timezone"
        )
    });
    headers.push(("x-freebuff-sse-gzip-recovery".to_string(), "1".to_string()));
    headers.push(("content-type".to_string(), "application/json".to_string()));
    headers.push(("accept".to_string(), "*/*".to_string()));

    Ok(Decorated {
        body: out_body,
        headers,
    })
}
