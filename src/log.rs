//! 日志 —— 对齐 Node 版 `log()`：写文件 + 可选 stdout。

use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Mutex;

static LOG_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);
static WRITE_FAILED: AtomicBool = AtomicBool::new(false);
/// 请求流水号。一次请求从入口到收尾共用同一个编号，
/// 界面按编号过滤就能把一次调用的全部行（候选、换址、账户冷却、用量）串起来。
static REQ_SEQ: AtomicU64 = AtomicU64::new(1);

/// 取一个请求编号，格式 `r000123`。
///
/// 为什么不用 UUID：日志要能人眼扫、要能复制到命令行 grep，
/// 短号比 36 字符的 UUID 好读得多；进程内唯一就够了。
pub fn next_req_id() -> String {
    format!("r{:06}", REQ_SEQ.fetch_add(1, Ordering::Relaxed))
}

pub fn init(path: PathBuf) {
    if let Some(dir) = path.parent() {
        if let Err(e) = std::fs::create_dir_all(dir) {
            // 以前这里 `let _ =` 吞掉错误，结果整场会话的日志全丢、只剩界面空白。
            eprintln!(
                "[gateway] 无法创建日志目录（{}）：{e}（将退化为只写 stderr）",
                dir.display()
            );
        }
    }
    if let Ok(mut g) = LOG_PATH.lock() {
        *g = Some(path);
    }
}

pub fn stamp() -> String {
    chrono::Local::now().format("%Y-%m-%d %H:%M:%S%.3f").to_string()
}

pub fn log(msg: &str) {
    let clean: String = msg
        .chars()
        .map(|c| match c {
            '\r' | '\n' | '\u{2028}' | '\u{2029}' => ' ',
            _ => c,
        })
        .collect();
    let line = format!("[{}] {}\n", stamp(), clean);

    let path = LOG_PATH.lock().ok().and_then(|g| g.clone());
    if let Some(p) = path {
        let written = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&p)
            .and_then(|mut f| f.write_all(line.as_bytes()));
        match written {
            Ok(_) => {}
            Err(e) => {
                // 目录可能在启动后被删掉（用户清缓存、安全软件隔离）——
                // 重建一次再试，避免整场会话的日志全丢；只有重建也失败才报错。
                let recovered = p
                    .parent()
                    .map(|d| std::fs::create_dir_all(d).is_ok())
                    .unwrap_or(false)
                    && std::fs::OpenOptions::new()
                        .create(true)
                        .append(true)
                        .open(&p)
                        .and_then(|mut f| f.write_all(line.as_bytes()))
                        .is_ok();
                if !recovered && !WRITE_FAILED.swap(true, Ordering::Relaxed) {
                    eprintln!("[gateway] 日志写入失败（{}）：{e}", p.display());
                }
            }
        }
    }
    if std::env::var("DSH_GATEWAY_VERBOSE").ok().as_deref() == Some("1") {
        print!("{line}");
    }
}

macro_rules! gwlog {
    ($($arg:tt)*) => { $crate::log::log(&format!($($arg)*)) };
}
pub(crate) use gwlog;
