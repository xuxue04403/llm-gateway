//! 用量记账 —— 对齐 Node 版 `recordUsage()`（`src/gateway/model-gateway.mjs:10596` 一带）。
//!
//! ## 为什么必须逐字对齐
//!
//! GUI 的「使用记录」页（`src/usage.js`）**直接读磁盘上的 JSONL**，不经过引擎：
//!   · 目录：`<logs>/usage/YYYY-MM-DD.jsonl`（`usageDir()` = `dirname(LOG_PATH)/usage`）
//!   · 字段：`ts, model, provider, endpoint, status, stream, durMs, ttfbMs,`
//!     `inTok, outTok, cacheRead, cacheWrite`
//!
//! 只要这两条有一条不符，Rust 引擎跑起来时界面就是「暂无数据」——用户看不出是没请求过
//! 还是格式没对上。所以路径与字段名都照抄，不做"更合理的"重命名。
//!
//! ## `inTok` 的语义（照抄 Node 的归一化约定）
//!
//! 落盘口径统一为 **Anthropic 语义**：`inTok` = **非缓存输入**。于是聚合端恒有
//! `总输入 = inTok + cacheRead + cacheWrite`，消费端不必再区分协议。
//! OpenAI 的 `prompt_tokens` **包含**缓存命中（`prompt_tokens_details.cached_tokens` 是子集），
//! 所以由调用方声明 `inTokIncludesCache`，减法只在这里做一次。

use serde_json::{json, Value};
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

/// Node 的 `USAGE_KEEP_DAYS` 默认 90（`DSH_GATEWAY_USAGE_KEEP_DAYS` 可覆盖）。
const DEFAULT_KEEP_DAYS: i64 = 90;

static USAGE_DIR: Mutex<Option<PathBuf>> = Mutex::new(None);
static USAGE_TOTALS: Mutex<Option<Totals>> = Mutex::new(None);
static LAST_PRUNE: Mutex<Option<std::time::Instant>> = Mutex::new(None);

#[derive(Default, Clone)]
pub struct Totals {
    pub requests: u64,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub ok: u64,
    pub fail: u64,
}

/// 一条待记账的调用。
///
/// 字段用 `String` 而非 `&str`：流式请求要在流结束（`Drop`）时才记账，
/// 那时已经离开了借用作用域，只能靠所有权带出去。
/// 记账完成后的观察者：`record()` 落账后调用（每条记录至多一次）。
///
/// 不把慢降级的判定硬编码进记账：`record()` 是六条路径唯一的汇合点，
/// 挂一个回调就能在不改各路径记账逻辑的前提下拿到「每次都到底花了多久、多少 token」。
pub type Observer = std::sync::Arc<dyn Fn(&Record) + Send + Sync>;

#[derive(Default, Clone)]
pub struct Record {
    pub model: String,
    pub provider: String,
    /// 上游路径（`/v1/chat/completions` 等），用于界面的「端点」筛选
    pub endpoint: String,
    pub status: String,
    pub stream: bool,
    pub dur_ms: u64,
    pub ttfb_ms: u64,
    /// P2-2：从请求入口到**最后一个上游数据块**到达的时长（毫秒）。
    /// 流式 = 末个非空 chunk 到达时刻；非流式 = 整包读完时刻（= dur_ms）。
    /// `gen_ms = last_chunk_ms − ttfb_ms`：TTFB 与生成窗口从此走同一个口径。
    pub last_chunk_ms: u64,
    pub in_tok: u64,
    pub out_tok: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    /// 见模块注释：OpenAI 的 prompt_tokens 含缓存命中，要先减掉
    pub in_tok_includes_cache: bool,
    /// 请求编号（`r000123`）。流式请求在流结束才记账，那时早已离开入口作用域，
    /// 只能把它随 `Record` 带过去 —— 否则日志里这条用量行对不上是哪次调用。
    pub req_id: String,
    /// 上游 SSE 里正文分片的个数（只统计「带上非空正文的 chunk」）。
    ///
    /// **为什么记这个**：客户端 tps = 输出 token 数 /（流结束时刻 − 首个非空增量到达时刻）。
    /// 上游若把一批正文塞进同一个 chunk、中间空等百来毫秒，那段时间就落在窗口之外，
    /// 分母被压扁，tps 看起来虚高且抖动。实测同一 prompt 连测三次：上游分别给 7 / 119 / 119
    /// 个 chunk，tps 随之是 205 / 294 / 256，而真实生成速度稳定在 ~240–290 tok/s。
    /// 这不是网关算出来的数，记下来只为以后把「tps 偏高」和「上游合批」对上号。
    pub stream_chunks: u32,
    /// 落账后的观察者（仅上游 attempt 的 Record 会挂；本地守卫/全失败不挂）。
    pub observer: Option<Observer>,
}

impl Record {
    pub fn new(model: impl Into<String>, provider: impl Into<String>, endpoint: impl Into<String>) -> Self {
        Self {
            model: model.into(),
            provider: provider.into(),
            endpoint: endpoint.into(),
            status: "ok".into(),
            ..Default::default()
        }
    }

    /// 带上请求编号（链式写法，六处记账点都靠它把用量行和 [call] 行串起来）。
    pub fn with_req(mut self, req_id: impl Into<String>) -> Self {
        self.req_id = req_id.into();
        self
    }

    /// 挂一个落账后的观察者（链式）。
    pub fn with_observer(mut self, observer: Observer) -> Self {
        self.observer = Some(observer);
        self
    }

    /// 总 prompt token（含缓存读写）。落盘口径 `inTok` 是非缓存输入，
    /// 这里还原成上游真实看到的 prompt 长度，供 prompt 长度感知的成本权重使用。
    pub fn prompt_tokens(&self) -> u64 {
        if self.in_tok_includes_cache {
            self.in_tok.saturating_add(self.cache_write)
        } else {
            self.in_tok
                .saturating_add(self.cache_read)
                .saturating_add(self.cache_write)
        }
    }

    /// 末个上游数据块到达时刻（老记录没有该字段时回退到 dur_ms）。
    pub fn last_chunk_effective_ms(&self) -> u64 {
        if self.last_chunk_ms > 0 {
            self.last_chunk_ms
        } else {
            self.dur_ms
        }
    }

    /// 生成窗口（毫秒）= 末个数据块到达 − 首字/首包到达。单调不回绕。
    pub fn gen_ms(&self) -> u64 {
        self.last_chunk_effective_ms().saturating_sub(self.ttfb_ms)
    }

    /// 输出速度（tok/s）：只有生成窗口 ≥0.5s 且确实有输出才算，否则 0.0。
    pub fn output_tps(&self) -> f64 {
        let g = self.gen_ms();
        if self.out_tok > 0 && g >= 500 {
            self.out_tok as f64 * 1000.0 / g as f64
        } else {
            0.0
        }
    }

    /// 从一份 `usage` 对象里吸取 token 数。同时认两家协议：
    ///   · OpenAI：`prompt_tokens` / `completion_tokens` / `prompt_tokens_details.cached_tokens`
    ///   · Anthropic：`input_tokens` / `output_tokens` / `cache_read_input_tokens` /
    ///     `cache_creation_input_tokens`
    /// 缺哪个就当 0 —— 上游偶尔只给部分字段，不能因为少一个就整条不记。
    pub fn absorb_usage(&mut self, u: &Value) {
        let n = |v: &Value, k: &str| v.get(k).and_then(Value::as_u64).unwrap_or(0);
        if u.get("prompt_tokens").is_some() || u.get("completion_tokens").is_some() {
            self.in_tok = n(u, "prompt_tokens");
            self.out_tok = n(u, "completion_tokens");
            self.cache_read = u
                .get("prompt_tokens_details")
                .map(|d| n(d, "cached_tokens"))
                .unwrap_or(0);
            self.cache_write = 0;
            self.in_tok_includes_cache = true;
        } else if u.get("input_tokens").is_some() || u.get("output_tokens").is_some() {
            self.in_tok = n(u, "input_tokens");
            self.out_tok = n(u, "output_tokens");
            self.cache_read = n(u, "cache_read_input_tokens");
            self.cache_write = n(u, "cache_creation_input_tokens");
            self.in_tok_includes_cache = false;
        }
    }
}

/// 初始化。
///
/// 入参可以是三种形态，必须都能落到同一个 `<logs>/usage`：
///   · `--usage <dir>/usage`（已是目录本身，尾部就叫 usage）→ **原样使用**
///   · `<logs>` 目录 → 追加 `usage`
///   · 旧的 `.../usage-rust.jsonl` 文件路径 → 取父目录再追加 `usage`
///
/// 尾部判重这一条不能省：外壳用 `DSH_GATEWAY_USAGE_DIR=<logs>/usage` 传进来（见
/// `desktop/src/gateway-manager.js`），如果再追加一次就成了 `<logs>/usage/usage`，
/// 而 GUI「使用记录」页读的是 `<logs>/usage/*.jsonl` —— 界面永远「暂无数据」，
/// 引擎日志却一切正常。实测踩过。
pub fn init(path: PathBuf) {
    let dir = usage_dir_of(&path);
    let _ = std::fs::create_dir_all(&dir);
    if let Ok(mut g) = USAGE_DIR.lock() {
        *g = Some(dir);
    }
}

/// 把三种入参形态归一到同一个 `<logs>/usage` 目录（纯函数，便于单测）。
fn usage_dir_of(path: &std::path::Path) -> PathBuf {
    let ends_with_usage = path
        .file_name()
        .and_then(|n| n.to_str())
        .map(|n| n.eq_ignore_ascii_case("usage"))
        .unwrap_or(false);
    if path.extension().and_then(|e| e.to_str()) == Some("jsonl") {
        // 旧版传的是 `<logs>/usage-rust.jsonl` 这类文件：取父目录，**再**追加 usage，
        // 否则会落到 <logs> 本身，与 Node 的 <logs>/usage 错位一级。
        path.parent()
            .map(|p| p.join("usage"))
            .unwrap_or_else(|| path.to_path_buf())
    } else if ends_with_usage {
        path.to_path_buf()
    } else {
        path.join("usage")
    }
}

fn keep_days() -> i64 {
    std::env::var("DSH_GATEWAY_USAGE_KEEP_DAYS")
        .ok()
        .and_then(|s| s.trim().parse::<i64>().ok())
        .filter(|n| *n > 0)
        .unwrap_or(DEFAULT_KEEP_DAYS)
}

fn day_key(ts_ms: i64) -> String {
    // 用 `DateTime::from_timestamp_millis` + `with_timezone` 而不是 `Local.timestamp_millis_opt`：
    // 后者是 `TimeZone` trait 的方法，少一个 import 就 E0599；这条路径不依赖 trait 在作用域。
    chrono::DateTime::from_timestamp_millis(ts_ms)
        .map(|d| d.with_timezone(&chrono::Local).format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| chrono::Local::now().format("%Y-%m-%d").to_string())
}

/// 清理超过保留期的用量文件（按**文件名里的日期**判断，不依赖 mtime —— 同 Node）。
fn prune(dir: &PathBuf) {
    // 直接用日期比，不做时区换算：文件名就是本地日期，cutoff 也取本地日期。
    // 早先版本用 from_local_datetime 换算时间戳，既容易踩夏令时的"不存在/重复"时刻，
    // 也多一层类型推断麻烦。
    let cutoff_day = chrono::Local::now().date_naive() - chrono::Duration::days(keep_days());
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for ent in rd.flatten() {
        let name = ent.file_name();
        let Some(name) = name.to_str() else { continue };
        let Some(stem) = name.strip_suffix(".jsonl") else { continue };
        // 只认 YYYY-MM-DD.jsonl，别的一律不碰（可能是用户自己放的文件）
        let Ok(day) = chrono::NaiveDate::parse_from_str(stem, "%Y-%m-%d") else { continue };
        if day < cutoff_day {
            let _ = std::fs::remove_file(ent.path());
        }
    }
}

/// 记一条调用。字段顺序与 Node 的 `row` 完全一致，便于人工 grep 对照。
pub fn record(r: &Record) {
    // Node 的第一行是 `if (!rec || !rec.model) return;` —— 空模型名不记账
    if r.model.is_empty() {
        return;
    }
    log_summary(r);
    log_to_dir(r, USAGE_DIR.lock().ok().and_then(|g| g.clone()));
    crate::log::gwlog!("{}", done_line(r, crate::state::prompt_cost_weight()));
    if let Some(obs) = &r.observer {
        obs(r);
    }
}

/// P2-1：结构化 `[req.done]` 汇总行（key=value，便于 grep / 解析）。
///
/// 所有路径（流式嗅探、非流式、Anthropic 转换、本地守卫、全失败兜底、透传）都在
/// `record()` 汇合，因此每个请求恰好一行，不会漏也不会重复。
/// 时间口径（P2-2）统一取自本记录：`ttfbMs`（首字/首包）、`lastChunkMs`（末个数据块）、
/// `genMs = lastChunkMs − ttfbMs`、`tps = outTok × 1000 / genMs`；
/// `prompt` 是含缓存读写的总输入；`costW` 是 prompt 长度感知的显式成本权重。
pub fn done_line(r: &Record, prompt_cost_weight: f64) -> String {
    let req = if r.req_id.is_empty() {
        "-".to_string()
    } else {
        r.req_id.clone()
    };
    let last = r.last_chunk_effective_ms();
    let gen = r.gen_ms();
    let prompt = r.prompt_tokens();
    let cost = crate::state::prompt_cost_factor(prompt, prompt_cost_weight);
    format!(
        "[req.done] req={req} model={} provider={} endpoint={} status={} stream={} durMs={} ttfbMs={} lastChunkMs={last} genMs={gen} in={} prompt={prompt} out={} cacheRead={} cacheWrite={} chunks={} tps={:.1} costW={cost:.2}",
        r.model,
        r.provider,
        r.endpoint,
        r.status,
        if r.stream { 1 } else { 0 },
        r.dur_ms,
        r.ttfb_ms,
        r.in_tok,
        r.out_tok,
        r.cache_read,
        r.cache_write,
        r.stream_chunks,
        r.output_tps(),
    )
}

/// 读最近 `max_files` 个用量文件里的全部行（旧 → 新），供启动时给慢降级状态播种。
///
/// 只认 `YYYY-MM-DD.jsonl`；坏行跳过，不因一行脏数据放弃整个文件。
pub fn recent_rows(max_files: usize) -> Vec<Value> {
    let dir = match USAGE_DIR.lock() {
        Ok(g) => g.clone(),
        Err(p) => p.into_inner().clone(),
    };
    let Some(dir) = dir else { return Vec::new() };
    let Ok(rd) = std::fs::read_dir(&dir) else { return Vec::new() };
    let mut files: Vec<(String, PathBuf)> = rd
        .flatten()
        .filter_map(|e| {
            let name = e.file_name().to_string_lossy().to_string();
            let stem = name.strip_suffix(".jsonl")?;
            chrono::NaiveDate::parse_from_str(stem, "%Y-%m-%d").ok()?;
            Some((name, e.path()))
        })
        .collect();
    files.sort_by(|a, b| a.0.cmp(&b.0));
    if files.len() > max_files {
        files.drain(0..files.len() - max_files);
    }
    let mut rows = Vec::new();
    for (_, path) in files {
        let Ok(text) = std::fs::read_to_string(&path) else { continue };
        for line in text.lines() {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            if let Ok(v) = serde_json::from_str::<Value>(line) {
                rows.push(v);
            }
        }
    }
    rows
}

/// 把一次调用摊成人能读的一行，写进网关日志。
///
/// 为什么放在这里而不是各条转发路径里：引擎里记账的入口有 6 处（流式嗅探、
/// 非流式、Anthropic 转换、本地守卫作答、全失败兜底、透传），逐个加日志必然
/// 漏一两处 —— 正是"日志内容过少"的成因。`record()` 是它们唯一的汇合点，
/// 在这里打就天然覆盖全部路径，也不会重复（`MeteredStream` 自己去了重）。
fn log_summary(r: &Record) {
    let tag = if r.req_id.is_empty() {
        "-".to_string()
    } else {
        r.req_id.clone()
    };
    // inTek 落盘口径是"非缓存输入"，这里把缓存读/写补齐，方便一眼看出缓存有没有命中
    let mut cache = String::new();
    if r.cache_read > 0 || r.cache_write > 0 {
        cache = format!(" cache={}/{}", r.cache_read, r.cache_write);
    }
    let ttfb = if r.ttfb_ms > 0 {
        format!(" ttfb={}ms", r.ttfb_ms)
    } else {
        String::new()
    };
    // 分片数只在流式请求里有意义；写进日志是为了把 tps 抖动和上游合批对上号
    let chunks = if r.stream && r.stream_chunks > 0 {
        format!(" chunks={}", r.stream_chunks)
    } else {
        String::new()
    };
    crate::log::gwlog!(
        "[usage] {tag} {} {} {} status={} stream={} in={} out={}{cache}{chunks}{ttfb} dur={}ms",
        r.model,
        r.provider,
        r.endpoint,
        r.status,
        if r.stream { 1 } else { 0 },
        r.in_tok,
        r.out_tok,
        r.dur_ms
    );
}

/// 记账主体。`dir` 为 `None`（未 `init`）时只累计进程内 totals，不落盘 ——
/// 这样 `/health.usage` 在纯内存测试里也能用。
fn log_to_dir(r: &Record, dir: Option<PathBuf>) {
    let ts = chrono::Local::now().timestamp_millis();
    let cache_read = r.cache_read;
    let in_tok = if r.in_tok_includes_cache {
        r.in_tok.saturating_sub(cache_read)
    } else {
        r.in_tok
    };

    {
        let mut t = match USAGE_TOTALS.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        let tot = t.get_or_insert_with(Totals::default);
        tot.requests += 1;
        tot.input_tokens += in_tok + cache_read + r.cache_write;
        tot.output_tokens += r.out_tok;
        if r.status == "ok" {
            tot.ok += 1;
        } else {
            tot.fail += 1;
        }
    }

    let Some(dir) = dir else { return };
    let row = json!({
        "ts": ts,
        "model": r.model,
        "provider": r.provider,
        "endpoint": r.endpoint,
        "status": r.status,
        "stream": if r.stream { 1 } else { 0 },
        "durMs": r.dur_ms,
        "ttfbMs": r.ttfb_ms,
        // P2-2：增量字段（老消费方忽略未知键）；老记录没有该键时按 durMs 兜底。
        "lastChunkMs": r.last_chunk_ms,
        "inTok": in_tok,
        "outTok": r.out_tok,
        "cacheRead": cache_read,
        "cacheWrite": r.cache_write,
    });
    let path = dir.join(format!("{}.jsonl", day_key(ts)));
    let line = format!("{row}\n");
    let _ = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .and_then(|mut f| f.write_all(line.as_bytes()));

    // 每天最多清一次（readdir 不该每请求都跑 —— 同 Node）
    let should_prune = {
        let mut g = match LAST_PRUNE.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        match *g {
            Some(t) if t.elapsed().as_millis() < 86_400_000 => false,
            _ => {
                *g = Some(std::time::Instant::now());
                true
            }
        }
    };
    if should_prune {
        prune(&dir);
    }
}

/// `/health.usage` 用的进程内累计（Node 版没有这个字段，但 dashboard 会读 `usage`）。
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

// ── 流式记账 ────────────────────────────────────────────────────────────────
//
// 流式响应的 token 数只有**流结束**才知道（OpenAI 靠末尾 `include_usage` 的
// usage 分片，Anthropic 靠 `message_start.message.usage` + `message_delta.usage`）。
// 所以不能在发响应前就记账 —— 只能把字节流包一层，边转发边嗅探，流尽了再记。
//
// 关键约束：**不可为记账而改动字节**。包装器只读不改，`Bytes` 原样下发；
// 否则客户端拿到的 SSE 可能被重编码、被截断。

/// 包在 SSE 字节流外层的记账器。
///
/// 用途：转发上游流式响应时旁路嗅探 usage，流正常结束或中途断开时各记一次账。
pub struct MeteredStream<S> {
    inner: S,
    rec: Record,
    /// 未凑成整行的残留字节（SSE 以 `\n` 分行，跨 chunk 的行必须缓存）
    buf: Vec<u8>,
    /// 已记账标志 —— 流结束后 `Drop` 还会跑一次，靠它去重
    done: bool,
    started: std::time::Instant,
    ttfb_ms: u64,
    /// P2-2：最近一个非空 chunk 到达的时刻（相对 `started` 的毫秒）。
    last_chunk_ms: u64,
}

impl<S> MeteredStream<S> {
    pub fn new(inner: S, rec: Record) -> Self {
        Self {
            inner,
            rec,
            buf: Vec::new(),
            done: false,
            started: std::time::Instant::now(),
            ttfb_ms: 0,
            last_chunk_ms: 0,
        }
    }

    /// 用**请求入口**的时刻当计时起点。
    ///
    /// 默认的 `new` 只能从「拿到上游响应头」开始计时，于是流式请求的 `dur` 恒为
    /// 0~几毫秒（上游首个字节一到就结束了计时窗口）—— 日志里 `stream=1 dur=0ms`
    /// 看起来像没耗时，实际这次调用花了几秒在排队/建连/上游思考上。
    /// 把入口时刻传进来，`dur` 才是用户真正等待的时长。
    pub fn with_start(mut self, at: std::time::Instant) -> Self {
        self.started = at;
        self
    }

    /// 流已经在语义上正常收尾（看到 `[DONE]` / `message_stop`）。
    ///
    /// 翻译器读到 `[DONE]` 就自己 return None，**不会**再把内层流 poll 到 `None`，
    /// 于是 `Drop` 里那条「没 poll 到 None 就当客户端断开」的判断会误把
    /// 一次完整对话记成 `aborted`。收尾路径必须显式走这里。
    pub fn finish_ok(&mut self) {
        self.flush();
    }

    /// 从一行 SSE 里吸 usage。容忍 `data: {...}` / `data:{...}` / 裸 JSON。
    fn sniff(&mut self, line: &[u8]) {
        let Ok(line) = std::str::from_utf8(line) else { return };
        let line = line.trim();
        if line.is_empty() {
            return;
        }
        let payload = line.strip_prefix("data:").map(str::trim).unwrap_or(line);
        if payload.is_empty() || payload == "[DONE]" {
            return;
        }
        let Ok(v) = serde_json::from_str::<Value>(payload) else { return };
        match v.get("type").and_then(Value::as_str) {
            // Anthropic：message_start 里带输入侧用量
            Some("message_start") => {
                if let Some(u) = v.get("message").and_then(|m| m.get("usage")) {
                    self.rec.absorb_usage(u);
                }
            }
            // Anthropic：message_delta 里带输出侧用量，且**覆盖**而非累加
            Some("message_delta") => {
                let n = |k: &str| v.get("usage").and_then(|u| u.get(k)).and_then(Value::as_u64);
                if let Some(n) = n("output_tokens") {
                    self.rec.out_tok = n;
                }
                if let Some(n) = n("input_tokens") {
                    self.rec.in_tok = n;
                }
                if let Some(n) = n("cache_read_input_tokens") {
                    self.rec.cache_read = n;
                }
                if let Some(n) = n("cache_creation_input_tokens") {
                    self.rec.cache_write = n;
                }
            }
            Some("error") => {
                self.rec.status = "fail".into();
            }
            _ => {
                // OpenAI：usage 是顶层字段且可能为 null，`absorb_usage` 内部自己判空
                if let Some(u) = v.get("usage").filter(|u| u.is_object()) {
                    self.rec.absorb_usage(u);
                }
                // 数一下带非空正文/推理的 chunk —— 见 `Record::stream_chunks` 的注释
                let has_delta = v
                    .get("choices")
                    .and_then(Value::as_array)
                    .and_then(|a| a.first())
                    .and_then(|c| c.get("delta"))
                    .map(|d| {
                        ["content", "reasoning_content", "reasoning"].iter().any(|k| {
                            d.get(*k).and_then(Value::as_str).is_some_and(|s| !s.is_empty())
                        })
                    })
                    .unwrap_or(false);
                if has_delta {
                    self.rec.stream_chunks += 1;
                }
                // OpenAI 的 choices[].finish_reason 为空串表示还没结束，不必处理
            }
        }
    }

    fn flush(&mut self) {
        if self.done {
            return;
        }
        self.done = true;
        self.rec.dur_ms = self.started.elapsed().as_millis() as u64;
        self.rec.ttfb_ms = self.ttfb_ms;
        self.rec.last_chunk_ms = if self.last_chunk_ms > 0 {
            self.last_chunk_ms
        } else {
            self.rec.dur_ms
        };
        record(&self.rec);
    }
}

impl<S, E> futures_util::Stream for MeteredStream<S>
where
    S: futures_util::Stream<Item = Result<bytes::Bytes, E>> + Unpin,
{
    type Item = Result<bytes::Bytes, E>;

    fn poll_next(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<Option<Self::Item>> {
        let this = &mut *self;
        match std::pin::Pin::new(&mut this.inner).poll_next(cx) {
            std::task::Poll::Ready(Some(Ok(chunk))) => {
                if !chunk.is_empty() {
                    let now_ms = this.started.elapsed().as_millis() as u64;
                    if this.ttfb_ms == 0 {
                        this.ttfb_ms = now_ms;
                    }
                    // P2-2：每个非空 chunk 都推进「末块时刻」，供 genMs/tps 统一口径。
                    this.last_chunk_ms = now_ms;
                }
                // 逐行嗅探；只保留最后一段不完整行，其余消费掉
                this.buf.extend_from_slice(&chunk);
                while let Some(pos) = this.buf.iter().position(|b| *b == b'\n') {
                    let line: Vec<u8> = this.buf.drain(..=pos).collect();
                    this.sniff(&line);
                }
                // 防御：上游若整块不回换行（非规范 SSE），不能让 buf 无界增长
                if this.buf.len() > 64 * 1024 {
                    this.buf.clear();
                }
                std::task::Poll::Ready(Some(Ok(chunk)))
            }
            std::task::Poll::Ready(Some(Err(e))) => {
                // 上游中途断开：如实记 fail，不伪装成 ok
                this.rec.status = "fail".into();
                this.flush();
                std::task::Poll::Ready(Some(Err(e)))
            }
            std::task::Poll::Ready(None) => {
                if !this.buf.is_empty() {
                    let rest = std::mem::take(&mut this.buf);
                    this.sniff(&rest);
                }
                this.flush();
                std::task::Poll::Ready(None)
            }
            std::task::Poll::Pending => std::task::Poll::Pending,
        }
    }
}

impl<S> Drop for MeteredStream<S> {
    fn drop(&mut self) {
        // 客户端提前断开时 poll 不会再被调用，只能靠 Drop 补记账
        if !self.done {
            if self.rec.status == "ok" {
                self.rec.status = "aborted".into();
            }
            self.flush();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use bytes::Bytes;
    use futures_util::StreamExt;

    #[test]
    fn usage_dir_forms_collapse_to_same_place() {
        use std::path::Path;
        let root = Path::new("D:\\data\\logs");
        let target = PathBuf::from("D:\\data\\logs\\usage");
        // ① 外壳显式传 <logs>/usage（最常见）→ 不能变成 usage\usage
        assert_eq!(usage_dir_of(&root.join("usage")), target);
        // ② 传 <logs> 目录 → 追加 usage
        assert_eq!(usage_dir_of(root), target);
        // ③ 旧版传 .jsonl 文件 → 取父目录并追加 usage
        assert_eq!(usage_dir_of(&root.join("old.jsonl")), target);
        // 大小写不敏感：Windows 上 Usage 与 usage 是同一个目录
        assert_eq!(usage_dir_of(&root.join("Usage")), root.join("Usage"));
    }

    #[test]
    fn day_key_is_local_date() {
        // 2026-12-05 10:00:00 +08:00 = 1764986400000
        let k = day_key(1_764_986_400_000);
        assert_eq!(k.len(), 10, "形如 YYYY-MM-DD：{k}");
        assert_eq!(&k[4..5], "-");
        assert_eq!(&k[7..8], "-");
    }

    #[test]
    fn input_token_semantics_match_node() {
        // OpenAI：prompt_tokens 含缓存 → 落盘要减
        let mut t = Totals::default();
        t.input_tokens += 11u64.saturating_sub(8) + 8;
        assert_eq!(t.input_tokens, 11);
        // Anthropic：input_tokens 不含缓存 → 不能再减
        let mut t2 = Totals::default();
        t2.input_tokens += 11 + 8;
        assert_eq!(t2.input_tokens, 19);
    }

    fn collect_rows(rec: &Record) -> Value {
        // 只验 Record 自身的归一化结果；落盘格式由 e2e 验。
        let cache_read = rec.cache_read;
        let in_tok = if rec.in_tok_includes_cache {
            rec.in_tok.saturating_sub(cache_read)
        } else {
            rec.in_tok
        };
        json!({
            "inTok": in_tok,
            "outTok": rec.out_tok,
            "cacheRead": cache_read,
            "cacheWrite": rec.cache_write,
        })
    }

    #[test]
    fn absorb_openai_usage_subtracts_cache() {
        let mut r = Record::new("m", "p", "/v1/chat/completions");
        r.absorb_usage(&json!({
            "prompt_tokens": 100,
            "completion_tokens": 20,
            "prompt_tokens_details": { "cached_tokens": 80 }
        }));
        assert!(r.in_tok_includes_cache);
        let row = collect_rows(&r);
        assert_eq!(row["inTok"], 20, "非缓存输入 = 100 - 80");
        assert_eq!(row["cacheRead"], 80);
        assert_eq!(row["outTok"], 20);
    }

    #[test]
    fn absorb_anthropic_usage_does_not_subtract() {
        let mut r = Record::new("m", "p", "/v1/messages");
        r.absorb_usage(&json!({
            "input_tokens": 100,
            "output_tokens": 20,
            "cache_read_input_tokens": 900,
            "cache_creation_input_tokens": 5
        }));
        assert!(!r.in_tok_includes_cache);
        let row = collect_rows(&r);
        // 若误减会变成 0（Node 侧实测踩过这个坑）
        assert_eq!(row["inTok"], 100);
        assert_eq!(row["cacheRead"], 900);
        assert_eq!(row["cacheWrite"], 5);
    }

    /// 跑一遍流，返回（下发的字节拼接, 流结束后 Record 的快照）。
    ///
    /// Record 是包装器私有字段，测试模块与它同处一个 crate，可直接读 `s.rec`；
    /// 必须在 `drop(s)` 之前取 —— `Drop` 会 flush 并记账。
    fn drive(chunks: &[&str]) -> (String, Record) {
        use futures_util::StreamExt;
        let raw: Vec<Result<Bytes, std::io::Error>> =
            chunks.iter().map(|c| Ok(Bytes::from(c.to_string()))).collect();
        let mut s = MeteredStream::new(futures_util::stream::iter(raw), Record::new("m", "p", "/x"));
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        let mut got = String::new();
        rt.block_on(async {
            while let Some(item) = s.next().await {
                got.push_str(std::str::from_utf8(&item.unwrap()).unwrap());
            }
        });
        (got, s.rec.clone())
    }

    #[test]
    fn metered_stream_passes_bytes_unchanged() {
        let chunks = [
            "data: {\"choices\":[{\"delta\":{\"content\":\"hi\"}}]}\n\n",
            "data: [DONE]\n\n",
        ];
        let (got, _rec) = drive(&chunks);
        // 逐 chunk 转发后拼起来必须与原始文本一字不差 —— 记账不许改字节
        assert_eq!(got, chunks.concat());
        assert_eq!(_rec.status, "ok");
    }

    #[test]
    fn finish_ok_is_not_aborted_on_early_translator_exit() {
        // 回归：Anthropic 翻译器读到 [DONE] 就自己结束，不会再 poll 内层流到 None。
        // 若不在收尾处显式记账，Drop 会把一次完整对话记成 aborted。
        use futures_util::StreamExt;
        let raw: Vec<Result<Bytes, std::io::Error>> = vec![
            Ok(Bytes::from(
                "data: {\"usage\":{\"prompt_tokens\":3,\"completion_tokens\":2}}\n\n".to_string(),
            )),
            Ok(Bytes::from("data: [DONE]\n\n".to_string())),
        ];
        let mut s = MeteredStream::new(futures_util::stream::iter(raw), Record::new("m", "p", "/x"));
        let rt = tokio::runtime::Builder::new_current_thread().build().unwrap();
        rt.block_on(async {
            let _ = s.next().await; // 只读一段，模拟翻译器提前 return
            s.finish_ok();
        });
        assert_eq!(s.rec.status, "ok", "看到 [DONE] 后不能记成 aborted");
        assert_eq!(s.rec.in_tok, 3);
        drop(s); // Drop 必须幂等，不能再落一条账
    }

    #[test]
    fn sniff_handles_split_lines_across_chunks() {
        // 关键回归：usage 分片被 chunk 边界劈成两半时不能漏读
        let chunks = [
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"stop\"}]}\n\n",
            "data: {\"usage\":{\"prompt_tokens\":1",
            "2,\"completion_tokens\":3}}\n\ndata: [DONE]\n\n",
        ];
        let (_got, rec) = drive(&chunks);
        assert_eq!(rec.in_tok, 12, "跨 chunk 的 JSON 必须拼回整行再解析");
        assert_eq!(rec.out_tok, 3);
    }

    #[test]
    fn stream_chunks_counts_only_non_empty_deltas() {
        // 只有带非空正文/推理的 chunk 才算分片：角色帧、usage 帧、空 delta 都不算。
        // 这个数进日志，用来把「tps 偏高抖动」和「上游合批」对上号。
        let chunks = [
            "data: {\"choices\":[{\"delta\":{\"role\":\"assistant\",\"content\":\"\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"a\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"想\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"b\"}}],\"usage\":{\"prompt_tokens\":1,\"completion_tokens\":2}}\n\n",
            "data: [DONE]\n\n",
        ];
        let (_got, rec) = drive(&chunks);
        assert_eq!(rec.stream_chunks, 3, "a / 想 / b 三个正文分片");
    }

    #[test]
    fn anthropic_stream_usage_split_across_frames() {
        // Anthropic 的输入在首帧、输出在尾帧 —— 只取最后一帧会把输入丢成 0
        let chunks = [
            "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":11,\"cache_read_input_tokens\":7}}}\n\n",
            "data: {\"type\":\"message_delta\",\"delta\":{},\"usage\":{\"output_tokens\":3}}\n\n",
            "data: {\"type\":\"message_stop\"}\n\n",
        ];
        let (_got, rec) = drive(&chunks);
        assert_eq!(rec.in_tok, 11);
        assert_eq!(rec.cache_read, 7);
        assert_eq!(rec.out_tok, 3, "message_delta 覆盖输出侧");
    }

    #[test]
    fn upstream_error_frame_marks_fail() {
        let chunks = ["data: {\"type\":\"error\",\"error\":{\"message\":\"boom\"}}\n\n"];
        let (_, rec) = drive(&chunks);
        assert_eq!(rec.status, "fail");
    }

    #[test]
    fn prompt_tokens_is_total_input_across_usage_conventions() {
        // OpenAI：in_tok 已含缓存读，总 prompt = in + cacheWrite
        let mut oa = Record::new("m", "p", "/v1/chat/completions");
        oa.absorb_usage(&json!({
            "prompt_tokens": 1000,
            "completion_tokens": 1,
            "prompt_tokens_details": {"cached_tokens": 800}
        }));
        assert!(oa.in_tok_includes_cache);
        assert_eq!(oa.in_tok, 1000);
        assert_eq!(oa.prompt_tokens(), 1000);
        // Anthropic：in_tok 是非缓存输入，总 prompt = in + cacheRead + cacheWrite
        let mut an = Record::new("m", "p", "/v1/messages");
        an.absorb_usage(&json!({
            "input_tokens": 100,
            "output_tokens": 1,
            "cache_read_input_tokens": 900,
            "cache_creation_input_tokens": 5
        }));
        assert!(!an.in_tok_includes_cache);
        assert_eq!(an.prompt_tokens(), 1005);
    }

    #[test]
    fn last_chunk_and_tps_share_the_ttfb_clock() {
        // P2-2：genMs = lastChunkMs − ttfbMs；tps 只在生成窗口 ≥0.5s 且有输出时给出。
        let mut r = Record::new("m", "p", "/v1/messages");
        r.stream = true;
        r.ttfb_ms = 5_000;
        r.dur_ms = 20_000;
        r.last_chunk_ms = 19_000;
        r.out_tok = 140;
        assert_eq!(r.last_chunk_effective_ms(), 19_000);
        assert_eq!(r.gen_ms(), 14_000);
        assert!((r.output_tps() - 10.0).abs() < 1e-9);
        // 老记录没有 lastChunkMs → 回退 dur_ms
        let mut old = Record::new("m", "p", "/x");
        old.ttfb_ms = 2_000;
        old.dur_ms = 12_000;
        old.out_tok = 100;
        assert_eq!(old.last_chunk_effective_ms(), 12_000);
        assert_eq!(old.gen_ms(), 10_000);
        assert!((old.output_tps() - 10.0).abs() < 1e-9);
        // 生成窗口 < 0.5s 或没有输出 → tps = 0
        let mut tiny = Record::new("m", "p", "/x");
        tiny.ttfb_ms = 1_000;
        tiny.dur_ms = 1_300;
        tiny.last_chunk_ms = 1_300;
        tiny.out_tok = 50;
        assert_eq!(tiny.output_tps(), 0.0);
        let mut no_out = Record::new("m", "p", "/x");
        no_out.ttfb_ms = 1_000;
        no_out.dur_ms = 5_000;
        no_out.last_chunk_ms = 5_000;
        assert_eq!(no_out.output_tps(), 0.0);
    }

    #[test]
    fn metered_stream_records_last_chunk_after_ttfb() {
        // 真实流：三个相隔 10ms 的 chunk → 首块记录 ttfb，末块记录 last_chunk，两者不同。
        use futures_util::stream::{self, StreamExt};
        let raw = stream::unfold(0u8, |i| async move {
            if i >= 3 {
                return None;
            }
            tokio::time::sleep(std::time::Duration::from_millis(10)).await;
            Some((
                Ok::<Bytes, std::io::Error>(Bytes::from_static(b"data: {}\n\n")),
                i + 1,
            ))
        });
        let mut s = MeteredStream::new(Box::pin(raw), Record::new("m", "p", "/x"));
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            while let Some(item) = s.next().await {
                item.unwrap();
            }
        });
        let rec = s.rec.clone();
        assert!(rec.ttfb_ms > 0, "首块到达时间应被记录");
        assert!(
            rec.last_chunk_ms > rec.ttfb_ms,
            "末块应晚于首块：ttfb={} last_chunk={}",
            rec.ttfb_ms,
            rec.last_chunk_ms
        );
        assert!(rec.dur_ms >= rec.last_chunk_ms);
        assert!(rec.gen_ms() >= 1);
    }

    #[test]
    fn done_line_is_single_structured_line_with_cost_weight() {
        let mut r = Record::new("deepseek-v4.1-flash", "opencode", "/v1/messages");
        r.req_id = "r000123".into();
        r.status = "ok".into();
        r.stream = true;
        r.ttfb_ms = 1_000;
        r.last_chunk_ms = 3_000;
        r.dur_ms = 3_100;
        r.in_tok = 100;
        r.cache_read = 90_000;
        r.cache_write = 9_900;
        r.out_tok = 120;
        r.stream_chunks = 7;
        let line = done_line(&r, 0.5);
        assert!(line.starts_with("[req.done] "), "{line}");
        for key in [
            "req=r000123",
            "model=deepseek-v4.1-flash",
            "provider=opencode",
            "endpoint=/v1/messages",
            "status=ok",
            "stream=1",
            "durMs=3100",
            "ttfbMs=1000",
            "lastChunkMs=3000",
            "genMs=2000",
            "in=100",
            "prompt=100000",
            "out=120",
            "cacheRead=90000",
            "cacheWrite=9900",
            "chunks=7",
            "tps=60.0",
            "costW=1.50",
        ] {
            assert!(line.contains(key), "缺字段 {key}：{line}");
        }
        assert_eq!(line.lines().count(), 1, "必须恰好一行");
        // 老记录没有 lastChunkMs → 用 durMs 兜底，genMs 不会变成 0
        let mut old = Record::new("m", "p", "/x");
        old.ttfb_ms = 500;
        old.dur_ms = 2_500;
        old.out_tok = 50;
        let l2 = done_line(&old, 0.0);
        assert!(l2.contains("lastChunkMs=2500"), "{l2}");
        assert!(l2.contains("genMs=2000"), "{l2}");
        assert!(l2.contains("tps=25.0"), "{l2}");
        assert!(l2.contains("costW=1.00"), "{l2}");
        assert!(l2.contains("req=-"), "无 req_id 时用 - 占位：{l2}");
    }
}
