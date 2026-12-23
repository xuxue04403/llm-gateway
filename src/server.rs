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
use futures_util::{Stream, StreamExt};
use serde_json::{json, Value};
use std::future::Future;
use std::pin::Pin;
use std::sync::Arc;
use std::time::{Duration, Instant};

/// 请求体上限：16MB
const MAX_BODY_BYTES: usize = 16 * 1024 * 1024;
/// `dsh-gateway-change-me` 这类公开占位值一律判伪
const PLACEHOLDER_KEYS: &[&str] = &["dsh-gateway-change-me", "change-me", "dsh-gateway-xxxxxxxx"];

/// 「这家被 11128 拦过」的标记保留多久。
///
/// 标记期间 system 会被换成中性文本（语义有损），所以不能永久保存：
/// 上游改了判定、或我们补了更准的指纹，一小时后自动回到精确改写；
/// 若仍被拦会立刻重新标记，不会漏。
const WB_BLOCK_MEMORY: std::time::Duration = std::time::Duration::from_secs(3600);

/// 标记是否仍在有效期内（抽出来单独判，方便单测）。
fn wb_blocked_recent(
    map: &std::collections::HashMap<String, std::time::Instant>,
    id: &str,
) -> bool {
    map.get(id)
        .map(|t| t.elapsed() < WB_BLOCK_MEMORY)
        .unwrap_or(false)
}

pub struct App {
    pub cfg: Config,
    pub state: State,
    pub accounts: AccountPool,
    /// sticky 会话亲和：conversationKey → 上次成功供应商（见 affinity.rs）。
    pub affinity: crate::affinity::Affinity,
    pub http: reqwest::Client,
    /// 不走代理的客户端。规则 1（单家切直连）靠它原地重试。
    pub http_direct: reqwest::Client,
    /// 本进程是否真的启用了代理。没启用时"切直连"没有意义。
    pub proxy_on: bool,
    /// 实际生效的代理 URL（已脱敏前的原值），只用于判断"代理端口现在通不通"。
    pub proxy_url: Option<String>,
    /// 规则 1 的运行期直连清单（host → 状态）。
    pub direct: std::sync::Mutex<DirectState>,
    /// 曾经命中 11128 渠道拦截的供应商 id → 该标记的过期时间。
    ///
    /// 为什么要过期：标记一旦生效，这家的 system 就会被换成中性文本，
    /// 语义质量是有损失的。上游哪天不拦了（或我们补了更准的指纹），
    /// 永久标记会让它永远回不到精确改写。所以只"记住一小时"，
    /// 过期后自动回到精确改写路径；若仍被拦，会再被重新标记。
    pub wb_blocked: std::sync::Mutex<std::collections::HashMap<String, std::time::Instant>>,
    /// 已经因 11128 走过"中性 system 兜底"的供应商 id（每家只兜一次，防止无限重试）。
    pub wb_retried_after_block: std::sync::Mutex<std::collections::HashSet<String>>,
}

pub type Shared = Arc<App>;

/// 规则 1 的运行期状态（对齐 Node `runtimeDirectHosts` / `runtimeDirectBackoff`）。
#[derive(Default)]
pub struct DirectState {
    pub hosts: std::collections::HashMap<String, DirectHost>,
    /// host → 下次"交还代理"失败后的退避时长。跨"交还→又判失败"保留才能真的翻倍。
    pub backoff: std::collections::HashMap<String, i64>,
    /// 上次做"代理是否恢复"探测的时间（60s 限流，避免每个请求都探一遍）。
    pub probed_at: i64,
}

#[derive(Clone)]
pub struct DirectHost {
    pub port: u16,
    pub retry_ms: i64,
    pub retry_at: i64,
    /// `proxy-unreachable`（代理端口当时连不上）或 `proxy-path-failed`（端口通、链路坏）。
    pub reason: &'static str,
}

/// 「走代理时失败、但直连可达」的 host 多久才给代理**一次**重试机会（对齐 Node 30 分钟）。
const PROXY_RESTORE_RETRY_BASE_MS: i64 = 30 * 60_000;
const PROXY_RESTORE_RETRY_MAX_MS: i64 = 2 * 60 * 60_000;
/// "代理是否恢复"的探测限流（对齐 Node `PROXY_RESTORE_PROBE_MS`）。
const PROXY_RESTORE_PROBE_MS: i64 = 60_000;
/// 判断"直连可达"的 TCP 探测超时（对齐 Node `DSH_GW_PROXY_PROBE_MS` 默认 2500ms）。
const DIRECT_PROBE_MS: u64 = 2_500;

fn unix_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 把预先算好的请求头贴到 RequestBuilder 上。
///
/// `content-type` **必须跳过**：`.json()` 自己会设一次，再手动设一次就会发出
/// 两条 `content-type: application/json`。实测 amd 的入口（APISIX 一类）拿到
/// 重复的 content-type 后会把请求体丢掉，回一个「model/messages 缺失」的
/// ZodError，看起来像鉴权/模型名问题，实际是报文头重复。
fn apply_upstream_headers<S, K, V>(
    mut b: reqwest::RequestBuilder,
    hdrs: S,
) -> reqwest::RequestBuilder
where
    S: IntoIterator<Item = (K, V)>,
    K: AsRef<str>,
    V: AsRef<str>,
{
    for (k, v) in hdrs {
        let k = k.as_ref();
        if k.eq_ignore_ascii_case("content-type") {
            continue;
        }
        b = b.header(k, v.as_ref());
    }
    b
}

/// 大小写不敏感地合并头：同名（忽略大小写）的旧值被新的覆盖。
///
/// 不能直接 `extend` —— reqwest 里 `authorization` 与 `Authorization` 是两个键，
/// 合并成 "Bearer A, Bearer B" 就是能直接触发上游 401 的坏值。
fn merge_headers(hs: &mut Vec<(String, String)>, extra: &[(String, String)]) {
    for (k, v) in extra {
        hs.retain(|(k2, _)| !k2.eq_ignore_ascii_case(k));
        hs.push((k.clone(), v.clone()));
    }
}

fn client_builder() -> reqwest::ClientBuilder {
    reqwest::Client::builder()
        // ⚠ 必须只用 HTTP/1.1：Node 版的 undici 只发 HTTP/1.1，而 reqwest 默认会通过
        // ALPN 协商到 HTTP/2。部分上游的入口在 h2 下拿不到请求体。
        .http1_only()
        .timeout(Duration::from_secs(600))
        .connect_timeout(Duration::from_secs(30))
        .pool_idle_timeout(Duration::from_secs(30))
}

pub fn build(cfg: Config) -> Shared {
    let mut builder = client_builder();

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

    let proxy_url_kept = proxy_url.clone();
    let mut proxy_on = false;
    if let Some(u) = proxy_url {
        match reqwest::Proxy::all(&u) {
            Ok(p) => {
                let p = if no_proxy.is_empty() {
                    p
                } else {
                    p.no_proxy(reqwest::NoProxy::from_string(&no_proxy.join(",")))
                };
                builder = builder.proxy(p);
                proxy_on = true;
                gwlog!("代理已启用：{}", mask_proxy(&u));
            }
            Err(e) => gwlog!("代理地址无效，将直连：{e}"),
        }
    }

    let http = builder.build().unwrap_or_default();
    // 规则 1 用的直连客户端：不带 proxy，其它设置与主客户端一致（同一套超时/连接池参数，
    // 只是不复用连接池 —— 走代理和直连本来就是两条链路）。
    let http_direct = client_builder().build().unwrap_or_default();
    let app = Arc::new(App {
        cfg,
        state: State::new(),
        accounts: AccountPool::new(),
        affinity: crate::affinity::Affinity::new(),
        http,
        http_direct,
        proxy_on,
        proxy_url: proxy_url_kept,
        direct: std::sync::Mutex::new(DirectState::default()),
        wb_retried_after_block: std::sync::Mutex::new(std::collections::HashSet::new()),
        wb_blocked: std::sync::Mutex::new(std::collections::HashMap::new()),
    });
    // 慢降级播种默认关闭：实测今日用量回放会在部署/重启瞬间把 opencode、amd 两个主力
    // 同时判慢并整体改道（而且用量里可能混有压测/超大 prompt 的样本）；先按运行中的
    // 实时样本渐进降级更稳。排障时可用 DSH_GATEWAY_SLOW_SEED=1 显式开启回放。
    if app.cfg.slow_demote_enabled() && std::env::var("DSH_GATEWAY_SLOW_SEED").is_ok() {
        seed_slow_state(&app);
    }
    app
}

/// 从 URL 里取出 `(host, port)`；没有端口时按 scheme 补默认值。
fn host_port_of(u: &str) -> Option<(String, u16)> {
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
    if host.is_empty() {
        return None;
    }
    let port = port.unwrap_or(match scheme.as_str() {
        "https" => 443,
        "socks5" | "socks5h" | "socks4" | "socks" => 1080,
        _ => 80,
    });
    Some((host, port))
}

/// 真直连的 TCP 可达性探测（不经过任何代理）。
fn tcp_reachable(host: &str, port: u16, timeout: Duration) -> bool {
    use std::net::ToSocketAddrs;
    match (host, port).to_socket_addrs() {
        Ok(addrs) => addrs
            .into_iter()
            .any(|a| std::net::TcpStream::connect_timeout(&a, timeout).is_ok()),
        Err(_) => false,
    }
}

/// 代理地址是否**至少能建立 TCP 连接**。
///
/// 只探端口，不发 HTTP：HTTP 代理对 CONNECT 的响应、SOCKS 握手各不相同，探测本身反而
/// 会引入误判；"端口没人监听"已经覆盖了绝大多数现场（代理没启动/端口写错/机器换了）。
fn proxy_reachable(u: &str, timeout: Duration) -> bool {
    match host_port_of(u) {
        Some((host, port)) => tcp_reachable(&host, port, timeout),
        None => false,
    }
}

impl App {
    /// 这个 host 是否已被规则 1 切成直连。
    fn host_is_direct(&self, host: &str) -> bool {
        self.direct
            .lock()
            .map(|st| st.hosts.contains_key(host))
            .unwrap_or(false)
    }

    /// 给同一条上游链路选出该用的客户端（decorate 之类需要"提前拿客户端"的地方用）。
    fn client_for_url(&self, url: &str) -> &reqwest::Client {
        match host_port_of(url) {
            Some((host, _)) if self.host_is_direct(&host) => &self.http_direct,
            _ => &self.http,
        }
    }

    /// 这家供应商现在**实际应该用**哪个上游地址。
    ///
    /// 规则（顺序即优先级）：
    ///   1. 没配多地址 → 直接用第一个（或空串），完全不碰状态机，零额外开销；
    ///   2. 有多个地址 → 取第一个不在冷却的；
    ///   3. 全在冷却 → 取失败次数最少的那个（**不放弃**：与其直接报错，
    ///      不如再试一次最不坏的那个 —— 上游恢复往往就在冷却期内）；
    ///   4. 一个都没配 → 空串，调用方按"缺少 baseURL"处理。
    ///
    /// 返回 `(url, switched_from)`：`switched_from` 非空表示"这次用的不是首选地址"，
    /// 调用方据此在日志里写一条可追溯的换址记录（每请求都写会淹掉日志，只在换了时写）。
    fn pick_base(&self, provider: &crate::config::Provider) -> (String, Option<String>) {
        let urls = provider.base_urls();
        if urls.is_empty() {
            return (String::new(), None);
        }
        let first = urls[0].clone();
        if urls.len() == 1 {
            return (first, None);
        }
        for u in &urls {
            if self.state.base_usable(&provider.id, u) {
                if u == &first {
                    return (first, None);
                }
                return (u.clone(), Some(first));
            }
        }
        // 全冷却：选失败最少、冷却最快结束的那个。
        let snap = self.state.base_snapshot(&provider.id, &urls);
        let best = snap
            .iter()
            .min_by_key(|v| {
                let f = v["failures"].as_u64().unwrap_or(u64::MAX);
                let c = v["coolingSec"].as_u64().unwrap_or(0);
                (f, c)
            })
            .and_then(|v| v["url"].as_str().map(str::to_string))
            .unwrap_or_else(|| first.clone());
        gwlog!(
            "{}：{} 个上游地址全部在冷却中 → 仍尝试 {}（失败最少的一个）",
            provider.id,
            urls.len(),
            best
        );
        (best, Some(first))
    }

    /// 规则 1 的自动恢复（对齐 Node `maybeRestoreProxy`）：
    /// - `proxy-unreachable`：代理端口现在通了 = 真恢复 → 立刻切回代理；
    /// - `proxy-path-failed`：代理端口一直通，坏的只是到该上游的链路，没有低成本恢复信号，
    ///   因此按 host 独立长退避（首 30 分钟给一次机会，回切仍失败则翻倍，上限 2 小时）。
    fn maybe_restore_direct(&self) {
        let now = unix_ms();
        {
            let Ok(st) = self.direct.lock() else { return };
            if st.hosts.is_empty() || now < st.probed_at {
                return;
            }
        }

        // 先取快照、放锁，再做网络探测（探测最长 2.5s，不能拿着锁）。
        let (unreachable, path_failed) = {
            let Ok(st) = self.direct.lock() else { return };
            let mut unreachable = Vec::new();
            let mut path_failed = Vec::new();
            for (host, e) in &st.hosts {
                if e.reason == "proxy-path-failed" {
                    if now >= e.retry_at {
                        path_failed.push((host.clone(), e.retry_ms, e.port));
                    }
                } else {
                    unreachable.push(host.clone());
                }
            }
            (unreachable, path_failed)
        };
        if unreachable.is_empty() && path_failed.is_empty() {
            return;
        }
        if let Ok(mut st) = self.direct.lock() {
            st.probed_at = now + PROXY_RESTORE_PROBE_MS;
        }

        let mut restored: Vec<String> = Vec::new();
        if !unreachable.is_empty() {
            let proxy_ok = self
                .proxy_url
                .as_deref()
                .map(|u| proxy_reachable(u, Duration::from_millis(800)))
                .unwrap_or(false);
            if proxy_ok {
                restored = unreachable;
            }
        }

        let mut reverted: Vec<(String, i64, u16)> = Vec::new();
        for (host, prev_ms, port) in path_failed {
            reverted.push((host, prev_ms, port));
        }

        if restored.is_empty() && reverted.is_empty() {
            return;
        }
        let mut direct_lost = 0usize;
        {
            let Ok(mut st) = self.direct.lock() else { return };
            for host in &restored {
                st.hosts.remove(host);
            }
            for (host, prev_ms, port) in &reverted {
                let next = if *prev_ms > 0 {
                    (*prev_ms * 2).min(PROXY_RESTORE_RETRY_MAX_MS)
                } else {
                    PROXY_RESTORE_RETRY_BASE_MS
                };
                st.backoff.insert(host.clone(), next);
                st.hosts.remove(host);
                if !tcp_reachable(host, *port, Duration::from_millis(DIRECT_PROBE_MS)) {
                    direct_lost += 1;
                }
            }
        }
        if !restored.is_empty() {
            gwlog!(
                "[proxy] 代理已恢复 → {} 个 host 切回代理（规则 1 的自动恢复）",
                restored.len()
            );
        }
        if !reverted.is_empty() {
            gwlog!(
                "[proxy] {} 个 host 是\"代理通、但到该上游的链路坏\"→ 给代理一次重试机会\
                 （失败则退避翻倍，上限 {} 分钟）{}",
                reverted.len(),
                PROXY_RESTORE_RETRY_MAX_MS / 60_000,
                if direct_lost > 0 {
                    format!("；其中 {direct_lost} 个直连当时也不可达，可能就此失效")
                } else {
                    String::new()
                }
            );
        }
    }

    /// 规则 1 的核心：这次请求走代理失败了，若该上游**直连可达** → 把它的 host 切成直连。
    ///
    /// 判据是**两个条件同时成立**（只判"代理不可用"不够：被墙的上游直连本来就必然失败，
    /// 拿它当判据会把好家误判成死家）。
    fn switch_host_to_direct(&self, provider_id: &str, upstream_url: &str) -> bool {
        if !self.proxy_on {
            return false;
        }
        let Some((host, port)) = host_port_of(upstream_url) else {
            return false;
        };
        if self.host_is_direct(&host) {
            return false;
        }
        if !tcp_reachable(&host, port, Duration::from_millis(DIRECT_PROBE_MS)) {
            gwlog!(
                "[proxy] {}：代理路径失败，但 {}:{} **直连也不可达** → 不切换\
                 （被墙的上游直连本来就必然失败；此时切直连只会把\"代理坏\"误判成\"这家坏\"）",
                provider_id,
                host,
                port
            );
            return false;
        }
        let proxy_ok = self
            .proxy_url
            .as_deref()
            .map(|u| proxy_reachable(u, Duration::from_millis(800)))
            .unwrap_or(false);
        let now = unix_ms();
        if let Ok(mut st) = self.direct.lock() {
            let retry_ms = st.backoff.get(&host).copied().unwrap_or(0);
            st.hosts.insert(
                host.clone(),
                DirectHost {
                    port,
                    retry_ms,
                    retry_at: if retry_ms > 0 { now + retry_ms } else { 0 },
                    reason: if proxy_ok {
                        "proxy-path-failed"
                    } else {
                        "proxy-unreachable"
                    },
                },
            );
            let n = st.hosts.len();
            drop(st);
            gwlog!(
                "[proxy] {}：{}但**直连可达** → 已把 {} 切成直连（规则 1）。\
                 本进程运行期直连 {} 个 host，代理恢复后会自动切回。",
                provider_id,
                if proxy_ok {
                    "代理路径失败"
                } else {
                    "代理不可达（TCP 连不上）"
                },
                host,
                n
            );
        }
        true
    }

    /// 发请求：代理路径失败且直连可达时，切直连并**原地重试一次**（对齐 Node 规则 1）。
    ///
    /// `build` 会被调用两次（首次 + 重试），因此只能在闭包里构造请求，不能传已消费的
    /// `RequestBuilder`。
    async fn send_resilient<F>(
        &self,
        provider_id: &str,
        upstream_url: &str,
        build: F,
    ) -> Result<reqwest::Response, reqwest::Error>
    where
        F: Fn(&reqwest::Client) -> reqwest::RequestBuilder,
    {
        self.maybe_restore_direct();
        let host = host_port_of(upstream_url).map(|(h, _)| h).unwrap_or_default();
        let direct = !host.is_empty() && self.host_is_direct(&host);
        let client = if direct { &self.http_direct } else { &self.http };
        match build(client).send().await {
            Ok(r) => Ok(r),
            Err(e) => {
                // 只对"网络层连不上/超时"切直连；HTTP 4xx/5xx 是上游明确应答，切了也没用。
                if direct || !self.proxy_on || !(e.is_connect() || e.is_timeout()) {
                    return Err(e);
                }
                if !self.switch_host_to_direct(provider_id, upstream_url) {
                    return Err(e);
                }
                gwlog!("[proxy] {}：改用直连重试一次", provider_id);
                build(&self.http_direct).send().await
            }
        }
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

// ---------------- 慢自适应降级 / 分阶段超时 辅助 ----------------

/// 建一个落账后的慢降级观察者。
///
/// `State` 本身不 Clone，闭包把整个 `App` 的 Arc 搬进去；`record()` 是所有
/// 上游 attempt 的唯一落账汇合点，在这里拿到的 `dur_ms / ttfb_ms / out_tok`
/// 与用量页显示的是同一份数。`provider == "-"` / `"(local)"` 的本地记录不挂它。
fn slow_observer(app: &Shared) -> usage::Observer {
    let app = app.clone();
    Arc::new(move |rec: &usage::Record| {
        if rec.provider.is_empty() || rec.provider == "-" || rec.provider == "(local)" {
            return;
        }
        if rec.model.is_empty() {
            return;
        }
        let demoted = if rec.status == "ok" {
            // P2-3：首字慢阈值按 prompt 长度显式放宽（长 prompt 的预填充本来就更久）。
            let cost_factor = crate::state::prompt_cost_factor(
                rec.prompt_tokens(),
                app.cfg.prompt_cost_weight(),
            );
            app.state.slow_record(
                &rec.provider,
                &rec.model,
                rec.ttfb_ms,
                rec.out_tok,
                rec.dur_ms,
                false,
                cost_factor,
            )
        } else if rec.status == "fail" {
            // 流空闲超时 / 上游中途断开 / 读失败：最坏样本。
            app.state.slow_record_stall(&rec.provider, &rec.model)
        } else {
            None
        };
        if let Some(reason) = demoted {
            gwlog!(
                "[slow] {} / {} 进入慢降级：{} → 后续请求排到同优先级队尾",
                rec.provider,
                rec.model,
                reason
            );
        }
    })
}

/// P1-2 慢自适应降级：把同一优先级里正在慢冷却的候选挪到**该优先级组的末尾**（**不删除**）。
///
/// 放在亲和（sticky）之后、熔断循环之前：慢家仍会排在最后被尝试；
/// 全慢时保持原顺序（反正都要试一遍，没必要打乱配置优先级）。
/// 只在本优先级组内后移 —— 不能让高优先级的慢家被压到低优先级供应商后面去。
#[cfg(test)]
fn apply_slow_demotion(
    app: &Shared,
    candidates: Vec<crate::router::Candidate>,
    model: &str,
    req_id: &str,
) -> Vec<crate::router::Candidate> {
    apply_slow_demotion_ex(app, candidates, model, req_id, None)
}

/// `protected`：已有会话亲和的**热主供应商**。慢降级只用于新会话/未绑定会话；
/// 已经绑定的主供应商即使带慢标记也留在原位，不能因为 3 条慢样本就把热缓存会话迁走。
/// 如果它真的不可用，会在候选循环里按熔断/失败路径走，由临时兜底顶上。
fn apply_slow_demotion_ex(
    app: &Shared,
    candidates: Vec<crate::router::Candidate>,
    model: &str,
    req_id: &str,
    protected: Option<&str>,
) -> Vec<crate::router::Candidate> {
    if candidates.len() < 2 || !app.cfg.slow_demote_enabled() {
        return candidates;
    }
    let mut out: Vec<crate::router::Candidate> = Vec::with_capacity(candidates.len());
    let mut slow_names: Vec<String> = Vec::new();
    let mut i = 0;
    while i < candidates.len() {
        // candidates 已按 priority 升序排好，同一优先级的是一段连续区间。
        let mut j = i + 1;
        while j < candidates.len() && candidates[j].priority == candidates[i].priority {
            j += 1;
        }
        let mut fast_g = Vec::new();
        let mut slow_g = Vec::new();
        for c in &candidates[i..j] {
            let pinned_warm = protected == Some(c.provider_id.as_str());
            if !pinned_warm && app.state.slow_is_demoted(&c.provider_id, model) {
                slow_g.push(c.clone());
            } else {
                fast_g.push(c.clone());
            }
        }
        if !slow_g.is_empty() && !fast_g.is_empty() {
            for c in &slow_g {
                if !slow_names.iter().any(|x| x == &c.provider_id) {
                    slow_names.push(c.provider_id.clone());
                }
            }
        }
        out.extend(fast_g);
        out.extend(slow_g);
        i = j;
    }
    if !slow_names.is_empty() {
        gwlog!(
            "[route] {req_id} {model}: 慢降级 → {} 排到同优先级队尾（其余候选先行，不删除）",
            slow_names.join("、")
        );
    }
    out
}

/// 缓存亲和重排（`/v1/messages` 与 `/v1/chat/completions` 共用）。
///
/// 顺序很关键：**先慢降级、后亲和**（旧的顺序相反，会把已绑定的主供应商移回队尾，
/// 于是 3 条慢样本就把整个热缓存会话永久迁走、此后 amd 再也回不来）。
///  - 新会话（无亲和键/无绑定）：照旧按慢降级排序，避开慢通道；
///  - 已有亲和的热主供应商：从慢降级里豁免，排第一（保护前缀缓存）；
///  - 临时兜底：只紧跟主供应商排第二——主供应商真不可用时顶上，恢复后天然回切。
fn reorder_candidates_with_affinity(
    app: &Shared,
    candidates: Vec<crate::router::Candidate>,
    conv_key: &str,
    model: &str,
    req_id: &str,
) -> Vec<crate::router::Candidate> {
    let hint = if conv_key.is_empty() {
        None
    } else {
        app.affinity.lookup_hint(conv_key)
    };
    let hint = match hint {
        Some(h) if candidates.iter().any(|c| c.provider_id == h.primary) => Some(h),
        Some(h) => {
            // 原主供应商不在候选里（配置删了/停用）：整条解绑，走正常路由。
            app.affinity.unbind(conv_key, &h.primary);
            None
        }
        None => None,
    };
    let protected = hint.as_ref().map(|h| h.primary.as_str());
    let mut ordered = apply_slow_demotion_ex(app, candidates, model, req_id, protected);
    let Some(hint) = hint else {
        return ordered;
    };
    let Some(pos) = ordered.iter().position(|c| c.provider_id == hint.primary) else {
        return ordered;
    };
    if pos > 0 {
        ordered.rotate_left(pos);
    }
    let kept_warm = app.cfg.slow_demote_enabled()
        && app.state.slow_is_demoted(&hint.primary, model);
    if pos > 0 || kept_warm {
        gwlog!(
            "[route] {req_id} {model}: 会话亲和 → {}（本次优先{}）",
            hint.primary,
            if kept_warm {
                "，热缓存主通道豁免慢降级"
            } else {
                ""
            }
        );
    }
    if let Some(fb) = hint.fallback.as_deref() {
        if fb != hint.primary {
            if let Some(rel) = ordered.iter().skip(1).position(|c| c.provider_id == fb) {
                let idx = rel + 1;
                if idx > 1 {
                    let c = ordered.remove(idx);
                    ordered.insert(1, c);
                    gwlog!(
                        "[route] {req_id} {model}: 临时兜底 {} 排在主通道 {} 之后（主通道恢复成功后自动回切）",
                        fb,
                        hint.primary
                    );
                }
            }
        }
    }
    ordered
}

/// 流式空闲超时：两次收到上游数据之间的间隔超过 `idle` 就切断流并返回错误。
///
/// 必须放在 `MeteredStream` 之内：错误会变成 `Err` 样本，记账那边记成 `fail`，
/// `slow_observer` 随即拿到一条 stall 样本。`idle == 0` 时不包它。
struct IdleTimeoutStream<S> {
    inner: S,
    idle: Duration,
    sleep: Pin<Box<tokio::time::Sleep>>,
    done: bool,
}

impl<S> IdleTimeoutStream<S> {
    fn new(inner: S, idle: Duration) -> Self {
        Self {
            inner,
            idle,
            sleep: Box::pin(tokio::time::sleep(idle)),
            done: false,
        }
    }
}

impl<S> Stream for IdleTimeoutStream<S>
where
    S: Stream<Item = Result<Bytes, reqwest::Error>> + Unpin,
{
    type Item = Result<Bytes, std::io::Error>;

    fn poll_next(
        mut self: Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        use std::task::Poll;
        if self.done {
            return Poll::Ready(None);
        }
        match Pin::new(&mut self.inner).poll_next(cx) {
            Poll::Ready(Some(Ok(chunk))) => {
                let idle = self.idle;
                self.sleep.as_mut().reset(tokio::time::Instant::now() + idle);
                Poll::Ready(Some(Ok(chunk)))
            }
            Poll::Ready(Some(Err(e))) => {
                self.done = true;
                Poll::Ready(Some(Err(std::io::Error::other(format!("上游流错误：{e}")))))
            }
            Poll::Ready(None) => {
                self.done = true;
                Poll::Ready(None)
            }
            Poll::Pending => {
                if self.sleep.as_mut().poll(cx).is_ready() {
                    self.done = true;
                    Poll::Ready(Some(Err(std::io::Error::new(
                        std::io::ErrorKind::TimedOut,
                        format!("上游流空闲超过 {:.1}s 未收到数据", self.idle.as_secs_f64()),
                    ))))
                } else {
                    Poll::Pending
                }
            }
        }
    }
}

/// 给上游字节流套上空闲超时（`idle_ms == 0` 表示关闭检测）。
fn idle_timeout_stream(
    resp: reqwest::Response,
    idle_ms: u64,
) -> Pin<Box<dyn Stream<Item = Result<Bytes, std::io::Error>> + Send>> {
    if idle_ms == 0 {
        Box::pin(
            resp.bytes_stream()
                .map(|r| r.map_err(|e| std::io::Error::other(format!("上游流错误：{e}")))),
        )
    } else {
        Box::pin(IdleTimeoutStream::new(
            resp.bytes_stream(),
            Duration::from_millis(idle_ms),
        ))
    }
}

/// 启动时用最近两天的用量记录给慢降级播种（仅当设置 `DSH_GATEWAY_SLOW_SEED` 才启用）。
///
/// 默认不走这里：历史数据可能已经过期或混入压测样本，回放会立刻把主力供应商排到队尾
/// 改道到久未验证的候选；按实时样本渐进降级更可控。
/// 只认 `status=ok` 的（读 ttfbMs/durMs/outTok）与 `stream=1 && status=fail` 的（按 stall）：
/// `aborted` 多为客户端提前断开，不播种，免得把用户取消错怪到供应商头上。
fn seed_slow_state(app: &Shared) {
    let rows = usage::recent_rows(2);
    let mut ok_rows = 0usize;
    let mut stall_rows = 0usize;
    for row in &rows {
        let provider = row.get("provider").and_then(Value::as_str).unwrap_or("");
        let model = row.get("model").and_then(Value::as_str).unwrap_or("");
        if provider.is_empty() || provider == "-" || provider == "(local)" || model.is_empty() {
            continue;
        }
        let status = row.get("status").and_then(Value::as_str).unwrap_or("");
        let stream = row.get("stream").and_then(Value::as_u64).unwrap_or(0) == 1;
        if status == "ok" {
            let ttfb = row.get("ttfbMs").and_then(Value::as_u64).unwrap_or(0);
            let out = row.get("outTok").and_then(Value::as_u64).unwrap_or(0);
            let dur = row.get("durMs").and_then(Value::as_u64).unwrap_or(0);
            // 落盘 inTok 是非缓存输入口径；总 prompt = inTok + cacheRead + cacheWrite。
            let prompt = row.get("inTok").and_then(Value::as_u64).unwrap_or(0)
                + row.get("cacheRead").and_then(Value::as_u64).unwrap_or(0)
                + row.get("cacheWrite").and_then(Value::as_u64).unwrap_or(0);
            let cost_factor =
                crate::state::prompt_cost_factor(prompt, app.cfg.prompt_cost_weight());
            app.state.slow_record(provider, model, ttfb, out, dur, false, cost_factor);
            ok_rows += 1;
        } else if status == "fail" && stream {
            app.state.slow_record_stall(provider, model);
            stall_rows += 1;
        }
    }
    let snap = app.state.slow_snapshot();
    if !snap.is_empty() {
        let names: Vec<String> = snap
            .iter()
            .filter_map(|s| {
                Some(format!(
                    "{} / {}（{}s）",
                    s["provider"].as_str()?,
                    s["model"].as_str()?,
                    s["cooldownSec"].as_u64()?
                ))
            })
            .collect();
        gwlog!(
            "[slow] 启动播种：读最近两日用量 {ok_rows} 条 ok、{stall_rows} 条流中断 → 当前慢降级 {}",
            names.join("、")
        );
    }
}

// ---------------- handlers ----------------

async fn health(AxState(app): AxState<Shared>) -> Response {
    let accounts = app.accounts.snapshot(&app.cfg.providers);
    // 规则 1 的运行期直连 host（对齐 Node proxyStatus().runtimeDirect）：
    // 排障时要能一眼看出"为什么某几家没走代理"，而不是让人去翻 app.log。
    let runtime_direct: Vec<String> = app
        .direct
        .lock()
        .map(|st| {
            let mut v: Vec<String> = st.hosts.keys().cloned().collect();
            v.sort();
            v
        })
        .unwrap_or_default();
    // ⚠ 这里必须报**引擎实际采用**的代理，而不是配置里写的那个：
    // 配置写了 7890 但启动探测判定不可达时，引擎是直连的。若仍报 enabled:true，
    // 界面会显示"走代理"而请求实际直连，排障时与日志互相矛盾。
    let proxy = match app.proxy_url.as_deref().filter(|_| app.proxy_on) {
        Some(u) => json!({
            "enabled": true,
            "url": mask_proxy(u),
            "runtimeDirect": if runtime_direct.is_empty() { Value::Null } else { json!(runtime_direct) },
        }),
        None => json!({ "enabled": false, "runtimeDirect": Value::Null }),
    };
    // egress：Node 版这里回 outletStatus()（多出口轮换状态）。Rust 版只支持单出口
    // （proxy.url），没有 outlets 列表也没有 outletCooldown —— 但字段**必须存在**：
    // dashboard.js:355 的 doResetCooldowns 会读 `cleared.egress`，缺字段会显示 undefined。
    //
    // ⚠ 形状必须与 Node 一致：{count, active, cooling[]}。
    // ⚠ `active` 必须已脱敏 —— /health 免鉴权，本机任意进程都能读；Node 曾漏掩 outletStatus().active，
    //   配 `http://user:SuperSecret123@…` 时明文口令直接外泄（见 model-gateway.mjs maskOutletUrl 注释）。
    // ⚠ 只能报**实际生效**的出口：启动时若代理探测失败，我们会降级直连（`proxy_on=false`），
    //   此时再回配置里的 proxy.url 就是谎报（面板会显示"已走代理"，而请求其实直连）。
    let egress_active = if app.proxy_on {
        app.proxy_url.as_deref().map(mask_proxy)
    } else {
        None
    };
    let egress = json!({
        "count": if egress_active.is_some() { 1 } else { 0 },
        "active": egress_active,
        "cooling": [],
    });
    let (gl, gt, gr) = app.state.guard_counts();
    // 多地址（baseURLs）的运行期状态：哪几家配了多个接入点、当前哪个在用、哪些在冷却。
    // 只报配了多地址的 —— 单地址的家报出来只是噪声，而这里每 2s 被 dashboard 拉一次。
    let mut bases: Vec<Value> = Vec::new();
    for p in &app.cfg.providers {
        let urls = p.base_urls();
        if urls.len() < 2 {
            continue;
        }
        let usable = app.state.usable_base_count(&p.id, &urls);
        // 报**下次请求真的会用**的地址，而不是数组第一项：
        // 第一项正在冷却时仍报它，排障的人会以为"明明在用首选"却看到失败日志。
        let active = urls
            .iter()
            .find(|u| app.state.base_usable(&p.id, u))
            .or_else(|| urls.first());
        bases.push(json!({
            "provider": p.id,
            "count": urls.len(),
            "usable": usable,
            "active": active,
            "details": app.state.base_snapshot(&p.id, &urls),
        }));
    }
    let loop_on = app.cfg.guard_enabled(crate::config::GuardKind::LoopGuard);
    let tool_on = app.cfg.guard_enabled(crate::config::GuardKind::ToolLoop);
    let roomy_on = app.cfg.guard_enabled(crate::config::GuardKind::Roomy);
    json_resp(
        StatusCode::OK,
        &json!({
            "ok": true,
            "engine": "rust",
            "version": env!("CARGO_PKG_VERSION"),
            // 实际监听端口（main 里 --port 会覆盖配置，所以 effective_port 才是真值）。
            // 界面的「客户端接入」与排障都靠它，早先 /health 漏了这个字段 → `$h.port` 恒为空。
            "port": app.cfg.effective_port(),
            "uptimeSec": app.state.started_at.elapsed().as_secs(),
            "providers": app.cfg.providers_for_model().len(),
            "accounts": accounts,
            "modelBreaker": app.state.breaker_snapshot(),
            // 慢自适应降级：当前慢冷却中的 (provider, model) 条目与开关状态。
            "slow": app.state.slow_snapshot(),
            "slowDemote": app.cfg.slow_demote_enabled(),
            // P2-3：prompt 长度感知的成本权重（缺省 0.5；0 = 关闭，首字阈值固定 25s）。
            "promptCostWeight": app.cfg.prompt_cost_weight(),
            "proxy": proxy,
            "egress": egress,
            // 配了多个 baseURL 的供应商：地址数、可用数、当前用的、逐个状态。
            // 没配多地址时是空数组 —— 界面据此决定要不要显示这一段。
            "baseURLs": bases,
            "usage": usage::totals(),
            // 三项防护的运行期计数 + 是否开启。
            // ⚠ 界面把「关闭」和「开着但 0 次」画成两种状态（dashboard.js renderGuards），
            //   所以 `enabled` 必须如实反映配置，不能恒为 false 让用户以为功能坏了。
            "guards": {
                "loopGuard": gl,
                "toolLoop": gt,
                "roomy": gr,
                "enabled": {
                    "loopGuard": loop_on,
                    "toolLoop": tool_on,
                    "roomy": roomy_on,
                    "roomyLearn": app.cfg.roomy_learn_enabled(),
                }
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
    // 地址级冷却单独统计：界面把它显示在「出口」那一栏，混进「模型」会报出对不上的数字。
    let egress = app.state.reset_bases();
    // 慢降级也要一起清，否则界面上「恢复」了但候选仍被排到队尾。
    let slow = app.state.slow_reset();
    gwlog!(
        "[reset] 一键恢复：清空账户冷却 {accounts} 条、模型熔断 {breakers} 个、地址冷却 {egress} 条、慢降级 {slow} 条"
    );
    json_resp(
        StatusCode::OK,
        // 形状对齐 Node 的 resetAllCooldowns() 返回值（accounts/modelAccounts/providers/models/notOffered/egress）。
        // Rust 版只有账户级冷却、模型熔断、地址冷却三张表，其余恒为 0 —— 但键必须在，
        // dashboard.js:350-355 对所有键无条件 `Number(c[k] || 0)` 后按 >0 回显。
        &json!({
            "ok": true,
            "cleared": {
                "accounts": accounts,
                "modelAccounts": 0,
                "providers": 0,
                "models": breakers,
                "notOffered": 0,
                "egress": egress,
                "slow": slow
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
            // 上下文窗口 / 输出上限必须透出：客户端（DSH 等）的「上下文占用百分比」
            // 分母就取这里的 `contextWindow`，取不到就回落自家默认值（DSH 是 1e6），
            // 于是 262144 的模型也按 1M 算百分比 —— 界面上的百分比必然偏小。
            // 键名对齐 DSH `model-info` 的 capacity() 探测顺序：contextWindow 优先，
            // 再兼容 context_length / max_input_tokens 两种常见别名。
            if let Some(cap) = model_capacity(p, &name) {
                if let Some(cw) = cap.0 {
                    row["contextWindow"] = json!(cw);
                    row["context_length"] = json!(cw);
                    row["max_input_tokens"] = json!(cw);
                }
                if let Some(mt) = cap.1 {
                    row["maxTokens"] = json!(mt);
                    row["max_output_tokens"] = json!(mt);
                }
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

/// 某逻辑模型在某家供应商上声明的容量 `(上下文窗口, 输出上限)`。
///
/// 取**第一条有值**的声明，不能 `find()` 后直接取字段 —— 同一逻辑名在
/// 一家的 models 数组里可能出现多次（上游 ID 不同、能力声明只写在其中一条），
/// 取到没写的那条等于没取。与 `roomy_order` 的取法保持一致。
fn model_capacity(p: &crate::config::Provider, logical: &str) -> Option<(Option<u64>, Option<u64>)> {
    let mut cw = None;
    let mut mt = None;
    for e in crate::models::model_entries(p) {
        if e.logical != logical {
            continue;
        }
        if cw.is_none() {
            cw = e.context_window;
        }
        if mt.is_none() {
            mt = e.max_tokens;
        }
        if cw.is_some() && mt.is_some() {
            break;
        }
    }
    if cw.is_none() && mt.is_none() {
        None
    } else {
        Some((cw, mt))
    }
}

/// POST /v1/chat/completions 与 /v1/responses —— 原样转发（OpenAI 协议）。
async fn chat(AxState(app): AxState<Shared>, headers: HeaderMap, uri: axum::http::Uri, body: Body) -> Response {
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
    // `/v1/responses` 也走这个 handler，但两条线的请求体形状不同（`input` vs `messages`），
    // 死循环判定与 usage 记账都得按真实入口区分 —— 不能一律当 chat。
    let path = if uri.path().starts_with("/v1/responses") {
        "/responses"
    } else {
        "/chat/completions"
    };
    let req_id = crate::log::next_req_id();
    let shape = ReqShape::of(&req_body);
    gwlog!(
        "[req] {req_id} POST {path} {} stream={} {}",
        req_body.get("model").and_then(Value::as_str).unwrap_or(""),
        req_body.get("stream").and_then(Value::as_bool).unwrap_or(false) as u8,
        shape.render()
    );
    forward_openai(&app, &headers, req_body, path, req_id).await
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
    let req_id = crate::log::next_req_id();
    let shape = ReqShape::of(&body);
    gwlog!(
        "[req] {req_id} POST /messages {model} stream={} {}",
        stream as u8,
        shape.render()
    );

    let mut candidates = candidates_for(&app.cfg, &model, body_has_image(&body));
    // ③ roomy：装不下这次请求的候选排到最后（不删除）。
    if app.cfg.guard_enabled(crate::config::GuardKind::Roomy) {
        if let Some((order, est, moved)) = roomy_order(&app.cfg, &candidates, &model, &body) {
            candidates = order;
            app.state.bump_guard(crate::config::GuardKind::Roomy);
            gwlog!(
                "[route] {req_id} {model}: 约 {est} tokens，装不下的候选排到最后：{}（不删除 —— 全都失败时仍会轮到它们）",
                moved.join("、")
            );
        }
    }
    // ④+④.5 缓存亲和与慢自适应降级（顺序：先慢降级、后亲和）。
    //   · 新会话：慢候选排到同优先级队尾，先试健康通道；
    //   · 已有亲和的会话：主供应商是热缓存所在，豁免慢降级并排第一；
    //     慢降级只影响新会话/未绑定会话，不再把已绑定会话迁走；
    //   · 临时兜底（主供应商失败时顶上成功的那家）只排第二，主恢复后自动回切。
    //   ⚠ 必须在 roomy **之后**：roomy 是"装不下的靠后"，亲和是"装得下的里挑上次那家"。
    let conv_key = crate::affinity::conversation_key("anthropic-messages", &body);
    candidates = reorder_candidates_with_affinity(&app, candidates, &conv_key, &model, &req_id);
    // ② toolLoop：Anthropic 协议进来了同样的死循环也要拦。
    //   这里用 "anthropic-messages" 口径 —— 调用/结果藏在 content 的 tool_use/tool_result 块里。
    if app.cfg.guard_enabled(crate::config::GuardKind::ToolLoop) {
        if let Some(info) = crate::guards::detect_tool_loop(&body, "anthropic-messages") {
            let text = crate::guards::tool_loop_notice(&info);
            app.state.bump_guard(crate::config::GuardKind::ToolLoop);
            gwlog!(
                "[loop] {model}: 工具死循环 —— 连续 {} 轮相同调用（{}）→ 本地作答，不发给任何上游",
                info.repeats,
                info.names.join("、")
            );
            let mut rec = usage::Record::new(model.clone(), "(local)", "/messages").with_req(&req_id);
            rec.stream = stream;
            rec.out_tok = crate::guards::rough_tokens(&Value::String(text.clone())) as u64;
            usage::record(&rec);
            if stream {
                return sse_response(crate::guards::local_sse(
                    "anthropic-messages",
                    &model,
                    &text,
                ));
            }
            return json_resp(
                StatusCode::OK,
                &crate::guards::local_whole_body("anthropic-messages", &model, &text),
            );
        }
    }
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

        // 每请求换号上限：账户再多，一次请求最多试前 8 个（MAX_ACCOUNT_SWITCHES）。
        if creds.len() > crate::accounts::MAX_ACCOUNT_SWITCHES {
            gwlog!(
                "[call] {req_id} {model} {} 账户 {} 个，本请求只试前 {} 个（换号上限）",
                provider.id,
                creds.len(),
                crate::accounts::MAX_ACCOUNT_SWITCHES
            );
            creds.truncate(crate::accounts::MAX_ACCOUNT_SWITCHES);
        }

        let mut resp_opt: Option<axum::response::Response> = None;
        let mut account_err: Option<(StatusCode, String)> = None;
        for cred in &creds {
            let started = Instant::now();
            let result = if is_openai {
                forward_anthropic_via_openai(
                    &app,
                    &provider,
                    cred,
                    &model,
                    &cand.upstream_model,
                    &body,
                    stream,
                    &req_id,
                )
                .await
            } else {
                forward_anthropic_passthrough(
                    &app,
                    &provider,
                    cred,
                    &headers,
                    &model,
                    &body,
                    stream,
                    &req_id,
                )
                .await
            };
            match result {
                Ok(resp) => {
                    app.state.record_success(&provider.id, &model);
                    // sticky：主供应商成功则刷新并清除临时兜底（回切）；若别家兜底成功，
                    // record_success 只记临时兜底，不会覆盖原主供应商。
                    if !conv_key.is_empty() {
                        app.affinity.record_success(&conv_key, &provider.id);
                    }
                    gwlog!(
                        "[call] {req_id} {model} {} status=ok stream={} dur={}ms cred={}",
                        provider.id,
                        stream as u8,
                        started.elapsed().as_millis(),
                        cred.account_id
                    );
                    resp_opt = Some(resp);
                    break;
                }
                Err((status, msg)) => {
                    // 11128 渠道指纹拦截：与 Key 无关，绝不冷却账户/记熔断；记进 wb_blocked，
                    // 后续请求自动改用中性 system（见 scrub_workbuddy_body）。
                    if is_workbuddy(&provider) && crate::quirks::is_channel_block(status.as_u16(), &msg) {
                        if let Ok(mut s) = app.wb_blocked.lock() {
                            s.insert(provider.id.clone(), std::time::Instant::now());
                        }
                        // 第一次撞上就地重试一次（整段 system 换中性文本），不让用户看见这次失败；
                        // 同一进程内每家只兜一次，避免「每次请求都多打一发上游」。
                        let first = app
                            .wb_retried_after_block
                            .lock()
                            .map(|mut s| s.insert(provider.id.clone()))
                            .unwrap_or(false);
                        let mut p2 = body.clone();
                        let replaced = first && crate::quirks::neutralize_system(&mut p2);
                        if replaced {
                            gwlog!(
                                "[call] {req_id} {model} {} 命中渠道拦截 11-128 → 中性 system 原地重试",
                                provider.id
                            );
                            let retry = if is_openai {
                                forward_anthropic_via_openai(
                                    &app,
                                    &provider,
                                    cred,
                                    &model,
                                    &cand.upstream_model,
                                    &p2,
                                    stream,
                                    &req_id,
                                )
                                .await
                            } else {
                                forward_anthropic_passthrough(
                                    &app,
                                    &provider,
                                    cred,
                                    &headers,
                                    &model,
                                    &p2,
                                    stream,
                                    &req_id,
                                )
                                .await
                            };
                            if let Ok(resp) = retry {
                                app.state.record_success(&provider.id, &model);
                                if !conv_key.is_empty() {
                                    app.affinity.record_success(&conv_key, &provider.id);
                                }
                                gwlog!(
                                    "[call] {req_id} {model} {} 中性 system 重试成功 dur={}ms",
                                    provider.id,
                                    started.elapsed().as_millis()
                                );
                                resp_opt = Some(resp);
                                break;
                            }
                        }
                        gwlog!(
                            "[call] {req_id} {model} {} 命中渠道拦截 11-128（后续请求改用中性 system）",
                            provider.id
                        );
                        last_err = Some((status, msg));
                        continue;
                    }
                    if let Some(st) = account_failure_state(status) {
                        // 账户级失败：只冷静这一把 Key，换下一个账户重试。
                        // 不能记供应商熔断 —— 否则一把坏 Key 会把整家关进熔断，好 Key 也一起废。
                        if cred.account_id != "lane" {
                            app.accounts
                                .mark_cooldown(&provider.id, &cred.account_id, st, &msg);
                        }
                        gwlog!(
                            "[call] {req_id} {model} {} 账户 {} 进入冷却({st}) dur={}ms err={}",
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
                        "[call] {req_id} {model} {} status={} dur={}ms err={}",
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
        // 这家整体失败（含所有账户冷却）：保留原主供应商绑定等待恢复回切；
        // note_failure 只清掉"失败的是临时兜底"的标记，不会把主绑定解掉。
        if !conv_key.is_empty() {
            app.affinity.note_failure(&conv_key, &provider.id);
        }
        if let Some(e) = account_err {
            gwlog!(
                "[call] {req_id} {model} {} 所有账户都失败（最后一个 {}）",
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

/// 这家是不是 WorkBuddy 车道（凭据靠桌面端加密文件提供，不是普通 apiKey）。
fn is_workbuddy(provider: &crate::config::Provider) -> bool {
    provider
        .auth
        .as_deref()
        .map(|a| a.eq_ignore_ascii_case("workbuddy"))
        .unwrap_or(false)
        || provider.id.eq_ignore_ascii_case("workbuddy")
}

/// 上游是不是「只吃流式」。
///
/// 两种情况都算：
/// - 供应商显式配了 `force-stream`（给其它同类上游留的开关）；
/// - workbuddy 车道 —— WorkBuddy 5.13 起服务端硬性拒绝非流式，
///   回 `400 {"code":11101,"msg":"Non-stream chat request is currently not supported"}`。
///   官方客户端本身就一直发 `stream: true`，所以这条不再需要用户手工配 quirks。
fn must_stream(provider: &crate::config::Provider) -> bool {
    provider.has_quirk("force-stream") || is_workbuddy(provider)
}

/// WorkBuddy 出站前的请求体改写（身份句 + 提示词句式指纹 + 品牌词）。
///
/// ⚠ 必须**三条路径全都调**（`forward_anthropic_via_openai` / `forward_anthropic_passthrough`
/// / `forward_openai`）。2026-12-09 实测：只在翻译路径调，OpenAI 原生路径与 Anthropic 直通
/// 路径上连身份句改写都是死的 —— 这正是"同一判定两处实现、改一处漏一处"的老问题。
///
/// 两个层次：
/// 1. **精准改写**：已知指纹逐句替换（成本低、语义损失最小）；
/// 2. **兜底**：这家曾经 11128 过（`wb_blocked`）就整段 system 换中性文本。
///    上游是猫鼠游戏 —— 指纹句换了我们没跟上时，第 1 层会失效，
///    但一旦被拦过就会被记进 `wb_blocked`，下次请求自动走第 2 层，不会一直失败。
fn scrub_workbuddy_body(app: &Shared, provider: &crate::config::Provider, body: &mut Value) -> usize {
    if !is_workbuddy(provider) {
        return 0;
    }
    let all_roles = matches!(
        provider.extra.get("identityScrub").and_then(Value::as_str),
        Some(v) if v.eq_ignore_ascii_case("all")
    );
    let hits = crate::quirks::rewrite_identity_scoped(body, all_roles);
    if hits > 0 {
        gwlog!(
            "workbuddy 渠道身份改写：{hits} 处宿主身份句/句式指纹已替换{}",
            if all_roles { "（全角色）" } else { "" }
        );
    }
    let blocked = app
        .wb_blocked
        .lock()
        .map(|s| wb_blocked_recent(&s, &provider.id))
        .unwrap_or(false);
    if blocked && crate::quirks::neutralize_system(body) {
        gwlog!(
            "workbuddy 渠道 {}：曾命中 11128，本次直接用中性 system（指纹兜底）",
            provider.id
        );
    }
    hits
}

/// 把 workbuddy 账户解析成「可用的 Bearer token + 整套身份头」。
///
/// 凭据来源是该账户配置的 `authFile`（桌面端加密文档）；解封/刷新在
/// `workbuddy` 模块里完成。失败时返回可诊断的字符串，由调用方决定是否冷却该账户。
async fn workbuddy_auth(
    app: &Shared,
    provider: &crate::config::Provider,
    cred: &crate::accounts::Credential,
    model: &str,
) -> Result<(String, Vec<(String, String)>), String> {
    let auth_file = provider
        .accounts
        .iter()
        .find(|a| a.id.as_deref() == Some(cred.account_id.as_str()))
        .or_else(|| provider.accounts.first())
        .and_then(|a| a.auth_file.clone())
        .ok_or_else(|| {
            format!(
                "workbuddy#{}：账户配置里没有 authFile，也没有 apiKey（桌面凭据读不到）",
                cred.account_id
            )
        })?;
    let base = provider.base_url.clone().unwrap_or_default();
    let c = crate::workbuddy::resolve(
        app.client_for_url(&base),
        &provider.id,
        &cred.account_id,
        &auth_file,
        &base,
    )
    .await?;
    let headers = crate::workbuddy::request_headers(provider, &c, model);
    Ok((c.access_token, headers))
}

/// Anthropic 客户端 → OpenAI 上游。
async fn forward_anthropic_via_openai(
    app: &Shared,
    provider: &crate::config::Provider,
    cred: &crate::accounts::Credential,
    logical_model: &str,
    upstream_model: &str,
    body: &Value,
    want_stream: bool,
    req_id: &str,
) -> Result<Response, (StatusCode, String)> {
    // WorkBuddy 的 Key 不是配置里那个空字符串，而是从桌面凭据解出来的 accessToken；
    // 解封失败要当成账户级失败交给上层冷却，不能带着空 Key 去撞上游。
    let (api_key, wb_headers): (String, Vec<(String, String)>) = if is_workbuddy(provider) {
        workbuddy_auth(app, provider, cred, upstream_model)
            .await
            .map_err(|e| (StatusCode::SERVICE_UNAVAILABLE, e))?
    } else {
        (cred.value.clone(), Vec::new())
    };
    let api_key = api_key.as_str();
    // 记账用的起跑时刻：流式靠 MeteredStream 自己算，非流式要在这里取。
    let started = Instant::now();
    let mut oa = translate::anthropic_to_openai_request(body)
        .map_err(|e| (StatusCode::BAD_REQUEST, e))?;
    oa["model"] = json!(upstream_model);
    // `force-stream`：上游只接受流式（WorkBuddy 回 11101 "Non-stream chat request is
    // currently not supported"）。客户端要非流式时，我们仍然按流式发车，回来再聚合。
    // WorkBuddy 5.13 起服务端硬性拒绝非流式（`400 code:11101 Non-stream chat request is
    // currently not supported`），这条不再等用户配 `force-stream`：workbuddy 车道一律按
    // 流式发车，客户端要非流式时回来再聚合。
    let force_stream = must_stream(provider);
    if want_stream || force_stream {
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

    scrub_workbuddy_body(app, provider, &mut oa);

    // 多地址：优先用当前健康的那个（pick_base 内部处理冷却与全坏兜底）。
    let (picked, switched_from) = app.pick_base(provider);
    if let Some(from) = &switched_from {
        gwlog!(
            "{}：首选地址 {} 暂不可用 → 改用 {}",
            provider.id,
            from,
            picked
        );
    }
    let base = upstream_base(&picked);
    if base.is_empty() {
        return Err((
            StatusCode::BAD_REQUEST,
            format!("provider {} 缺少 baseURL", provider.id),
        ));
    }
    let lane = crate::freebuff_client::Lane::matches(provider);
    let url = if lane {
        // Freebuff 的路径前缀是 /api/v1，不是 /v1
        format!(
            "{}{}",
            freebuff::host_of(&picked),
            freebuff::api_path("/chat/completions")
        )
    } else {
        format!("{base}/chat/completions")
    };

    let empty_inbound = std::collections::BTreeMap::new();
    let (payload, hdrs): (Value, Vec<(String, String)>) = if lane {
        // Freebuff：最后一公里装饰（注入 metadata + 设备签名 + 精确头集合）
        let decorated = crate::freebuff_client::decorate(
            provider,
            app.client_for_url(&url),
            "/chat/completions",
            &oa,
        )
        .await
        .map_err(|e| (StatusCode::SERVICE_UNAVAILABLE, e))?;
        (decorated.body, decorated.headers)
    } else {
        // WorkBuddy 不认 profile 那套头（带上 `claude-cli` UA / `anthropic-beta` /
        // `x-api-key` 会被网关当成第三方客户端，回 `401 {"message":"not_found"}`），
        // 只用它自己的身份头。
        let mut hs: Vec<(String, String)> = if is_workbuddy(provider) {
            Vec::new()
        } else {
            upstream_request_headers(&empty_inbound, api_key, &app.cfg, provider, false)
                .into_iter()
                .collect()
        };
        hs.extend(crate::quirks::static_provider_headers(&provider.id).into_iter().map(|(k, v)| (k.to_string(), v)));
        if provider.effective_profile(&app.cfg) == "opencode" {
            // 缺 session 头时上游直接 400 MissingSessionID（opencode 的网关
            // 靠它做会话粘性），必须在发车前补齐。
            hs.extend(
                crate::headers::opencode_lane_headers(&oa)
                    .into_iter()
                    .map(|(k, v)| (k.to_string(), v)),
            );
        }
        // WorkBuddy 的身份头必须覆盖上面的通用头（origin/referer/x-product/UA/会话 id）
        merge_headers(&mut hs, &wb_headers);
        (oa.clone(), hs)
    };

    // P1-1 分阶段超时：这里只等「首字」（拿到上游响应头 2xx/4xx/5xx 都算到）。
    // 旧逻辑把整次调用（含长时间生成与读完整响应体）都压在一个 timeout 下，
    // 正常但慢的生成会被误杀成「超时」，再被熔断放大成整家不可用。
    let ttfb = Duration::from_millis(provider.effective_ttfb_ms());
    let budget = Duration::from_millis(provider.effective_budget_ms(&app.cfg));
    if std::env::var("DSH_GATEWAY_DEBUG_BODY").is_ok() {
        gwlog!(
            "[debug] {} POST {} body={}",
            provider.id,
            url,
            truncate(&payload.to_string(), 600)
        );
    }
    let resp = tokio::time::timeout(
        ttfb,
        app.send_resilient(&provider.id, &url, |c| {
            let b = c.post(&url).json(&payload);
            apply_upstream_headers(b, hdrs.clone())
        }),
    )
    .await
    .map_err(|_| {
        // 首字超时：这条地址大概率不通，记一次地址级失败（连续 2 次才进冷却）。
        let msg = format!("{} 首字超时（>{:.1}s）", provider.id, ttfb.as_secs_f64());
        app.state
            .base_record_failure(&provider.id, &picked, "超时", false);
        if let Some(reason) = app.state.slow_record_stall(&provider.id, logical_model) {
            gwlog!(
                "[slow] {} / {} 进入慢降级：{} → 后续请求排到同优先级队尾",
                provider.id,
                logical_model,
                reason
            );
        }
        (StatusCode::GATEWAY_TIMEOUT, msg)
    })?
    .map_err(|e| {
        app.state
            .base_record_failure(&provider.id, &picked, &e.to_string(), false);
        (StatusCode::BAD_GATEWAY, format!("{} 连接失败：{e}", provider.id))
    })?;

    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        // 429：这个地址被限流，换地址通常立刻有用 → 直接记地址级冷却。
        if status.as_u16() == 429 {
            app.state
                .base_record_failure(&provider.id, &picked, "429 限流", true);
        }
        return Err((
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
            format!(
                "upstream {} {}",
                provider.id,
                truncate(&text, 400)
            ),
        ));
    }
    app.state.base_record_success(&provider.id, &picked);

    if want_stream {
        let mut meter = usage::Record::new(
            logical_model.to_string(),
            provider.id.clone(),
            "/messages",
        )
        .with_req(req_id)
        .with_observer(slow_observer(app));
        // 「方式」列读的就是这个字段：不置 true，流式请求会全部显示成非流式。
        meter.stream = true;
        Ok(anthropic_stream_response(
            resp,
            logical_model,
            meter,
            Some(app.clone()),
            started,
        ))
    } else {
        let ctype = resp
            .headers()
            .get(header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string();
        let header_ms = started.elapsed().as_millis() as u64;
        // 非流式整包总预算：从发车到读完整个响应体（流式则由空闲超时兜底）。
        let remaining = budget.saturating_sub(started.elapsed());
        let text = match tokio::time::timeout(remaining, resp.text()).await {
            Ok(Ok(t)) => t,
            Ok(Err(e)) => {
                return Err((StatusCode::BAD_GATEWAY, format!("读上游响应失败：{e}")));
            }
            Err(_) => {
                let msg = format!(
                    "{} 非流式总时长超时（>{}s）",
                    provider.id,
                    budget.as_secs()
                );
                app.state
                    .base_record_failure(&provider.id, &picked, "超时", false);
                if let Some(reason) = app.state.slow_record_stall(&provider.id, logical_model) {
                    gwlog!(
                        "[slow] {} / {} 进入慢降级：{} → 后续请求排到同优先级队尾",
                        provider.id,
                        logical_model,
                        reason
                    );
                }
                return Err((StatusCode::GATEWAY_TIMEOUT, msg));
            }
        };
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
        let mut rec = usage::Record::new(logical_model.to_string(), provider.id.clone(), "/messages")
            .with_req(req_id)
            .with_observer(slow_observer(app));
        rec.dur_ms = started.elapsed().as_millis() as u64;
        rec.ttfb_ms = header_ms;
        // P2-2：非流式没有「后续 chunk」，末块时刻 = 整包读完时刻（= dur_ms）。
        rec.last_chunk_ms = rec.dur_ms;
        // 记账要用**上游原始** usage：翻译成 Anthropic 形状后 `input_tokens` 已经含缓存，
        // 再按 Anthropic 语义（不减）记一遍，`cache_read` 会被重复计入，输入 token 虚高
        // （实测 158+128 记成 286，而上游 prompt_tokens 本来就是 158）。
        let usage_src = json_in
            .get("usage")
            .cloned()
            .or_else(|| out.get("usage").cloned());
        if let Some(u) = usage_src.as_ref() {
            rec.absorb_usage(u);
        }
        usage::record(&rec);
        Ok(json_resp(StatusCode::OK, &out))
    }
}

fn truncate(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

/// 一次请求的体量与形状，写进 `[req]` 行。
///
/// 为什么要有这一行：日志页以前只有一行 `[call] <模型> <供应商> status=ok`，
/// 用户看不出「这次带了几条消息、几个工具、多长的上下文、限额多少」——
/// 而排查「为什么被上游拒 / 为什么很慢」恰恰全靠这几个数。
///
/// 这里**只统计不记录正文**：日志可能被分享出去，正文里有用户代码与密钥。
struct ReqShape {
    msgs: usize,
    tools: usize,
    /// 粗略 token 估算（护栏用的同一套算法，字符串长度 / 4）
    rough: usize,
    /// 请求里的 `max_tokens` / `max_output_tokens`，没写就是 None
    max_tokens: Option<u64>,
    image: bool,
}

impl ReqShape {
    /// 同时认三种请求体：
    ///   · OpenAI chat —— `messages[]` + `tools[]`
    ///   · OpenAI responses —— `input`（字符串或数组）+ `max_output_tokens`
    ///   · Anthropic —— `messages[]` + `tools[]` + `system`（顶层字段，不在 messages 里）
    fn of(body: &Value) -> Self {
        let msgs = match body.get("messages") {
            Some(Value::Array(a)) => a.len(),
            // responses 的 input 可以是纯字符串，按 1 条算
            _ => match body.get("input") {
                Some(Value::Array(a)) => a.len(),
                Some(_) => 1,
                None => 0,
            },
        };
        let tools = body
            .get("tools")
            .and_then(Value::as_array)
            .map(|a| a.len())
            .unwrap_or(0);
        let max_tokens = body
            .get("max_tokens")
            .or_else(|| body.get("max_completion_tokens"))
            .or_else(|| body.get("max_output_tokens"))
            .and_then(Value::as_u64);
        Self {
            msgs,
            tools,
            rough: crate::guards::rough_tokens(body),
            max_tokens,
            // 两套形状的图片判定入口不同，这里统一到「四种常见写法里有没有 image 块」
            image: body_has_image(body) || body_has_image_openai(body),
        }
    }

    fn render(&self) -> String {
        let mt = match self.max_tokens {
            Some(n) => format!(" max_tokens={n}"),
            None => String::new(),
        };
        // 超过 1000 就折成 "4k" —— 日志行要短，一眼能看完
        let rough = if self.rough > 1000 {
            format!("{}k", self.rough / 1000)
        } else {
            self.rough.to_string()
        };
        format!(
            "msgs={} tools={} ~{rough}tok{mt}{}",
            self.msgs,
            self.tools,
            if self.image { " image=1" } else { "" }
        )
    }
}


/// 把上游 OpenAI SSE 流包成 Anthropic SSE 响应。
///
/// `meter` 为旁路记账器：它**只读不改**字节，翻译逻辑看到的仍是原始 SSE。
/// 之所以包在翻译之前而不是之后：上游带 `include_usage`，用量分片在
/// OpenAI 格式里；翻译后 Anthropic 帧的 usage 语义已被改写，还得再反解一次。
/// 把上游 OpenAI SSE 流翻译成 Anthropic SSE 流。
///
/// `guard`：非空时在外层再包一层环守卫。**必须包在翻译器外面** —— 翻译器逐帧吐
/// Anthropic 事件，而环守卫要看的是上游原始帧里的正文增量；顺序反了就看不到增量。
fn anthropic_stream_response(
    resp: reqwest::Response,
    model: &str,
    meter: usage::Record,
    guard: Option<Shared>,
    started: Instant,
) -> Response {
    let mut tr = AnthropicStream::new(model);
    let model_owned = model.to_string();
    let want_guard = guard
        .as_ref()
        .map(|a| a.cfg.guard_enabled(crate::config::GuardKind::LoopGuard))
        .unwrap_or(false);
    let armed = guard.clone();
    let raw = resp.bytes_stream().map(move |chunk| {
        let chunk = match chunk {
            Ok(c) => c,
            Err(_) => return Err(std::io::Error::other("upstream stream error")),
        };
        Ok::<Bytes, std::io::Error>(chunk)
    });
    // Box::pin 是为了拿到 Unpin —— reqwest 的 bytes_stream 不保证 Unpin，
    // 而 MeteredStream 要靠 Pin::new(&mut inner) 转发。
    let raw: Pin<Box<dyn Stream<Item = Result<Bytes, std::io::Error>> + Send>> = Box::pin(raw);

    // 环守卫包在**最内层**（贴着上游原始帧），MeteredStream 再包在它外面。
    // 这样 `finish_ok()` 仍是具体类型上的方法，不会被类型擦除掉；
    // 环守卫补的收尾帧里没有 usage 字段，不会干扰记账嗅探。
    let guarded: Pin<Box<dyn Stream<Item = Result<Bytes, std::io::Error>> + Send>> = if want_guard {
        let mut gs = crate::guards::LoopGuardStream::new(raw, "anthropic-messages");
        if let Some(a) = armed {
            let who = model_owned.clone();
            gs = gs.on_trip(move |msg| {
                a.state.bump_guard(crate::config::GuardKind::LoopGuard);
                gwlog!("[loop] {who}: 检测到重复 → 已切断并停止拉取上游：{msg}");
            });
        }
        Box::pin(gs)
    } else {
        raw
    };

    let mut stream = usage::MeteredStream::new(guarded, meter).with_start(started);
    // unfold 里要 `stream.finish_ok()` —— 直接把它作为状态带着走，不要先 move 进不可变绑定。
    let body_stream = futures_util::stream::unfold(
        (stream, tr, String::new(), false),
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
                    if std::env::var_os("DSH_GATEWAY_DEBUG_SSE").is_some() {
                        gwlog!("[sse] {:?}", line);
                    }
                    if let Some(rest) = line.strip_prefix("data:") {
                        let data = rest.trim();
                        if data == "[DONE]" {
                            let tail = tr.finish();
                            // 语义上流已正常收尾：显式记账，否则 Drop 会记成 aborted。
                            stream.finish_ok();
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
    cred: &crate::accounts::Credential,
    headers: &HeaderMap,
    logical_model: &str,
    body: &Value,
    want_stream: bool,
    req_id: &str,
) -> Result<Response, (StatusCode, String)> {
    let started = Instant::now();
    let (api_key, wb_headers): (String, Vec<(String, String)>) = if is_workbuddy(provider) {
        workbuddy_auth(app, provider, cred, logical_model)
            .await
            .map_err(|e| (StatusCode::SERVICE_UNAVAILABLE, e))?
    } else {
        (cred.value.clone(), Vec::new())
    };
    let api_key = api_key.as_str();
    // 多地址：与 OpenAI 路径同一套选路逻辑，保证两条协议的换址行为一致。
    let (picked, switched_from) = app.pick_base(provider);
    if let Some(from) = &switched_from {
        gwlog!(
            "{}：首选地址 {} 暂不可用 → 改用 {}",
            provider.id,
            from,
            picked
        );
    }
    let base = upstream_base(&picked);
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
    scrub_workbuddy_body(app, provider, &mut out);
    // 同上：WorkBuddy 只用它自己的身份头，混入 claude profile 的头会被判成第三方客户端。
    let mut hdrs = if is_workbuddy(provider) {
        std::collections::BTreeMap::new()
    } else {
        upstream_request_headers(&inbound, api_key, &app.cfg, provider, true)
    };
    if provider.effective_profile(&app.cfg) == "opencode" {
        for (k, v) in crate::headers::opencode_lane_headers(&out) {
            hdrs.insert(k.to_string(), v);
        }
    }
    for (k, v) in &wb_headers {
        hdrs.insert(k.to_ascii_lowercase(), v.clone());
    }
    // P1-1 分阶段超时：这里只等「首字」（拿到上游响应头），整包/生成时长另有预算。
    let ttfb = Duration::from_millis(provider.effective_ttfb_ms());
    let budget = Duration::from_millis(provider.effective_budget_ms(&app.cfg));
    let resp = tokio::time::timeout(
        ttfb,
        app.send_resilient(&provider.id, &url, |c| {
            let b = c.post(&url).json(&out);
            apply_upstream_headers(b, hdrs.clone())
        }),
    )
    .await
    .map_err(|_| {
        let msg = format!("{} 首字超时（>{:.1}s）", provider.id, ttfb.as_secs_f64());
        app.state
            .base_record_failure(&provider.id, &picked, "超时", false);
        if let Some(reason) = app.state.slow_record_stall(&provider.id, logical_model) {
            gwlog!(
                "[slow] {} / {} 进入慢降级：{} → 后续请求排到同优先级队尾",
                provider.id,
                logical_model,
                reason
            );
        }
        (StatusCode::GATEWAY_TIMEOUT, msg)
    })?
    .map_err(|e| {
        app.state
            .base_record_failure(&provider.id, &picked, &e.to_string(), false);
        (StatusCode::BAD_GATEWAY, format!("{} 连接失败：{e}", provider.id))
    })?;
    let status = resp.status();
    if !status.is_success() {
        let text = resp.text().await.unwrap_or_default();
        if status.as_u16() == 429 {
            app.state
                .base_record_failure(&provider.id, &picked, "429 限流", true);
        }
        return Err((
            StatusCode::from_u16(status.as_u16()).unwrap_or(StatusCode::BAD_GATEWAY),
            format!("upstream {} {}", provider.id, truncate(&text, 400)),
        ));
    }
    app.state.base_record_success(&provider.id, &picked);
    // 这条路径以前一条日志都不写：客户端看到响应，日志页却像什么都没发生。
    // 透传的请求体与 OpenAI 路径同源（都是 Anthropic 形状），体积估算用同一套。
    let shape = ReqShape::of(body);
    gwlog!(
        "[call] {req_id} {} {} passthrough stream={} url={} {}",
        logical_model,
        provider.id,
        want_stream as u8,
        url,
        shape.render()
    );
    if want_stream {
        let mut meter =
            usage::Record::new(logical_model.to_string(), provider.id.clone(), "/messages")
                .with_req(req_id)
                .with_observer(slow_observer(app));
        meter.stream = true;
        // 流式：空闲超时（任意两次收到数据之间不得超过 idleTimeoutMs），不再用总时长卡死长回答。
        let raw = idle_timeout_stream(resp, provider.effective_idle_ms());
        let stream = usage::MeteredStream::new(raw, meter).with_start(started);
        Ok(Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
            .header(header::CACHE_CONTROL, "no-cache")
            .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
            .body(Body::from_stream(stream))
            .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response()))
    } else {
        let header_ms = started.elapsed().as_millis() as u64;
        let remaining = budget.saturating_sub(started.elapsed());
        let text = match tokio::time::timeout(remaining, resp.text()).await {
            Ok(Ok(t)) => t,
            Ok(Err(_)) => String::new(),
            Err(_) => {
                let msg = format!(
                    "{} 非流式总时长超时（>{}s）",
                    provider.id,
                    budget.as_secs()
                );
                app.state
                    .base_record_failure(&provider.id, &picked, "超时", false);
                if let Some(reason) = app.state.slow_record_stall(&provider.id, logical_model) {
                    gwlog!(
                        "[slow] {} / {} 进入慢降级：{} → 后续请求排到同优先级队尾",
                        provider.id,
                        logical_model,
                        reason
                    );
                }
                return Err((StatusCode::GATEWAY_TIMEOUT, msg));
            }
        };
        let v: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
        // 非流式透传同样要把 usage 记下来 —— 以前这里只把 JSON 回给客户端，
        // 用量页因此看不到走 Anthropic 原生协议的调用。
        let mut rec =
            usage::Record::new(logical_model.to_string(), provider.id.clone(), "/messages")
                .with_req(req_id)
                .with_observer(slow_observer(app));
        rec.dur_ms = started.elapsed().as_millis() as u64;
        rec.ttfb_ms = header_ms;
        // P2-2：非流式末块时刻 = 整包读完时刻（= dur_ms）。
        rec.last_chunk_ms = rec.dur_ms;
        if let Some(u) = v.get("usage") {
            rec.absorb_usage(u);
        }
        // 上游回 200 但正文不是 JSON：如实记失败，别让用量页显示成正常调用
        if v.is_null() {
            rec.status = "fail".into();
        }
        usage::record(&rec);
        Ok(json_resp(StatusCode::OK, &v))
    }
}

/// OpenAI 客户端 → OpenAI 上游，原样转发（带 failover）。
async fn forward_openai(
    app: &Shared,
    headers: &HeaderMap,
    mut body: Value,
    upstream_path: &str,
    req_id: String,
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

    // ③ roomy：把"装不下这次请求"的候选排到最后。
    //   ⚠ 只重排、不删除 —— 全都失败时仍会轮到它们（Nest 版的承诺，也是用户回滚的退路）。
    if app.cfg.guard_enabled(crate::config::GuardKind::Roomy) {
        if let Some((order, est, moved)) = roomy_order(&app.cfg, &candidates, &model, &body) {
            candidates = order;
            app.state.bump_guard(crate::config::GuardKind::Roomy);
            gwlog!(
                "[route] {req_id} {model}: 约 {est} tokens，装不下的候选排到最后：{}（不删除 —— 全都失败时仍会轮到它们）",
                moved.join("、")
            );
        }
    }

    // ④ sticky 亲和（在 roomy 与 round-robin 之后 —— 都是"排前排后"的重排，亲和放最后，
    //   它的优先级最高：同一对话就是要回同一家，除非那家真走不通）。
    //   round-robin 模式下亲和生效会让轮询失效 —— 这正是预期：round-robin 轮的是
    //   "没有会话概念的单发请求"，有会话键的请求回同一家。
    let wire4 = if upstream_path.contains("responses") {
        "openai-responses"
    } else {
        "openai-chat"
    };
    let conv_key = crate::affinity::conversation_key(wire4, &body);
    // ④+④.5 与 /v1/messages 同一条规则：先慢降级、后亲和；已绑定热主通道豁免慢降级，
    // 兜底成功只排第二，不把它升级成新的长期主供应商（避免缓存亲和被一次故障永久改写）。
    candidates = reorder_candidates_with_affinity(app, candidates, &conv_key, &model, &req_id);

    // ② toolLoop：同一批工具调用连着重复 N 轮、结果也一样 → 本地作答，不发给任何上游。
    //   必须在候选循环之前判 —— 目的就是"一次都不发给上游"。
    if app.cfg.guard_enabled(crate::config::GuardKind::ToolLoop) {
        let wire = if upstream_path.contains("responses") {
            "openai-responses"
        } else {
            "openai-chat"
        };
        if let Some(info) = crate::guards::detect_tool_loop(&body, wire) {
            let text = crate::guards::tool_loop_notice(&info);
            app.state.bump_guard(crate::config::GuardKind::ToolLoop);
            gwlog!(
                "[loop] {model}: 工具死循环 —— 连续 {} 轮相同调用（{}）→ 本地作答，不发给任何上游",
                info.repeats,
                info.names.join("、")
            );
            let mut rec = usage::Record::new(model.clone(), "(local)", upstream_path).with_req(&req_id);
            rec.stream = stream;
            rec.out_tok = crate::guards::rough_tokens(&Value::String(text.clone())) as u64;
            usage::record(&rec);
            if stream {
                return sse_response(crate::guards::local_sse(wire, &model, &text));
            }
            return json_resp(
                StatusCode::OK,
                &crate::guards::local_whole_body(wire, &model, &text),
            );
        }
        // previous_response_id 有状态模式：body 里只有本轮增量，死循环判不出来 ——
        // 每个 response id 只提示一次，免得刷屏。
        if wire == "openai-responses" {
            if let Some(rid) = body.get("previous_response_id").and_then(Value::as_str) {
                if crate::guards::tool_exchanges(&body, wire).is_empty()
                    && app.state.mark_loop_undetectable(rid)
                {
                    gwlog!(
                        "[loop] previous_response_id 模式：本轮 body 只有增量条目，死循环无法判定（如需保护请关闭有状态模式或把历史放进 input）"
                    );
                }
            }
        }
    }

    let mut last: Option<(StatusCode, String)> = None;
    for cand in &candidates {
        let Some(provider) = app.cfg.providers.iter().find(|p| p.id == cand.provider_id) else {
            continue;
        };
        if app.state.breaker_is_open(&provider.id, &model) {
            gwlog!("[call] {req_id} skip {} (breaker open)", provider.id);
            continue;
        }
        body["model"] = json!(cand.upstream_model);
        // 多地址：这一家有几个接入点时，选当前健康的那个（冷却中的自动跳过）。
        let (picked, switched_from) = app.pick_base(provider);
        if upstream_base(&picked).is_empty() {
            continue;
        }
        gwlog!(
            "[route] {req_id} {model} → {} / {}",
            provider.id,
            cand.upstream_model
        );
        if let Some(from) = &switched_from {
            gwlog!(
                "[call] {req_id} {}：首选地址 {} 暂不可用 → 改用 {}",
                provider.id,
                from,
                picked
            );
        }
        // 同一请求内的换址候选：首选 + 其它地址。
        // 最多试 3 个：再多就等于把一次用户请求拖成一次全网扫描，时延不可接受。
        let mut base_tries: Vec<String> = vec![picked.clone()];
        for u in provider.base_urls() {
            if u != picked && base_tries.len() < 3 {
                base_tries.push(u);
            }
        }
        let lane = crate::freebuff_client::Lane::matches(provider);
        let inbound = inbound_headers(headers);

        // 账户池轮换：跳过冷却中的账户；整家都冷却则换下一家。
        let mut creds = app.accounts.usable_creds(provider);
        // 每请求换号上限（MAX_ACCOUNT_SWITCHES=8）：超过就放弃这家，把剩余账户留给下个请求。
        if creds.len() > crate::accounts::MAX_ACCOUNT_SWITCHES {
            gwlog!(
                "[call] {req_id} {model} {} 账户 {} 个，本请求只试前 {} 个（换号上限）",
                provider.id,
                creds.len(),
                crate::accounts::MAX_ACCOUNT_SWITCHES
            );
            creds.truncate(crate::accounts::MAX_ACCOUNT_SWITCHES);
        }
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

        // P1-1 分阶段超时：ttfb 只等上游响应头（首字）；读响应体/生成另算预算。
        let ttfb = Duration::from_millis(provider.effective_ttfb_ms());
        let budget = Duration::from_millis(provider.effective_budget_ms(&app.cfg));
        let mut resp_opt: Option<reqwest::Response> = None;
        let mut account_err: Option<(StatusCode, String)> = None;
        for (bi, base_try) in base_tries.iter().enumerate() {
            let is_last_base = bi + 1 == base_tries.len();
            // Freebuff 的路径前缀是 /api/v1，不是 /v1
            let url = if lane {
                format!(
                    "{}{}",
                    freebuff::host_of(base_try),
                    freebuff::api_path(upstream_path)
                )
            } else {
                format!("{}{}", upstream_base(base_try), upstream_path)
            };
            let picked = base_try.clone();
            for cred in &creds {
            // WorkBuddy：Key 来自桌面端加密凭据，解不出来就算账户级失败（不撞上游）。
            let (wb_key, wb_headers): (String, Vec<(String, String)>) = if is_workbuddy(provider) {
                match workbuddy_auth(app, provider, cred, &model).await {
                    Ok(v) => v,
                    Err(e) => {
                        gwlog!("[call] {req_id} {model} {} 凭据不可用：{e}", provider.id);
                        last = Some((StatusCode::SERVICE_UNAVAILABLE, e));
                        continue;
                    }
                }
            } else {
                (cred.value.clone(), Vec::new())
            };
            let (payload, hdrs): (Value, Vec<(String, String)>) = if lane {
                match crate::freebuff_client::decorate(
                    provider,
                    app.client_for_url(&url),
                    upstream_path,
                    &body,
                )
                .await
                {
                    Ok(d) => (d.body, d.headers),
                    Err(e) => {
                        gwlog!("freebuff 装饰失败：{e}");
                        app.state.record_failure(&provider.id, &model, &e, false);
                        last = Some((StatusCode::SERVICE_UNAVAILABLE, e));
                        break;
                    }
                }
            } else {
                let mut hs: Vec<(String, String)> = if is_workbuddy(provider) {
                    Vec::new()
                } else {
                    upstream_request_headers(&inbound, &wb_key, &app.cfg, provider, false)
                        .into_iter()
                        .collect()
                };
                hs.extend(crate::quirks::static_provider_headers(&provider.id).into_iter().map(|(k, v)| (k.to_string(), v)));
                if provider.effective_profile(&app.cfg) == "opencode" {
                    hs.extend(
                        crate::headers::opencode_lane_headers(&body)
                            .into_iter()
                            .map(|(k, v)| (k.to_string(), v)),
                    );
                }
                merge_headers(&mut hs, &wb_headers);
                // `force-stream` 家（WorkBuddy 11101）：客户端要非流式也得按流式发车，
                // 回来再聚合成一条完整 JSON（下面的「上游回 SSE」分支就是这个用途）。
                let mut pl = body.clone();
                scrub_workbuddy_body(app, provider, &mut pl);
                if must_stream(provider) && !stream {
                    pl["stream"] = json!(true);
                    pl["stream_options"] = json!({ "include_usage": true });
                }
                (pl, hs)
            };

            let send = tokio::time::timeout(
                ttfb,
                app.send_resilient(&provider.id, &url, |c| {
                    let b = c.post(&url).json(&payload);
                    apply_upstream_headers(b, hdrs.clone())
                }),
            )
            .await;
            let resp = match send {
                Err(_) => {
                    let msg = format!(
                        "{} 首字超时（>{:.1}s）",
                        provider.id,
                        ttfb.as_secs_f64()
                    );
                    // 供应商级熔断只在**最后一个接入点**失败时记：一家配了 3 个地址，
                    // 一次请求里挨个失败 3 次就记 3 条，会让熔断阈值凭空快 3 倍触发。
                    if is_last_base {
                        app.state.record_failure(&provider.id, &model, &msg, false);
                    }
                    app.state
                        .base_record_failure(&provider.id, &picked, "超时", false);
                    if let Some(reason) = app.state.slow_record_stall(&provider.id, &model) {
                        gwlog!(
                            "[slow] {} / {} 进入慢降级：{} → 后续请求排到同优先级队尾",
                            provider.id,
                            model,
                            reason
                        );
                    }
                    last = Some((StatusCode::GATEWAY_TIMEOUT, msg));
                    break;
                }
                Ok(Err(e)) => {
                    let msg = format!("{} 连接失败：{e}", provider.id);
                    if is_last_base {
                        app.state.record_failure(&provider.id, &model, &msg, false);
                    }
                    app.state
                        .base_record_failure(&provider.id, &picked, &e.to_string(), false);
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
                // 11128（渠道指纹拦截）：不是 Key 的问题，是**请求体**被判成非官方客户端。
                // 处置与账户/熔断完全无关，必须最先分流，否则会被当成 4xx 记进供应商熔断。
                if is_workbuddy(provider) && crate::quirks::is_channel_block(status.as_u16(), &text) {
                    let first = app
                        .wb_retried_after_block
                        .lock()
                        .map(|mut s| s.insert(provider.id.clone()))
                        .unwrap_or(false);
                    if let Ok(mut s) = app.wb_blocked.lock() {
                        s.insert(provider.id.clone(), std::time::Instant::now());
                    }
                    if first {
                        // 原地重试一次：整段 system 换中性文本（已知指纹句式没覆盖到的兜底）。
                        let mut p2 = payload.clone();
                        let replaced = crate::quirks::neutralize_system(&mut p2);
                        gwlog!(
                            "[call] {req_id} {model} {} 命中渠道拦截 11128 → 中性 system 原地重试（替换={replaced}）",
                            provider.id
                        );
                        if replaced {
                            let retry = tokio::time::timeout(
                                ttfb,
                                app.send_resilient(&provider.id, &url, |c| {
                                    apply_upstream_headers(c.post(&url).json(&p2), hdrs.clone())
                                }),
                            )
                            .await;
                            if let Ok(Ok(r2)) = retry {
                                if r2.status().is_success() {
                                    app.state.base_record_success(&provider.id, &picked);
                                    resp_opt = Some(r2);
                                    break;
                                }
                            }
                        }
                    } else {
                        gwlog!(
                            "[call] {req_id} {model} {} 再次命中 11128（中性 system 也过不去）——\
                             该渠道可能已升级判定，请抓包更新指纹表",
                            provider.id
                        );
                    }
                    // 无论成败都不冷却账户、不记熔断：换个 Key 结果一样。
                    account_err = Some((mapped, msg));
                    continue;
                }
                // 429：这个地址被限流 → 记地址级冷却，下次请求会换下一个地址。
                // ⚠ 仍要往下走账户级判断：有些家用 429 表达"这把 Key 超配额"，
                //   那种情况换地址没用、换 Key 才有用。
                if status.as_u16() == 429 {
                    app.state
                        .base_record_failure(&provider.id, &picked, "429 限流", true);
                }
                if let Some(st) = account_failure_state(status) {
                    // 账户级失败：只冷静这一把 Key，换下一个账户重试，不记供应商熔断。
                    // ⚠ 但 429 是例外：这次限流可能是**这条接入点**的配额，而不是这把 Key 的。
                    //   若在换地址之前就把 Key 打进冷却，后面那条好好的地址也会因为
                    //   "没有可用账户"而直接跳过 —— 明明只是首选地址限流，结果整家不可用。
                    //   所以 429 只在「这是最后一个地址」时才冷静 Key；还有别的地址就留给它们试。
                    let defer = status.as_u16() == 429 && !is_last_base;
                    if cred.account_id != "lane" && !defer {
                        app.accounts
                            .mark_cooldown(&provider.id, &cred.account_id, st, &msg);
                    }
                    if defer {
                        gwlog!(
                            "[call] {req_id} {model} {} 账户 {} 在这条接入点被限流 —— 先换地址再重试，暂不冷静 Key",
                            provider.id,
                            cred.account_id
                        );
                    } else {
                        gwlog!(
                            "[call] {req_id} {model} {} 账户 {} 进入冷却({st}) err={}",
                            provider.id,
                            cred.account_id,
                            msg
                        );
                    }
                    account_err = Some((mapped, msg));
                    continue;
                }
                let rate = status.as_u16() == 429;
                // 同上：只有在最后一个接入点失败时才记供应商级熔断。
                if is_last_base {
                    app.state.record_failure(&provider.id, &model, &msg, rate);
                }
                last = Some((mapped, msg));
                break;
            }
            // 这条地址真的把请求送到了上游并拿到 2xx —— 清掉它的失败记录。
            app.state.base_record_success(&provider.id, &picked);
            resp_opt = Some(resp);
            break;
        }
        // 这一条地址的所有账户都试过了。
        if resp_opt.is_some() {
            break;
        }
        // 两种值得换地址的情况：
        //   · 网络层失败（连不上/超时）—— 这条接入点本身坏了；
        //   · 一把 Key 在所有账户上都 429 —— 可能是这条接入点的限流，也可能是 Key 的配额。
        //     ⚠ 分不清是哪种，但换地址的代价只是一次额外请求，而"直接失败"的代价是
        //     用户明明配了可用镜像却拿不到结果。所以这里换，并在日志里写明用的是同一把 Key。
        // 4xx（401/403/404/400）不换：那是上游明确拒绝，换个镜像照样被拒，
        // 白等一轮还把错误信息换成别家的，反而更难排查。
        let conn_level = matches!(
            last.as_ref().map(|(s, _)| *s),
            Some(StatusCode::BAD_GATEWAY) | Some(StatusCode::GATEWAY_TIMEOUT)
        );
        let rate_limited = account_err
            .as_ref()
            .map(|(s, _)| *s == StatusCode::TOO_MANY_REQUESTS)
            .unwrap_or(false);
        if (conn_level || rate_limited) && !is_last_base {
            gwlog!(
                "{}：接入点 {} {}，换下一个地址重试（多地址故障转移）",
                provider.id,
                picked,
                if conn_level {
                    "连不上".to_string()
                } else {
                    "限流（429，同一把 Key）".to_string()
                }
            );
            continue;
        }
        break;
    }
    // for base_tries 结束
    let Some(resp) = resp_opt else {
            if let Some(e) = account_err {
                gwlog!(
                    "[call] {req_id} {model} {} 所有账户都失败（最后一个 {}）",
                    provider.id,
                    e.0.as_u16()
                );
                last = Some(e);
            }
            // 这家整体失败：保留原主供应商绑定等待恢复回切；只清失败的临时兜底标记。
            if !conv_key.is_empty() {
                app.affinity.note_failure(&conv_key, &provider.id);
            }
            continue;
        };

        app.state.record_success(&provider.id, &model);
        // sticky：主成功→回切清兜底；兜底成功→只记临时兜底，不改写主供应商。
        if !conv_key.is_empty() {
            app.affinity.record_success(&conv_key, &provider.id);
        }
        app.state.requests_total.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
        gwlog!(
            "[call] {req_id} {} {} status=ok stream={} dur={}ms url={} from={}",
            model,
            provider.id,
            stream as u8,
            started.elapsed().as_millis(),
            picked,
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
            let mut rec = usage::Record::new(model.clone(), provider.id.clone(), upstream_path)
                .with_req(&req_id)
                .with_observer(slow_observer(app));
            // 同上：流式标记必须显式置位，否则「方式」列全部显示非流式。
            rec.stream = true;
            // P1-1 流式：空闲超时（任意两次收到数据之间）替代旧的「整次调用总时长」。
            let raw = idle_timeout_stream(resp, provider.effective_idle_ms());
            let meter = usage::MeteredStream::new(raw, rec).with_start(started);
            // ① loopGuard：边转发边嗅探正文增量，判出循环就停止拉上游并在流尾补错误帧。
            //   ⚠ 必须在 MeteredStream 之外再包一层 —— 内层负责记账（靠 Drop 收尾），
            //     外层负责"提前停止拉取"；顺序反了就会先记完账再切断，账目与实际不符。
            let wire = if upstream_path.contains("responses") {
                "openai-responses"
            } else {
                "openai-chat"
            };
            let body_stream: axum::body::Body = if app.cfg.guard_enabled(crate::config::GuardKind::LoopGuard) {
                // 闭包要能记计数，只能把 App 的 Arc 一起搬进去（State 本身不 Clone）。
                let app2 = app.clone();
                let m2 = model.clone();
                let mut gs = crate::guards::LoopGuardStream::new(Box::pin(meter), wire);
                gs = gs.on_trip(move |msg| {
                    app2.state.bump_guard(crate::config::GuardKind::LoopGuard);
                    gwlog!("[loop] {m2}: 检测到重复 → 已切断并停止拉取上游：{msg}");
                });
                Body::from_stream(Box::pin(gs))
            } else {
                Body::from_stream(meter)
            };
            return Response::builder()
                .status(StatusCode::OK)
                .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
                .header(header::CACHE_CONTROL, "no-cache")
                .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
                .body(body_stream)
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
        let header_ms = started.elapsed().as_millis() as u64;
        // 非流式整包总预算：从发车到读完整个响应体。超时按失败处理并尝试下一候选，
        // 不能像旧代码那样 `unwrap_or_default()` 静默变成「上游返回非 JSON」。
        let remaining = budget.saturating_sub(started.elapsed());
        let text = match tokio::time::timeout(remaining, resp.text()).await {
            Ok(Ok(t)) => t,
            Ok(Err(e)) => {
                let msg = format!("读上游响应失败：{e}");
                app.state.record_failure(&provider.id, &model, &msg, false);
                app.state
                    .base_record_failure(&provider.id, &picked, "读失败", false);
                if let Some(reason) = app.state.slow_record_stall(&provider.id, &model) {
                    gwlog!(
                        "[slow] {} / {} 进入慢降级：{} → 后续请求排到同优先级队尾",
                        provider.id,
                        model,
                        reason
                    );
                }
                last = Some((StatusCode::BAD_GATEWAY, msg));
                if !conv_key.is_empty() {
                    app.affinity.note_failure(&conv_key, &provider.id);
                }
                continue;
            }
            Err(_) => {
                let msg = format!(
                    "{} 非流式总时长超时（>{}s）",
                    provider.id,
                    budget.as_secs()
                );
                app.state.record_failure(&provider.id, &model, &msg, false);
                app.state
                    .base_record_failure(&provider.id, &picked, "超时", false);
                if let Some(reason) = app.state.slow_record_stall(&provider.id, &model) {
                    gwlog!(
                        "[slow] {} / {} 进入慢降级：{} → 后续请求排到同优先级队尾",
                        provider.id,
                        model,
                        reason
                    );
                }
                last = Some((StatusCode::GATEWAY_TIMEOUT, msg));
                if !conv_key.is_empty() {
                    app.affinity.note_failure(&conv_key, &provider.id);
                }
                continue;
            }
        };
        let mut rec = usage::Record::new(model.clone(), provider.id.clone(), upstream_path)
            .with_req(&req_id)
            .with_observer(slow_observer(app));
        rec.dur_ms = started.elapsed().as_millis() as u64;
        rec.ttfb_ms = header_ms;
        // P2-2：非流式末块时刻 = 整包读完时刻（= dur_ms）。
        rec.last_chunk_ms = rec.dur_ms;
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
                Ok(v) => match loop_text_of_openai(&app, &model, &v) {
                    Some(msg) => loop_guard_response(app, &model, upstream_path, stream, &msg),
                    None => json_resp(StatusCode::OK, &v),
                },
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
        return match loop_text_of_openai(&app, &model, &v) {
            Some(msg) => loop_guard_response(app, &model, upstream_path, stream, &msg),
            None => json_resp(StatusCode::OK, &v),
        };
    }

    let (status, msg) = last.unwrap_or((
        StatusCode::SERVICE_UNAVAILABLE,
        format!("model \"{model}\" 的所有候选都不可用"),
    ));
    gwlog!(
        "[call] {req_id} {model} 全部失败 status={} dur={}ms err={}",
        status.as_u16(),
        started.elapsed().as_millis(),
        msg
    );
    usage::record(&usage::Record {
        status: "fail".into(),
        provider: "-".into(),
        dur_ms: started.elapsed().as_millis() as u64,
        ..usage::Record::new(model.clone(), "-", upstream_path).with_req(&req_id)
    });
    json_resp(status, &crate::quirks::error_body(&msg))
}

/// 从一条**已聚合**的 OpenAI 形状回复里跑一遍环守卫。
///
/// 流式路径能边转发边判，非流式只能等整包到齐后再扫一遍 —— 但两者必须用
/// **同一套判据**，否则同一个模型流式能拦、非流式漏过去，用户会觉得"有时灵有时不灵"。
///
/// 这里刻意只看 `choices[].message.content`（等价于 Node 的 `loopGuardWordsOf`），
/// 不看 `reasoning_content` —— 模型反复权衡同一件事时 reasoning 天然高重复。
fn loop_text_of_openai(app: &Shared, model: &str, v: &Value) -> Option<String> {
    if !app.cfg.guard_enabled(crate::config::GuardKind::LoopGuard) {
        return None;
    }
    let mut g = crate::guards::LoopGuard::new();
    let mut any = false;
    if let Some(choices) = v.get("choices").and_then(Value::as_array) {
        for ch in choices {
            let Some(text) = ch
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_str)
            else {
                continue;
            };
            any = true;
            if let Some(msg) = g.feed(text) {
                return Some(msg);
            }
        }
    }
    if !any {
        return None;
    }
    // 兜尾：末尾没有句读的那一截本来不会被计数，补一个换行把它 flush 成单元。
    // 少了这一步，"整段都是同一句话、但最后没写标点"就会漏判 —— 而这恰好是最常见形态。
    g.feed("\n")
}

/// 环守卫命中后的统一响应：非流式回 502 风格的错误体，流式回一帧 `loop_guard` 事件。
///
/// 为什么非流式要**改写状态码**而不是像流式那样"截断后正常结束"：
/// 非流式客户端拿到的是一整条 JSON，截断它等于给出一段没头没尾的话；
/// 明确报错至少让调用方能重试，而不是把半截内容当成成功结果记账。
fn loop_guard_response(
    app: &Shared,
    model: &str,
    endpoint: &str,
    stream: bool,
    msg: &str,
) -> Response {
    app.state.bump_guard(crate::config::GuardKind::LoopGuard);
    gwlog!("[loop] {model}: 非流式回复重复 → 已改成错误返回：{msg}");
    let mut rec = usage::Record::new(model.to_string(), "(local)", endpoint);
    rec.stream = stream;
    rec.status = "ok".into();
    usage::record(&rec);
    if stream {
        return sse_response(crate::guards::local_sse("openai-chat", model, ""));
    }
    json_resp(
        StatusCode::BAD_GATEWAY,
        &json!({ "error": { "message": msg, "type": "loop_guard", "code": "loop_guard" } }),
    )
}

/// ③ roomy 的候选重排：把"窗口装不下这次请求"的候选挪到队尾。
///
/// 返回 `(新顺序, 估算 tokens, 被挪走的候选标签)`；不需要重排时返回 `None`。
///
/// 三条边界（都来自 Node 版踩过的坑）：
///  · 只有一个候选 → 不动（挪了也没得选，只是让日志更吵）；
///  · 窗口未知（0）→ 当作"装得下"，**绝不**因为不知道就往后排；
///  · 一个都装不下 → 不动（全都超长时重排没有任何收益，只会掩盖真实原因）。
fn roomy_order(
    cfg: &crate::config::Config,
    candidates: &[crate::router::Candidate],
    model: &str,
    body: &Value,
) -> Option<(Vec<crate::router::Candidate>, usize, Vec<String>)> {
    if candidates.len() < 2 {
        return None;
    }
    let est = crate::guards::rough_tokens(body);
    if est == 0 {
        return None;
    }
    let mut fits: Vec<crate::router::Candidate> = Vec::new();
    let mut too_big: Vec<crate::router::Candidate> = Vec::new();
    let mut moved: Vec<String> = Vec::new();
    for c in candidates {
        let win = cfg
            .providers
            .iter()
            .find(|p| p.id == c.provider_id)
            .map(|p| {
                // ⚠ 取**第一条有值**的窗口声明，不能用 find() 取第一条 —— 同一逻辑名
                //   在多家可能只有部分声明了窗口，取到空的那条等于没判。
                crate::models::model_entries(p)
                    .into_iter()
                    .filter(|e| e.logical == model)
                    .find_map(|e| e.context_window)
                    .unwrap_or(0)
            })
            .unwrap_or(0);
        if win > 0 && (win as usize) < est {
            moved.push(format!("{}({}K)", c.provider_id, win / 1024));
            too_big.push(c.clone());
        } else {
            fits.push(c.clone());
        }
    }
    if too_big.is_empty() || fits.is_empty() {
        return None;
    }
    fits.extend(too_big);
    Some((fits, est, moved))
}

/// 直接回一段 SSE 文本（本地作答 / 透传固定帧时用）。
fn sse_response(text: String) -> Response {
    Response::builder()
        .status(StatusCode::OK)
        .header(header::CONTENT_TYPE, "text/event-stream; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .header(header::ACCESS_CONTROL_ALLOW_ORIGIN, "*")
        .body(Body::from(text))
        .unwrap_or_else(|_| StatusCode::INTERNAL_SERVER_ERROR.into_response())
}

fn body_has_image_openai(body: &Value) -> bool {    body.get("messages")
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

    /// 回归：content-type 只能出现一条。
    ///
    /// `.json()` 自己会设 content-type，若再把 `upstream_request_headers` 里的那份贴上去，
    /// 线上就是两条 `content-type: application/json`。amd 的入口会因此丢 body 并回
    /// 「model/messages 缺失」的 ZodError，aihubmix 则回
    /// `mime: unexpected content after media subtype`。
    #[test]
    fn upstream_headers_never_duplicate_content_type() {
        let client = reqwest::Client::new();
        let mut hdrs: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
        hdrs.insert("content-type".into(), "application/json".into());
        hdrs.insert("x-test".into(), "1".into());
        let req = apply_upstream_headers(client.post("http://example.invalid/"), hdrs)
            .json(&serde_json::json!({"model":"m","messages":[]}))
            .build()
            .expect("request 应能构建");
        let n = req
            .headers()
            .get_all(reqwest::header::CONTENT_TYPE)
            .iter()
            .count();
        assert_eq!(n, 1, "content-type 必须恰好一条，实际 {n} 条");
        assert_eq!(req.headers().get("x-test").unwrap(), "1");
    }

    /// 回归 2026-12-15：带大截图 base64 的请求，roomy 不能再把声明了 1M 窗口的候选判成“装不下”。
    #[test]
    fn roomy_keeps_fitting_candidates_with_large_image_base64() {
        let cfg: Config = serde_json::from_value(serde_json::json!({
            "providers": [
                { "id": "a", "baseURL": "https://a.test", "apiKey": "k1", "priority": 1,
                  "models": [{"id": "m", "as": "m", "contextWindow": 1048576}] },
                { "id": "b", "baseURL": "https://b.test", "apiKey": "k2", "priority": 2,
                  "models": ["m"] }
            ]
        }))
        .unwrap();
        let candidates = candidates_for(&cfg, "m", true);
        assert_eq!(candidates.len(), 2);
        assert_eq!(candidates[0].provider_id, "a");

        // ~4.5M 字符的 base64 ≈ 3.4MB 图片；旧算法算成 ~112.5 万 token > a 的 1024K 窗口。
        let b64 = "A".repeat(4_500_000);
        let body = serde_json::json!({
            "model": "m",
            "max_tokens": 128000,
            "messages": [{"role": "user", "content": [
                {"type": "text", "text": "hi"},
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": b64}}
            ]}]
        });
        assert!(
            roomy_order(&cfg, &candidates, "m", &body).is_none(),
            "图片 base64 不应被算成文本 token，a 的 1M 窗口装得下"
        );

        // 对照：确实是超长文本时仍然要把 a 排到最后（roomy 本体没被改坏）。
        let huge_text = "A".repeat(4_500_000);
        let body = serde_json::json!({
            "model": "m",
            "messages": [{"role": "user", "content": huge_text}]
        });
        let (order, est, moved) = roomy_order(&cfg, &candidates, "m", &body)
            .expect("4.5M 文本超出 1M 窗口，必须重排");
        // 4.5M 文本 / 4 = 1,125,000，另加 model="m"(1) 与 role="user"(1) 两个短字符串。
        assert_eq!(est, 1_125_002);
        assert_eq!(moved.len(), 1);
        assert!(moved[0].starts_with("a(1024K)"));
        assert_eq!(order[0].provider_id, "b");
    }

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

    /// 规则 1：只有「代理路径失败 + 直连可达」才切换；直连也不可达时不切 ——
    /// 否则被墙的家会被误判成「代理坏」，一失败就把它切成直连，之后永远连不上。
    #[test]
    fn rule1_switches_only_when_directly_reachable() {
        use std::net::TcpListener;
        let app = test_app(true);
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(app.switch_host_to_direct(
            "up",
            &format!("http://127.0.0.1:{port}/v1/chat/completions")
        ));
        assert!(app.host_is_direct("127.0.0.1"));
        drop(listener);
        // 另一个 host 没有监听 → 直连不可达 → 不切换
        assert!(!app.switch_host_to_direct("up2", "http://127.0.0.2:1/v1/chat/completions"));
        assert!(!app.host_is_direct("127.0.0.2"));
    }

    /// 没启用代理时「切直连」没有意义，必须直接拒绝（否则会给每个失败的家都记一条直连）。
    #[test]
    fn rule1_does_nothing_without_proxy() {
        let app = test_app(false);
        assert!(!app.switch_host_to_direct("up", "http://127.0.0.1:1/v1"));
        assert!(!app.host_is_direct("127.0.0.1"));
    }

    /// 自动恢复：`proxy-unreachable` 在代理恢复后立刻切回；
    /// `proxy-path-failed` 必须等退避到期，到期后交还代理并把退避设为首档（30 分钟）。
    #[test]
    fn rule1_restore_policy() {
        use std::net::TcpListener;
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let app = test_app_with_proxy(&format!("http://127.0.0.1:{port}"));
        let now = unix_ms();
        {
            let mut st = app.direct.lock().unwrap();
            st.hosts.insert(
                "127.0.0.1".into(),
                DirectHost { port, retry_ms: 0, retry_at: 0, reason: "proxy-unreachable" },
            );
            st.hosts.insert(
                "127.0.0.2".into(),
                DirectHost { port, retry_ms: 0, retry_at: now + 60_000, reason: "proxy-path-failed" },
            );
            st.hosts.insert(
                "127.0.0.3".into(),
                DirectHost { port, retry_ms: 0, retry_at: now - 1, reason: "proxy-path-failed" },
            );
            st.probed_at = 0;
        }
        app.maybe_restore_direct();
        let st = app.direct.lock().unwrap();
        assert!(!st.hosts.contains_key("127.0.0.1"), "代理恢复后应切回代理");
        assert!(st.hosts.contains_key("127.0.0.2"), "退避未到期应保持直连");
        assert!(!st.hosts.contains_key("127.0.0.3"), "退避到期应交还代理");
        assert_eq!(
            st.backoff.get("127.0.0.3").copied(),
            Some(PROXY_RESTORE_RETRY_BASE_MS)
        );
    }

    /// 11-128 标记必须带 TTL：过期的标记要让这家回到精确改写路径，
    /// 否则中性 system 会永久生效、白白损失语义。
    #[test]
    fn wb_block_memory_expires() {
        let mut map = std::collections::HashMap::new();
        assert!(!wb_blocked_recent(&map, "workbuddy"), "空表不应判定为已标记");
        map.insert("workbuddy".to_string(), std::time::Instant::now());
        assert!(wb_blocked_recent(&map, "workbuddy"), "刚插入应判定有效");
        assert!(!wb_blocked_recent(&map, "other"), "别家不能被连带");
        // 模拟过期：用「现在 - 记忆时长 - 1s」这个时刻
        map.insert(
            "workbuddy".to_string(),
            std::time::Instant::now() - WB_BLOCK_MEMORY - std::time::Duration::from_secs(1),
        );
        assert!(
            !wb_blocked_recent(&map, "workbuddy"),
            "过期标记必须失效，否则永远回不到精确改写"
        );
    }

    fn test_app(proxy_on: bool) -> App {
        App {
            cfg: Config::default(),
            state: State::new(),
            accounts: AccountPool::new(),
            affinity: crate::affinity::Affinity::new(),
            http: client_builder().build().unwrap(),
            http_direct: client_builder().build().unwrap(),
            proxy_on,
            proxy_url: if proxy_on { Some("http://127.0.0.1:1".into()) } else { None },
            direct: std::sync::Mutex::new(DirectState::default()),
            wb_retried_after_block: std::sync::Mutex::new(std::collections::HashSet::new()),
            wb_blocked: std::sync::Mutex::new(std::collections::HashMap::new()),
        }
    }

    fn test_app_with_proxy(url: &str) -> App {
        let mut app = test_app(true);
        app.proxy_url = Some(url.to_string());
        app
    }

    /// 回归：`/health` 必须报实际端口与 accounts 数组。
    ///
    /// 早先漏了 `port`（只有 providers/accounts/guards），排障脚本里 `$h.port` 恒为空；
    /// 而界面「客户端接入」要用它拼 Base URL —— 端口被占让路到 3092 时，
    /// 界面若拿配置端口 3091 就指向了别人。
    #[tokio::test]
    async fn health_reports_port_and_accounts() {
        let mut app = test_app(false);
        app.cfg.port = Some(3111);
        let resp = health(AxState(std::sync::Arc::new(app))).await;
        let bytes = axum::body::to_bytes(resp.into_body(), 1 << 20)
            .await
            .expect("health body");
        let v: Value = serde_json::from_slice(&bytes).expect("health 应是 JSON");
        assert_eq!(v["ok"], Value::Bool(true));
        assert_eq!(v["port"], json!(3111), "/health 必须带实际端口");
        assert!(v["accounts"].is_array(), "/health.accounts 必须是数组");
        // 空的账户池也要是 `[]`，而不是 null —— 界面用 Array.isArray 判定"读到了没"
        assert_eq!(v["accounts"], json!([]));
        // P1-2：健康检查必须透出慢降级状态与开关（前端/脚本用它们判断是否降级）。
        assert!(v["slow"].is_array(), "/health.slow 必须是数组");
        assert_eq!(v["slowDemote"], json!(true), "慢降级默认开启");
        // P2-3：暴露 prompt 成本权重的生效值（缺省 0.5）。
        assert_eq!(v["promptCostWeight"], json!(0.5), "promptCostWeight 缺省应为 0.5");
    }

    /// 回归（WorkBuddy 5.13）：workbuddy 车道必须被判定为「只吃流式」。
    ///
    /// 5.13 起服务端对 `stream:false` 直接回
    /// `400 {"code":11101,"msg":"Non-stream chat request is currently not supported"}`，
    /// 以前的代码只在供应商显式配了 `force-stream` 才改流式，升级后会整段不可用。
    #[test]
    fn workbuddy_lane_is_forced_to_stream() {
        let wb: crate::config::Provider = serde_json::from_value(json!({
            "id": "workbuddy",
            "baseURL": "https://copilot.tencent.com/v2",
            "auth": "workbuddy"
        }))
        .expect("workbuddy provider");
        assert!(must_stream(&wb), "workbuddy 车道必须强制流式");

        // 别的车道不受影响
        let plain: crate::config::Provider = serde_json::from_value(json!({
            "id": "llm.pm",
            "baseURL": "https://api.llm.pm"
        }))
        .expect("plain provider");
        assert!(!must_stream(&plain));

        // 显式 quirk 仍然有效（给其它同类上游留的开关）
        let quirk: crate::config::Provider = serde_json::from_value(json!({
            "id": "freebuff",
            "baseURL": "https://example.invalid",
            "quirks": ["force-stream"]
        }))
        .expect("quirk provider");
        assert!(must_stream(&quirk));
    }

    #[test]
    fn clean_model_suffix() {
        assert_eq!(clean_model_name("deepseek-v4.1-flash[1m]"), "deepseek-v4.1-flash");
        assert_eq!(clean_model_name("glm-5.3"), "glm-5.3");
        // 整串都是 "[x]" 时没有可用的前缀，原样保留
        assert_eq!(clean_model_name("[x]"), "[x]");
    }

    #[test]
    fn model_capacity_reads_first_declared() {
        let p: crate::config::Provider = serde_json::from_value(json!({
            "id": "amd",
            "models": [
                { "id": "GLM-5.3-Flash", "as": "glm", "contextWindow": 262144, "maxTokens": 64000 },
                // 同一逻辑名的第二条没写容量 —— 不能把它当成"没声明"
                { "id": "GLM-5.3-Flash-2", "as": "glm" },
                { "id": "plain-model" }
            ]
        }))
        .expect("provider");
        assert_eq!(model_capacity(&p, "glm"), Some((Some(262144), Some(64000))));
        // 只写了窗口没写输出上限 → 也要返回（部分透出好过全不透）
        let q: crate::config::Provider = serde_json::from_value(json!({
            "id": "x",
            "models": [{ "id": "m", "contextWindow": 200000 }]
        }))
        .expect("provider");
        assert_eq!(model_capacity(&q, "m"), Some((Some(200000), None)));
        // 完全没声明 → None（调用方就不写这两个键，别塞 0）
        assert_eq!(model_capacity(&q, "nope"), None);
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

    /// P1-2 慢降级：同一逻辑模型 3 次慢样本 → 该家排到候选队尾，但**不删除**
    /// （其余全失败时仍会轮到它）；关掉开关后恢复原顺序。
    #[test]
    fn slow_records_demote_candidate_to_tail_and_keep_all() {
        let cfg: Config = serde_json::from_value(json!({
            "providers": [
                { "id": "a", "baseURL": "https://a.test", "apiKey": "k1", "priority": 1, "models": ["m"] },
                { "id": "b", "baseURL": "https://b.test", "apiKey": "k2", "priority": 1, "models": ["m"] }
            ]
        }))
        .unwrap();
        let app = build(cfg);
        let cands = candidates_for(&app.cfg, "m", false);
        assert_eq!(cands[0].provider_id, "a");
        assert!(!app.state.slow_is_demoted("a", "m"));

        // 观察者只在「记账」时被调用：模拟 3 次 ok 但首字慢的记录。
        let obs = slow_observer(&app);
        for _ in 0..3 {
            let mut r = usage::Record::new("m", "a", "/messages");
            r.status = "ok".into();
            r.ttfb_ms = 30_000;
            r.out_tok = 10;
            r.dur_ms = 31_000;
            obs(&r);
        }
        assert!(app.state.slow_is_demoted("a", "m"), "3 次慢样本后 a 应被慢降级");

        let moved = apply_slow_demotion(&app, cands.clone(), "m", "r-test");
        assert_eq!(moved.len(), 2, "慢降级只重排不删除");
        assert_eq!(moved[0].provider_id, "b");
        assert_eq!(moved[1].provider_id, "a");

        // 关掉 slowDemote 后不降级：顺序保持原样。
        let mut cfg2 = app.cfg.clone();
        cfg2.slow_demote = Some(json!(false));
        let app2 = build(cfg2);
        let cands2 = candidates_for(&app2.cfg, "m", false);
        let kept = apply_slow_demotion(&app2, cands2, "m", "r-test");
        assert_eq!(kept[0].provider_id, "a");

        // 高优先级的慢家不能被压到低优先级供应商后面：只在同优先级组内后移。
        let cfg3: Config = serde_json::from_value(json!({
            "providers": [
                { "id": "a", "baseURL": "https://a.test", "apiKey": "k1", "priority": 1, "models": ["m"] },
                { "id": "c", "baseURL": "https://c.test", "apiKey": "k3", "priority": 2, "models": ["m"] }
            ]
        }))
        .unwrap();
        let app3 = build(cfg3);
        let obs3 = slow_observer(&app3);
        for _ in 0..3 {
            let mut r = usage::Record::new("m", "a", "/messages");
            r.status = "ok".into();
            r.ttfb_ms = 30_000;
            r.out_tok = 10;
            r.dur_ms = 31_000;
            obs3(&r);
        }
        assert!(app3.state.slow_is_demoted("a", "m"));
        let cands3 = candidates_for(&app3.cfg, "m", false);
        let kept3 = apply_slow_demotion(&app3, cands3, "m", "r-test");
        assert_eq!(kept3[0].provider_id, "a", "优先级 1 的慢家仍在优先级 2 之前");
        assert_eq!(kept3[1].provider_id, "c");
    }

    /// 缓存亲和优先于慢降级：
    /// - 没有亲和的新会话仍按慢降级避开慢供应商；
    /// - 已有亲和的会话，原主供应商即使带慢标记也排第一（保护上游前缀缓存，不迁走热会话）；
    /// - 临时兜底只紧跟主供应商，主供应商恢复成功后回切；
    /// - 原主供应商不在候选/配置里时解除绑定，走正常路由。
    #[test]
    fn affinity_warm_primary_is_not_demoted_and_fallback_stays_second() {
        let cfg: Config = serde_json::from_value(json!({
            "providers": [
                { "id": "a", "baseURL": "https://a.test", "apiKey": "k1", "priority": 1, "models": ["m"] },
                { "id": "b", "baseURL": "https://b.test", "apiKey": "k2", "priority": 1, "models": ["m"] },
                { "id": "c", "baseURL": "https://c.test", "apiKey": "k3", "priority": 1, "models": ["m"] }
            ]
        }))
        .unwrap();
        let app = build(cfg);
        // 给 a 灌 3 条首字慢样本，触发慢降级。
        let obs = slow_observer(&app);
        for _ in 0..3 {
            let mut r = usage::Record::new("m", "a", "/messages");
            r.status = "ok".into();
            r.ttfb_ms = 30_000;
            r.out_tok = 10;
            r.dur_ms = 31_000;
            obs(&r);
        }
        assert!(app.state.slow_is_demoted("a", "m"));
        let ids = |v: &[crate::router::Candidate]| {
            v.iter().map(|c| c.provider_id.clone()).collect::<Vec<_>>()
        };

        // 新会话无亲和：a 被慢降级到同优先级队尾 → b,c,a（只重排不删除）。
        let fresh = reorder_candidates_with_affinity(
            &app,
            candidates_for(&app.cfg, "m", false),
            "",
            "m",
            "r-fresh",
        );
        assert_eq!(ids(&fresh), vec!["b", "c", "a"]);

        // a 成功过成为主供应商：即使仍带慢降级标记，也豁免慢降级并回到第一位。
        app.affinity.record_success("k", "a");
        let warm = reorder_candidates_with_affinity(
            &app,
            candidates_for(&app.cfg, "m", false),
            "k",
            "m",
            "r-warm",
        );
        assert_eq!(ids(&warm), vec!["a", "b", "c"], "热缓存主供应商必须排第一");

        // a 失败、c 顶替成功：主仍是 a，c 只是临时兜底 → a,c,b（c 不抢主位，但排在其余候选前）。
        app.affinity.note_failure("k", "a");
        app.affinity.record_success("k", "c");
        let hint = app.affinity.lookup_hint("k").expect("hint");
        assert_eq!(hint.primary, "a");
        assert_eq!(hint.fallback.as_deref(), Some("c"));
        let degraded = reorder_candidates_with_affinity(
            &app,
            candidates_for(&app.cfg, "m", false),
            "k",
            "m",
            "r-fallback",
        );
        assert_eq!(ids(&degraded), vec!["a", "c", "b"], "主排第一、临时兜底紧随其后");

        // a 恢复成功：兜底清除，回切完成 → a,b,c。
        app.affinity.record_success("k", "a");
        assert_eq!(app.affinity.lookup_hint("k").unwrap().fallback, None);
        let recovered = reorder_candidates_with_affinity(
            &app,
            candidates_for(&app.cfg, "m", false),
            "k",
            "m",
            "r-recovered",
        );
        assert_eq!(ids(&recovered), vec!["a", "b", "c"]);

        // 配置里主供应商被移除/停用（不在候选里）：自动解绑，走正常路由，不再永远撞它。
        let only_bc: Config = serde_json::from_value(json!({
            "providers": [
                { "id": "b", "baseURL": "https://b.test", "apiKey": "k2", "priority": 1, "models": ["m"] },
                { "id": "c", "baseURL": "https://c.test", "apiKey": "k3", "priority": 1, "models": ["m"] }
            ]
        }))
        .unwrap();
        let app_bc = build(only_bc);
        app_bc.affinity.bind("k2", "a");
        let retry = reorder_candidates_with_affinity(
            &app_bc,
            candidates_for(&app_bc.cfg, "m", false),
            "k2",
            "m",
            "r-gone",
        );
        assert_eq!(ids(&retry), vec!["b", "c"]);
        assert!(app_bc.affinity.lookup("k2").is_none(), "主供应商不在候选时应解绑");
    }

    /// 慢降级开关关闭：新会话不再按慢样本降级（保持原候选顺序）；
    /// 但已有会话的缓存亲和仍然有效（这是两件正交的事）。
    #[test]
    fn slow_demote_off_keeps_order_but_affinity_still_prioritizes_primary() {
        let cfg: Config = serde_json::from_value(json!({
            "slowDemote": false,
            "providers": [
                { "id": "a", "baseURL": "https://a.test", "apiKey": "k1", "priority": 1, "models": ["m"] },
                { "id": "b", "baseURL": "https://b.test", "apiKey": "k2", "priority": 1, "models": ["m"] }
            ]
        }))
        .unwrap();
        let app = build(cfg);
        assert!(!app.cfg.slow_demote_enabled());
        let obs = slow_observer(&app);
        for _ in 0..3 {
            let mut r = usage::Record::new("m", "a", "/messages");
            r.status = "ok".into();
            r.ttfb_ms = 30_000;
            r.out_tok = 10;
            r.dur_ms = 31_000;
            obs(&r);
        }
        assert!(app.state.slow_is_demoted("a", "m"));
        let ids = |v: &[crate::router::Candidate]| {
            v.iter().map(|c| c.provider_id.clone()).collect::<Vec<_>>()
        };
        let fresh = reorder_candidates_with_affinity(
            &app,
            candidates_for(&app.cfg, "m", false),
            "",
            "m",
            "r-off-fresh",
        );
        assert_eq!(ids(&fresh), vec!["a", "b"], "开关关闭后新会话不降级，保持配置顺序");

        app.affinity.record_success("k", "b");
        let warm = reorder_candidates_with_affinity(
            &app,
            candidates_for(&app.cfg, "m", false),
            "k",
            "m",
            "r-off-warm",
        );
        assert_eq!(ids(&warm), vec!["b", "a"], "关闭慢降级不应关闭缓存亲和");
    }

    /// P2-3：prompt 越长，「首字慢」阈值越宽（显式权重 promptCostWeight）；
    /// 只放宽首字阈值，不放松生成速度；权重 0 时回到固定 25s。
    #[test]
    fn slow_observer_relaxes_ttfb_threshold_for_long_prompts() {
        let cfg: Config = serde_json::from_value(json!({
            "providers": [
                { "id": "a", "baseURL": "https://a.test", "apiKey": "k1", "priority": 1, "models": ["m"] }
            ]
        }))
        .unwrap();
        let app = build(cfg);
        let obs = slow_observer(&app);
        let mut rec = |ttfb: u64, dur: u64, out: u64, in_tok: u64| {
            let mut r = usage::Record::new("m", "a", "/messages");
            r.status = "ok".into();
            r.ttfb_ms = ttfb;
            r.out_tok = out;
            r.dur_ms = dur;
            r.in_tok = in_tok;
            r.in_tok_includes_cache = false;
            obs(&r);
        };
        // 100k prompt、缺省权重 0.5 → 阈值 37.5s：30s 首字 4 次都不算慢。
        for _ in 0..4 {
            rec(30_000, 31_000, 10, 100_000);
        }
        assert!(!app.state.slow_is_demoted("a", "m"), "长 prompt 的 30s 首字不应降级");
        // 超过放宽后的阈值（40s ≥ 37.5s）仍算慢，3 次降级。
        for _ in 0..3 {
            rec(40_000, 41_000, 10, 100_000);
        }
        assert!(app.state.slow_is_demoted("a", "m"));
        let reason = app.state.slow_snapshot()[0]["reason"].as_str().unwrap_or("").to_string();
        assert!(reason.contains("成本权重 1.50"), "降级原因应带成本权重：{reason}");

        // 同一条 30s 首字样本，在 promptCostWeight=0（关闭）时 3 次就降级 → 固定 25s 基线。
        let cfg0: Config = serde_json::from_value(json!({
            "promptCostWeight": 0,
            "providers": [
                { "id": "a", "baseURL": "https://a.test", "apiKey": "k1", "priority": 1, "models": ["m"] }
            ]
        }))
        .unwrap();
        let app0 = build(cfg0);
        let obs0 = slow_observer(&app0);
        for _ in 0..3 {
            let mut r = usage::Record::new("m", "a", "/messages");
            r.status = "ok".into();
            r.ttfb_ms = 30_000;
            r.out_tok = 10;
            r.dur_ms = 31_000;
            r.in_tok = 100_000;
            r.in_tok_includes_cache = false;
            obs0(&r);
        }
        assert!(app0.state.slow_is_demoted("a", "m"), "关闭权重时 30s 首字应按 25s 基线降级");

        // 生成速度阈值不乘成本权重：100k prompt 下 100 tok / 12s（8.3 tok/s）仍算慢。
        let app2 = build(app.cfg.clone());
        let obs2 = slow_observer(&app2);
        for _ in 0..3 {
            let mut r = usage::Record::new("m", "a", "/messages");
            r.status = "ok".into();
            r.ttfb_ms = 5_000;
            r.out_tok = 100;
            r.dur_ms = 17_000;
            r.in_tok = 100_000;
            r.in_tok_includes_cache = false;
            obs2(&r);
        }
        assert!(app2.state.slow_is_demoted("a", "m"), "慢生成不受 prompt 成本权重保护");
    }

    /// P1-1 流式空闲超时：持续有数据就不断；两段数据间隔超过 idle 就产出一个超时错误并结束。
    #[tokio::test]
    async fn idle_timeout_stream_times_out_when_no_data_arrives() {
        use futures_util::StreamExt;
        let inner = futures_util::stream::iter(vec![
            Ok::<Bytes, reqwest::Error>(Bytes::from_static(b"a")),
            Ok(Bytes::from_static(b"b")),
        ]);
        let mut s = IdleTimeoutStream::new(inner, Duration::from_millis(40));
        let first = s.next().await.expect("first").expect("ok chunk");
        assert_eq!(first, Bytes::from_static(b"a"));
        let second = s.next().await.expect("second").expect("ok chunk");
        assert_eq!(second, Bytes::from_static(b"b"));
        // 数据源已结束 → 正常结束，不误报超时
        assert!(s.next().await.is_none(), "上游正常结束时不应报空闲超时");

        // 数据源挂起不结束 → 到 idle 必须产出 TimedOut 错误，随后流结束。
        let pending = futures_util::stream::pending::<Result<Bytes, reqwest::Error>>();
        let mut s2 = IdleTimeoutStream::new(pending, Duration::from_millis(30));
        let began = std::time::Instant::now();
        let err = s2.next().await.expect("应有错误项").expect_err("应是超时错误");
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert!(began.elapsed() >= Duration::from_millis(25));
        assert!(s2.next().await.is_none(), "超时后流应结束");
    }
}
