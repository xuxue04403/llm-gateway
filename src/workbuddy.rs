//! WorkBuddy（CodeBuddy 桌面端）凭据支持。
//!
//! 为什么需要这个模块：WorkBuddy 5.6+ 把 `auth.accessToken` / `auth.refreshToken`
//! 以「静态加密」信封的形式存在
//! `%LOCALAPPDATA%\CodeBuddyExtension\Data\Public\auth\workbuddy-desktop.info` 里，
//! 解封密钥只存在于 WorkBuddy 自己的 Electron 主进程内（`process._linkedBinding
//! ('electron_browser_workbuddy_storage').loggerGet()`）。
//!
//! 所以这里做三件事：
//!   1. 用 **WorkBuddy 自己的 exe + `ELECTRON_RUN_AS_NODE=1`** 跑一段几行的 helper，
//!      把 `atRestSecretKey` 读出来（只在内存里缓存，绝不落盘、绝不记日志）。
//!   2. AES-256-GCM 解信封（算法与 AAD 逐字节对齐 WorkBuddy 5.6+）。
//!   3. 快到期时用 refreshToken 换新 token，并写一份**自己的**副本
//!      （`<配置目录>\workbuddy-auth\<provider>-<acct>.json`），绝不改桌面 App 的文件。
//!
//! 与 Node 版的差异：v1 不做注册表扫描与全盘目录扫描（Node 那套是为了兜住各种
//! 自定义安装位置），这里按「环境变量 → 固定路径 → `versions\*\` 取最高版本 →
//! `share-target`」的顺序找，覆盖官方安装器与绿色版两类布局。

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use crate::log::gwlog;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use base64::{engine::general_purpose::STANDARD as B64, Engine as _};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

/// 只在 WorkBuddy 主进程里可用的取密钥脚本（与 Node 版同一份）。
const HELPER: &str = "(async () => { let v = process._linkedBinding('electron_browser_workbuddy_storage').loggerGet(); if (v && typeof v.then === 'function') v = await v; process.stdout.write(typeof v === 'string' ? v : JSON.stringify(v)); })()";

/// 缓存「keyId → 32 字节密钥」。信封里自带 keyId，App 升级换密钥时靠它重探。
static RING: Mutex<Vec<(String, [u8; 32])>> = Mutex::new(Vec::new());
/// 探测失败的时间点：短时间内不重复 spawn（Node 版是 300s 冷却）。
static PROBE_FAILED_AT: Mutex<Option<std::time::Instant>> = Mutex::new(None);
const PROBE_FAIL_COOLDOWN: std::time::Duration = std::time::Duration::from_secs(300);

/// 解封后的凭据。
#[derive(Debug, Clone, Default)]
pub struct Cred {
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at_ms: i64,
    pub domain: String,
    pub uid: String,
    pub enterprise_id: Option<String>,
}

impl Cred {
    pub fn is_intl(&self) -> bool {
        let d = self.domain.to_ascii_lowercase();
        d == "workbuddy.ai" || d.ends_with(".workbuddy.ai")
    }

    /// 5 分钟余量内就提前刷新（与 Node 的 WORKBUDDY_REFRESH_MARGIN_MS 一致）。
    fn needs_refresh(&self) -> bool {
        self.expires_at_ms <= 0 || now_ms() + 5 * 60_000 >= self.expires_at_ms
    }
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// WorkBuddy 主程序候选（**必须是能 `ELECTRON_RUN_AS_NODE` 的那个 exe**）。
///
/// 官方安装器把真正的主体放在 `versions\<v>\WorkBuddy-app.exe`，根目录的
/// `WorkBuddy.exe` 只是启动器 —— 拿启动器跑 helper 会拿不到 binding。
fn candidates() -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = Vec::new();
    if let Ok(p) = std::env::var("WORKBUDDY_ELECTRON_BIN") {
        let p = p.trim();
        if !p.is_empty() {
            out.push(PathBuf::from(p));
        }
    }
    let mut roots: Vec<PathBuf> = Vec::new();
    for k in ["ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"] {
        if let Ok(v) = std::env::var(k) {
            if v.trim().is_empty() {
                continue;
            }
            let base = PathBuf::from(v);
            roots.push(base.join("WorkBuddy"));
            roots.push(base.join("Programs").join("WorkBuddy"));
        }
    }
    for root in &roots {
        // versions\<v>\WorkBuddy-app.exe 才是真正的 Electron 主体：根目录的
        // `WorkBuddy.exe` 只是启动器，跑 helper 只会打印 activation-log 然后走正常启动。
        // 所以主体优先，启动器垫底。
        let versions = root.join("versions");
        if let Ok(rd) = std::fs::read_dir(&versions) {
            let mut vs: Vec<(Vec<u64>, PathBuf)> = rd
                .filter_map(Result::ok)
                .filter(|e| e.path().is_dir())
                .map(|e| {
                    let name = e.file_name().to_string_lossy().to_string();
                    let parts: Vec<u64> = name
                        .split('.')
                        .map(|s| s.parse::<u64>().unwrap_or(0))
                        .collect();
                    (parts, e.path().join("WorkBuddy-app.exe"))
                })
                .collect();
            vs.sort_by(|a, b| b.0.cmp(&a.0));
            for (_, p) in vs {
                if p.is_file() {
                    out.push(p);
                }
            }
        }
        out.push(root.join("share-target").join("WorkBuddyShareTarget.exe"));
        out.push(root.join("WorkBuddy.exe"));
    }
    let mut seen = std::collections::HashSet::new();
    out.retain(|p| p.is_file() && seen.insert(p.to_string_lossy().to_lowercase()));
    out
}

/// 跑一次 helper 取 `atRestSecretKey`。
fn probe(exe: &Path) -> Option<String> {
    // 临时目录不可靠：外壳可能用 `-Environment` 覆盖掉 TMP/TEMP（实测会让
    // `std::env::temp_dir()` 落到 C:\Windows 这种没写权限的地方），所以再退一层到
    // 进程当前目录。
    let mut dirs = vec![std::env::temp_dir()];
    if let Ok(cwd) = std::env::current_dir() {
        dirs.push(cwd.join("workbuddy-probe"));
    }
    // 再退两层：%LOCALAPPDATA% 与「配置目录\workbuddy-probe」。
    // 实测有些环境（受限令牌、被改过的 TMP、只读的工作目录）前两个都会 EACCES，
    // 而用户自己的 LocalAppData 与配置目录通常一定可写。
    if let Ok(la) = std::env::var("LOCALAPPDATA") {
        if !la.trim().is_empty() {
            dirs.push(PathBuf::from(la).join("llm-gateway-rust").join("probe"));
        }
    }
    if let Ok(cfg) = std::env::var("DSH_GATEWAY_CONFIG") {
        if let Some(parent) = Path::new(&cfg).parent() {
            if !parent.as_os_str().is_empty() {
                dirs.push(parent.join("workbuddy-probe"));
            }
        }
    }
    let mut tried = Vec::new();
    let dir = dirs
        .into_iter()
        .map(|d| d.join(format!("llm-gw-wb-{}", std::process::id())))
        .find_map(|d| match std::fs::create_dir_all(&d) {
            Ok(()) => Some(d),
            Err(e) => {
                tried.push(format!("{}: {e}", d.display()));
                None
            }
        });
    let dir = match dir {
        Some(d) => d,
        None => {
            gwlog!("workbuddy 密钥探测：临时目录都不可用：{}", tried.join(" / "));
            return None;
        }
    };
    let helper = dir.join("helper.cjs");
    if let Err(e) = std::fs::write(&helper, HELPER) {
        gwlog!("workbuddy 密钥探测：写 helper 失败（{}）：{e}", helper.display());
        return None;
    }
    let out = std::process::Command::new(exe)
        .arg(&helper)
        .env("ELECTRON_RUN_AS_NODE", "1")
        .stdin(std::process::Stdio::null())
        .output();
    let out = match out {
        Ok(o) => o,
        Err(e) => {
            gwlog!("workbuddy 密钥探测：{} 启动失败：{e}", exe.display());
            let _ = std::fs::remove_dir_all(&dir);
            return None;
        }
    };
    if !out.status.success() {
        gwlog!(
            "workbuddy 密钥探测：{} 退出码 {:?}，stderr={}",
            exe.display(),
            out.status.code(),
            String::from_utf8_lossy(&out.stderr)
                .chars()
                .take(300)
                .collect::<String>()
        );
    }
    let txt = String::from_utf8_lossy(&out.stdout);
    let _ = std::fs::remove_dir_all(&dir);
    let v: Value = serde_json::from_str(txt.trim()).ok()?;
    v.get("atRestSecretKey")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_string)
}

/// 确保密钥环里有可用密钥；失败时按冷却窗口节流。
fn ensure_ring() -> Result<(), String> {
    {
        let ring = RING.lock().unwrap();
        if !ring.is_empty() {
            return Ok(());
        }
    }
    {
        let failed = PROBE_FAILED_AT.lock().unwrap();
        if let Some(t) = *failed {
            if t.elapsed() < PROBE_FAIL_COOLDOWN {
                return Err("静态加密密钥探测失败（冷却中）".into());
            }
        }
    }
    let mut err = String::from("没找到 WorkBuddy 主程序（可用 WORKBUDDY_ELECTRON_BIN 指定）");
    for exe in candidates() {
        if let Some(secret) = probe(&exe) {
            // key = SHA-256(secret)；keyId = SHA-256(key) 的 hex 前 16 位
            let key: [u8; 32] = Sha256::digest(secret.as_bytes()).into();
            let id = hex::encode(Sha256::digest(key));
            let mut ring = RING.lock().unwrap();
            ring.push((id[..16].to_string(), key));
            *PROBE_FAILED_AT.lock().unwrap() = None;
            return Ok(());
        }
        err = format!(
            "{} 取不到 atRestSecretKey（Electron 辅助脚本没返回密钥，详见网关日志里的探测失败原因）",
            exe.display()
        );
    }
    *PROBE_FAILED_AT.lock().unwrap() = Some(std::time::Instant::now());
    gwlog!("workbuddy 密钥探测失败：{err}");
    Err(err)
}

/// 逐字节照抄 WorkBuddy 的 `buildAuthenticatedContextAad`。
fn aad(key_id: &str, suite: u32) -> Vec<u8> {
    fn lp(v: &str) -> Vec<u8> {
        let b = v.as_bytes();
        let mut out = (b.len() as u32).to_be_bytes().to_vec();
        out.extend_from_slice(b);
        out
    }
    let mut out = b"WB-AAD\0".to_vec();
    out.push(1);
    out.extend(lp("WBEV1"));
    out.extend(lp("sym-v1"));
    out.extend(suite.to_be_bytes());
    out.extend(lp(key_id));
    out.extend([2u8, 0, 0]);
    out
}

/// 解开一个 `{ $wbEncrypted: 1, envelope }` 字段。
fn open_field(key: &[u8; 32], envelope: &str) -> Option<String> {
    let raw = B64.decode(envelope).ok()?;
    let inner: Value = serde_json::from_slice(&raw).ok()?;
    let suite = inner.get("suite").and_then(Value::as_u64).unwrap_or(1) as u32;
    let key_id = inner.get("keyId").and_then(Value::as_str).unwrap_or("");
    let b = |k: &str| -> Option<Vec<u8>> { B64.decode(inner.get(k)?.as_str()?).ok() };
    let nonce = b("nonce")?;
    let tag = b("authTag")?;
    let ct = b("ciphertext")?;
    if nonce.len() != 12 || tag.len() != 16 {
        return None;
    }
    let cipher = Aes256Gcm::new_from_slice(key).ok()?;
    let mut sealed = ct;
    sealed.extend_from_slice(&tag);
    let plain = cipher
        .decrypt(
            Nonce::from_slice(&nonce),
            Payload {
                msg: &sealed,
                aad: &aad(key_id, suite),
            },
        )
        .ok()?;
    String::from_utf8(plain).ok()
}

fn is_wrapped(v: &Value) -> bool {
    v.get("$wbEncrypted").and_then(Value::as_u64) == Some(1)
        && v.get("envelope").and_then(Value::as_str).is_some()
}

/// 把加密文档解成明文文档（`accessToken` / `refreshToken` 两处）。
///
/// 非加密文档原样返回 —— 老版本 WorkBuddy 直接把 token 明文写在里面。
pub fn open_auth_text(text: &str) -> Result<String, String> {
    let doc: Value = match serde_json::from_str(text) {
        Ok(v) => v,
        Err(_) => return Ok(text.to_string()),
    };
    if !doc.is_object() {
        return Ok(text.to_string());
    }
    let nested = doc.get("auth").map(Value::is_object).unwrap_or(false);
    let auth = if nested { &doc["auth"] } else { &doc };
    let wrapped: Vec<&str> = ["accessToken", "refreshToken"]
        .into_iter()
        .filter(|k| auth.get(*k).map(is_wrapped).unwrap_or(false))
        .collect();
    if wrapped.is_empty() {
        return Ok(text.to_string());
    }
    // 信封自己指名了 keyId：先按它找，找不到再重探一次（App 升级会换密钥）。
    let want = auth[wrapped[0]]
        .get("envelope")
        .and_then(Value::as_str)
        .and_then(|e| B64.decode(e).ok())
        .and_then(|b| serde_json::from_slice::<Value>(&b).ok())
        .and_then(|v| v.get("keyId").and_then(Value::as_str).map(str::to_string))
        .unwrap_or_default();
    ensure_ring()?;
    let mut key = {
        let ring = RING.lock().unwrap();
        ring.iter().find(|(id, _)| *id == want).map(|(_, k)| *k)
    };
    if key.is_none() {
        *PROBE_FAILED_AT.lock().unwrap() = None; // 强制重探
        ensure_ring()?;
        let ring = RING.lock().unwrap();
        key = ring
            .iter()
            .find(|(id, _)| *id == want)
            .or_else(|| if ring.len() == 1 { ring.first() } else { None })
            .map(|(_, k)| *k);
    }
    let key = key.ok_or_else(|| format!("密钥环里没有信封指名的 keyId={want}"))?;

    let mut out = doc.clone();
    let target = if nested {
        out.get_mut("auth").unwrap()
    } else {
        &mut out
    };
    for k in wrapped {
        let env = target[k].get("envelope").and_then(Value::as_str).unwrap_or("");
        let plain = open_field(&key, env)
            .ok_or_else(|| format!("字段 {k} 解封失败（GCM 校验不过：密钥或格式不匹配）"))?;
        target[k] = Value::String(plain);
    }
    Ok(out.to_string())
}

/// 从（已解封的）文档里取出凭据。
pub fn parse(text: &str) -> Option<Cred> {
    let doc: Value = serde_json::from_str(text).ok()?;
    let nested = doc.get("auth").map(Value::is_object).unwrap_or(false);
    let auth = if nested { &doc["auth"] } else { &doc };
    let account = if nested {
        doc.get("account").cloned().unwrap_or(Value::Null)
    } else {
        doc.clone()
    };
    let access = auth.get("accessToken").and_then(Value::as_str)?.trim().to_string();
    if access.is_empty() {
        return None;
    }
    let to_ms = |v: Option<&Value>| -> i64 {
        let n = v.and_then(Value::as_f64).unwrap_or(0.0);
        if n <= 0.0 {
            0
        } else if n > 1e12 {
            n as i64
        } else {
            (n * 1000.0) as i64
        }
    };
    Some(Cred {
        access_token: access,
        refresh_token: auth
            .get("refreshToken")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        expires_at_ms: to_ms(auth.get("expiresAt").or_else(|| auth.get("expires_at"))),
        domain: auth
            .get("domain")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        uid: account
            .get("uid")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string(),
        enterprise_id: account
            .get("enterpriseId")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

fn own_path(provider_id: &str, acct_id: &str) -> Option<PathBuf> {
    let cfg = std::env::var("DSH_GATEWAY_CONFIG").ok()?;
    let dir = Path::new(&cfg).parent()?.join("workbuddy-auth");
    let safe = |s: &str| -> String {
        s.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
                    c
                } else {
                    '_'
                }
            })
            .collect()
    };
    Some(dir.join(format!("{}-{}.json", safe(provider_id), safe(acct_id))))
}

/// 刷新 OAuth token：`POST {base}/plugin/auth/token/refresh`。
async fn refresh(
    client: &reqwest::Client,
    base: &str,
    cred: &Cred,
    ua: &str,
) -> Result<Cred, String> {
    if cred.refresh_token.is_empty() {
        return Err("无 refreshToken，需在 WorkBuddy 桌面 App 重新登录".into());
    }
    let origin = if cred.is_intl() {
        "https://www.workbuddy.ai"
    } else {
        "https://www.codebuddy.cn"
    };
    let mut rb = client
        .post(format!("{}/plugin/auth/token/refresh", base.trim_end_matches('/')))
        .header("accept", "application/json, text/plain, */*")
        .header("x-requested-with", "XMLHttpRequest")
        .header("origin", origin)
        .header("referer", format!("{origin}/"))
        .header("user-agent", ua)
        .header("x-refresh-token", &cred.refresh_token)
        .header("x-auth-refresh-source", "workbuddy");
    if let Some(e) = &cred.enterprise_id {
        rb = rb.header("x-enterprise-id", e);
    }
    let resp = rb
        .timeout(std::time::Duration::from_secs(30))
        .send()
        .await
        .map_err(|e| format!("刷新请求失败：{e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    if !status.is_success() {
        return Err(format!(
            "刷新被拒（HTTP {}）：{}",
            status.as_u16(),
            text.chars().take(200).collect::<String>()
        ));
    }
    let v: Value = serde_json::from_str(&text).map_err(|e| format!("刷新响应非 JSON：{e}"))?;
    let data = v.get("data").unwrap_or(&v);
    let pick = |k: &str| data.get(k).and_then(Value::as_str).map(str::to_string);
    let access = pick("accessToken").ok_or("刷新响应里没有 accessToken")?;
    let ttl = data
        .get("expiresIn")
        .and_then(Value::as_i64)
        .unwrap_or(0)
        .max(0);
    Ok(Cred {
        access_token: access,
        refresh_token: pick("refreshToken").unwrap_or_else(|| cred.refresh_token.clone()),
        expires_at_ms: if ttl > 0 { now_ms() + ttl * 1000 } else { cred.expires_at_ms },
        domain: pick("domain").unwrap_or_else(|| cred.domain.clone()),
        uid: cred.uid.clone(),
        enterprise_id: cred.enterprise_id.clone(),
    })
}

/// 解析一个 workbuddy 账户的可用凭据。
///
/// 顺序：自己的副本（更新过）→ 桌面 App 的 authFile（解封）→ 需要就先刷新。
/// 刷新成功会写回自己的副本；**绝不写**桌面 App 的文件。
pub async fn resolve(
    client: &reqwest::Client,
    provider_id: &str,
    acct_id: &str,
    auth_file: &str,
    base_url: &str,
) -> Result<Cred, String> {
    let own = own_path(provider_id, acct_id);
    let mut cred: Option<Cred> = None;
    if let Some(p) = own.as_ref() {
        if let Ok(t) = std::fs::read_to_string(p) {
            cred = parse(&t);
        }
    }
    if cred.is_none() {
        let raw = std::fs::read_to_string(auth_file)
            .map_err(|e| format!("读不到凭据文件 {auth_file}：{e}"))?;
        let open = open_auth_text(&raw)?;
        cred = Some(parse(&open).ok_or("凭据文件里没有 accessToken")?);
    }
    let mut cred = cred.unwrap();
    let ua = "CLI/2.63.2 CodeBuddy/2.63.2";
    if cred.needs_refresh() {
        match refresh(client, base_url, &cred, ua).await {
            Ok(n) => {
                cred = n;
                if let Some(p) = own.as_ref() {
                    if let Some(d) = p.parent() {
                        let _ = std::fs::create_dir_all(d);
                    }
                    let doc = json!({
                        "accessToken": cred.access_token,
                        "refreshToken": cred.refresh_token,
                        "expiresAt": cred.expires_at_ms,
                        "domain": cred.domain,
                        "uid": cred.uid,
                        "enterpriseId": cred.enterprise_id,
                    });
                    let _ = std::fs::write(p, doc.to_string());
                }
            }
            // 刷新失败但仍有过期 token：交给上游判 401（会走账户冷却），别在这里吞掉
            Err(e) => gwlog!("workbuddy#{}：刷新失败（{}），继续用旧 token", acct_id, e),
        }
    }
    Ok(cred)
}

/// WorkBuddy 请求头（对齐 Node `workbuddyHeaders(..., forChat=true)` 的国内版主力集合）。
///
/// 国际版与国内版是**两套头集**，这里按凭据域分流：国际版不发 `x-model-id` /
/// `x-product-code` 这些国内专有头。
pub fn request_headers(
    provider: &crate::config::Provider,
    cred: &Cred,
    model: &str,
) -> Vec<(String, String)> {
    // 供应商自己声明的头（如 x-product）在调用方合并后仍可覆盖这里
    let _ = provider;
    let intl = cred.is_intl();
    let origin = if intl {
        "https://www.workbuddy.ai"
    } else {
        "https://www.codebuddy.cn"
    };
    let mut h: Vec<(String, String)> = vec![
        ("accept".into(), if intl { "application/json".into() } else { "application/json, text/plain, */*".into() }),
        ("x-requested-with".into(), "XMLHttpRequest".into()),
        ("origin".into(), origin.into()),
        ("referer".into(), format!("{origin}/")),
        ("content-type".into(), "application/json".into()),
        ("x-product".into(), "SaaS".into()),
        ("authorization".into(), format!("Bearer {}", cred.access_token)),
    ];
    if !cred.uid.is_empty() {
        h.push(("x-user-id".into(), cred.uid.clone()));
    }
    if let Some(e) = &cred.enterprise_id {
        h.push(("x-enterprise-id".into(), e.clone()));
    }
    h.push((
        "x-domain".into(),
        if intl {
            "www.workbuddy.ai".into()
        } else if cred.domain.is_empty() {
            "www.codebuddy.cn".into()
        } else {
            cred.domain.clone()
        },
    ));
    // 桌面身份（决定腾讯控制台「使用端」归属）
    let app_version = installed_app_version().unwrap_or_else(|| "5.5.6".to_string());
    let ide = if intl { "5.7.6".to_string() } else { app_version.clone() };
    h.push(("x-ide-type".into(), "WorkBuddy".into()));
    h.push(("x-ide-name".into(), "WorkBuddy".into()));
    h.push(("x-ide-version".into(), ide.clone()));
    h.push((
        "user-agent".into(),
        if intl {
            format!("workbuddy-ai/{ide} workbuddy-ai/{ide} CLI/2.156.0")
        } else {
            format!("WorkBuddy/{app_version} WorkBuddy/{app_version} CLI/2.63.2")
        },
    ));
    // 会话渠道头：32 位小写 hex（官方抓包就是这么发的，带横线的 UUID 是格式指纹）
    let hex32 = || hex::encode(rand::random::<[u8; 16]>());
    let (conv, req, msg) = (hex32(), hex32(), hex32());
    h.push(("x-conversation-id".into(), conv));
    h.push(("x-conversation-request-id".into(), req.clone()));
    h.push(("x-conversation-message-id".into(), msg.clone()));
    // 国内版 x-request-id 同 requestId；国际版同 messageId
    h.push((
        "x-request-id".into(),
        if intl { msg.clone() } else { req.clone() },
    ));
    h.push(("x-request-trace-id".into(), hex32()));
    // B3 / W3C trace 四件套：官方客户端（sidecar CLI 是 node）无条件发，国内国际都有。
    // 抓包见 1.1.1 `codebuddy_proxy.py:1739-1745`。极少数中转会把未知 trace 头当异常输入，
    // 用 `DSH_GATEWAY_WB_TRACE=0` 关掉。
    if std::env::var("DSH_GATEWAY_WB_TRACE").map(|v| v.trim() != "0").unwrap_or(true) {
        let trace_id = hex32();
        let span_id = hex32()[..16].to_string();
        let parent = hex32()[..16].to_string();
        h.push(("x-b3-traceid".into(), trace_id.clone()));
        h.push(("x-b3-spanid".into(), span_id.clone()));
        h.push(("x-b3-parentspanid".into(), parent));
        h.push(("x-b3-sampled".into(), "1".into()));
        h.push(("b3".into(), format!("{trace_id}-{span_id}-1")));
        h.push(("x-trace-id".into(), trace_id.clone()));
        h.push(("traceparent".into(), format!("00-{trace_id}-{span_id}-01")));
    }
    if intl {
        h.push(("x-root-request-id".into(), hex32()));
        h.push(("x-agent-purpose".into(), "conversation".into()));
        h.push(("x-agent-type".into(), "main".into()));
        h.push(("x-private-data".into(), "true".into()));
        h.push(("x-codebuddy-request".into(), "1".into()));
    } else {
        h.push(("accept".into(), "*/*".into()));
        h.push(("accept-language".into(), "*".into()));
        h.push(("sec-fetch-mode".into(), "cors".into()));
        h.push(("x-agent-intent".into(), "craft".into()));
        h.push(("x-product-code".into(), "codebuddy".into()));
        h.push(("x-env-id".into(), "production".into()));
        h.push(("x-product-version".into(), ide));
        if !model.is_empty() {
            h.push(("x-model-id".into(), model.to_string()));
        }
    }
    h
}

/// 本机装的是哪个版本的 WorkBuddy（拼 UA / x-ide-version 用）。
fn installed_app_version() -> Option<String> {
    for exe in candidates() {
        // ...\versions\5.12.3\WorkBuddy-app.exe → 5.12.3
        if let Some(p) = exe.parent() {
            if p.file_name().map(|n| n == "versions").unwrap_or(false) {
                continue;
            }
            if let Some(name) = p.file_name() {
                let s = name.to_string_lossy();
                if s.chars().next().map(|c| c.is_ascii_digit()).unwrap_or(false)
                    && s.contains('.')
                {
                    return Some(s.to_string());
                }
            }
        }
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sealed(key: &[u8; 32], key_id: &str, plain: &str) -> String {
        let cipher = Aes256Gcm::new_from_slice(key).unwrap();
        let nonce = [7u8; 12];
        let ct = cipher
            .encrypt(
                Nonce::from_slice(&nonce),
                Payload {
                    msg: plain.as_bytes(),
                    aad: &aad(key_id, 1),
                },
            )
            .unwrap();
        let (body, tag) = ct.split_at(ct.len() - 16);
        let inner = json!({
            "suite": 1,
            "keyId": key_id,
            "nonce": B64.encode(nonce),
            "authTag": B64.encode(tag),
            "ciphertext": B64.encode(body),
        });
        B64.encode(inner.to_string())
    }

    #[test]
    fn aad_layout_is_byte_exact() {
        let a = aad("9127dea1b44020a7", 1);
        // 头 + 版本 + 两个 lp + suite + keyId lp + 尾三字节
        assert_eq!(&a[..7], b"WB-AAD\0");
        assert_eq!(a[7], 1);
        assert_eq!(a[8..12], 5u32.to_be_bytes()); // "WBEV1" 长度 5
        assert_eq!(&a[12..17], b"WBEV1");
        assert_eq!(a[17..21], 6u32.to_be_bytes()); // "sym-v1"
        assert_eq!(&a[a.len() - 3..], &[2, 0, 0]);
    }

    #[test]
    fn open_field_roundtrip_and_rejects_wrong_key() {
        let key: [u8; 32] = Sha256::digest(b"s3cret").into();
        let id = hex::encode(Sha256::digest(key));
        let env = sealed(&key, &id[..16], "hello-token");
        assert_eq!(open_field(&key, &env).as_deref(), Some("hello-token"));
        // 换一把密钥必须解不开（GCM 校验失败），绝不能返回乱码
        let other: [u8; 32] = Sha256::digest(b"other").into();
        assert!(open_field(&other, &env).is_none());
    }

    #[test]
    fn parse_document_reads_nested_auth() {
        let doc = json!({
            "account": {"uid": "u1", "enterpriseId": "e1"},
            "auth": {"accessToken": "at", "refreshToken": "rt", "expiresAt": 1798896546960i64, "domain": "www.workbuddy.cn"}
        });
        let c = parse(&doc.to_string()).unwrap();
        assert_eq!(c.access_token, "at");
        assert_eq!(c.uid, "u1");
        assert_eq!(c.enterprise_id.as_deref(), Some("e1"));
        assert_eq!(c.expires_at_ms, 1798896546960);
        assert!(!c.is_intl());
    }

    #[test]
    fn plaintext_document_passes_through() {
        let doc = r#"{"auth":{"accessToken":"plain"}}"#;
        assert_eq!(open_auth_text(doc).unwrap(), doc);
    }
}
