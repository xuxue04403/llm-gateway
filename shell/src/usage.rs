// usage.rs — 使用记录聚合（外壳侧）
//
// 数据源：引擎写的 `<dataDir>/logs/usage/YYYY-MM-DD.jsonl`，每行：
//   ts, model, provider, endpoint, status, stream, durMs, ttfbMs, inTok, outTok, cacheRead, cacheWrite
//
// ⚠ `inTok` 已被引擎归一化成「非缓存输入」（Anthropic 语义），所以
//   「总输入 = inTok + cacheRead + cacheWrite」在两种协议下都成立。
//   这里**不要**再做协议判断 —— 那是引擎的职责，做两遍必然漂移。
//
// ⚠ 模型名归并：2026-10-16 之前引擎记的是上游 ID，同一个逻辑模型被拆成好几行。
//   现已「落盘即归一」，但历史记录改不了，所以要按 provider 查「上游 ID → 逻辑名」补一层。
//   归并表由调用方传入（等价于 Electron 的 opts.modelAlias）——本模块不认识配置结构。
//   **宁可不动也不能猜**：查不到的一律原样保留。
//
// 与 Electron 版 usage.js 的一致性由 tests 锁死（分桶、排序、命中率、筛选项口径）。
use serde_json::{json, Map, Value};
use std::collections::{BTreeSet, HashMap};
use std::path::{Path, PathBuf};

pub fn usage_dir_of(logs_dir: &Path) -> PathBuf {
    logs_dir.join("usage")
}

/// 本地日期 YYYY-MM-DD（与引擎写文件时口径一致）
pub fn day_key(ts_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ts_ms)
        .map(|d| d.with_timezone(&chrono::Local).format("%Y-%m-%d").to_string())
        .unwrap_or_else(|| "1970-01-01".into())
}

/// 明细里的本地时间 HH:MM:SS（zh-CN 24 小时制与这个一致）
fn time_of(ts_ms: i64) -> String {
    chrono::DateTime::from_timestamp_millis(ts_ms)
        .map(|d| d.with_timezone(&chrono::Local).format("%H:%M:%S").to_string())
        .unwrap_or_default()
}

/// 用量文件名 → (name, 该日 0 点毫秒)；不是用量文件返回 None
fn day_of_usage_file(name: &str) -> Option<(String, i64)> {
    let stem = name.strip_suffix(".jsonl")?;
    let mut it = stem.splitn(3, '-');
    let y: i32 = it.next()?.parse().ok()?;
    let m: u32 = it.next()?.parse().ok()?;
    let d: u32 = it.next()?.parse().ok()?;
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let dt = chrono::NaiveDate::from_ymd_opt(y, m, d)?.and_hms_opt(0, 0, 0)?;
    let ts = dt.and_local_timezone(chrono::Local).single()?.timestamp_millis();
    Some((name.to_string(), ts))
}

/// 上游 ID → 逻辑名 的归并表
#[derive(Default, Clone)]
pub struct ModelAlias {
    /// provider id → (上游 ID → 逻辑名)
    pub by_provider: HashMap<String, HashMap<String, String>>,
    /// 小写名 → 逻辑名
    pub lower: HashMap<String, String>,
    /// 已声明的逻辑名（保证归并幂等）
    pub logical_set: std::collections::HashSet<String>,
}

fn logical_of(alias: &Option<ModelAlias>, provider: &str, name: &str) -> String {
    let raw = name.trim();
    if raw.is_empty() {
        return String::new();
    }
    let a = match alias {
        Some(a) => a,
        None => return raw.to_string(),
    };
    // ① 已经是声明的逻辑名 → 原样（保证幂等：否则 A→B→C 会越归越偏）
    if a.logical_set.contains(raw) {
        return raw.to_string();
    }
    // ② 按 (provider, 上游 ID) 查
    if let Some(per) = a.by_provider.get(provider) {
        if let Some(v) = per.get(raw) {
            return v.clone();
        }
    }
    // ③ 大小写不同但逻辑名相同
    if let Some(v) = a.lower.get(&raw.to_lowercase()) {
        return v.clone();
    }
    raw.to_string()
}

#[derive(Default, Clone)]
struct Bucket {
    requests: u64,
    ok: u64,
    fail: u64,
    in_tok: u64,
    out_tok: u64,
    cache_read: u64,
    cache_write: u64,
    dur_sum: u64,
    ttfb_sum: u64,
    ttfb_n: u64,
}

fn add_to(b: &mut Bucket, r: &Value) {
    b.requests += 1;
    if r.get("status").and_then(|s| s.as_str()) == Some("ok") {
        b.ok += 1;
    } else {
        b.fail += 1;
    }
    let g = |k: &str| r.get(k).and_then(|v| v.as_u64()).unwrap_or(0);
    b.in_tok += g("inTok");
    b.out_tok += g("outTok");
    b.cache_read += g("cacheRead");
    b.cache_write += g("cacheWrite");
    b.dur_sum += g("durMs");
    let ttfb = g("ttfbMs");
    if ttfb > 0 {
        b.ttfb_sum += ttfb;
        b.ttfb_n += 1;
    }
}

fn finish(b: &Bucket) -> Value {
    let total_in = b.in_tok + b.cache_read + b.cache_write;
    json!({
        "requests": b.requests,
        "ok": b.ok,
        "fail": b.fail,
        "inTok": b.in_tok,
        "outTok": b.out_tok,
        "cacheRead": b.cache_read,
        "cacheWrite": b.cache_write,
        "totalIn": total_in,
        "totalTok": total_in + b.out_tok,
        "avgDurMs": if b.requests > 0 { (b.dur_sum as f64 / b.requests as f64).round() as u64 } else { 0 },
        "avgTtfbMs": if b.ttfb_n > 0 { (b.ttfb_sum as f64 / b.ttfb_n as f64).round() as u64 } else { 0 },
        "cacheHitRate": if total_in > 0 { b.cache_read as f64 / total_in as f64 } else { 0.0 },
    })
}

pub struct Options {
    pub days: i64,
    pub detail_limit: usize,
    pub filter_model: Option<String>,
    pub filter_provider: Option<String>,
    pub filter_endpoint: Option<String>,
    pub filter_status: Option<String>,
    pub model_alias: Option<ModelAlias>,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            days: 30,
            detail_limit: 500,
            filter_model: None,
            filter_provider: None,
            filter_endpoint: None,
            filter_status: None,
            model_alias: None,
        }
    }
}

pub fn summarize(logs_dir: &Path, opts: Options) -> Value {
    let days = opts.days;
    let detail_limit = opts.detail_limit.clamp(1, 5000);
    let mut totals = Bucket::default();
    let mut by_day: HashMap<String, Bucket> = HashMap::new();
    let mut by_model: HashMap<String, Bucket> = HashMap::new();
    let mut by_provider: HashMap<String, Bucket> = HashMap::new();
    let mut by_endpoint: HashMap<String, Bucket> = HashMap::new();
    let mut seen_models: BTreeSet<String> = BTreeSet::new();
    let mut seen_providers: BTreeSet<String> = BTreeSet::new();
    let mut seen_endpoints: BTreeSet<String> = BTreeSet::new();
    let mut seen_statuses: BTreeSet<String> = BTreeSet::new();
    let mut total_rows: u64 = 0;
    let mut rows: u64 = 0;
    let mut detail: Vec<Value> = Vec::new();

    let dir = usage_dir_of(logs_dir);
    let cutoff = if days > 0 {
        chrono::Local::now().timestamp_millis() - days * 86_400_000
    } else {
        0
    };
    let mut files: Vec<(String, i64)> = match std::fs::read_dir(&dir) {
        Ok(rd) => rd
            .flatten()
            .filter_map(|e| e.file_name().to_str().and_then(day_of_usage_file))
            .collect(),
        Err(_) => Vec::new(),
    };
    files.sort_by_key(|f| f.1);

    for (name, t) in files {
        if t < cutoff {
            continue;
        }
        let text = match std::fs::read_to_string(dir.join(&name)) {
            Ok(t) => t,
            Err(_) => continue,
        };
        for line in text.lines() {
            if line.trim().is_empty() {
                continue;
            }
            let r: Value = match serde_json::from_str(line) {
                Ok(v) => v,
                Err(_) => continue, // 半截行（正在写）：跳过
            };
            if r.get("ts").and_then(|v| v.as_i64()).is_none() {
                continue;
            }
            let model = logical_of(
                &opts.model_alias,
                r.get("provider").and_then(|p| p.as_str()).unwrap_or(""),
                r.get("model").and_then(|m| m.as_str()).unwrap_or(""),
            );
            total_rows += 1;
            if !model.is_empty() {
                seen_models.insert(model.clone());
            }
            if let Some(p) = r.get("provider").and_then(|p| p.as_str()) {
                if !p.is_empty() {
                    seen_providers.insert(p.to_string());
                }
            }
            if let Some(p) = r.get("endpoint").and_then(|p| p.as_str()) {
                if !p.is_empty() {
                    seen_endpoints.insert(p.to_string());
                }
            }
            if let Some(p) = r.get("status").and_then(|p| p.as_str()) {
                if !p.is_empty() {
                    seen_statuses.insert(p.to_string());
                }
            }
            // 过滤（用**归并后**的名字，否则下拉框选不到）
            if let Some(f) = &opts.filter_model {
                if !f.is_empty() && *f != model {
                    continue;
                }
            }
            if let Some(f) = &opts.filter_provider {
                if !f.is_empty() && r.get("provider").and_then(|p| p.as_str()) != Some(f.as_str()) {
                    continue;
                }
            }
            if let Some(f) = &opts.filter_endpoint {
                if !f.is_empty() && r.get("endpoint").and_then(|p| p.as_str()) != Some(f.as_str()) {
                    continue;
                }
            }
            if let Some(f) = &opts.filter_status {
                if !f.is_empty() && r.get("status").and_then(|p| p.as_str()) != Some(f.as_str()) {
                    continue;
                }
            }
            rows += 1;
            add_to(&mut totals, &r);
            let ts = r.get("ts").and_then(|v| v.as_i64()).unwrap_or(0);
            let day = day_key(ts);
            add_to(by_day.entry(day.clone()).or_default(), &r);
            add_to(
                by_model
                    .entry(if model.is_empty() { "(未知)".into() } else { model.clone() })
                    .or_default(),
                &r,
            );
            add_to(
                by_provider
                    .entry(
                        r.get("provider")
                            .and_then(|p| p.as_str())
                            .filter(|s| !s.is_empty())
                            .unwrap_or("(未知)")
                            .to_string(),
                    )
                    .or_default(),
                &r,
            );
            add_to(
                by_endpoint
                    .entry(
                        r.get("endpoint")
                            .and_then(|p| p.as_str())
                            .filter(|s| !s.is_empty())
                            .unwrap_or("(未知)")
                            .to_string(),
                    )
                    .or_default(),
                &r,
            );
            let upstream_raw = r.get("model").and_then(|m| m.as_str()).unwrap_or("").to_string();
            detail.push(json!({
                "ts": ts,
                "day": day,
                "time": time_of(ts),
                "model": model,
                "upstream": if !upstream_raw.is_empty() && upstream_raw != model { Value::String(upstream_raw) } else { Value::Null },
                "provider": r.get("provider").cloned().unwrap_or(Value::Null),
                "endpoint": r.get("endpoint").cloned().unwrap_or(Value::Null),
                "status": r.get("status").cloned().unwrap_or(Value::Null),
                "stream": if r.get("stream").and_then(|s| s.as_bool()).unwrap_or(false) || r.get("stream").and_then(|s| s.as_u64()).unwrap_or(0) == 1 { 1 } else { 0 },
                "durMs": r.get("durMs").and_then(|v| v.as_u64()).unwrap_or(0),
                "ttfbMs": r.get("ttfbMs").and_then(|v| v.as_u64()).unwrap_or(0),
                "inTok": r.get("inTok").and_then(|v| v.as_u64()).unwrap_or(0),
                "outTok": r.get("outTok").and_then(|v| v.as_u64()).unwrap_or(0),
                "cacheRead": r.get("cacheRead").and_then(|v| v.as_u64()).unwrap_or(0),
                "cacheWrite": r.get("cacheWrite").and_then(|v| v.as_u64()).unwrap_or(0),
                "totalTok": r.get("inTok").and_then(|v| v.as_u64()).unwrap_or(0)
                    + r.get("outTok").and_then(|v| v.as_u64()).unwrap_or(0)
                    + r.get("cacheRead").and_then(|v| v.as_u64()).unwrap_or(0)
                    + r.get("cacheWrite").and_then(|v| v.as_u64()).unwrap_or(0),
            }));
            // 有界明细：超 2×limit 就排序截断，保证留下最新的那批
            if detail.len() >= detail_limit * 2 {
                detail.sort_by_key(|d| d.get("ts").and_then(|v| v.as_i64()).unwrap_or(0));
                let cut = detail.len() - detail_limit;
                detail.drain(0..cut);
            }
        }
    }

    detail.sort_by_key(|d| d.get("ts").and_then(|v| v.as_i64()).unwrap_or(0));
    if detail.len() > detail_limit {
        let cut = detail.len() - detail_limit;
        detail.drain(0..cut);
    }
    detail.reverse(); // 明细倒序：最近的在最前

    let dump = |m: &HashMap<String, Bucket>, key: &str| -> Vec<Value> {
        let mut v: Vec<Value> = m
            .iter()
            .map(|(k, b)| {
                let mut o = Map::new();
                o.insert(key.to_string(), Value::String(k.clone()));
                if let Value::Object(f) = finish(b) {
                    for (kk, vv) in f {
                        o.insert(kk, vv);
                    }
                }
                Value::Object(o)
            })
            .collect();
        v.sort_by(|a, b| {
            let ta = a.get("totalTok").and_then(|v| v.as_u64()).unwrap_or(0);
            let tb = b.get("totalTok").and_then(|v| v.as_u64()).unwrap_or(0);
            tb.cmp(&ta).then_with(|| {
                let ra = a.get("requests").and_then(|v| v.as_u64()).unwrap_or(0);
                let rb = b.get("requests").and_then(|v| v.as_u64()).unwrap_or(0);
                rb.cmp(&ra)
            })
        });
        v
    };

    let mut by_day_v = dump(&by_day, "day");
    by_day_v.sort_by(|a, b| {
        let da = a.get("day").and_then(|v| v.as_str()).unwrap_or("");
        let db = b.get("day").and_then(|v| v.as_str()).unwrap_or("");
        da.cmp(db)
    });

    json!({
        "days": days,
        "generatedAt": chrono::Local::now().timestamp_millis(),
        "totalRows": total_rows,
        "rows": rows,
        "totals": finish(&totals),
        "byDay": by_day_v,
        "byModel": dump(&by_model, "model"),
        "byProvider": dump(&by_provider, "provider"),
        "byEndpoint": dump(&by_endpoint, "endpoint"),
        "detail": detail,
        "detailLimit": detail_limit,
        "options": {
            "models": seen_models.into_iter().collect::<Vec<_>>(),
            "providers": seen_providers.into_iter().collect::<Vec<_>>(),
            "endpoints": seen_endpoints.into_iter().collect::<Vec<_>>(),
            "statuses": seen_statuses.into_iter().collect::<Vec<_>>(),
        }
    })
}

/// 打不开目录时的空结构（界面照常渲染「暂无数据」）
pub fn empty(days: i64, err: &str) -> Value {
    json!({
        "error": err,
        "days": days,
        "totalRows": 0,
        "rows": 0,
        "totals": Value::Null,
        "byDay": [],
        "byModel": [],
        "byProvider": [],
        "byEndpoint": [],
        "detail": [],
        "options": { "models": [], "providers": [], "endpoints": [], "statuses": [] }
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn tmpdir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "lgw-usage-{tag}-{}-{}",
            std::process::id(),
            rand::random::<u32>()
        ));
        std::fs::create_dir_all(d.join("usage")).unwrap();
        d
    }

    fn write_rows(dir: &Path, name: &str, rows: &[Value]) {
        let mut f = std::fs::File::create(dir.join("usage").join(name)).unwrap();
        for r in rows {
            writeln!(f, "{}", serde_json::to_string(r).unwrap()).unwrap();
        }
    }

    fn row(ts: i64, model: &str, provider: &str, in_tok: u64, out_tok: u64, cache_read: u64) -> Value {
        json!({
            "ts": ts, "model": model, "provider": provider, "endpoint": "/chat/completions",
            "status": "ok", "stream": false, "durMs": 100, "ttfbMs": 40,
            "inTok": in_tok, "outTok": out_tok, "cacheRead": cache_read, "cacheWrite": 0
        })
    }

    #[test]
    fn totals_and_derived_fields() {
        let d = tmpdir("tot");
        let now = chrono::Local::now().timestamp_millis();
        write_rows(&d, &format!("{}.jsonl", day_key(now)), &[row(now, "m1", "p1", 10, 5, 30)]);
        let r = summarize(&d, Options::default());
        assert_eq!(r["rows"], 1);
        assert_eq!(r["totals"]["inTok"], 10);
        assert_eq!(r["totals"]["totalIn"], 40); // 10 + 30
        assert_eq!(r["totals"]["totalTok"], 45);
        assert!((r["totals"]["cacheHitRate"].as_f64().unwrap() - 0.75).abs() < 1e-9);
    }

    #[test]
    fn alias_normalizes_upstream_names_idempotently() {
        let d = tmpdir("alias");
        let now = chrono::Local::now().timestamp_millis();
        let day = day_key(now);
        write_rows(
            &d,
            &format!("{day}.jsonl"),
            &[
                row(now, "deepseek/deepseek-v4.1-flash", "commandcode", 1, 1, 0),
                row(now, "deepseek-v4.1-flash", "x666", 1, 1, 0),
            ],
        );
        let mut alias = ModelAlias::default();
        let mut per = HashMap::new();
        per.insert(
            "deepseek/deepseek-v4.1-flash".to_string(),
            "deepseek-v4.1-flash".to_string(),
        );
        alias.by_provider.insert("commandcode".into(), per);
        alias.logical_set.insert("deepseek-v4.1-flash".into());
        let opts = Options { model_alias: Some(alias), ..Options::default() };
        let r = summarize(&d, opts);
        // 两条记录归并成一个模型行
        let models = r["byModel"].as_array().unwrap();
        assert_eq!(models.len(), 1);
        assert_eq!(models[0]["model"], "deepseek-v4.1-flash");
        assert_eq!(models[0]["requests"], 2);
        // 明细里逻辑名相同，但上游原名仍在 upstream 字段
        let det = r["detail"].as_array().unwrap();
        assert!(det.iter().any(|d| d["upstream"] == "deepseek/deepseek-v4.1-flash"));
    }

    #[test]
    fn filter_narrows_rows_but_options_see_all() {
        let d = tmpdir("filter");
        let now = chrono::Local::now().timestamp_millis();
        write_rows(
            &d,
            &format!("{}.jsonl", day_key(now)),
            &[row(now, "m1", "p1", 1, 1, 0), row(now, "m2", "p2", 1, 1, 0)],
        );
        let opts = Options {
            filter_provider: Some("p1".into()),
            ..Options::default()
        };
        let r = summarize(&d, opts);
        assert_eq!(r["rows"], 1);
        assert_eq!(r["totalRows"], 2);
        // 筛选项仍含 p2（否则选了 p1 就再也切不回去）
        let provs = r["options"]["providers"].as_array().unwrap();
        assert!(provs.iter().any(|v| v == "p2"));
    }

    #[test]
    fn days_cutoff_excludes_old_files() {
        let d = tmpdir("cutoff");
        let now = chrono::Local::now().timestamp_millis();
        let old = now - 40 * 86_400_000;
        write_rows(&d, &format!("{}.jsonl", day_key(now)), &[row(now, "m", "p", 1, 1, 0)]);
        write_rows(&d, &format!("{}.jsonl", day_key(old)), &[row(old, "m", "p", 1, 1, 0)]);
        let r = summarize(&d, Options::default()); // 默认 30 天
        assert_eq!(r["rows"], 1);
    }

    #[test]
    fn detail_is_newest_first() {
        let d = tmpdir("detail");
        let now = chrono::Local::now().timestamp_millis();
        write_rows(
            &d,
            &format!("{}.jsonl", day_key(now)),
            &[row(now - 2000, "m", "p", 1, 1, 0), row(now, "m", "p", 1, 1, 0)],
        );
        let r = summarize(&d, Options::default());
        let det = r["detail"].as_array().unwrap();
        assert_eq!(det[0]["ts"], now);
    }
}
