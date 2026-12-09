// gateway.rs — 引擎生命周期管理（Tauri 版）
//
// 对照 desktop/src/gateway-manager.js 逐条移植：启动/停止/重启/健康探测/日志尾巴/
// 代理判定/配置读写/崩溃记录。**语义必须一致**，否则界面行为会和 Electron 版分叉
// （例如 getState() 的 port 在未运行时取磁盘配置值，界面端口输入框依赖它）。
//
// 设计取舍：
//   · 子进程用 std::process（不是 tokio::process）——引擎是长驻进程，我们只需要
//     "能读两个管道 + 能杀"，用线程读管道比 async 简单，也不会卡住 Tauri 的运行时。
//   · 进程身份用**代数（gen）**而不是对象相等：Electron 用 `proc === spawned` 判
//     "这条 exit 事件是不是当前这代进程的"，这里每次启动 gen+1，监视线程捕获自己的
//     gen，退出时 gen 不匹配就只记日志不改进程状态（否则旧进程的退出会把新进程标成挂了）。
//   · 停止优先 taskkill /T /F：引擎可能有子进程，taskkill 的树杀是唯一可靠的。
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Map, Value};

use crate::proc::Quiet;

pub type LogFn = Arc<dyn Fn(&str) + Send + Sync>;

pub const LOG_TAIL_MAX: usize = 128 * 1024;
pub const LOOPBACK_NO_PROXY: [&str; 3] = ["127.0.0.1", "localhost", "::1"];
pub const BUILTIN_DIRECT_HOSTS: [&str; 2] = ["copilot.tencent.com", "workbuddy.cn"];
pub const CLIENT_PROFILES: [&str; 4] = ["claude", "codex", "cline", "opencode"];

fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

// ───────────────────────────── 纯函数 ─────────────────────────────

/// 空 → ""；没有 scheme 就补 http://
pub fn normalize_proxy_url(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    if s.contains("://") {
        s.to_string()
    } else {
        format!("http://{s}")
    }
}

/// 注册表 ProxyServer 取值：没有 '=' 时整体当 host:port；
/// 否则按 ';' 与首个 '=' 切成 map，取 http 再取 https。
pub fn pick_proxy_from_registry(raw: &str) -> Option<String> {
    let s = raw.trim();
    if s.is_empty() {
        return None;
    }
    if !s.contains('=') {
        return Some(s.to_string());
    }
    let mut http: Option<String> = None;
    let mut https: Option<String> = None;
    for part in s.split(';') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let (k, v) = match part.split_once('=') {
            Some((k, v)) => (k.trim().to_ascii_lowercase(), v.trim()),
            None => continue,
        };
        if v.is_empty() {
            continue;
        }
        // 值本身可能是 "host:port"；若带 scheme 保留
        if k == "http" && http.is_none() {
            http = Some(v.to_string());
        } else if k == "https" && https.is_none() {
            https = Some(v.to_string());
        }
    }
    http.or(https)
}

/// 掩码代理 URL 的用户名口令（/health 与日志都用它）
pub fn mask_proxy_url(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    if let Ok(u) = url::Url::parse(s) {
        if !u.username().is_empty() || u.password().is_some() {
            let mut c = u.clone();
            let _ = c.set_username("***");
            let _ = c.set_password(None);
            return c.to_string();
        }
        return s.to_string();
    }
    // 解析失败：正则 s/^([a-z][a-z0-9+.-]*:\/\/)[^@\/]*@/$1***@/
    if let Some(i) = s.find("://") {
        let scheme = &s[..i + 3];
        if scheme.chars().nth(0).map(|c| c.is_ascii_alphabetic()).unwrap_or(false) {
            let rest = &s[i + 3..];
            let at = rest.find('@');
            let slash = rest.find('/').unwrap_or(rest.len());
            if let Some(at) = at {
                if at < slash {
                    return format!("{scheme}***@{}", &rest[at + 1..]);
                }
            }
        }
    }
    s.to_string()
}

/// 退出码 → 人话（与 Electron 版 describeExitCode 逐条一致）
pub fn describe_exit_code(code: i32) -> String {
    let c = code as u32;
    match c {
        0 => "正常退出".into(),
        0x40010004 => "被调试器或系统强制终止".into(),
        0xC0000005 => "访问冲突（0xC0000005）".into(),
        0xC00000FD => "栈溢出（0xC00000FD）".into(),
        0xC000013A => "被 Ctrl+C 中断（0xC000013A）".into(),
        0xC0000409 => "__fastfail 触发（0xC0000409）".into(),
        0xC0000094 => "整数除零（0xC0000094）".into(),
        0xC0000374 => "堆损坏（0xC0000374）".into(),
        0xC0000602 => "Chromium CHECK 失败（0xC0000602）".into(),
        1 => "非零退出（1）——通常是命令行/配置错误，或被 taskkill".into(),
        2 => "命令行或配置错误（2）".into(),
        3 => "内部错误（3）".into(),
        4 => "端口绑定失败（4）——端口已被占用".into(),
        _ if c >= 0x8000_0000 => format!("NTSTATUS 0x{c:08X}"),
        _ => format!("退出码 {code}"),
    }
}

/// TCP 连通性探测（"端口被人监听" = 连得上，不要求应用层应答）
pub fn probe_tcp(host: &str, port: u16, timeout_ms: u64) -> bool {
    let addr: SocketAddr = match format!("{host}:{port}").parse() {
        Ok(a) => a,
        Err(_) => return false,
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(timeout_ms.max(50))).is_ok()
}

/// 代理 URL → 建 TCP 连得上才算可用（明文 CONNECT 通道只要 TCP 通）
pub fn probe_proxy_url(raw: &str, timeout_ms: u64) -> bool {
    let norm = normalize_proxy_url(raw);
    let u = match url::Url::parse(&norm) {
        Ok(u) => u,
        Err(_) => return false,
    };
    let host = u.host_str().unwrap_or("");
    if host.is_empty() {
        return false;
    }
    let port = u.port_or_known_default().unwrap_or(8080);
    probe_tcp(host, port, timeout_ms)
}

/// 从环境变量 / 注册表 / 本机常见端口找代理。返回 (url, 来源说明)
pub fn detect_proxy() -> Option<(String, String)> {
    for k in ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"] {
        if let Ok(v) = std::env::var(k) {
            let v = v.trim();
            if !v.is_empty() && probe_proxy_url(v, 1500) {
                return Some((normalize_proxy_url(v), format!("环境变量 {k}")));
            }
        }
    }
    #[cfg(windows)]
    {
        if let Some(server) = read_registry_proxy() {
            if let Some(picked) = pick_proxy_from_registry(&server) {
                if probe_proxy_url(&picked, 1500) {
                    return Some((normalize_proxy_url(&picked), "系统代理设置".into()));
                }
            }
        }
    }
    for port in [7890u16, 7897] {
        if probe_tcp("127.0.0.1", port, 400) {
            return Some((format!("http://127.0.0.1:{port}"), "本机常见代理端口".into()));
        }
    }
    None
}

#[cfg(windows)]
fn read_registry_proxy() -> Option<String> {
    let out = Command::new("reg").quiet()
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            "/v",
            "ProxyServer",
        ])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout).to_string();
    let mut found: Option<String> = None;
    for line in text.lines() {
        if line.contains("ProxyServer") {
            // 形如：    ProxyServer    REG_SZ    http=127.0.0.1:7890;https=...
            let mut parts = line.split_whitespace();
            let _ = parts.next(); // name
            let _ = parts.next(); // type
            let rest: Vec<&str> = parts.collect();
            if !rest.is_empty() {
                found = Some(rest.join(" "));
            }
        }
    }
    // ProxyEnable==0 时即使有 ProxyServer 也不能用
    let en = Command::new("reg").quiet()
        .args([
            "query",
            r"HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            "/v",
            "ProxyEnable",
        ])
        .stdin(Stdio::null())
        .output()
        .ok()?;
    let en_text = String::from_utf8_lossy(&en.stdout).to_string();
    let enabled = en_text
        .lines()
        .find(|l| l.contains("ProxyEnable"))
        .and_then(|l| l.split_whitespace().last().map(|s| s.trim().to_string()))
        .map(|v| v != "0x0" && v != "0")
        .unwrap_or(false);
    if enabled {
        found
    } else {
        None
    }
}

/// 归一化 noProxy 条目：URL→hostname、剥 IPv6 方括号与端口、去 "*.", 前导 "."、小写
fn norm_no_proxy_entry(raw: &str) -> String {
    let s = raw.trim();
    if s.is_empty() {
        return String::new();
    }
    let mut host = s.to_string();
    if host.contains("://") {
        if let Ok(u) = url::Url::parse(&host) {
            host = u.host_str().unwrap_or("").to_string();
        }
    }
    // 剥 IPv6 方括号（可能带端口：[::1]:8080）
    if let Some(rest) = host.strip_prefix('[') {
        if let Some(end) = rest.find(']') {
            host = rest[..end].to_string();
        }
    } else if host.matches(':').count() == 1 && host.contains('.') {
        // 恰好一个冒号且含点 → host:port
        if let Some((h, p)) = host.rsplit_once(':') {
            if p.chars().all(|c| c.is_ascii_digit()) {
                host = h.to_string();
            }
        }
    }
    if let Some(i) = host.find('/') {
        host.truncate(i);
    }
    let host = host.trim_start_matches("*.").trim_start_matches('.').to_ascii_lowercase();
    host
}

fn entry_covers(entry: &str, target: &str) -> bool {
    if entry.is_empty() || target.is_empty() {
        return false;
    }
    target == entry || target.ends_with(&format!(".{entry}"))
}

/// 组装 NO_PROXY：回环 + 内置直连 + 用户 noProxy + 「关掉代理」的供应商
pub fn compute_no_proxy(cfg: &Value) -> String {
    let mut list: Vec<String> = Vec::new();
    for h in LOOPBACK_NO_PROXY.iter().chain(BUILTIN_DIRECT_HOSTS.iter()) {
        list.push((*h).to_string());
    }
    let proxy = cfg.get("proxy");
    if let Some(p) = proxy {
        // noProxy 可以是数组或逗号串
        if let Some(v) = p.get("noProxy") {
            match v {
                Value::Array(items) => {
                    for it in items {
                        if let Some(s) = it.as_str() {
                            let n = norm_no_proxy_entry(s);
                            if !n.is_empty() {
                                list.push(n);
                            }
                        }
                    }
                }
                Value::String(s) => {
                    for part in s.split(',') {
                        let n = norm_no_proxy_entry(part);
                        if !n.is_empty() {
                            list.push(n);
                        }
                    }
                }
                _ => {}
            }
        }
    }
    if let Some(providers) = cfg.get("providers").and_then(|p| p.as_array()) {
        for p in providers {
            let enabled = p.get("enabled").and_then(|e| e.as_bool()).unwrap_or(true);
            if !enabled {
                continue;
            }
            let direct = p.get("proxy").and_then(|v| v.as_bool()) == Some(false)
                || p.get("noProxy").and_then(|v| v.as_bool()) == Some(true);
            if !direct {
                continue;
            }
            if let Some(base) = p.get("baseURL").and_then(|b| b.as_str()) {
                if let Ok(u) = url::Url::parse(base) {
                    if let Some(h) = u.host_str() {
                        list.push(h.to_ascii_lowercase());
                    }
                }
            }
            // 备用接入点同样要进 NO_PROXY —— 否则「该家直连」的主地址走直连、
            // 切到备用后却被塞进代理，换址就白换了。
            if let Some(extra) = p.get("baseURLs").and_then(|b| b.as_array()) {
                for e in extra {
                    if let Some(base) = e.as_str() {
                        if let Ok(u) = url::Url::parse(base) {
                            if let Some(h) = u.host_str() {
                                list.push(h.to_ascii_lowercase());
                            }
                        }
                    }
                }
            }
        }
    }
    // forceProxy 里点名的从清单里删掉（回环除外）
    let mut force: Vec<String> = Vec::new();
    if let Some(v) = cfg.get("proxy").and_then(|p| p.get("forceProxy")) {
        match v {
            Value::Array(items) => {
                for it in items {
                    if let Some(s) = it.as_str() {
                        let n = norm_no_proxy_entry(s);
                        if !n.is_empty() {
                            force.push(n);
                        }
                    }
                }
            }
            Value::String(s) => {
                for part in s.split(',') {
                    let n = norm_no_proxy_entry(part);
                    if !n.is_empty() {
                        force.push(n);
                    }
                }
            }
            _ => {}
        }
    }
    list.retain(|h| {
        if LOOPBACK_NO_PROXY.contains(&h.as_str()) {
            return true;
        }
        !force.iter().any(|f| entry_covers(f, h) || entry_covers(h, f))
    });
    // 去重且保序
    let mut seen = std::collections::HashSet::new();
    list.retain(|h| seen.insert(h.clone()));
    list.join(",")
}

// ───────────────────────────── HTTP 小客户端 ─────────────────────────────

fn decode_chunked(body: &str) -> String {
    let mut out = String::new();
    let mut rest = body;
    loop {
        let nl = match rest.find("\r\n") {
            Some(i) => i,
            None => break,
        };
        let size_line = &rest[..nl];
        let size = match usize::from_str_radix(size_line.trim().split(';').next().unwrap_or("0").trim(), 16) {
            Ok(s) => s,
            Err(_) => break,
        };
        if size == 0 {
            break;
        }
        rest = &rest[nl + 2..];
        if rest.len() < size {
            out.push_str(rest);
            break;
        }
        out.push_str(&rest[..size]);
        rest = &rest[size..];
        if rest.starts_with("\r\n") {
            rest = &rest[2..];
        }
    }
    out
}

/// 最小 HTTP/1.1 客户端（只连 127.0.0.1）。返回 (status, body)
pub fn http_call(
    port: u16,
    method: &str,
    path: &str,
    headers: &[(&str, &str)],
    body: Option<&[u8]>,
    timeout_ms: u64,
) -> Result<(u16, String), String> {
    let timeout = Duration::from_millis(timeout_ms.max(100));
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let mut s = TcpStream::connect_timeout(&addr, timeout).map_err(|e| format!("连接失败：{e}"))?;
    s.set_read_timeout(Some(timeout)).ok();
    s.set_write_timeout(Some(timeout)).ok();
    let mut req = format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n");
    for (k, v) in headers {
        req.push_str(&format!("{k}: {v}\r\n"));
    }
    if let Some(b) = body {
        req.push_str(&format!("Content-Length: {}\r\n", b.len()));
    }
    req.push_str("\r\n");
    s.write_all(req.as_bytes()).map_err(|e| format!("写请求失败：{e}"))?;
    if let Some(b) = body {
        s.write_all(b).map_err(|e| format!("写请求体失败：{e}"))?;
    }
    let mut buf: Vec<u8> = Vec::new();
    let mut chunk = [0u8; 8192];
    loop {
        match s.read(&mut chunk) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&chunk[..n]);
                if buf.len() > 4 * 1024 * 1024 {
                    break;
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::WouldBlock || e.kind() == std::io::ErrorKind::TimedOut => break,
            Err(e) => return Err(format!("读响应失败：{e}")),
        }
    }
    let text = String::from_utf8_lossy(&buf).to_string();
    let (head, body) = match text.find("\r\n\r\n") {
        Some(i) => (&text[..i], text[i + 4..].to_string()),
        None => (text.as_str(), String::new()),
    };
    let status = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse::<u16>().ok())
        .ok_or_else(|| "响应没有状态行".to_string())?;
    let chunked = head.to_ascii_lowercase().contains("transfer-encoding: chunked");
    Ok((status, if chunked { decode_chunked(&body) } else { body }))
}

// ───────────────────────────── 状态 ─────────────────────────────

pub struct GwState {
    pub running: bool,
    pub ready: bool,
    pub failed: bool,
    pub stopping: bool,
    /// 当前这代进程 pid（0 = 没有）
    pub pid: u32,
    /// 代数：每次 spawn +1，退出事件靠它判身份
    pub gen: u64,
    pub port: u16,
    pub log_tail: String,
    pub pending_log: String,
    /// 日志的**绝对字符偏移**（自进程内日志重置起累计）。
    ///
    /// 渲染层要在「完整快照」与「增量」两条通道之间做无缝拼接：
    /// 快照给出 `end`，增量给出 `from`，两者一减就能裁掉重叠的部分。
    /// 没有这套偏移量时，启动瞬间「快照已含这几行 + 增量又推了一遍」
    /// 会让日志页开头出现整段重复（实测首屏 4 行变 8 行）。
    pub log_total: u64,
    /// 当前 `pending_log` 首字符的绝对偏移。
    pub pending_start: u64,
    /// 日志重置代数：`clear_log()` 每次 +1。
    ///
    /// 增量与快照都带它。渲染层一旦看到代数变了就知道「偏移量已归零」，
    /// 必须重新拉快照 —— 否则旧界面用旧的 logEnd 去裁新代数里 from=0 的增量，
    /// 会把每一段都当成重复内容整段丢掉（重启后日志页不再更新）。
    pub log_epoch: u64,
    pub crash: Option<Value>,
    pub proxy_decision: Option<Value>,
    pub last_activity_ms: i64,
    pub started_at_ms: i64,
}

impl Default for GwState {
    fn default() -> Self {
        Self {
            running: false,
            ready: false,
            failed: false,
            stopping: false,
            pid: 0,
            gen: 0,
            port: 3091,
            log_tail: String::new(),
            pending_log: String::new(),
            log_total: 0,
            pending_start: 0,
            log_epoch: 0,
            crash: None,
            proxy_decision: None,
            last_activity_ms: 0,
            started_at_ms: 0,
        }
    }
}

struct Inner {
    data_dir: PathBuf,
    config_path: PathBuf,
    log_path: PathBuf,
    runtime_dir: PathBuf,
    state: Mutex<GwState>,
    gen_counter: AtomicU64,
    log: LogFn,
}

#[derive(Clone)]
pub struct Gateway {
    inner: Arc<Inner>,
}

impl Gateway {
    pub fn new(data_dir: PathBuf, log: LogFn) -> Self {
        let config_path = data_dir.join("gateway.config.json");
        let log_path = data_dir.join("logs").join("gateway.log");
        let runtime_dir = data_dir.join("gateway");
        Self {
            inner: Arc::new(Inner {
                data_dir,
                config_path,
                log_path,
                runtime_dir,
                state: Mutex::new(GwState::default()),
                gen_counter: AtomicU64::new(0),
                log,
            }),
        }
    }

    pub fn data_dir(&self) -> &Path {
        &self.inner.data_dir
    }
    pub fn config_path(&self) -> &Path {
        &self.inner.config_path
    }
    pub fn log_path(&self) -> &Path {
        &self.inner.log_path
    }
    pub fn runtime_dir(&self) -> &Path {
        &self.inner.runtime_dir
    }

    fn say(&self, msg: &str) {
        (self.inner.log)(msg);
    }

    // ── 配置 ──

    pub fn config_text(&self) -> String {
        std::fs::read_to_string(&self.inner.config_path).unwrap_or_default()
    }

    pub fn config_object(&self) -> Option<Value> {
        let t = self.config_text();
        if t.trim().is_empty() {
            return None;
        }
        match serde_json::from_str::<Value>(&t) {
            Ok(v @ Value::Object(_)) => Some(v),
            _ => None,
        }
    }

    pub fn config_port(&self) -> u16 {
        self.config_object()
            .and_then(|c| c.get("port").and_then(|p| p.as_u64()))
            .filter(|p| *p >= 1 && *p <= 65535)
            .map(|p| p as u16)
            .unwrap_or(3091)
    }

    /// **实际在用的**端口：运行时是引擎真正绑定的那个，没运行就是配置里写的。
    ///
    /// 为什么需要：配置端口被别的程序（最常见的是常驻的 Electron 版）占着时，
    /// 启动会让路到 3092/3093…，此时界面、客户端接入脚本、/health 探测都必须
    /// 跟着让路后的端口走 —— 否则用户照着界面把客户端指到 3091，连上的是
    /// **另一个版本的网关**，症状是"客户端能用但配置怎么改都不生效"。
    pub fn active_port(&self) -> u16 {
        self.inner
            .state
            .lock()
            .ok()
            .filter(|st| st.running && st.port != 0)
            .map(|st| st.port)
            .unwrap_or_else(|| self.config_port())
    }

    /// 让路记录：本次运行实际端口 != 配置端口时返回 (配置端口, 实际端口)。
    ///
    /// 只在内存里，重启归零 —— 它是"这一次为什么不是 3091"的解释，不是持久状态。
    fn port_fallback(&self) -> Option<(u16, u16)> {
        let active = self.active_port();
        let cfg = self.config_port();
        (active != cfg).then_some((cfg, active))
    }

    /// 在一个空闲端口上试听：避开固定端口列表 + 配置端口 + 正在用的端口。
    ///
    /// 用 127.0.0.1 探测而不是 `TcpListener::bind` 后立刻 drop：后者存在
    /// TIME_WAIT 与"探测完到真绑定之间被抢"的窗口，而引擎自己 bind 失败会退出，
    /// 白让用户等一轮健康探测超时（16s）。这里只做**排除**，真正绑定仍交给引擎。
    fn find_free_port(&self, configured: u16) -> Option<u16> {
        const CANDIDATES: [u16; 12] = [3092, 3093, 3094, 3095, 3191, 3192, 4091, 5091, 8091, 9091, 13091, 23091];
        for p in CANDIDATES {
            if p != configured && !self.port_busy(p) {
                return Some(p);
            }
        }
        // 固定候选全占：让系统挑一个（配置端口之后扫 200 个）
        let start = configured.saturating_add(1).max(1024);
        for p in start..=start.saturating_add(200).min(u16::MAX) {
            if p != configured && !self.port_busy(p) {
                return Some(p);
            }
        }
        None
    }

    /// 示例配置回退顺序：<data>/gateway/gateway.config.example.json →
    /// <app_root>/shell/engine/… → <exe>/resources/…（release 另有内嵌那一份，最先命中）
    pub fn example_text(&self) -> String {
        // release 构建把示例配置嵌进了 exe：这才是"单文件分发"该有的行为，
        // 否则用户删掉安装目录里的 engine\ 就会失去示例。
        if let Some(t) = crate::engine_pack::embedded_example() {
            if !t.trim().is_empty() {
                return t.to_string();
            }
        }
        let mut cands: Vec<PathBuf> = vec![self.inner.runtime_dir.join("gateway.config.example.json")];
        let root = crate::paths::app_root();
        cands.push(root.join("shell").join("engine").join("gateway.config.example.json"));
        cands.push(crate::paths::exe_dir().join("resources").join("gateway.config.example.json"));
        for c in cands {
            if let Ok(t) = std::fs::read_to_string(&c) {
                if !t.trim().is_empty() {
                    return t;
                }
            }
        }
        String::new()
    }

    /// 首次运行：配置不存在时从示例复制一份（与 Electron init 一致）
    pub fn ensure_config(&self) {
        if self.inner.config_path.is_file() {
            return;
        }
        let ex = self.example_text();
        if ex.is_empty() {
            return;
        }
        if let Some(dir) = self.inner.config_path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        match std::fs::write(&self.inner.config_path, &ex) {
            Ok(_) => self.say("已从示例配置创建 gateway.config.json"),
            Err(e) => self.say(&format!("创建 gateway.config.json 失败：{e}")),
        }
    }

    pub fn backup_config(&self) {
        Self::backup_config_at(&self.inner.data_dir, &self.inner.config_path, "", &|m| self.say(m));
    }

    /// 配置备份（静态版，供启动时的升级保护复用）：
    /// copy 到 `<data>/config-backups/gateway.config-{stamp}{tag}.json`，只留最近 5 份。
    /// tag 形如 "-v1.1.5"（版本戳），调用方传 "" 表示普通备份。
    pub fn backup_config_at(data_dir: &Path, config_path: &Path, tag: &str, say: &dyn Fn(&str)) {
        let src = config_path;
        if !src.is_file() {
            return;
        }
        let dir = data_dir.join("config-backups");
        if let Err(e) = std::fs::create_dir_all(&dir) {
            say(&format!("备份配置失败（建目录）：{e}"));
            return;
        }
        let stamp = chrono::Local::now().format("%Y-%m-%dT%H-%M-%S").to_string();
        let mut target = dir.join(format!("gateway.config-{stamp}{tag}.json"));
        let mut n = 0;
        while target.exists() && n < 8 {
            target = dir.join(format!("gateway.config-{stamp}{tag}-{n}.json"));
            n += 1;
        }
        if let Err(e) = std::fs::copy(src, &target) {
            say(&format!("备份配置失败：{e}"));
            return;
        }
        say(&format!("已备份配置：{}", target.display()));
        // 只留最近 5 份（每份都是明文密钥副本）
        if let Ok(rd) = std::fs::read_dir(&dir) {
            let mut files: Vec<PathBuf> = rd
                .flatten()
                .map(|e| e.path())
                .filter(|p| p.extension().map(|x| x == "json").unwrap_or(false))
                .collect();
            files.sort();
            while files.len() > 5 {
                let old = files.remove(0);
                let _ = std::fs::remove_file(old);
            }
        }
    }

    /// 保存配置：校验 → 备份 → 临时名原子替换 →（运行中）重启
    pub fn save_config(&self, text: &str, no_restart: bool) -> Value {
        let v = crate::validate::validate_config_text(text);
        if !v.ok {
            return json!({ "ok": false, "saved": false, "error": v.error });
        }
        self.backup_config();
        let dir = self.inner.config_path.parent().map(|p| p.to_path_buf()).unwrap_or_else(|| self.inner.data_dir.clone());
        let _ = std::fs::create_dir_all(&dir);
        let tmp = dir.join(format!(
            ".gateway.config.tmp-{}-{}",
            std::process::id(),
            rand::random::<u32>()
        ));
        if let Err(e) = std::fs::write(&tmp, text) {
            let _ = std::fs::remove_file(&tmp);
            return json!({ "ok": false, "saved": false, "error": format!("写入失败：{e}") });
        }
        if let Err(e) = std::fs::rename(&tmp, &self.inner.config_path) {
            let _ = std::fs::remove_file(&tmp);
            return json!({ "ok": false, "saved": false, "error": format!("替换失败：{e}") });
        }
        let running = self.is_running();
        if running && !no_restart {
            let r = self.restart();
            if r.get("error").and_then(|e| e.as_str()).map(|s| !s.is_empty()).unwrap_or(false) {
                let msg = r.get("error").and_then(|e| e.as_str()).unwrap_or("未知错误").to_string();
                return json!({
                    "ok": true, "saved": true, "restarted": false,
                    "error": null,
                    "warning": format!("配置已保存，但重启网关失败：{msg}")
                });
            }
            return json!({ "ok": true, "saved": true, "restarted": true, "error": null });
        }
        json!({ "ok": true, "saved": true, "restarted": false, "error": null })
    }

    pub fn api_key(&self) -> String {
        self.config_object()
            .and_then(|c| c.get("apiKey").and_then(|k| k.as_str()).map(|s| s.trim().to_string()))
            .unwrap_or_default()
    }

    // ── 代理 ──

    /// 决定是否用代理。返回 Some(url) 表示启用；同时把判定写进 state（界面显示用）
    pub fn resolve_proxy(&self) -> Option<String> {
        let cfg = self.config_object();
        let proxy = cfg.as_ref().and_then(|c| c.get("proxy"));
        let mut decision: Value;
        let result: Option<String>;
        match proxy {
            None => {
                // 没写 proxy 块 = 自动探测
                match detect_proxy() {
                    Some((url, why)) => {
                        decision = json!({"mode":"proxy","reason":"detected","detail":why,"url":mask_proxy_url(&url)});
                        self.say(&format!("代理：自动探测到 {why} → {}", mask_proxy_url(&url)));
                        result = Some(url);
                    }
                    None => {
                        decision = json!({"mode":"direct","reason":"none"});
                        result = None;
                    }
                }
            }
            Some(p) => {
                let enabled = p.get("enabled").and_then(|e| e.as_bool()).unwrap_or(true);
                let raw_url = p.get("url").and_then(|u| u.as_str()).unwrap_or("").trim().to_string();
                if !enabled {
                    decision = json!({"mode":"direct","reason":"config-disabled"});
                    result = None;
                } else if raw_url.is_empty() {
                    decision = json!({"mode":"auto","reason":"enabled-without-url"});
                    result = match detect_proxy() {
                        Some((url, why)) => {
                            decision = json!({"mode":"proxy","reason":"detected","detail":why,"url":mask_proxy_url(&url)});
                            Some(url)
                        }
                        None => None,
                    };
                } else {
                    let norm = normalize_proxy_url(&raw_url);
                    if probe_proxy_url(&norm, 2000) {
                        decision = json!({"mode":"proxy","reason":"config","url":mask_proxy_url(&norm)});
                        self.say(&format!("代理：使用配置里的 {}", mask_proxy_url(&norm)));
                        result = Some(norm);
                    } else {
                        decision = json!({"mode":"fallback","reason":"config-unreachable","warn":true,"url":mask_proxy_url(&norm)});
                        self.say(&format!("代理：配置里的 {} 连不上，改为自动探测", mask_proxy_url(&norm)));
                        result = match detect_proxy() {
                            Some((url, why)) => {
                                decision = json!({"mode":"proxy","reason":"detected","detail":why,"url":mask_proxy_url(&url)});
                                Some(url)
                            }
                            None => None,
                        };
                    }
                }
            }
        }
        if let Ok(mut st) = self.inner.state.lock() {
            st.proxy_decision = Some(decision);
        }
        result
    }

    pub fn proxy_note(&self) -> Value {
        self.inner
            .state
            .lock()
            .ok()
            .and_then(|s| s.proxy_decision.clone())
            .unwrap_or(Value::Null)
    }

    // ── 状态 ──

    pub fn is_running(&self) -> bool {
        self.inner.state.lock().map(|s| s.running).unwrap_or(false)
    }

    pub fn ready(&self) -> bool {
        self.inner.state.lock().map(|s| s.running && s.ready).unwrap_or(false)
    }

    /// 外部（`gw:health`）确认引擎确实健康时补置 ready。
    ///
    /// 为什么需要：启动时的就绪探测窗口是 8 × 2s。引擎在冷启动、磁盘忙、机器负载高时
    /// 可能晚于这个窗口才响应 —— 那时进程明明活着且在服务，界面却永远停在「启动中…」。
    /// 界面的健康检查是更强的证据，以它为准。
    pub fn mark_ready(&self) {
        if let Ok(mut st) = self.inner.state.lock() {
            if st.running && !st.ready {
                st.ready = true;
                st.failed = false;
            }
        }
    }

    pub fn get_state(&self) -> Value {
        let (running, ready, port_inner) = {
            let st = match self.inner.state.lock() {
                Ok(s) => s,
                Err(_) => return json!({}),
            };
            (st.running, st.ready, st.port)
        };
        // 未运行时用磁盘配置的端口（界面的端口输入框依赖它）；运行中用**实际**端口，
        // 否则端口被占让路之后，界面上的 Base URL / 客户端接入脚本会指向别人。
        let port = if running && port_inner != 0 { port_inner } else { self.config_port() };
        let configured = self.config_port();
        json!({
            "running": running,
            "ready": running && ready,
            "port": port,
            // 配置端口与实际端口不同时非空：界面据此提示「本次让路到 3092」
            "configuredPort": configured,
            "portFallback": (running && port != configured).then(|| json!({
                "from": configured,
                "to": port,
                "reason": "配置端口被其他程序占用",
            })),
            "configPath": self.inner.config_path.to_string_lossy(),
            "baseUrl": format!("http://127.0.0.1:{port}/v1"),
            "dataDir": self.inner.data_dir.to_string_lossy(),
        })
    }

    pub fn log_tail_text(&self, max_chars: usize) -> String {
        self.log_snapshot(max_chars).0
    }

    /// 取「完整快照 + 末尾绝对偏移 + 当前代数」，并在同一把锁里清空待推送增量。
    ///
    /// 清增量与取快照必须原子：否则「快照拿了 A 段、增量随后又推 A 段」
    /// 渲染层无法判断重叠。清掉之后，A 段只经由快照抵达界面。
    pub fn log_snapshot(&self, max_chars: usize) -> (String, u64, u64) {
        let mut st = match self.inner.state.lock() {
            Ok(s) => s,
            Err(_) => return (String::new(), 0, 0),
        };
        let end = st.log_total;
        let epoch = st.log_epoch;
        let n = st.log_tail.chars().count();
        let text: String = if n <= max_chars {
            st.log_tail.clone()
        } else {
            st.log_tail.chars().skip(n - max_chars).collect()
        };
        st.pending_log.clear();
        (text, end, epoch)
    }

    pub fn clear_log(&self) {
        if let Ok(mut st) = self.inner.state.lock() {
            st.log_tail.clear();
            st.pending_log.clear();
            st.log_total = 0;
            st.pending_start = 0;
            st.log_epoch += 1;
        }
        let _ = std::fs::write(&self.inner.log_path, "");
    }

    /// 取走尚未推送的日志：`(增量文本, 首字符绝对偏移, 当前代数)`。
    pub fn take_pending_log(&self) -> (String, u64, u64) {
        match self.inner.state.lock() {
            Ok(mut st) => {
                let from = st.pending_start;
                let epoch = st.log_epoch;
                (std::mem::take(&mut st.pending_log), from, epoch)
            }
            Err(_) => (String::new(), 0, 0),
        }
    }

    fn push_log(&self, text: &str) {
        if text.is_empty() {
            return;
        }
        if let Ok(mut st) = self.inner.state.lock() {
            st.last_activity_ms = now_ms();
            st.log_tail.push_str(text);
            if st.log_tail.len() > LOG_TAIL_MAX * 4 {
                // 按字节截断可能切到多字节字符，这里退到最近的安全边界
                let cut = st.log_tail.len() - LOG_TAIL_MAX;
                let mut idx = cut;
                while idx < st.log_tail.len() && !st.log_tail.is_char_boundary(idx) {
                    idx += 1;
                }
                st.log_tail = st.log_tail[idx..].to_string();
            }
            // 增量的起点只在「上一段已被取走」时记录，保证 from 指向这段的首字符
            if st.pending_log.is_empty() {
                st.pending_start = st.log_total;
            }
            st.log_total += text.encode_utf16().count() as u64;
            st.pending_log.push_str(text);
            if st.pending_log.len() > 256 * 1024 {
                // 溢出丢的是「未推送」的那段，渲染层靠 from/end 会看出缺口并自行重灌
                st.pending_log.clear();
                st.pending_start = st.log_total;
            }
        }
    }

    // ── 引擎定位 ──

    fn engine_entry(&self) -> Option<(String, PathBuf, Vec<String>, Vec<(String, String)>)> {
        // (kind, exe, args, env)
        if let Some(p) = crate::paths::resolve_engine() {
            return Some(("rust".into(), p, Vec::new(), Vec::new()));
        }
        // 回落 Node：需要 model-gateway.mjs
        let mjs_cands = [
            crate::paths::exe_dir().join("resources").join("gateway").join("model-gateway.mjs"),
            self.inner.runtime_dir.join("model-gateway.mjs"),
        ];
        let mjs = mjs_cands.into_iter().find(|p| p.is_file())?;
        let exe = std::env::current_exe().ok()?;
        Some((
            "node".into(),
            exe,
            vec![mjs.to_string_lossy().to_string()],
            vec![("ELECTRON_RUN_AS_NODE".into(), "1".into())],
        ))
    }

    /// 杀掉上次残留的引擎（本应用自己的数据目录，靠 pidfile 精确定位）
    pub fn kill_stale(&self) {
        let pidfile = self.inner.data_dir.join("engine.pid");
        let txt = match std::fs::read_to_string(&pidfile) {
            Ok(t) => t,
            Err(_) => return,
        };
        let pid: u32 = match txt.trim().parse() {
            Ok(p) if p > 1 => p,
            _ => {
                let _ = std::fs::remove_file(&pidfile);
                return;
            }
        };
        if pid == std::process::id() {
            return;
        }
        #[cfg(windows)]
        {
            let out = Command::new("tasklist").quiet()
                .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
                .stdin(Stdio::null())
                .output();
            let alive = out
                .map(|o| {
                    let t = String::from_utf8_lossy(&o.stdout).to_lowercase();
                    t.contains("llm-gateway-rust") || t.contains("node.exe") || t.contains("llm gateway")
                })
                .unwrap_or(false);
            if alive {
                self.say(&format!("清理残留引擎进程 PID {pid}"));
                let _ = Command::new("taskkill").quiet()
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
            }
        }
        let _ = std::fs::remove_file(&pidfile);
    }

    fn write_pidfile(&self, pid: u32) {
        let _ = std::fs::write(self.inner.data_dir.join("engine.pid"), pid.to_string());
    }

    fn port_busy(&self, port: u16) -> bool {
        probe_tcp("127.0.0.1", port, 400)
    }

    /// 找出监听该端口的进程（PID + 映像名）。找不到返回 None。
    #[cfg(windows)]
    fn port_owner(&self, port: u16) -> Option<(u32, String)> {
        let out = Command::new("netstat").quiet()
            .args(["-ano", "-p", "TCP"])
            .stdin(Stdio::null())
            .output()
            .ok()?;
        let text = String::from_utf8_lossy(&out.stdout);
        let needle = format!(":{port}");
        let mut pid: Option<u32> = None;
        for line in text.lines() {
            let f: Vec<&str> = line.split_whitespace().collect();
            if f.len() < 5 || f[3] != "LISTENING" {
                continue;
            }
            // 本地地址形如 0.0.0.0:3091 / [::]:3091
            if f[1].ends_with(&needle) {
                if let Ok(p) = f[4].parse::<u32>() {
                    pid = Some(p);
                    break;
                }
            }
        }
        let pid = pid?;
        let tl = Command::new("tasklist").quiet()
            .args(["/FI", &format!("PID eq {pid}"), "/FO", "CSV", "/NH"])
            .stdin(Stdio::null())
            .output()
            .ok()?;
        let row = String::from_utf8_lossy(&tl.stdout);
        let name = row
            .split('"')
            .nth(1)
            .unwrap_or("")
            .to_string();
        Some((pid, name))
    }

    /// 读 pidfile 里记录的引擎 PID（上一次由本数据目录启动的那个）。
    fn recorded_pid(&self) -> Option<u32> {
        let txt = std::fs::read_to_string(self.inner.data_dir.join("engine.pid")).ok()?;
        match txt.trim().parse::<u32>() {
            Ok(p) if p > 1 => Some(p),
            _ => None,
        }
    }

    /// 取某个 PID 的完整命令行（取不到返回空串）。
    #[cfg(windows)]
    fn process_cmdline(pid: u32) -> String {
        let script = format!(
            "(Get-CimInstance Win32_Process -Filter \"ProcessId={pid}\" -ErrorAction SilentlyContinue).CommandLine"
        );
        let out = Command::new("powershell").quiet()
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .stdin(Stdio::null())
            .output();
        match out {
            Ok(o) => String::from_utf8_lossy(&o.stdout).trim().to_string(),
            Err(_) => String::new(),
        }
    }

    /// 判断占用端口的进程是否**确实是本数据目录自己的引擎**。
    ///
    /// 两条独立证据，缺一不可：
    ///  1. 映像名必须是 `llm-gateway-rust.exe`（引擎二进制本身）；
    ///  2. 要么 PID 与 pidfile 记录一致，要么命令行里带着**本实例的配置文件路径**。
    ///
    /// 为什么这么严：早先只按映像名判断（含 `node.exe` / 含 `model-gateway`），
    /// 结果 Tauri 版与 Electron 版共用 3091 配置时，启动会直接把 **Electron 版
    /// 正在服务的 node 引擎**当成"上一代残留"杀掉 —— 表现为用户侧毫无征兆的
    /// 断线（connect-refused）。别人的进程，一个都不能动。
    #[cfg(windows)]
    fn is_own_engine(&self, pid: u32, name: &str) -> bool {
        if !name.eq_ignore_ascii_case("llm-gateway-rust.exe") {
            return false;
        }
        if self.recorded_pid() == Some(pid) {
            return true;
        }
        let cfg = self.inner.config_path.to_string_lossy().to_string();
        let cmd = Self::process_cmdline(pid);
        !cmd.is_empty() && cmd.contains(&cfg)
    }

    /// 端口被**我们自己的引擎**占着时把它清掉；被别的程序占着则不动。
    ///
    /// 为什么需要：换了数据目录、或上次异常退出没留下 pidfile 时，上一代引擎
    /// 仍占着端口。新进程绑定失败会立刻退出，而健康探测会打到**旧进程**上并
    /// 报告"已就绪"——界面显示一切正常，实际用的却是旧的配置。这种误报必须消除。
    #[cfg(windows)]
    fn reclaim_port(&self, port: u16) -> bool {
        if !self.port_busy(port) {
            return true;
        }
        if let Some((pid, name)) = self.port_owner(port) {
            if pid != std::process::id() && self.is_own_engine(pid, &name) {
                self.say(&format!("端口 {port} 被上一代引擎占用（PID {pid} / {name}），先结束它"));
                let _ = Command::new("taskkill").quiet()
                    .args(["/PID", &pid.to_string(), "/T", "/F"])
                    .stdin(Stdio::null())
                    .stdout(Stdio::null())
                    .stderr(Stdio::null())
                    .status();
                std::thread::sleep(Duration::from_millis(400));
            } else {
                // 是别的程序：绝不碰。额外认出「另一个版本的网关」，好让提示更具体。
                let lower = name.to_ascii_lowercase();
                let other = if lower.contains("llm gateway") {
                    "（这是 Electron 版 LLM Gateway，两个版本不应共用同一端口）"
                } else if lower == "node.exe" {
                    "（若是另一个网关实例，请让两者使用不同端口）"
                } else {
                    ""
                };
                self.say(&format!(
                    "端口 {port} 已被其他程序占用（PID {pid} / {name}）{other}——不会动它，改为换端口启动"
                ));
            }
        }
        !self.port_busy(port)
    }

    #[cfg(not(windows))]
    fn reclaim_port(&self, port: u16) -> bool {
        !self.port_busy(port)
    }

    fn wait_port_free(&self, port: u16, timeout_ms: u64) -> bool {
        let start = Instant::now();
        loop {
            if !self.port_busy(port) {
                return true;
            }
            if start.elapsed().as_millis() as u64 >= timeout_ms {
                return false;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    // ── 健康 ──

    pub fn probe_health(&self, port: u16, timeout_ms: u64) -> bool {
        matches!(http_call(port, "GET", "/health", &[], None, timeout_ms), Ok((200, _)))
    }

    pub fn health_snapshot(&self, port: u16, timeout_ms: u64) -> Value {
        match http_call(port, "GET", "/health", &[], None, timeout_ms) {
            Ok((200, body)) => match serde_json::from_str::<Value>(&body) {
                Ok(mut v) => {
                    if let Some(o) = v.as_object_mut() {
                        o.insert("proxyNote".into(), self.proxy_note());
                    }
                    v
                }
                Err(_) => json!({"ok": false, "error": "响应不是 JSON"}),
            },
            Ok((code, _)) => json!({"ok": false, "error": format!("HTTP {code}")}),
            Err(e) => json!({"ok": false, "error": e}),
        }
    }

    pub fn reset_cooldowns(&self, port: u16, timeout_ms: u64) -> Value {
        let key = self.api_key();
        if key.is_empty() {
            return json!({"ok": false, "error": "配置里没有统一 Key，无法调用恢复接口"});
        }
        let auth = format!("Bearer {key}");
        match http_call(
            port,
            "POST",
            "/reset-cooldowns",
            &[
                ("content-type", "application/json"),
                ("content-length", "0"),
                ("authorization", &auth),
                ("x-api-key", &key),
            ],
            Some(b""),
            timeout_ms,
        ) {
            Ok((200, body)) => serde_json::from_str(&body).unwrap_or(json!({"ok": true})),
            Ok((code, body)) => {
                let msg = serde_json::from_str::<Value>(&body)
                    .ok()
                    .and_then(|v| v.get("error").and_then(|e| e.get("message").and_then(|m| m.as_str()).map(|s| s.to_string())))
                    .unwrap_or_else(|| format!("HTTP {code}"));
                json!({"ok": false, "error": msg})
            }
            Err(e) if e.contains("timed out") || e.contains("超时") => json!({"ok": false, "error": "恢复请求超时"}),
            Err(e) => json!({"ok": false, "error": e}),
        }
    }

    // ── 启动 / 停止 ──

    pub fn start(&self) -> Value {
        {
            let st = match self.inner.state.lock() {
                Ok(s) => s,
                Err(_) => return json!({"ok": false, "error": "内部锁损坏"}),
            };
            if st.running {
                if st.ready {
                    return json!({"ok": true, "already": true});
                }
                return json!({"ok": true, "starting": true, "error": "网关正在启动，请稍候"});
            }
        }
        self.do_start()
    }

    fn do_start(&self) -> Value {
        let configured = self.config_port();
        let (kind, exe, args, extra_env) = match self.engine_entry() {
            Some(v) => v,
            None => {
                let msg = "找不到引擎：既没有 llm-gateway-rust.exe，也没有 model-gateway.mjs".to_string();
                self.say(&msg);
                return json!({"ok": false, "error": msg});
            }
        };
        let port = if self.reclaim_port(configured) {
            configured
        } else {
            // 端口被别的程序占着（最常见：常驻的 Electron 版共用 3091 配置）。
            // 早先的做法是直接报错不启动 —— 用户看到的是"网关起不来"，
            // 而真正的原因是另一个版本在跑。现在让路：换一个空闲端口照常启动，
            // 并在日志 / 界面 / 状态里把「实际端口」讲清楚。
            match self.find_free_port(configured) {
                Some(p) => {
                    self.say(&format!(
                        "端口 {configured} 被占用，本次改用 {p} 启动（配置未改动；客户端请临时指向 {p}）"
                    ));
                    p
                }
                None => {
                    let msg = format!(
                        "端口 {configured} 已被其他程序占用，且找不到可用的备用端口，无法启动网关。请改端口或结束该程序后重试。"
                    );
                    self.say(&msg);
                    if let Ok(mut st) = self.inner.state.lock() {
                        st.running = false;
                        st.ready = false;
                        st.failed = true;
                    }
                    return json!({"ok": false, "error": msg});
                }
            }
        };
        if let Ok(mut st) = self.inner.state.lock() {
            st.stopping = false;
            st.port = port;
        }
        // 每次「启动」都从空日志开始：上一轮的行留在界面上会让新一次启动的
        // 第一行埋在旧记录里，排障时分不清哪条属于这次运行。
        // 先杀残留再清 —— 反过来的话，旧引擎可能还在往这个文件里追加几行。
        self.kill_stale();
        // 只清内存缓冲与本轮日志文件，不动 logs\app.log（外壳自己的运行记录）。
        self.clear_log();
        self.say(&format!("网关：启动（端口 {port}，引擎 {}）…", if kind == "rust" { "Rust" } else { "Node" }));

        self.kill_stale();

        let proxy = self.resolve_proxy();

        let mut cmd = Command::new(&exe);
        for a in &args {
            cmd.arg(a);
        }
        cmd.arg("--config").arg(&self.inner.config_path);
        cmd.arg("--log").arg(&self.inner.log_path);
        cmd.arg("--port").arg(port.to_string());
        cmd.stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        }

        // 环境变量：配置/日志/用量目录 + 代理
        let usage_dir = self.inner.data_dir.join("logs").join("usage");
        cmd.env("DSH_GATEWAY_CONFIG", &self.inner.config_path);
        cmd.env("DSH_GATEWAY_LOG", &self.inner.log_path);
        cmd.env("DSH_GATEWAY_USAGE_DIR", &usage_dir);
        cmd.env("DSH_GATEWAY_VERBOSE", "1");
        for (k, v) in &extra_env {
            cmd.env(k, v);
        }
        // PATH 前置 exe 目录（Node 回落时需要）
        if let Some(dir) = exe.parent() {
            let old = std::env::var("PATH").unwrap_or_default();
            cmd.env("PATH", format!("{};{}", dir.display(), old));
        }
        // 代理：有则注入，无则**清除继承来的**（否则父进程的代理变量会漏进引擎）
        match &proxy {
            Some(url) => {
                let np = compute_no_proxy(&self.config_object().unwrap_or(json!({})));
                cmd.env("NODE_USE_ENV_PROXY", "1");
                cmd.env("HTTPS_PROXY", url);
                cmd.env("HTTP_PROXY", url);
                cmd.env("NO_PROXY", &np);
                cmd.env("no_proxy", &np);
            }
            None => {
                for k in ["NODE_USE_ENV_PROXY", "HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"] {
                    cmd.env_remove(k);
                }
            }
        }

        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                let msg = format!("启动失败：{e}");
                self.say(&msg);
                if let Ok(mut st) = self.inner.state.lock() {
                    st.running = false;
                    st.ready = false;
                    st.failed = true;
                }
                return json!({"ok": false, "error": msg});
            }
        };
        let pid = child.id();
        let gen = self.inner.gen_counter.fetch_add(1, Ordering::SeqCst) + 1;
        self.write_pidfile(pid);
        {
            let mut st = match self.inner.state.lock() {
                Ok(s) => s,
                Err(_) => return json!({"ok": false, "error": "内部锁损坏"}),
            };
            st.running = true;
            st.ready = false;
            st.failed = false;
            st.stopping = false;
            st.pid = pid;
            st.gen = gen;
            st.port = port;
            st.started_at_ms = now_ms();
        }

        // 管道 → 日志
        if let Some(out) = child.stdout.take() {
            let me = self.clone();
            std::thread::spawn(move || read_pipe(out, me));
        }
        if let Some(err) = child.stderr.take() {
            let me = self.clone();
            std::thread::spawn(move || read_pipe(err, me));
        }

        // 退出监视（持有 Child 才能 wait）
        {
            let me = self.clone();
            std::thread::spawn(move || {
                let status = child.wait();
                me.on_exit(gen, pid, status);
            });
        }

        // 就绪探测：8 次 × (健康探测 2s + 间隔 800ms)
        {
            let me = self.clone();
            std::thread::spawn(move || {
                let mut healthy = false;
                for _ in 0..8 {
                    // 进程自己先走了就别再探：端口上可能是别的程序（甚至是上一代
                    // 没清干净的引擎），探通了会报"已就绪"，而实际服务的是别人。
                    let alive = me
                        .inner
                        .state
                        .lock()
                        .map(|s| s.gen == gen && s.pid == pid && s.running)
                        .unwrap_or(false);
                    if !alive {
                        me.say("网关进程在就绪前已退出，停止健康探测");
                        return;
                    }
                    if me.probe_health(port, 2000) {
                        healthy = true;
                        break;
                    }
                    std::thread::sleep(Duration::from_millis(800));
                }
                let mut st = match me.inner.state.lock() {
                    Ok(s) => s,
                    Err(_) => return,
                };
                if st.gen != gen || st.pid != pid {
                    return; // 已经换代/被停止
                }
                st.ready = healthy;
                st.failed = !healthy && st.running;
                if healthy {
                    me.say(&format!("网关已就绪：http://127.0.0.1:{port}/v1"));
                } else if st.running {
                    me.say("网关启动后健康检查未通过（可能是端口被占用或配置有误）");
                }
            });
        }

        json!({"ok": true, "pid": pid, "port": port})
    }

    fn on_exit(&self, gen: u64, pid: u32, status: std::io::Result<std::process::ExitStatus>) {
        let (stopping, app_quitting, current_gen) = {
            let st = match self.inner.state.lock() {
                Ok(s) => s,
                Err(_) => return,
            };
            (st.stopping, false, st.gen)
        };
        if current_gen != gen {
            self.say(&format!("网关：上一代进程（PID {pid}）已退出（当前已是第 {current_gen} 代，忽略）"));
            return;
        }
        let code = status.as_ref().ok().and_then(|s| s.code()).unwrap_or(-1);
        let why = if stopping { "用户主动停止（预期内）" } else { "**非预期**" };
        let desc = describe_exit_code(code);
        self.say(&format!(
            "网关进程已退出：PID {pid}，退出码 {code}（{desc}），触发方：{why}"
        ));
        let _ = std::fs::remove_file(self.inner.data_dir.join("engine.pid"));
        {
            let mut st = match self.inner.state.lock() {
                Ok(s) => s,
                Err(_) => return,
            };
            if st.gen != gen {
                return;
            }
            st.running = false;
            st.ready = false;
            st.pid = 0;
            if !stopping && !app_quitting {
                st.failed = true;
                st.crash = Some(json!({
                    "exitCode": code,
                    "describe": desc,
                    "at": now_ms(),
                }));
            }
        }
        if !stopping && !app_quitting {
            self.schedule_heal(code);
        }
    }

    fn schedule_heal(&self, code: i32) {
        // 10 分钟内最多自愈 5 次，防"起来就退"死循环
        let recent: i64 = {
            let mut st = match self.inner.state.lock() {
                Ok(s) => s,
                Err(_) => return,
            };
            let mut times: Vec<i64> = st
                .crash
                .as_ref()
                .and_then(|c| c.get("healTimes").and_then(|v| v.as_array()).map(|a| a.iter().filter_map(|x| x.as_i64()).collect()))
                .unwrap_or_default();
            let cutoff = now_ms() - 10 * 60 * 1000;
            times.retain(|t| *t >= cutoff);
            times.push(now_ms());
            if let Some(c) = st.crash.as_mut().and_then(|c| c.as_object_mut()) {
                c.insert("healTimes".into(), json!(times.clone()));
            }
            times.len() as i64
        };
        if recent >= 5 {
            self.say("网关在 10 分钟内已异常退出 5 次，停止自愈，请检查配置或端口占用");
            return;
        }
        let me = self.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(3000));
            {
                let st = match me.inner.state.lock() {
                    Ok(s) => s,
                    Err(_) => return,
                };
                if st.stopping || st.running {
                    return;
                }
            }
            me.say(&format!("网关自愈重启（上次退出码 {code}）…"));
            let r = me.do_start();
            let ok = r.get("ok").and_then(|v| v.as_bool()).unwrap_or(false);
            if !ok {
                me.say(&format!(
                    "网关自愈重启失败：{}",
                    r.get("error").and_then(|e| e.as_str()).unwrap_or("未知错误")
                ));
            }
        });
    }

    pub fn stop(&self) -> Value {
        let (pid, stopped_already) = {
            let mut st = match self.inner.state.lock() {
                Ok(s) => s,
                Err(_) => return json!({"ok": false, "error": "内部锁损坏"}),
            };
            st.stopping = true;
            let pid = st.pid;
            st.running = false;
            st.ready = false;
            (pid, pid == 0)
        };
        if stopped_already {
            if let Ok(mut st) = self.inner.state.lock() {
                st.failed = false;
            }
            return json!({"ok": true, "already": true});
        }
        #[cfg(windows)]
        let killed = Command::new("taskkill").quiet()
            .args(["/PID", &pid.to_string(), "/T", "/F"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .map(|s| s.success())
            .unwrap_or(false);
        #[cfg(not(windows))]
        let killed = false;

        if !killed {
            // 退一步：进程可能已经自己退了
            std::thread::sleep(Duration::from_millis(300));
        }
        // 等它真的消失（最多 1s）
        let start = Instant::now();
        while start.elapsed() < Duration::from_millis(1000) {
            let alive = {
                let st = match self.inner.state.lock() {
                    Ok(s) => s,
                    Err(_) => break,
                };
                st.pid == pid && st.running
            };
            if !alive {
                break;
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        {
            let mut st = match self.inner.state.lock() {
                Ok(s) => s,
                Err(_) => return json!({"ok": false, "error": "内部锁损坏"}),
            };
            if st.pid == pid {
                st.pid = 0;
            }
            st.stopping = false;
            st.failed = false;
        }
        let _ = std::fs::remove_file(self.inner.data_dir.join("engine.pid"));
        self.say("网关已停止");
        json!({"ok": true})
    }

    pub fn restart(&self) -> Value {
        self.stop();
        // 等的是**刚才那个**实际端口，不是配置端口：让路跑在 3092 时，
        // 等 3091 等到的是别人的端口，白等 4s 还可能立刻又被判占用。
        let port = self.active_port();
        self.wait_port_free(port, 4000);
        let r = self.start();
        if r.get("ok").and_then(|v| v.as_bool()).unwrap_or(false) {
            self.say("网关已重启");
        }
        r
    }
}

fn read_pipe<R: Read>(pipe: R, gw: Gateway) {
    use std::io::BufRead;
    let reader = std::io::BufReader::new(pipe);
    for line in reader.lines() {
        match line {
            Ok(l) => {
                gw.push_log(&format!("{l}\n"));
            }
            Err(_) => break,
        }
    }
}

// ───────────────────────────── 测试 ─────────────────────────────

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_proxy_adds_scheme() {
        assert_eq!(normalize_proxy_url("127.0.0.1:7890"), "http://127.0.0.1:7890");
        assert_eq!(normalize_proxy_url("http://a:1"), "http://a:1");
        assert_eq!(normalize_proxy_url("  "), "");
    }

    #[test]
    fn registry_pick_prefers_http_over_https() {
        assert_eq!(
            pick_proxy_from_registry("http=127.0.0.1:7890;https=127.0.0.1:7891").as_deref(),
            Some("127.0.0.1:7890")
        );
        assert_eq!(
            pick_proxy_from_registry("https=10.0.0.1:3128").as_deref(),
            Some("10.0.0.1:3128")
        );
        assert_eq!(pick_proxy_from_registry("127.0.0.1:8888").as_deref(), Some("127.0.0.1:8888"));
        assert_eq!(pick_proxy_from_registry(""), None);
    }

    #[test]
    fn mask_hides_credentials() {
        assert_eq!(mask_proxy_url("http://u:p@127.0.0.1:7890/"), "http://***@127.0.0.1:7890/");
        assert_eq!(mask_proxy_url("http://127.0.0.1:7890"), "http://127.0.0.1:7890");
    }

    #[test]
    fn no_proxy_strips_ports_and_keeps_v6() {
        assert_eq!(norm_no_proxy_entry("http://Example.com:8080/x"), "example.com");
        assert_eq!(norm_no_proxy_entry("[::1]:8080"), "::1");
        assert_eq!(norm_no_proxy_entry("::1"), "::1");
        assert_eq!(norm_no_proxy_entry("*.corp.local"), "corp.local");
    }

    #[test]
    fn compute_no_proxy_includes_loopback_and_builtins() {
        let cfg = json!({ "proxy": { "noProxy": ["corp.local"] } });
        let s = compute_no_proxy(&cfg);
        assert!(s.contains("127.0.0.1"));
        assert!(s.contains("localhost"));
        assert!(s.contains("copilot.tencent.com"));
        assert!(s.contains("corp.local"));
    }

    #[test]
    fn describe_codes() {
        assert_eq!(describe_exit_code(0), "正常退出");
        assert!(describe_exit_code(0xC0000005u32 as i32).contains("访问冲突"));
        assert!(describe_exit_code(0x80000003u32 as i32).starts_with("NTSTATUS"));
    }

    #[test]
    fn chunked_decoder() {
        assert_eq!(decode_chunked("5\r\nhello\r\n0\r\n\r\n"), "hello");
        assert_eq!(decode_chunked("3\r\nabc\r\n3\r\ndef\r\n0\r\n\r\n"), "abcdef");
    }

    #[test]
    fn free_port_skips_taken_and_configured() {
        // 端口探测依赖真实监听：这里只验证"摇出来的不是被排除的那个"和范围合理。
        let gw = fake_gateway_for_port_tests();
        for cfg in [3091u16, 3092, 4091, 65535 - 1] {
            match gw.find_free_port(cfg) {
                Some(p) => {
                    assert_ne!(p, cfg, "让路后的端口不能等于配置端口");
                    assert!(p >= 1024, "不应摇到特权端口：{p}");
                }
                None => { /* 全占满的极端环境：可以接受返回 None */ }
            }
        }
    }

    #[test]
    fn active_port_falls_back_to_config_when_stopped() {
        let gw = fake_gateway_for_port_tests();
        // 未运行时 active_port 必须是配置端口（界面的端口输入框依赖它）
        assert_eq!(gw.active_port(), gw.config_port());
        assert_eq!(gw.port_fallback(), None);
    }

    #[test]
    fn port_fallback_reports_only_while_running() {
        let gw = fake_gateway_for_port_tests();
        let want = gw.config_port().saturating_add(1).max(1024);
        if let Ok(mut st) = gw.inner.state.lock() {
            st.running = true;
            st.port = want;
        }
        assert_eq!(gw.active_port(), want);
        assert_eq!(gw.port_fallback(), Some((gw.config_port(), want)));
        // 停下之后又回到配置端口，让路记录不该残留
        if let Ok(mut st) = gw.inner.state.lock() {
            st.running = false;
        }
        assert_eq!(gw.port_fallback(), None);
    }

    /// 构造一个只带配置文件的 Gateway（不启动、不联网），供端口相关测试使用。
    fn fake_gateway_for_port_tests() -> Gateway {
        let dir = crate::testtmp::dir("port");
        let _ = std::fs::create_dir_all(&dir);
        let _ = std::fs::write(
            dir.join("gateway.config.json"),
            r#"{"port":3091,"providers":[]}"#,
        );
        Gateway::new(dir, Arc::new(|_: &str| {}))
    }

    /// 回归：快照与增量必须共用同一套绝对偏移，且清空后偏移归零、代数 +1。
    ///
    /// 渲染层靠 `(end, from, epoch)` 三者做无缝拼接：
    /// - 启动瞬间快照已含 A 段、增量又推 A 段 → 靠 from/end 裁掉重叠（否则整段重复）
    /// - 重启清空后 from 回到 0，若代数不变，旧界面会把整段当重复丢掉（日志页卡死不更新）
    #[test]
    fn log_snapshot_and_delta_share_offsets() {
        let gw = fake_gateway_for_port_tests();
        gw.push_log("甲\n乙\n");
        let (text, end, epoch) = gw.log_snapshot(200_000);
        assert_eq!(text, "甲\n乙\n");
        assert_eq!(end, 4, "3 个字符 + 1 个换行 = 4");
        assert_eq!(epoch, 0);
        // 快照清空了待推送增量：同一段不会经两条通道各到一次
        let (d, _, _) = gw.take_pending_log();
        assert!(d.is_empty(), "快照之后增量为空");

        gw.push_log("丙\n");
        let (d, from, ep) = gw.take_pending_log();
        assert_eq!(d, "丙\n");
        assert_eq!(from, 4, "增量起点接在快照末尾");
        assert_eq!(ep, 0);

        // 清空：归零 + 代数 +1，旧偏移量从此失效
        gw.clear_log();
        let (text, end, epoch) = gw.log_snapshot(200_000);
        assert_eq!(text, "");
        assert_eq!(end, 0);
        assert_eq!(epoch, 1, "clear_log 必须让代数前进");
        gw.push_log("新\n");
        let (d, from, ep) = gw.take_pending_log();
        assert_eq!((d.as_str(), from, ep), ("新\n", 0, 1));
    }
}
