//! 日志 —— 对齐 Node 版 `log()`：写文件 + 可选 stdout。

use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

static LOG_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);
static WRITE_FAILED: AtomicBool = AtomicBool::new(false);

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
