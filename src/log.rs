//! 日志 —— 对齐 Node 版 `log()`：写文件 + 可选 stdout。

use std::io::Write;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

static LOG_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);
static WRITE_FAILED: AtomicBool = AtomicBool::new(false);

pub fn init(path: PathBuf) {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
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
        match std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&p)
            .and_then(|mut f| f.write_all(line.as_bytes()))
        {
            Ok(_) => {}
            Err(e) => {
                if !WRITE_FAILED.swap(true, Ordering::Relaxed) {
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
