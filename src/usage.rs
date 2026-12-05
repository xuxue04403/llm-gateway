//! 用量记账 —— 对齐 Node 版的用量 JSONL（省略成本计算）。

use serde_json::{json, Value};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

static USAGE_PATH: Mutex<Option<PathBuf>> = Mutex::new(None);
static USAGE_TOTALS: Mutex<Option<Totals>> = Mutex::new(None);

#[derive(Default, Clone)]
pub struct Totals {
    pub requests: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub ok: u64,
    pub fail: u64,
}

pub fn init(path: PathBuf) {
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if let Ok(mut g) = USAGE_PATH.lock() {
        *g = Some(path);
    }
}

/// 记一条调用。字段对齐 Node 版：ts/model/provider/status/durMs/tokens。
pub fn record(
    model: &str,
    provider: &str,
    status: &str,
    dur_ms: u64,
    input_tokens: u64,
    output_tokens: u64,
) {
    let entry = json!({
        "ts": chrono::Local::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, false),
        "model": model,
        "provider": provider,
        "status": status,
        "durMs": dur_ms,
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
    });

    {
        let mut t = match USAGE_TOTALS.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let tot = t.get_or_insert_with(Totals::default);
        tot.requests += 1;
        tot.input_tokens += input_tokens;
        tot.output_tokens += output_tokens;
        match status {
            "ok" => tot.ok += 1,
            _ => tot.fail += 1,
        }
    }

    let path = USAGE_PATH.lock().ok().and_then(|g| g.clone());
    if let Some(p) = path {
        let line = format!("{entry}\n");
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&p)
            .and_then(|mut f| f.write_all(line.as_bytes()));
    }
}

pub fn totals() -> Option<Value> {
    let t = match USAGE_TOTALS.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    t.as_ref().map(|t| {
        json!({
            "requests": t.requests,
            "ok": t.ok,
            "fail": t.fail,
            "inputTokens": t.input_tokens,
            "outputTokens": t.output_tokens,
        })
    })
}
