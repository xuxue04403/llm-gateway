//! Freebuff 免费车道适配层。
//!
//! 这是整个引擎里最"脏"的一块：上游对**头集合、metadata 键集合、system 前缀**做
//! 逐字节校验，任何一处不符就 403 `free_mode_cli_required` / `third_party_client_warning`，
//! 而且每错一次会记一次 strike（5 次封号）。所以这里逐行对齐 Node 版
//! `freebuffDecorateRequest` 及其上游函数，不做"看起来更合理"的改写。
//!
//! 链路：
//!   GET  /api/v1/freebuff/models          拉目录（拿 fetchId + handle 映射）
//!   POST /api/v1/freebuff/device-keys     注册设备公钥（未注册时补一次）
//!   POST /api/v1/agent-runs               START 取 runId
//!   POST /api/v1/freebuff/session/admission 开会话并绑模型
//!   POST /api/v1/chat/completions         真正的对话

use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

// ---------------- 常量（逐字对齐 Node） ----------------

/// CLI 版本头。Desktop 的 0.0.188 会被判非 CLI。
pub const CLIENT_VERSION: &str = "0.2.38";
/// UA 结尾必须是 `runtime/browser`。
pub const USER_AGENT: &str =
    "ai-sdk/openai-compatible/0.0.0-test/codebuff ai-sdk/provider-utils/3.0.25 runtime/browser";
/// 终端环境指纹（照抄 0.2.38 抓包）。
pub const CLIENT_ENV: &str = "v1;in=0;out=0;tp=none;term=1;ct=0;sz=0x0;ci=0;ssh=0;l=0;p=na;g=na;osc=0;tzo=0;px=none;tls=1;ca=0;cde=none;ctr=na;vm=na;wsl=0";
/// 输入画像。
pub const INPUT_PROFILE: &str = "v1;tc=6;ke=6;mc=0;pc=0;pe=0;ms=1986;cps=6";
/// 免费车道根 agent。
pub const ROOT_AGENT_ID: &str = "base3-free-catalog";
/// repo_snapshot 占位。
pub const REPO_SNAPSHOT: &str = "{\"gitAvailable\":false,\"repositoryVisibility\":\"unknown\",\"fileCount\":1,\"fileCountIsLowerBound\":false,\"testFileCount\":0,\"changedFileCount\":0,\"changedFileScanTruncated\":false}";
/// 免费车道入场券：`messages[0]` 必须以这句开头，改一个字符都 403。
pub const AGENT_SYSTEM_PREFIX: &str = "You are Buffy, the coding agent behind Codebuff.";
/// 目录缓存 10 分钟。
pub const CATALOG_TTL: Duration = Duration::from_secs(600);
/// 会话到期安全边界。
pub const SESSION_SKEW: Duration = Duration::from_secs(5);
/// 默认主机。
pub const DEFAULT_HOST: &str = "https://www.codebuff.com";

// ---------------- 工具函数 ----------------

/// 把模型名压成可比较的 slug。
pub fn slug(name: &str) -> String {
    let s = name.to_ascii_lowercase();
    let s = s.strip_prefix("freebuff/").unwrap_or(&s);
    let mut out = String::with_capacity(s.len());
    let mut prev_dash = false;
    for c in s.chars() {
        if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '.' {
            out.push(c);
            prev_dash = false;
        } else if !prev_dash {
            out.push('-');
            prev_dash = true;
        }
    }
    out.trim_matches('-').to_string()
}

pub fn b64url(bytes: &[u8]) -> String {
    base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bytes)
}

pub fn sha256_hex(text: &str) -> String {
    hex::encode(Sha256::digest(text.as_bytes()))
}

fn trim_slash(s: &str) -> &str {
    s.trim_end_matches('/')
}

/// 把 baseURL 归一到主机（不含 /api/v1）。
pub fn host_of(base_url: &str) -> String {
    let b = trim_slash(base_url.trim());
    if b.is_empty() {
        return DEFAULT_HOST.to_string();
    }
    if let Ok(u) = url::Url::parse(b) {
        if let Some(host) = u.host_str() {
            // 端口必须保留：本机 mock / 自建反代都靠它区分
            return match u.port() {
                Some(p) => format!("{}://{}:{}", u.scheme(), host, p),
                None => format!("{}://{}", u.scheme(), host),
            };
        }
    }
    let mut s = b.to_string();
    for pat in ["/api/v", "/v"] {
        if let Some(idx) = s.rfind(pat) {
            let tail = &s[idx + pat.len()..];
            if !tail.is_empty() && tail.chars().all(|c| c.is_ascii_digit()) {
                s.truncate(idx);
                break;
            }
        }
    }
    if s.is_empty() {
        DEFAULT_HOST.to_string()
    } else {
        s
    }
}

/// 上游真实路径：内部路径 + `/api/v1` 前缀。
pub fn api_path(upstream_path: &str) -> String {
    let p = upstream_path.trim();
    if p.len() >= 5 && p[..5].eq_ignore_ascii_case("/api/") {
        return p.to_string();
    }
    format!("/api/v1{}", if p.starts_with('/') { p.to_string() } else { format!("/{p}") })
}

/// 配置目录：`~/.config/manicode`（Windows 也是这个路径）。
pub fn config_dir() -> PathBuf {
    if let Ok(dir) = std::env::var("FREEBUFF_CONFIG_DIR") {
        let d = dir.trim();
        if !d.is_empty() {
            return PathBuf::from(d);
        }
    }
    let home = std::env::var("USERPROFILE")
        .or_else(|_| std::env::var("HOME"))
        .unwrap_or_else(|_| ".".to_string());
    Path::new(&home).join(".config").join("manicode")
}

fn client_id() -> String {
    use rand::Rng;
    const CHARS: &[u8] = b"abcdefghijklmnopqrstuvwxyz0123456789";
    let mut rng = rand::thread_rng();
    (0..11)
        .map(|_| CHARS[rng.gen_range(0..CHARS.len())] as char)
        .collect()
}

// ---------------- 凭据 ----------------

#[derive(Debug, Clone)]
pub struct FreebuffDevice {
    pub public_key: String,
    pub private_key: String,
    pub registrations: std::collections::BTreeMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct FreebuffCredential {
    pub token: String,
    pub user_id: String,
    pub device: Option<FreebuffDevice>,
    /// 本机时区（服务端按它算每日额度重置）
    pub timezone: String,
    /// 读凭据时遇到的错误（有内联 Key 时用于诊断，不参与逻辑）
    pub last_error: Option<String>,
}

/// 读本机 Freebuff 登录态。
pub fn read_credential() -> Result<FreebuffCredential, String> {
    let dir = config_dir();
    let file = dir.join("credentials.json");
    let device_file = dir.join("device-key.json");

    let raw = std::fs::read_to_string(&file)
        .map_err(|e| format!("读不到 {}（{e}）", file.display()))?;
    let v: Value = serde_json::from_str(&raw)
        .map_err(|e| format!("{} 不是合法 JSON（{e}）", file.display()))?;
    let d = v.get("default").filter(|x| x.is_object()).unwrap_or(&v);

    let mut token = d
        .get("authToken")
        .or_else(|| d.get("accessToken"))
        .or_else(|| d.get("token"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let user_id = d
        .get("userId")
        .or_else(|| d.get("id"))
        .or_else(|| d.get("email"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();

    if token.is_empty() && d.get("tokenStore").and_then(Value::as_str) == Some("keychain") {
        token = keychain_token(&file).unwrap_or_default();
        if token.is_empty() {
            return Err(format!(
                "credentials.json 的令牌存在系统钥匙串里（tokenStore=keychain），凭据管理器里取不到；\
                 请确认已用 Freebuff CLI 登录，或设环境变量 FREEBUFF_TOKEN"
            ));
        }
    }
    if token.is_empty() {
        if let Ok(t) = std::env::var("FREEBUFF_TOKEN") {
            token = t.trim().to_string();
        }
    }
    if token.is_empty() {
        return Err("未找到 Freebuff 登录凭据（credentials.json 无令牌且 FREEBUFF_TOKEN 未设置）".into());
    }

    let device = std::fs::read_to_string(&device_file)
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| {
            let pk = v.get("publicKey").and_then(Value::as_str)?.to_string();
            let sk = v.get("privateKey").and_then(Value::as_str)?.to_string();
            let mut regs = std::collections::BTreeMap::new();
            if let Some(map) = v.get("registrations").and_then(Value::as_object) {
                for (k, val) in map {
                    if let Some(s) = val.as_str() {
                        regs.insert(k.clone(), s.to_string());
                    }
                }
            }
            Some(FreebuffDevice {
                public_key: pk,
                private_key: sk,
                registrations: regs,
            })
        });

    Ok(FreebuffCredential {
        token,
        user_id,
        device,
        timezone: local_timezone(),
        last_error: None,
    })
}

fn local_timezone() -> String {
    // 用 chrono 拿 IANA 名不容易；这里读 Windows 的 TZ 环境变量或退回 UTC 偏移写法
    if let Ok(tz) = std::env::var("TZ") {
        let t = tz.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    let offset = chrono::Local::now().offset().local_minus_utc();
    let sign = if offset < 0 { '-' } else { '+' };
    let mins = offset.abs() / 60;
    format!("{sign}{:02}:{:02}", mins / 60, mins % 60)
}

/// 从 Windows 凭据管理器取 keytar 令牌。
fn keychain_token(file: &Path) -> Option<String> {
    let file_str = file.to_string_lossy().to_string();
    for service in ["freebuff-cli", "codebuff-cli"] {
        let target = format!("{service}/{file_str}");
        if let Some(t) = crate::wincred::read_generic_password(&target) {
            if !t.is_empty() {
                crate::log::log("freebuff 令牌已从 Windows 凭据管理器读取（keytar / tokenStore=keychain）");
                return Some(t);
            }
        }
    }
    None
}

/// 解码 base64 或 base64url（有无填充都认）。
fn decode_any_base64(s: &str) -> Result<Vec<u8>, String> {
    use base64::engine::general_purpose::{STANDARD, STANDARD_NO_PAD, URL_SAFE, URL_SAFE_NO_PAD};
    use base64::Engine;
    let t = s.trim();
    if t.is_empty() {
        return Err("空串".into());
    }
    URL_SAFE_NO_PAD
        .decode(t)
        .or_else(|_| URL_SAFE.decode(t))
        .or_else(|_| STANDARD_NO_PAD.decode(t))
        .or_else(|_| STANDARD.decode(t))
        .map_err(|e| format!("不是合法 base64/base64url（{e}）"))
}

/// 设备 keyId：优先按 scope 命中，其次取第一个注册值。
pub fn device_key_id(device: &FreebuffDevice, host: &str, user_id: &str) -> String {
    let scope = format!("{} user:{}", trim_slash(host), user_id);
    if let Some(v) = device.registrations.get(&scope) {
        return v.clone();
    }
    device
        .registrations
        .values()
        .next()
        .cloned()
        .unwrap_or_default()
}

/// 设备签名三头（Ed25519）。没有设备密钥时返回空（降级成无签名形态）。
pub fn device_headers(
    cred: &FreebuffCredential,
    host: &str,
    method: &str,
    pathname: &str,
    body: &str,
    fetch_id: &str,
) -> Vec<(String, String)> {
    let Some(device) = cred.device.as_ref() else {
        return Vec::new();
    };
    let key_id = device_key_id(device, host, &cred.user_id);
    if device.private_key.is_empty() || key_id.is_empty() {
        return Vec::new();
    }
    let now = chrono::Utc::now().timestamp_millis();
    let payload = [
        "freebuff-device-v1",
        &method.to_ascii_uppercase(),
        pathname,
        &now.to_string(),
        &sha256_hex(body),
        fetch_id,
    ]
    .join("\n");

    // 私钥是 base64url 无填充（64 字符 = 48 字节 PKCS#8 DER），也可能是标准 base64
    let Ok(der) = decode_any_base64(&device.private_key) else {
        crate::log::log("freebuff 设备签名失败：privateKey 不是合法 base64/base64url");
        return Vec::new();
    };
    // Ed25519 私钥：PKCS#8 DER（48 字节，末尾 32 字节是种子）或裸 32 字节种子
    let seed: Option<[u8; 32]> = if der.len() == 32 {
        der.as_slice().try_into().ok()
    } else if der.len() >= 32 {
        der[der.len() - 32..].try_into().ok()
    } else {
        None
    };
    let Some(seed) = seed else {
        crate::log::log("freebuff 设备签名失败：privateKey 解出来不足 32 字节");
        return Vec::new();
    };
    let key = SigningKey::from_bytes(&seed);
    let sig = key.sign(payload.as_bytes());
    vec![
        ("x-freebuff-device-key".into(), key_id),
        ("x-freebuff-device-ts".into(), now.to_string()),
        ("x-freebuff-device-sig".into(), b64url(&sig.to_bytes())),
    ]
}

// ---------------- 目录 / 会话 ----------------

#[derive(Debug, Clone, Default)]
pub struct Catalog {
    pub fetch_id: String,
    /// (key, handle, displayName, access)
    pub rows: Vec<CatalogRow>,
    pub at: Option<Instant>,
}

#[derive(Debug, Clone, Default)]
pub struct CatalogRow {
    pub key: String,
    pub handle: String,
    pub display_name: String,
    pub access: String,
}

impl Catalog {
    /// 目录行 → 对外模型 id（slug 去重、保序）。
    pub fn ids(&self) -> Vec<String> {
        let mut seen = std::collections::HashSet::new();
        let mut out = Vec::new();
        for row in &self.rows {
            if row.access == "locked" && row.handle.is_empty() {
                continue;
            }
            let base = slug(if !row.display_name.is_empty() {
                &row.display_name
            } else if !row.key.is_empty() {
                &row.key
            } else {
                &row.handle
            });
            if base.is_empty() || !seen.insert(base.clone()) {
                continue;
            }
            out.push(base);
        }
        out
    }

    /// 把请求模型名解析成 handle。
    pub fn resolve_handle(&self, requested: &str) -> String {
        let want = requested.trim();
        for row in &self.rows {
            if row.handle == want {
                return row.handle.clone();
            }
        }
        for row in &self.rows {
            if row.key == want {
                return if row.handle.is_empty() {
                    row.key.clone()
                } else {
                    row.handle.clone()
                };
            }
        }
        let s = slug(want);
        for row in &self.rows {
            let name = if row.display_name.is_empty() {
                &row.key
            } else {
                &row.display_name
            };
            if slug(name) == s {
                return if row.handle.is_empty() {
                    row.key.clone()
                } else {
                    row.handle.clone()
                };
            }
        }
        want.to_string()
    }

    pub fn is_fresh(&self) -> bool {
        self.at.map(|t| t.elapsed() < CATALOG_TTL).unwrap_or(false)
    }
}

/// 会话。
#[derive(Debug, Clone)]
pub struct Session {
    pub instance_id: String,
    pub attempt_id: String,
    pub handle: String,
    pub expires_at: Instant,
    pub run_id: String,
    pub local: bool,
}

/// 给上游错误码补一句人话（这些码本身信息量为零）。
pub fn explain_status(status: u16, text: &str) -> &'static str {
    let body = text;
    match status {
        402 => "（免费额度不足：该模型要消耗 freebucks，换个 0fb 的模型或等每日额度重置）",
        403 if body.contains("third_party_client_warning") => {
            "（官方免费车只认官方 CLI/桌面端：请求里自带 x-freebuff-instance-id 认领实例会被判第三方客户端）"
        }
        403 if body.contains("free_mode_cli_required") => {
            "（被判成非官方客户端：messages[0] 的 system 提示词没有以 \"You are Buffy, the coding agent behind Codebuff.\" 开头）"
        }
        403 => "（上游拒绝：检查账号是否被封禁/地区限制）",
        409 if body.contains("model_unavailable") => {
            "（该模型不在本账户的免费开放列表里：换一个模型；带 withdrawn 的已被下架）"
        }
        409 if body.contains("session_superseded") || body.contains("session_model_mismatch") => {
            "（会话被别的客户端接管：同一账号同时只能有一个 Freebuff 会话）"
        }
        410 => "（免费会话已结束：下一条消息会重新开会话）",
        428 => "（免费车等待室：账号当前排不到免费会话（容量/地区），稍后重试）",
        429 if body.contains("rate_limited") => "（免费额度已用完：等额度重置后再试）",
        429 => "（限流）",
        _ => "",
    }
}

/// 给 chat body 注入免费车道要求的元数据。每一项都对应一个实测后果。
pub fn inject_body(body: &mut Value, session: &Session) -> () {
    body["model"] = json!(session.handle);
    ensure_agent_system(body);
    let mut meta = body
        .get("codebuff_metadata")
        .filter(|v| v.is_object())
        .cloned()
        .unwrap_or_else(|| json!({}));
    meta["run_id"] = json!(session.run_id);
    if !meta.get("client_id").and_then(Value::as_str).map(|s| !s.is_empty()).unwrap_or(false) {
        meta["client_id"] = json!(client_id());
    }
    meta["cost_mode"] = json!("free");
    let instance = if session.instance_id.starts_with("cli:") {
        session.instance_id.clone()
    } else {
        format!("cli:{}", session.instance_id)
    };
    meta["freebuff_instance_id"] = json!(instance);
    meta["freebuff_multi_session"] = json!("1");
    meta["surface"] = json!("cli");
    meta["freebuff_client_env"] = json!(CLIENT_ENV);
    meta["freebuff_input_profile"] = json!(INPUT_PROFILE);
    let trace = meta
        .get("trace_session_id")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
        .unwrap_or_else(|| {
            if session.attempt_id.is_empty() {
                uuid_like()
            } else {
                session.attempt_id.clone()
            }
        });
    meta["trace_session_id"] = json!(trace);
    meta["llm_step_number"] = json!("1");
    meta["repo_snapshot"] = json!(REPO_SNAPSHOT);
    // 官方 CLI 每个 chat 都带这组 compaction_*，gate 对键集合做校验
    meta["compaction_version"] = json!("summary-v1");
    meta["compaction_root_model"] = json!(session.handle);
    meta["compaction_root_version"] = json!("summary-v1");
    meta["compaction_root_run_id"] = json!(session.run_id);
    meta["compaction_request_id"] = json!(uuid_like());
    meta["compaction_request_group"] = json!("other");
    body["codebuff_metadata"] = meta;
    if !body.get("provider").map(|v| v.is_object()).unwrap_or(false) {
        body["provider"] = json!({ "data_collection": "deny" });
    }
    body["stream"] = json!(true);
}

fn uuid_like() -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    let mut b = [0u8; 16];
    rng.fill(&mut b);
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    format!(
        "{}-{}-{}-{}-{}",
        hex::encode(&b[0..4]),
        hex::encode(&b[4..6]),
        hex::encode(&b[6..8]),
        hex::encode(&b[8..10]),
        hex::encode(&b[10..16])
    )
}

/// 生成一个 UUID v4（对外暴露，session/admission 都要用）。
pub fn uuid() -> String {
    uuid_like()
}

/// 把 Buffy system 提示词垫到 messages 最前面（保留原有 system 内容）。
fn ensure_agent_system(body: &mut Value) {
    let Some(msgs) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    if msgs.is_empty() {
        return;
    }
    let text_of = |m: &Value| -> String {
        if let Some(s) = m.get("content").and_then(Value::as_str) {
            return s.to_string();
        }
        if let Some(arr) = m.get("content").and_then(Value::as_array) {
            for p in arr {
                if p.get("type").and_then(Value::as_str) == Some("text") {
                    if let Some(t) = p.get("text").and_then(Value::as_str) {
                        return t.to_string();
                    }
                }
            }
        }
        String::new()
    };
    let prepend = |text: &str| -> String {
        if text.is_empty() {
            AGENT_SYSTEM_PREFIX.to_string()
        } else {
            format!("{AGENT_SYSTEM_PREFIX}\n\n{text}")
        }
    };
    let first_is_system = msgs
        .first()
        .map(|m| m.get("role").and_then(Value::as_str) == Some("system"))
        .unwrap_or(false);
    if first_is_system {
        let cur = text_of(&msgs[0]);
        if cur.starts_with(AGENT_SYSTEM_PREFIX) {
            return;
        }
        msgs[0]["content"] = json!(prepend(&cur));
    } else {
        msgs.insert(0, json!({ "role": "system", "content": AGENT_SYSTEM_PREFIX }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn slug_rules() {
        assert_eq!(slug("Solar Pro 4"), "solar-pro-4");
        assert_eq!(slug("freebuff/solar-pro4"), "solar-pro4");
        assert_eq!(slug("DeepSeek-V4.1-Flash"), "deepseek-v4.1-flash");
    }

    #[test]
    fn host_normalization() {
        assert_eq!(host_of("https://www.codebuff.com"), "https://www.codebuff.com");
        assert_eq!(host_of("https://www.codebuff.com/api/v1"), "https://www.codebuff.com");
        assert_eq!(host_of("https://x.dev/v2/"), "https://x.dev");
        assert_eq!(host_of("http://127.0.0.1:3299"), "http://127.0.0.1:3299");
        assert_eq!(host_of(""), DEFAULT_HOST);
    }

    #[test]
    fn api_path_prefixes() {
        assert_eq!(api_path("/chat/completions"), "/api/v1/chat/completions");
        assert_eq!(api_path("/api/v1/agent-runs"), "/api/v1/agent-runs");
        assert_eq!(api_path("chat/completions"), "/api/v1/chat/completions");
    }

    #[test]
    fn resolve_handle_orders() {
        let cat = Catalog {
            fetch_id: "f".into(),
            rows: vec![
                CatalogRow {
                    key: "m-1".into(),
                    handle: "fbm1.aaa".into(),
                    display_name: "DeepSeek V4.1 Flash".into(),
                    access: "free".into(),
                },
                CatalogRow {
                    key: "m-2".into(),
                    handle: String::new(),
                    display_name: "Locked".into(),
                    access: "locked".into(),
                },
            ],
            at: None,
        };
        assert_eq!(cat.resolve_handle("fbm1.aaa"), "fbm1.aaa");
        assert_eq!(cat.resolve_handle("m-1"), "fbm1.aaa");
        assert_eq!(cat.resolve_handle("deepseek-v4.1-flash"), "fbm1.aaa");
        // locked 且无 handle → 不进 id 列表
        assert_eq!(cat.ids(), vec!["deepseek-v4.1-flash".to_string()]);
    }

    #[test]
    fn injects_metadata_and_prefix() {
        let mut body = json!({
            "messages": [
                {"role":"system","content":"be nice"},
                {"role":"user","content":"hi"}
            ]
        });
        let s = Session {
            instance_id: "abc".into(),
            attempt_id: "att".into(),
            handle: "fbm1.x".into(),
            expires_at: Instant::now(),
            run_id: "run1".into(),
            local: false,
        };
        inject_body(&mut body, &s);
        assert_eq!(body["model"], "fbm1.x");
        assert_eq!(body["stream"], true);
        assert_eq!(body["codebuff_metadata"]["cost_mode"], "free");
        assert_eq!(body["codebuff_metadata"]["freebuff_instance_id"], "cli:abc");
        assert_eq!(body["codebuff_metadata"]["surface"], "cli");
        assert!(body["codebuff_metadata"]["compaction_request_id"].is_string());
        let sys = body["messages"][0]["content"].as_str().unwrap();
        assert!(sys.starts_with(AGENT_SYSTEM_PREFIX));
        assert!(sys.ends_with("be nice"));
    }

    #[test]
    fn inserts_system_when_missing() {
        let mut body = json!({"messages":[{"role":"user","content":"hi"}]});
        let s = Session {
            instance_id: "cli:x".into(),
            attempt_id: String::new(),
            handle: "h".into(),
            expires_at: Instant::now(),
            run_id: "r".into(),
            local: true,
        };
        inject_body(&mut body, &s);
        assert_eq!(body["messages"][0]["role"], "system");
        assert_eq!(body["messages"][0]["content"], AGENT_SYSTEM_PREFIX);
        // 已经是 cli: 前缀就不重复加
        assert_eq!(body["codebuff_metadata"]["freebuff_instance_id"], "cli:x");
    }

    #[test]
    fn sha256_matches_known_vector() {
        assert_eq!(
            sha256_hex(""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }
}
