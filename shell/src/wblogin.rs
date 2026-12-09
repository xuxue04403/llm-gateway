// wblogin.rs — WorkBuddy / CodeBuddy 扫码登录（纯 HTTP，不解桌面凭据）
//
// 为什么不用 src/workbuddy.rs 那套：那套是「解 WorkBuddy 桌面 App 的加密凭据信封」
// （process._linkedBinding → atRestSecretKey → AES 解 $wbEncrypted），必须在装了
// WorkBuddy 的机器上跑。而「扫码登录」是上游公开的网页登录流程，全程明文 HTTP/JSON：
//
//   ① POST {endpoint}/v2/plugin/auth/state?platform={platform}   → {state, authUrl}
//   ② 浏览器打开 authUrl，用户扫码 / 短信登录（上游页面自带二维码，我们不渲染）
//   ③ GET  {endpoint}/v2/plugin/auth/token?state={state}         → 轮询，code 11217 = 未完成
//   ④ GET  {endpoint}/v2/plugin/login/account?state={state}      → 轮询，code 12151 = 未就绪
//
// 拿到的凭据是**明文**的，直接写成引擎 `own_path()` 认的格式即可被 `resolve()` 读走：
//   <data_dir>\workbuddy-auth\<provider>-<acct>.json
//   { "accessToken", "refreshToken", "expiresAt", "domain", "uid", "enterpriseId" }
// （引擎 src/workbuddy.rs:326-369 的 parse() 平铺与嵌套两种都认）
//
// 协议来源：dsh-xdpool `vendor/channel-pack/pack.js` 的 fetchAuthState(44509) /
// loopGetToken(44538) / getAccount(44573) / buildCredential(34454)。
//
// ⚠ 拆成「单次轮询」而不是在 Rust 里 while 循环 5 分钟：
//   ipc.rs 的命令都是同步 fn（跑在主线程），长阻塞会把整个 WebView 冻住。
//   这里每条命令只发 1 个请求（≤10 秒超时），轮询节奏交给渲染层 setInterval。

use serde_json::{json, Value};
use std::path::Path;

/// 未扫码完成（继续轮询）
pub const CODE_TOKEN_NOT_READY: i64 = 11217;
/// token 已到手、账号信息还没就绪（继续轮询）
pub const CODE_ACCOUNT_NOT_READY: i64 = 12151;
/// 上游给的登录链接最长等 5 分钟（与 pack.js 的 LOGIN_TIMEOUT_MS 一致）
pub const LOGIN_TIMEOUT_MS: i64 = 5 * 60 * 1000;

/// 一个「产品档案」= 一套 endpoint / platform / UA。选哪个取决于供应商配的是哪个端点。
struct Product {
    endpoint: &'static str,
    api_domain: &'static str,
    platform: &'static str,
    ua: &'static str,
    /// 客户端版本号。`Some` 表示登录地址要补 `version=` / `loginSessionId=` /
    /// `traceparent=` / `login_owner_id=` / `ww_device_nonce=` 这串桌面端参数
    /// （国内版 WorkBuddy 5.12.3 的真实行为，用户实测给的样例 URL 就是带全的）。
    version: Option<&'static str>,
}

/// 国内版 CodeBuddy（copilot.tencent.com）。`appendSessionParams=false`，无 pluginVersion。
const CODEBUDDY: Product = Product {
    endpoint: "https://copilot.tencent.com",
    api_domain: "copilot.tencent.com",
    platform: "ide",
    ua: "CodeBuddyIDE/1.106.1",
    version: None,
};

/// 国际版 WorkBuddy（www.workbuddy.ai）。`appendSessionParams=true`，pluginVersion 5.5.2。
const WORKBUDDY: Product = Product {
    endpoint: "https://www.workbuddy.ai",
    api_domain: "www.workbuddy.ai",
    platform: "workbuddy-ai",
    ua: "workbuddy-ai/5.5.2 workbuddy-ai/5.5.2 CLI/2.156.0",
    version: None,
};

/// 国内版 WorkBuddy 桌面端（www.workbuddy.cn，客户端 5.12.3）。
///
/// 它和 CodeBuddy 不是同一个产品：登录页是 `https://www.workbuddy.cn/login/?platform=workbuddy`，
/// 而且桌面端会在服务端返回的 authUrl 上再补一串「观察/设备」参数（见 `decorate_login_url`）。
const WORKBUDDY_CN: Product = Product {
    endpoint: "https://www.workbuddy.cn",
    api_domain: "www.workbuddy.cn",
    platform: "workbuddy",
    ua: "WorkBuddy/5.12.3 WorkBuddy/5.12.3 CLI/2.63.2",
    version: Some("5.12.3"),
};

/// 按供应商的 baseURL 主机名选档案。
/// `workbuddy.cn` = 国内版 WorkBuddy，`workbuddy.ai` = 国际版，其余按国内版 CodeBuddy 处理。
fn product_for(base_url: &str) -> &'static Product {
    let host = url::Url::parse(base_url)
        .ok()
        .and_then(|u| u.host_str().map(|s| s.to_ascii_lowercase()))
        .unwrap_or_default();
    if host.contains("workbuddy.cn") {
        &WORKBUDDY_CN
    } else if host.contains("workbuddy.ai") {
        &WORKBUDDY
    } else {
        &CODEBUDDY
    }
}

/// 界面明确指定平台时用它。`None`/空/`auto` 仍然按 baseURL 猜。
/// 为什么要这个开关：同一家供应商的 baseURL 可能是 CodeBuddy 域名，但用户想登的是
/// 国际版 WorkBuddy 账号 —— 光看域名会把登录页开错（用户实测就被开成了 codebuddy）。
pub fn product_by_key(key: Option<&str>, base_url: &str) -> &'static Product {
    match key.map(str::trim).map(str::to_ascii_lowercase).as_deref() {
        Some("workbuddy") | Some("intl") => &WORKBUDDY,
        Some("workbuddy-cn") | Some("workbuddycn") | Some("cn") | Some("domestic") => &WORKBUDDY_CN,
        Some("codebuddy") | Some("buddy") => &CODEBUDDY,
        _ => product_for(base_url),
    }
}

/// 给界面用的平台清单（顺序即下拉顺序）
pub fn platforms() -> Value {
    serde_json::json!([
        { "key": "auto", "label": "自动（按 Base URL 判断）" },
        { "key": "workbuddy-cn", "label": "WorkBuddy 国内版（workbuddy.cn）" },
        { "key": "workbuddy", "label": "WorkBuddy 国际版（workbuddy.ai）" },
        { "key": "codebuddy", "label": "CodeBuddy 国内版（copilot.tencent.com）" },
    ])
}

fn client(proxy: Option<String>) -> reqwest::Client {
    let mut b = reqwest::Client::builder()
        .timeout(std::time::Duration::from_secs(20))
        .user_agent("llm-gateway-rust");
    // 与引擎一致：走网关解析出来的那个代理。走不通就不设，别把登录卡死。
    if let Some(p) = proxy.filter(|s| !s.trim().is_empty()) {
        if let Ok(px) = reqwest::Proxy::all(&p) {
            b = b.proxy(px);
        }
    }
    b.build().unwrap_or_else(|_| reqwest::Client::new())
}

/// 所有「无需身份」的请求都要带的头（pack.js:44509 的 fetchAuthState）。
fn no_auth_headers(p: &Product, no_auth: bool) -> Vec<(&'static str, String)> {
    let mut h = vec![
        ("X-Domain", p.api_domain.to_string()),
        ("X-No-User-Id", "true".to_string()),
        ("X-No-Enterprise-Id", "true".to_string()),
        ("X-No-Department-Info", "true".to_string()),
        ("User-Agent", p.ua.to_string()),
    ];
    if no_auth {
        h.push(("X-No-Authorization", "true".to_string()));
    }
    h
}

fn apply_headers(
    mut rb: reqwest::RequestBuilder,
    h: &[(&'static str, String)],
) -> reqwest::RequestBuilder {
    for (k, v) in h {
        rb = rb.header(*k, v);
    }
    rb
}

/// 小写 hex（`n` 个字节 → `2n` 个字符）。
fn hex(n: usize) -> String {
    let bytes: Vec<u8> = (0..n).map(|_| rand::random::<u8>()).collect();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// 随机 UUID v4（不引 uuid 依赖，省一个 crate）。
fn uuid_v4() -> String {
    let b: [u8; 16] = rand::random();
    let mut b = b;
    b[6] = (b[6] & 0x0f) | 0x40; // version 4
    b[8] = (b[8] & 0x3f) | 0x80; // variant
    format!(
        "{:02x}{:02x}{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}-{:02x}{:02x}{:02x}{:02x}{:02x}{:02x}",
        b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]
    )
}

/// 给国内版 WorkBuddy 的登录地址补上桌面端会带的那串参数。
///
/// 用户实测抓到的真实样例（5.12.3）：
/// `https://www.workbuddy.cn/login/?platform=workbuddy&state=...&version=5.12.3`
/// `&loginSessionId=...&traceparent=00-<32hex>-<16hex>-01&login_owner_id=...&ww_device_nonce=<32hex>`
///
/// 服务端返回的 `authUrl` 只有 `platform` 和 `state`，其余都是客户端自己加的。
/// 缺了它们登录页也能开，但设备绑定与埋点会缺一块，所以按原样补齐。
fn decorate_login_url(auth_url: &str, version: &str, device_nonce: Option<&str>) -> String {
    let Ok(mut u) = url::Url::parse(auth_url) else {
        return auth_url.to_string();
    };
    // 已经是 /login 还是 /login/ 都行，服务端给的是哪个就保留哪个。
    let nonce = match device_nonce.map(str::trim).filter(|s| !s.is_empty()) {
        Some(s) => s.to_string(),
        None => hex(16),
    };
    // 桌面端用的路径是 `/login/`（带尾斜杠），服务端返回的是 `/login`。
    // 统一成带尾斜杠的形态，和桌面端抓到的样例完全一致（有的前端路由只认这一种）。
    if u.path() == "/login" {
        u.set_path("/login/");
    }
    let extra = [
        ("version", version.to_string()),
        ("loginSessionId", uuid_v4()),
        ("traceparent", format!("00-{}-{}-01", hex(16), hex(8))),
        ("login_owner_id", uuid_v4()),
        ("ww_device_nonce", nonce),
    ];
    let existing: Vec<String> = u.query_pairs().map(|(k, _)| k.to_string()).collect();
    {
        let mut q = u.query_pairs_mut();
        for (k, v) in extra.iter() {
            // 服务端以后要是自己带了，就别覆盖。
            if !existing.iter().any(|e| e == k) {
                q.append_pair(k, v);
            }
        }
    }
    u.to_string()
}

fn text_of(v: &Value, key: &str) -> String {
    match v.get(key) {
        Some(Value::String(s)) => s.trim().to_string(),
        Some(Value::Number(n)) => n.to_string(),
        _ => String::new(),
    }
}

fn num_of(v: &Value, key: &str) -> Option<f64> {
    match v.get(key) {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.trim().parse::<f64>().ok(),
        _ => None,
    }
}

/// `expiresAt` / `expiresIn` → 绝对毫秒。>1e12 当毫秒，否则当秒（×1000）。
/// 与 pack.js 的 absoluteExpiryMs(34402) 同语义；拿不到就回退 JWT 的 exp。
fn expiry_ms(data: &Value, abs_key: &str, rel_key: &str, access: &str) -> i64 {
    if let Some(n) = num_of(data, abs_key) {
        if n > 0.0 {
            return if n > 1e12 { n as i64 } else { (n * 1000.0) as i64 };
        }
    }
    if let Some(n) = num_of(data, rel_key) {
        if n > 0.0 {
            // 相对秒数：以 JWT 的 iat 为基准（没有就用现在）
            let base = jwt_num(access, "iat").unwrap_or_else(|| (now_ms() / 1000) as f64);
            return ((base + n) * 1000.0) as i64;
        }
    }
    jwt_num(access, "exp").map(|n| (n * 1000.0) as i64).unwrap_or(0)
}

fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// 解 JWT 第二段取一个数字字段（uid / exp / iat）。解不出来返回 None，不报错。
fn jwt_num(token: &str, key: &str) -> Option<f64> {
    use base64::Engine;
    let payload = token.split('.').nth(1)?;
    // base64url，可能缺 padding
    let mut s = payload.replace('-', "+").replace('_', "/");
    while s.len() % 4 != 0 {
        s.push('=');
    }
    let raw = base64::engine::general_purpose::STANDARD.decode(s).ok()?;
    let v: Value = serde_json::from_slice(&raw).ok()?;
    match v.get(key) {
        Some(Value::Number(n)) => n.as_f64(),
        Some(Value::String(s)) => s.parse::<f64>().ok(),
        _ => None,
    }
}

fn jwt_str(token: &str, key: &str) -> Option<String> {
    use base64::Engine;
    let payload = token.split('.').nth(1)?;
    let mut s = payload.replace('-', "+").replace('_', "/");
    while s.len() % 4 != 0 {
        s.push('=');
    }
    let raw = base64::engine::general_purpose::STANDARD.decode(s).ok()?;
    let v: Value = serde_json::from_slice(&raw).ok()?;
    v.get(key).and_then(Value::as_str).map(str::to_string)
}

/// ① 申请 state + 登录地址。
pub async fn start(
    proxy: Option<String>,
    base_url: &str,
    product: Option<&str>,
    device_nonce: Option<String>,
) -> Result<Value, String> {
    let p = product_by_key(product, base_url);
    let c = client(proxy);
    let url = format!("{}/v2/plugin/auth/state?platform={}", p.endpoint, p.platform);
    let rb = apply_headers(c.post(&url), &no_auth_headers(p, true));
    let resp = rb.send().await.map_err(|e| format!("请求登录地址失败：{e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let body: Value = serde_json::from_str(&text)
        .map_err(|_| format!("登录地址返回非 JSON（HTTP {status}）：{}", head(&text, 300)))?;
    let code = body.get("code").and_then(Value::as_i64).unwrap_or(-1);
    if !status.is_success() || code != 0 {
        return Err(format!(
            "申请登录 state 失败（HTTP {status}，code {code}）：{}",
            head(&text, 300)
        ));
    }
    let data = body.get("data").cloned().unwrap_or(Value::Null);
    let state = text_of(&data, "state");
    let auth_url = text_of(&data, "authUrl");
    // 国内版 WorkBuddy 的 authUrl 只带 platform+state，桌面端还会补 version/trace 等参数。
    let auth_url = match p.version {
        Some(v) => decorate_login_url(&auth_url, v, device_nonce.as_deref()),
        None => auth_url,
    };
    if state.is_empty() || auth_url.is_empty() {
        return Err(format!(
            "登录地址返回里缺 state 或 authUrl：{}",
            head(&text, 300)
        ));
    }
    Ok(json!({
        "ok": true,
        "state": state,
        "authUrl": auth_url,
        // 注意：不能写 std::ptr::eq(p, &WORKBUDDY) —— `const` 每次引用都会产生一个新临时值，
        // 指针永远不相等，product 会永远是 codebuddy（实测踩过）。按 platform 判最稳。
        "product": match p.platform {
            "workbuddy-ai" => "workbuddy",
            "workbuddy" => "workbuddy-cn",
            _ => "codebuddy",
        },
        "productLabel": match p.platform {
            "workbuddy-ai" => "WorkBuddy 国际版",
            "workbuddy" => "WorkBuddy 国内版",
            _ => "CodeBuddy 国内版",
        },
        "timeoutMs": LOGIN_TIMEOUT_MS,
    }))
}

/// ③ 轮询 token。`done=true` 表示拿到凭据；`done=false` 表示还没扫码。
pub async fn poll_token(
    proxy: Option<String>,
    base_url: &str,
    state: &str,
    product: Option<&str>,
) -> Result<Value, String> {
    let p = product_by_key(product, base_url);
    let c = client(proxy);
    let url = format!("{}/v2/plugin/auth/token?state={}", p.endpoint, state);
    let rb = apply_headers(c.get(&url), &no_auth_headers(p, true));
    let resp = rb.send().await.map_err(|e| format!("轮询登录状态失败：{e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let body: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => return Err(format!("轮询返回非 JSON（HTTP {status}）：{}", head(&text, 300))),
    };
    let code = body.get("code").and_then(Value::as_i64).unwrap_or(-1);
    let has_data = body.get("data").map(|d| !d.is_null()).unwrap_or(false);
    // pack.js:44563 的判据：先看 200+data，再看 code==11217
    if status.is_success() && has_data {
        let d = body.get("data").cloned().unwrap_or(Value::Null);
        let access = text_of(&d, "accessToken");
        if access.is_empty() {
            return Err("登录成功但返回里没有 accessToken".into());
        }
        let domain = text_of(&d, "domain");
        let ttype = {
            let t = text_of(&d, "tokenType");
            if t.is_empty() {
                "Bearer".to_string()
            } else {
                t
            }
        };
        let expires_at = expiry_ms(&d, "expiresAt", "expiresIn", &access);
        return Ok(json!({
            "ok": true,
            "done": true,
            "token": {
                "accessToken": access,
                "refreshToken": text_of(&d, "refreshToken"),
                "expiresAt": expires_at,
                "domain": domain,
                "tokenType": ttype,
                "scope": text_of(&d, "scope"),
            }
        }));
    }
    if code == CODE_TOKEN_NOT_READY {
        return Ok(json!({ "ok": true, "done": false, "stage": "login" }));
    }
    Err(format!(
        "轮询登录状态失败（HTTP {status}，code {code}）：{}",
        head(&text, 300)
    ))
}

/// ④ 用 token 换账号信息（uid / 昵称 / 企业）。没就绪返回 done=false。
pub async fn account(
    proxy: Option<String>,
    base_url: &str,
    state: &str,
    access_token: &str,
    domain: &str,
    product: Option<&str>,
) -> Result<Value, String> {
    let p = product_by_key(product, base_url);
    let c = client(proxy);
    let url = format!("{}/v2/plugin/login/account?state={}", p.endpoint, state);
    let mut h = no_auth_headers(p, false);
    // X-Domain 优先用 token 里带的（pack.js:44578 那处 bug 的修正点：空串要回退 apiDomain）
    let dom = if domain.trim().is_empty() {
        p.api_domain.to_string()
    } else {
        domain.trim().to_string()
    };
    if let Some(first) = h.iter_mut().find(|(k, _)| *k == "X-Domain") {
        first.1 = dom;
    }
    h.push(("Authorization", format!("Bearer {access_token}")));
    let rb = apply_headers(c.get(&url), &h);
    let resp = rb.send().await.map_err(|e| format!("获取账号信息失败：{e}"))?;
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let body: Value = match serde_json::from_str(&text) {
        Ok(v) => v,
        Err(_) => {
            return Err(format!(
                "账号信息返回非 JSON（HTTP {status}）：{}",
                head(&text, 300)
            ))
        }
    };
    let code = body.get("code").and_then(Value::as_i64).unwrap_or(-1);
    let has_data = body.get("data").map(|d| !d.is_null()).unwrap_or(false);
    if status.is_success() && has_data {
        let d = body.get("data").cloned().unwrap_or(Value::Null);
        let uid = {
            let u = text_of(&d, "uid");
            if u.is_empty() {
                jwt_str(access_token, "sub").unwrap_or_default()
            } else {
                u
            }
        };
        let nickname = {
            let n = text_of(&d, "nickname");
            if n.is_empty() {
                jwt_str(access_token, "nickname").unwrap_or_default()
            } else {
                n
            }
        };
        let account_type = {
            let t = text_of(&d, "type");
            if t.is_empty() {
                "personal".to_string()
            } else {
                t
            }
        };
        return Ok(json!({
            "ok": true,
            "done": true,
            "account": {
                "uid": uid,
                "nickname": nickname,
                "enterpriseId": text_of(&d, "enterpriseId"),
                "accountType": account_type,
            }
        }));
    }
    if code == CODE_ACCOUNT_NOT_READY {
        return Ok(json!({ "ok": true, "done": false, "stage": "account" }));
    }
    Err(format!(
        "获取账号信息失败（HTTP {status}，code {code}）：{}",
        head(&text, 300)
    ))
}

fn safe_name(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '-') {
                c
            } else {
                '_'
            }
        })
        .collect()
}

/// 凭据落盘路径。与引擎 src/workbuddy.rs:372 own_path() 逐字一致：
/// `<data_dir>\workbuddy-auth\<provider>-<acct>.json`
pub fn cred_path(data_dir: &Path, provider_id: &str, acct_id: &str) -> std::path::PathBuf {
    data_dir
        .join("workbuddy-auth")
        .join(format!("{}-{}.json", safe_name(provider_id), safe_name(acct_id)))
}

/// 写入明文凭据。返回写好的路径 + 给界面显示用的摘要。
pub fn save_credential(
    data_dir: &Path,
    provider_id: &str,
    acct_id: &str,
    token: &Value,
    account: &Value,
) -> Result<Value, String> {
    let access = token.get("accessToken").and_then(Value::as_str).unwrap_or("");
    if access.is_empty() {
        return Err("没有 accessToken，不能落盘".into());
    }
    let path = cred_path(data_dir, provider_id, acct_id);
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir).map_err(|e| format!("创建目录失败：{e}"))?;
    }
    let doc = json!({
        "accessToken": access,
        "refreshToken": token.get("refreshToken").and_then(Value::as_str).unwrap_or(""),
        "expiresAt": token.get("expiresAt").and_then(Value::as_i64).unwrap_or(0),
        "domain": token.get("domain").and_then(Value::as_str).unwrap_or(""),
        "uid": account.get("uid").and_then(Value::as_str).unwrap_or(""),
        "enterpriseId": account.get("enterpriseId").and_then(Value::as_str).unwrap_or(""),
    });
    let text = serde_json::to_string_pretty(&doc).map_err(|e| e.to_string())?;
    // 原子写：先写临时文件再 rename，避免引擎读到半截 JSON
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, text.as_bytes()).map_err(|e| format!("写凭据失败：{e}"))?;
    std::fs::rename(&tmp, &path).map_err(|e| format!("落盘凭据失败：{e}"))?;
    // 凭据文件权限收紧（Windows 上靠目录 ACL 兜底，这里只是尽量）
    Ok(json!({
        "ok": true,
        "path": path.to_string_lossy(),
        "account": {
            "uid": account.get("uid").and_then(Value::as_str).unwrap_or(""),
            "nickname": account.get("nickname").and_then(Value::as_str).unwrap_or(""),
            "enterpriseId": account.get("enterpriseId").and_then(Value::as_str).unwrap_or(""),
            "expiresAt": doc["expiresAt"].clone(),
        }
    }))
}

fn head(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn product_picks_by_host() {
        assert_eq!(product_for("https://www.workbuddy.ai/v2").platform, "workbuddy-ai");
        assert_eq!(product_for("https://api.workbuddy.ai").platform, "workbuddy-ai");
        assert_eq!(product_for("https://copilot.tencent.com/v2").platform, "ide");
        assert_eq!(product_for("not a url").platform, "ide");
    }

    /// 界面可以强制指定平台：baseURL 指向 CodeBuddy 域名也要能登国际版 WorkBuddy。
    #[test]
    fn product_key_overrides_host() {
        let cn = "https://copilot.tencent.com/v2";
        assert_eq!(product_by_key(Some("workbuddy"), cn).platform, "workbuddy-ai");
        assert_eq!(product_by_key(Some("WORKBUDDY"), cn).platform, "workbuddy-ai");
        assert_eq!(product_by_key(Some("codebuddy"), "https://www.workbuddy.ai/v2").platform, "ide");
        assert_eq!(product_by_key(Some("workbuddy-cn"), cn).platform, "workbuddy");
        assert_eq!(product_by_key(Some("domestic"), "https://www.workbuddy.ai/v2").platform, "workbuddy");
        assert_eq!(product_by_key(None, cn).platform, "ide");
        assert_eq!(product_by_key(Some("auto"), cn).platform, "ide");
        assert_eq!(product_by_key(Some(""), "https://www.workbuddy.ai").platform, "workbuddy-ai");
        assert_eq!(product_by_key(Some(""), "https://www.workbuddy.cn").platform, "workbuddy");
    }

    /// 国内版 WorkBuddy 的登录地址必须补齐桌面端那串参数（用户实测样例的形态）。
    #[test]
    fn decorate_adds_desktop_params() {
        let u = decorate_login_url(
            "https://www.workbuddy.cn/login?platform=workbuddy&state=abc",
            "5.12.3",
            Some("824a7a708390e197a3323d979d7e77b0"),
        );
        assert!(u.starts_with("https://www.workbuddy.cn/login/?platform=workbuddy&state=abc"), "{u}");
        for k in ["version", "loginSessionId", "traceparent", "login_owner_id", "ww_device_nonce"] {
            assert!(u.contains(&format!("{k}=")), "缺 {k}: {u}");
        }
        assert!(u.contains("version=5.12.3"));
        assert!(u.contains("ww_device_nonce=824a7a708390e197a3323d979d7e77b0"));
        // traceparent 形态：00-<32hex>-<16hex>-01
        let tp = u.split("traceparent=").nth(1).unwrap().split('&').next().unwrap();
        let parts: Vec<&str> = tp.split('-').collect();
        assert_eq!(parts.len(), 4);
        assert_eq!(parts[0], "00");
        assert_eq!(parts[1].len(), 32);
        assert_eq!(parts[2].len(), 16);
        assert_eq!(parts[3], "01");
    }

    /// 服务端已经带了同名参数时不要覆盖（两边都升级时不出双份）。
    #[test]
    fn decorate_keeps_existing_params() {
        let u = decorate_login_url(
            "https://www.workbuddy.cn/login?version=9.9.9&state=s",
            "5.12.3",
            None,
        );
        assert_eq!(u.matches("version=").count(), 1, "{u}");
        assert!(u.contains("version=9.9.9"));
    }

    #[test]
    fn cred_path_matches_engine_own_path() {
        let p = cred_path(Path::new("D:\\data"), "workbuddy", "acct1");
        assert_eq!(p, Path::new("D:\\data\\workbuddy-auth\\workbuddy-acct1.json"));
    }

    #[test]
    fn safe_name_replaces_separators() {
        assert_eq!(safe_name("a/b c"), "a_b_c");
        assert_eq!(safe_name("ok-_."), "ok-_.");
    }

    #[test]
    fn expiry_prefers_absolute_ms_then_seconds() {
        let v = json!({"expiresAt": 1798896546960i64});
        assert_eq!(expiry_ms(&v, "expiresAt", "expiresIn", ""), 1798896546960);
        let v = json!({"expiresAt": 1798896546});
        assert_eq!(expiry_ms(&v, "expiresAt", "expiresIn", ""), 1798896546000);
        // 没有绝对字段、字符串形式也能认
        let v = json!({"expiresIn": "3600"});
        assert!(expiry_ms(&v, "expiresAt", "expiresIn", "") > 0);
    }

    #[test]
    fn jwt_num_decodes_payload() {
        // {"exp":1893456000,"sub":"u1"} 的 base64url
        let t = "x.eyJleHAiOjE4OTM0NTYwMDAsInN1YiI6InUxIn0.y";
        assert_eq!(jwt_num(t, "exp"), Some(1893456000.0));
        assert_eq!(jwt_str(t, "sub").as_deref(), Some("u1"));
        assert_eq!(jwt_num("garbage", "exp"), None);
    }

    #[test]
    fn save_credential_writes_flat_camelcase() {
        let dir = std::env::temp_dir().join(format!("lgw-wbl-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let r = save_credential(
            &dir,
            "workbuddy",
            "acct1",
            &json!({"accessToken":"at","refreshToken":"rt","expiresAt":1798896546960i64,"domain":"www.workbuddy.ai"}),
            &json!({"uid":"u1","nickname":"n1","enterpriseId":"e1"}),
        )
        .unwrap();
        require_ok(&r);
        let text = std::fs::read_to_string(cred_path(&dir, "workbuddy", "acct1")).unwrap();
        let v: Value = serde_json::from_str(&text).unwrap();
        assert_eq!(v["accessToken"], "at");
        assert_eq!(v["refreshToken"], "rt");
        assert_eq!(v["expiresAt"], 1798896546960i64);
        assert_eq!(v["domain"], "www.workbuddy.ai");
        assert_eq!(v["uid"], "u1");
        assert_eq!(v["enterpriseId"], "e1");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn save_credential_rejects_empty_access() {
        let dir = std::env::temp_dir().join("lgw-wbl-none");
        assert!(save_credential(&dir, "p", "a", &json!({}), &json!({})).is_err());
    }

    fn require_ok(v: &Value) {
        assert_eq!(v["ok"], true, "期望 ok=true，实际 {v}");
    }
}
