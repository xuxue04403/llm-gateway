// logger.rs — 应用日志（app.log）+ 脱敏
//
// 与 Electron 版 logger.js 对应：单文件、按大小轮转、写入失败不影响主流程。
use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{SystemTime, UNIX_EPOCH};

const MAX_BYTES: u64 = 4 * 1024 * 1024;

pub struct Logger {
    path: PathBuf,
    buf: Mutex<String>,
}

fn now_text() -> String {
    let ms = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0);
    match chrono::DateTime::from_timestamp_millis(ms) {
        Some(dt) => dt.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M:%S%.3f").to_string(),
        None => String::new(),
    }
}

impl Logger {
    pub fn new(path: &Path) -> Self {
        if let Some(dir) = path.parent() {
            let _ = fs::create_dir_all(dir);
        }
        Logger { path: path.to_path_buf(), buf: Mutex::new(String::new()) }
    }
    pub fn path(&self) -> &Path {
        &self.path
    }
    fn rotate_if_needed(&self) {
        if let Ok(md) = fs::metadata(&self.path) {
            if md.len() > MAX_BYTES {
                let old = PathBuf::from(format!("{}.1", self.path.display()));
                let _ = fs::rename(&self.path, old);
            }
        }
    }
    fn write_line(&self, level: &str, msg: &str) {
        let line = format!("[{}] [{}] {}\n", now_text(), level, scrub(msg));
        if let Ok(mut g) = self.buf.lock() {
            g.push_str(&line);
            // 每条都落盘：用户排查问题时经常一边操作一边看日志，
            // 攒 64KB 再写意味着界面上「日志」页永远是空的。
            self.flush_locked(&mut g);
        }
        // 同时打到 stderr，便于命令行调试
        eprint!("{line}");
    }
    fn flush_locked(&self, g: &mut String) {
        if g.is_empty() {
            return;
        }
        self.rotate_if_needed();
        let ok = OpenOptions::new().create(true).append(true).open(&self.path).and_then(|mut f| f.write_all(g.as_bytes())).is_ok();
        if ok {
            g.clear();
        }
    }
    pub fn flush(&self) {
        if let Ok(mut g) = self.buf.lock() {
            self.flush_locked(&mut g);
        }
    }
    pub fn info(&self, msg: impl AsRef<str>) {
        self.write_line("INFO", msg.as_ref());
    }
    pub fn warn(&self, msg: impl AsRef<str>) {
        self.write_line("WARN", msg.as_ref());
    }
    pub fn error(&self, msg: impl AsRef<str>) {
        self.write_line("ERROR", msg.as_ref());
    }
}

// ── 已登记密钥表 ──
//
// 为什么需要它：统一 Key 是本程序自己生成的 `lgw-<hex>` / `dsh-gateway-<随机>`，
// **不符合任何已知的密钥前缀**，下面 scrub 的正则一个字都拦不住。而上游 Key（`sk-`
// 之外还有各种中转的自定义前缀）同理。它们确实有泄漏路径：某个上游把收到的
// `Authorization` 头回显进错误体，那串文本会经由引擎 stdout 流进 app.log。
//
// 所以每次配置变化（保存 / 导入 / 启动）都把当前所有 Key 登记进来，日志落盘前
// 逐条按**字面子串**替换。用 RwLock<Vec<String>> 而不是每次重读配置：写日志是热路径，
// 读配置要碰磁盘。
static SECRETS: std::sync::OnceLock<std::sync::RwLock<Vec<String>>> = std::sync::OnceLock::new();

fn secrets() -> &'static std::sync::RwLock<Vec<String>> {
    SECRETS.get_or_init(|| std::sync::RwLock::new(Vec::new()))
}

/// 登记一个密钥（长度 <8 的忽略：太短的串做子串替换会把日志糊成一片）。
pub fn register_secret(s: &str) {
    let t = s.trim();
    if t.len() < 8 {
        return;
    }
    if let Ok(mut g) = secrets().write() {
        if !g.iter().any(|x| x == t) {
            g.push(t.to_string());
            // 只保留最近 512 条，避免长期运行无限增长
            if g.len() > 512 {
                let cut = g.len() - 512;
                g.drain(0..cut);
            }
        }
    }
}

fn scrub_registered(text: &str) -> String {
    let g = match secrets().read() {
        Ok(g) => g,
        Err(_) => return text.to_string(),
    };
    let mut out = text.to_string();
    // 长的先替换：否则短的那把会把长串切碎，长 key 反而留下残余
    let mut sorted: Vec<&String> = g.iter().collect();
    sorted.sort_by_key(|s| std::cmp::Reverse(s.len()));
    for s in sorted {
        if out.contains(s.as_str()) {
            out = out.replace(s.as_str(), &mask_token(s));
        }
    }
    out
}

/// 把常见密钥形态遮掉，避免日志外泄
///
/// 两道：① 已登记的真实 Key 字面替换（能拦住 `lgw-…` 这种自定义前缀）
///       ② "看起来像密钥"的 token 打码（兜住没登记过、但形态很明显的那种）
pub fn scrub(text: &str) -> String {
    scrub_tokens(&scrub_registered(text))
}

/// 按"像密钥的 token"逐词打码（scrub_registered 之后的第二道）
pub fn scrub_tokens(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for token in text.split_inclusive(char::is_whitespace) {
        let core = token.trim_end();
        let lower = core.to_ascii_lowercase();
        // ⚠ 只从**密钥本身**开始打码，不要把前面的 `key=` / `token=` 一起吞掉：
        // 日志里 `key=sk-abc…` 还能看出是哪个字段，`key=sk…` 就丢了字段名，
        // 排查"是哪一类请求漏了 Key"时完全没用。
        let mut at: Option<usize> = None;
        for p in ["sk-", "apikey=", "api_key=", "x-api-key:"] {
            if let Some(i) = lower.find(p) {
                at = Some(at.map_or(i, |cur: usize| cur.min(i)));
            }
        }
        if at.is_none() && lower.contains("bearer ") {
            // `bearer xxx` 是两段：整体往后打码（前缀只剩 "bearer"，没有信息量）
            out.push_str(&mask_token(core));
            out.push_str(&token[core.len()..]);
            continue;
        }
        match at {
            Some(i) => {
                out.push_str(&core[..i]);
                out.push_str(&mask_token(&core[i..]));
                out.push_str(&token[core.len()..]);
            }
            None => out.push_str(token),
        }
    }
    out
}

fn mask_token(t: &str) -> String {
    if t.len() <= 12 {
        return "*".repeat(t.len());
    }
    let head: String = t.chars().take(6).collect();
    format!("{head}…{}", "*".repeat(8))
}

/// **全量**打码：登记的密钥整串替换 + 形态类正则整串抹掉（**不留前 6 个字符**）。
///
/// 用在「写入预览」的 diff 上 —— 那些内容会被用户截图、贴到群里求助，
/// 留 6 个字符对排查没帮助却实实在在泄露一截。日志走 `scrub`（留前缀便于对照），
/// 预览走 `mask_secrets_full`。对应 Electron 版 `logger.maskSecretsFull`。
///
/// ⚠ 判据是**已知密钥形态**，不是"长度 ≥20 且无空格"。后者实测把
/// `claude-3-5-sonnet-20241022` / `gpt-4o-mini-2024-07-18` / ISO 时间戳全打成
/// `<masked:26>`，预览彻底没法看。
pub fn mask_secrets_full(text: &str) -> String {
    let registered = scrub_registered(text);
    // 逐行做形态替换：跨行的串本来就不是一个有效密钥，且避免对超大文本做全局扫描。
    let mut out = String::with_capacity(registered.len());
    let mut first = true;
    for line in registered.split('\n') {
        if !first {
            out.push('\n');
        }
        first = false;
        out.push_str(&mask_patterns(line));
    }
    out
}

/// 逐个"像密钥"的片段替换成 `<masked>`（无前缀、无长度）。
fn mask_patterns(line: &str) -> String {
    // 形态表与 logger.js 的 SECRET_RES 一一对应（顺序无关，因为都替换成同一个占位符）。
    // 简化实现：扫描出候选 token（由 [A-Za-z0-9_-] 组成），逐个判断形态。
    let bytes: Vec<char> = line.chars().collect();
    let mut out = String::with_capacity(line.len());
    let mut i = 0;
    while i < bytes.len() {
        let c = bytes[i];
        if is_token_char(c) {
            let start = i;
            while i < bytes.len() && is_token_char(bytes[i]) {
                i += 1;
            }
            let tok: String = bytes[start..i].iter().collect();
            if looks_like_secret(&tok) {
                out.push_str("<masked>");
            } else {
                out.push_str(&tok);
            }
            continue;
        }
        out.push(c);
        i += 1;
    }
    out
}

fn is_token_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '-' || c == '_' || c == '.' || c == '/' || c == '+' || c == '=' || c == '~'
}

/// 判断一个 token 是否符合 `SECRET_RES` 里任一形态。
fn looks_like_secret(tok: &str) -> bool {
    let low = tok.to_ascii_lowercase();
    // sk- / lgw- / dsh-gateway- / nvapi- / rc- / gsk_ / xai- / gh*_ / github_pat_ / AKIA / AIza / xox*-
    let prefixed: [(&str, usize); 11] = [
        ("sk-", 8),
        ("lgw-", 8),
        ("dsh-gateway-", 8),
        ("nvapi-", 8),
        ("rc-", 12),
        ("gsk_", 16),
        ("xai-", 16),
        ("gh", 16),
        ("github_pat_", 20),
        ("aiza", 20),
        ("xox", 10),
    ];
    for (p, min_rest) in prefixed {
        if low.starts_with(p) {
            // gh[pousr]_ / xox[baprs]- 需限定第二个字符集，避免误伤普通单词
            if p == "gh" {
                let rest = &low[2..];
                if !rest.starts_with(['p', 'o', 'u', 's', 'r']) || !rest[1..].starts_with('_') {
                    continue;
                }
                if low.len() >= 2 + 1 + min_rest {
                    return true;
                }
                continue;
            }
            if p == "xox" {
                if !tok.chars().nth(3).map(|c| "baprs".contains(c.to_ascii_lowercase())).unwrap_or(false) {
                    continue;
                }
                if low.len() >= min_rest {
                    return true;
                }
                continue;
            }
            if p == "aiza" {
                if low.starts_with("aiza") && low.len() >= 4 + min_rest {
                    return true;
                }
                continue;
            }
            let n = low.chars().count();
            let plen = p.chars().count();
            if n >= plen + min_rest {
                return true;
            }
        }
    }
    // AKIA + 16 位大写
    if low.starts_with("akia") && tok.chars().count() == 20 {
        return true;
    }
    // 裸 JWT：eyJ…（三段，以 . 分隔，每段 ≥ 阈值）
    if low.starts_with("eyj") {
        let parts: Vec<&str> = low.split('.').collect();
        if parts.len() == 3 && parts[0].len() >= 13 && parts[1].len() >= 10 && parts[2].len() >= 10 {
            return true;
        }
    }
    false
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scrub_masks_registered_secret_in_log() {
        // 真实 Key 走"已登记"那一道：整串替换成前 6 字符 + 省略号 + 8 星。
        let secret = concat!("sk-", "abcdefghijklmnop");
        register_secret(secret);
        let s = scrub(&format!("请求失败 key={secret}"));
        assert!(s.contains("sk-abc…"), "{s}");
        assert!(!s.contains(secret), "{s}");
        let plain = scrub("普通日志 模型 mimo-v2.6-flash");
        assert_eq!(plain, "普通日志 模型 mimo-v2.6-flash");
    }

    #[test]
    fn mask_secrets_full_drops_prefix_too() {
        // ⚠ 这里必须用**另一个**字面量：`register_secret` 是进程级全局表，
        // 上一个测试注册过的串会让本测试的 `scrub_registered` 先命中，
        // 于是拿到的是带前缀的 `sk-abc…`，断言就变成"测试互相打架"。
        let s = mask_secrets_full(concat!("token sk-", "zzzzzzzzzzzzzzzz done"));
        assert!(!s.contains("zzzzzzzzzzzzzzzz"), "{s}");
        assert!(!s.contains("sk-zzz"), "全量打码不该留前缀：{s}");
        // 模型名与时间戳不能被当成密钥（曾经的误伤）
        assert_eq!(
            mask_secrets_full("model=gpt-4o-mini-2024-07-18"),
            "model=gpt-4o-mini-2024-07-18"
        );
    }
}
