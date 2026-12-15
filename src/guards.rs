//! 三项防护 —— 逐条移植 Node 版 `model-gateway.mjs` 的 magpie 吸收实现。
//!
//!  ① `loop_guard`（环守卫）—— 答复陷进重复单元时切断（magpie `loop_guard.go`）。
//!  ② `tool_loop`（工具死循环拦截）—— 同一批工具调用连着重复 N 轮 → 网关本地作答。
//!  ③ `roomy`（上下文窗口过滤）—— 发送前把"装不下这次请求"的候选排到最后（不删除）。
//!
//! 三项都**不改变**"发给上游什么"（不像 `maxTools`），所以默认全开；开关只为
//! "怀疑是它错了"时提供退路。

use bytes::Bytes;
use futures_util::Stream;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::pin::Pin;
use std::task::{Context, Poll};

/// 滚动窗口里的单元数（magpie `loopWindow`）
pub const LOOP_WINDOW: usize = 256;
/// 窗口内不同单元 ≤ 这个数即判循环（magpie `loopDistinct`）
pub const LOOP_DISTINCT: usize = 24;
/// 单个单元最长；超长整段当单元（防"无断行重复"漏判）
pub const LOOP_UNIT_MAX: usize = 4096;
/// 连续 N 轮工具交换完全相同 → 判死循环（magpie `toolLoopRepeats`）
pub const TOOL_LOOP_REPEATS: usize = 8;
/// 只看对话最后 64 条（magpie `tailItems = 8*8`）
pub const TOOL_LOOP_TAIL: usize = 64;

/// 三态布尔：配置里写 true/false/"on"/"off"/1/0 都认；未设 → 用缺省值。
pub fn cfg_bool(v: Option<&Value>, dflt: bool) -> bool {
    let Some(v) = v else { return dflt };
    match v {
        Value::Bool(b) => *b,
        Value::Null => dflt,
        Value::String(s) => {
            let t = s.trim().to_ascii_lowercase();
            match t.as_str() {
                "" => dflt,
                "0" | "off" | "false" | "no" | "disabled" => false,
                "1" | "on" | "true" | "yes" | "enabled" => true,
                _ => dflt,
            }
        }
        Value::Number(n) => n.as_f64().map(|f| f != 0.0).unwrap_or(dflt),
        _ => dflt,
    }
}

/// 从环境变量读一个三态布尔（与 `cfg_bool` 同口径）。
pub fn env_bool(name: &str, dflt: bool) -> bool {
    match std::env::var(name) {
        Ok(s) => cfg_bool(Some(&Value::String(s)), dflt),
        Err(_) => dflt,
    }
}

// ==================== ① loop_guard ====================

/// 这个单元里有没有"词"：magpie 用 `0x00`、`v2`、纯 hash 不算单元 ——
/// 否则表格/日志类正文会误判。
///
/// 逐字对齐 JS 的 `for (const t of String(s).split(/[^\p{L}]+/u)) if (t && !/\d/.test(t)) return true`：
/// 按"非字母"切开后，只要有一段不含数字就算有词。
fn loop_unit_has_word(s: &str) -> bool {
    let mut cur = String::new();
    let mut has_digit = false;
    for c in s.chars() {
        if c.is_alphabetic() {
            cur.push(c);
            if c.is_numeric() {
                has_digit = true;
            }
        } else {
            if !cur.is_empty() && !has_digit {
                return true;
            }
            cur.clear();
            has_digit = false;
        }
    }
    !cur.is_empty() && !has_digit
}

/// 单元归一：折叠空白、去尾部标点、小写、截断（与 magpie 的 `unitKey` 同口径）。
fn loop_unit_key(raw: &str) -> String {
    let collapsed = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    let trimmed = collapsed
        .trim_end_matches(|c: char| {
            c.is_whitespace()
                || matches!(c, '.' | ',' | ';' | ':' | '!' | '?' | '。' | '！' | '？' | '、')
        })
        .to_string();
    let lower = trimmed.to_lowercase();
    if lower.chars().count() > LOOP_UNIT_MAX {
        lower.chars().take(LOOP_UNIT_MAX).collect()
    } else {
        lower
    }
}

/// 造一个"循环守卫"：把流式增量正文一片片喂进来，判出循环时返回一段可操作的文案。
///
/// 为什么是增量而不是等流结束：循环动辄几百个单元、跑到 token 上限才停 ——
/// 等结束再判等于钱已经烧完。
pub struct LoopGuard {
    counts: HashMap<String, usize>,
    ring: Vec<Option<String>>,
    at: usize,
    seen: usize,
    cur: String,
    just_ended: bool,
}

impl LoopGuard {
    pub fn new() -> Self {
        Self {
            counts: HashMap::new(),
            ring: vec![None; LOOP_WINDOW],
            at: 0,
            seen: 0,
            cur: String::new(),
            just_ended: false,
        }
    }

    fn trip_message(&self) -> String {
        let mut top: Vec<(&String, &usize)> = self.counts.iter().collect();
        top.sort_by(|a, b| b.1.cmp(a.1));
        top.truncate(6);
        let sample = top
            .iter()
            .map(|(k, c)| {
                let head: String = k.chars().take(40).collect();
                format!("\"{head}\"×{c}")
            })
            .collect::<Vec<_>>()
            .join("、");
        format!(
            "模型陷进了重复（最近 {LOOP_WINDOW} 个片段里只有 {} 种内容，最常见的是：{sample}）。\
             网关已替你切断，避免继续按 token 计费；重试一次通常就正常，反复出现请换模型或换供应商。",
            self.counts.len()
        )
    }

    fn add(&mut self, raw: &str) -> Option<String> {
        if !loop_unit_has_word(raw) {
            return None;
        }
        let key = loop_unit_key(raw);
        if key.is_empty() {
            return None;
        }
        if let Some(prev) = self.ring[self.at].clone() {
            if let Some(c) = self.counts.get(&prev).copied() {
                if c <= 1 {
                    self.counts.remove(&prev);
                } else {
                    self.counts.insert(prev, c - 1);
                }
            }
        }
        self.ring[self.at] = Some(key.clone());
        self.at = (self.at + 1) % LOOP_WINDOW;
        if self.seen < LOOP_WINDOW {
            self.seen += 1;
        }
        *self.counts.entry(key).or_insert(0) += 1;
        if self.seen >= LOOP_WINDOW && self.counts.len() <= LOOP_DISTINCT {
            return Some(self.trip_message());
        }
        None
    }

    fn flush_unit(&mut self) -> Option<String> {
        let u = std::mem::take(&mut self.cur);
        self.add(&u)
    }

    /// 喂一段正文增量。判出循环返回文案，否则 `None`。
    pub fn feed(&mut self, delta: &str) -> Option<String> {
        if delta.is_empty() {
            return None;
        }
        for ch in delta.chars() {
            // 上一字符是句末标点、这一字符是空白 → 单元在标点处结束（"Step. 1" 这类不会被切开）
            if self.just_ended && ch.is_whitespace() {
                if let Some(t) = self.flush_unit() {
                    return Some(t);
                }
            }
            self.just_ended = matches!(ch, '.' | '!' | '?');
            if ch == '\n' || ch == '。' || ch == '！' || ch == '？' {
                self.cur.push(ch);
                let t = self.flush_unit();
                self.just_ended = false;
                if t.is_some() {
                    return t;
                }
                continue;
            }
            self.cur.push(ch);
            if self.cur.chars().count() >= LOOP_UNIT_MAX {
                if let Some(t) = self.flush_unit() {
                    return Some(t);
                }
            }
        }
        None
    }
}

impl Default for LoopGuard {
    fn default() -> Self {
        Self::new()
    }
}

/// 从一帧 SSE JSON 里取出**正文**增量（不含 reasoning），四协议统一口径。
///
/// `reasoning` 一律**不取**：模型反复权衡同一个决定时 reasoning 天然高重复，
/// 拿它判会切断正常回复。
pub fn loop_guard_words_of(json: &Value) -> String {
    // ① Anthropic：content_block_delta 的 text_delta
    if json.get("type").and_then(Value::as_str) == Some("content_block_delta") {
        if let Some(d) = json.get("delta") {
            if d.get("type").and_then(Value::as_str) == Some("text_delta") {
                return d
                    .get("text")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .to_string();
            }
        }
        return String::new();
    }
    // ② Responses：response.output_text.delta
    if json.get("type").and_then(Value::as_str) == Some("response.output_text.delta") {
        return json
            .get("delta")
            .and_then(Value::as_str)
            .unwrap_or("")
            .to_string();
    }
    // ③ Chat Completions：choices[].delta.content
    if let Some(choices) = json.get("choices").and_then(Value::as_array) {
        let mut out = String::new();
        for c in choices {
            if let Some(d) = c.get("delta") {
                if let Some(s) = d.get("content").and_then(Value::as_str) {
                    out.push_str(s);
                }
            }
        }
        return out;
    }
    // ④ Gemini：candidates[].content.parts[].text（thought:true 的部件跳过）
    if let Some(cands) = json.get("candidates").and_then(Value::as_array) {
        let mut out = String::new();
        for c in cands {
            let Some(parts) = c
                .get("content")
                .and_then(|x| x.get("parts"))
                .and_then(Value::as_array)
            else {
                continue;
            };
            for pt in parts {
                if pt.get("thought").and_then(Value::as_bool).unwrap_or(false) {
                    continue;
                }
                if let Some(s) = pt.get("text").and_then(Value::as_str) {
                    out.push_str(s);
                }
            }
        }
        return out;
    }
    String::new()
}

// ==================== ② tool_loop ====================

/// 抹掉"每轮都会变但语义无关"的运行噪声（magpie `steadyResult` 同口径），
/// 否则永远判不出重复。
fn steady_text(s: &str, out: &mut String) {
    // 三条正则手工实现（不引入 regex crate）：
    //   /\bWall time:\s*[0-9.]+\s*seconds?/gi
    //   /\bChunk ID:\s*\S+/gi
    //   /"duration_seconds"\s*:\s*[0-9.]+/gi
    let lower = s.to_ascii_lowercase();
    let mut i = 0usize;
    let bytes = s.as_bytes();
    while i < s.len() {
        let rest_lower = &lower[i..];
        if rest_lower.starts_with("wall time:") && is_word_boundary(s, i) {
            i += "wall time:".len();
            i = skip_ws_and_number_dot(s, i);
            i = skip_ws(s, i);
            if lower[i..].starts_with("second") {
                i += "second".len();
                if lower[i..].starts_with('s') {
                    i += 1;
                }
            }
            out.push('#');
            continue;
        }
        if rest_lower.starts_with("chunk id:") && is_word_boundary(s, i) {
            i += "chunk id:".len();
            i = skip_ws(s, i);
            while i < s.len() && !s.as_bytes()[i].is_ascii_whitespace() {
                i += 1;
            }
            out.push('#');
            continue;
        }
        if rest_lower.starts_with("\"duration_seconds\"") {
            let mut j = i + "\"duration_seconds\"".len();
            j = skip_ws(s, j);
            if j < s.len() && bytes[j] == b':' {
                j += 1;
                j = skip_ws(s, j);
                let before = j;
                j = skip_number_dot(s, j);
                if j > before {
                    i = j;
                    out.push('#');
                    continue;
                }
            }
        }
        let ch = s[i..].chars().next().unwrap();
        out.push(ch);
        i += ch.len_utf8();
    }
    if out.chars().count() > 4096 {
        let head: String = out.chars().take(4096).collect();
        let n = out.chars().count();
        *out = format!("{head}…#({n})");
    }
}

fn is_word_boundary(s: &str, i: usize) -> bool {
    if i == 0 {
        return true;
    }
    let prev = s[..i].chars().next_back().unwrap_or(' ');
    !prev.is_alphanumeric() && prev != '_'
}

fn skip_ws(s: &str, mut i: usize) -> usize {
    while i < s.len() && s.as_bytes()[i].is_ascii_whitespace() {
        i += 1;
    }
    i
}

fn skip_number_dot(s: &str, mut i: usize) -> usize {
    while i < s.len() && (s.as_bytes()[i].is_ascii_digit() || s.as_bytes()[i] == b'.') {
        i += 1;
    }
    i
}

fn skip_ws_and_number_dot(s: &str, i: usize) -> usize {
    let j = skip_ws(s, i);
    skip_number_dot(s, j)
}

/// 稳定序列化：JSON 键重排 —— 两轮写法不同（键序不同）也该算"同一个调用"。
pub fn stable_json(v: &Value) -> String {
    match v {
        Value::Null => "null".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into()),
        Value::Array(a) => {
            let items: Vec<String> = a.iter().map(stable_json).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(o) => {
            let mut keys: Vec<&String> = o.keys().collect();
            keys.sort();
            let items: Vec<String> = keys
                .iter()
                .map(|k| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(k.as_str()).unwrap_or_default(),
                        stable_json(&o[*k])
                    )
                })
                .collect();
            format!("{{{}}}", items.join(","))
        }
    }
}

fn maybe_json(s: &str) -> Value {
    serde_json::from_str(s).unwrap_or_else(|_| Value::String(s.to_string()))
}

fn fnv1a(s: &str) -> u32 {
    let mut h: u32 = 0x811c9dc5;
    for b in s.bytes() {
        h ^= b as u32;
        h = h.wrapping_mul(0x01000193);
    }
    h
}

/// 一次"工具交换"：助手发起的一批调用 + 随后的结果。
#[derive(Debug, Clone)]
pub struct ToolExchange {
    pub calls_key: String,
    pub results_key: String,
    pub hash: u32,
    pub names: Vec<String>,
}

/// 把聊天/Responses 两种协议的对话尾部归一成"工具交换序列"。
///
/// ⚠ 已知限制：`previous_response_id` 有状态模式下 body.input 只含本轮增量，
/// 工具调用与结果并不在同一份 body 里 → 返回空，判不出死循环。
pub fn tool_exchanges(body: &Value, wire: &str) -> Vec<ToolExchange> {
    let list: Option<&Vec<Value>> = if wire == "openai-responses" {
        body.get("input").and_then(Value::as_array)
    } else {
        body.get("messages").and_then(Value::as_array)
    };
    let Some(list) = list else { return Vec::new() };
    if list.is_empty() {
        return Vec::new();
    }
    let start = list.len().saturating_sub(TOOL_LOOP_TAIL);
    let tail = &list[start..];
    let mut out = Vec::new();
    let mut pending: Option<Vec<(String, Value)>> = None;

    for m in tail {
        let calls = calls_of(m, wire);
        if !calls.is_empty() {
            pending = Some(calls);
            continue;
        }
        let results = results_of(m, wire);
        if !results.is_empty() {
            if let Some(pending) = pending.take() {
                let mut call_parts: Vec<String> = pending
                    .iter()
                    .map(|(name, args)| format!("{name}:{}", stable_json(args)))
                    .collect();
                call_parts.sort();
                let calls_key = call_parts.join("|");
                let mut result_parts: Vec<String> = results
                    .iter()
                    .map(|r| {
                        let s = match r {
                            Value::String(s) => s.clone(),
                            other => serde_json::to_string(other).unwrap_or_default(),
                        };
                        let mut buf = String::new();
                        steady_text(&s, &mut buf);
                        buf
                    })
                    .collect();
                result_parts.sort();
                let results_key = result_parts.join("|");
                let hash = fnv1a(&format!("{calls_key}#{results_key}"));
                out.push(ToolExchange {
                    calls_key,
                    results_key,
                    hash,
                    names: pending.iter().map(|(n, _)| n.clone()).collect(),
                });
            }
        }
    }
    out
}

fn calls_of(m: &Value, wire: &str) -> Vec<(String, Value)> {
    let mut calls = Vec::new();
    if wire == "openai-responses" {
        if m.get("type").and_then(Value::as_str) == Some("function_call") {
            let name = m.get("name").and_then(Value::as_str).unwrap_or("").to_string();
            let args = m
                .get("arguments")
                .and_then(Value::as_str)
                .map(maybe_json)
                .unwrap_or(Value::Null);
            calls.push((name, args));
        }
        return calls;
    }
    if let Some(tcs) = m.get("tool_calls").and_then(Value::as_array) {
        for c in tcs {
            let f = c.get("function");
            let name = f
                .and_then(|f| f.get("name"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_string();
            let args = f
                .and_then(|f| f.get("arguments"))
                .and_then(Value::as_str)
                .map(maybe_json)
                .unwrap_or(Value::Null);
            calls.push((name, args));
        }
    }
    if let Some(arr) = m.get("content").and_then(Value::as_array) {
        for b in arr {
            if b.get("type").and_then(Value::as_str) == Some("tool_use") {
                let name = b.get("name").and_then(Value::as_str).unwrap_or("").to_string();
                let args = b.get("input").cloned().unwrap_or(Value::Null);
                calls.push((name, args));
            }
        }
    }
    calls
}

fn results_of(m: &Value, wire: &str) -> Vec<Value> {
    let mut res = Vec::new();
    if wire == "openai-responses" {
        if m.get("type").and_then(Value::as_str) == Some("function_call_output") {
            res.push(m.get("output").cloned().unwrap_or(Value::Null));
        }
        return res;
    }
    if m.get("role").and_then(Value::as_str) == Some("tool") {
        let c = m.get("content").cloned().unwrap_or(Value::Null);
        res.push(c);
        return res;
    }
    if let Some(arr) = m.get("content").and_then(Value::as_array) {
        for b in arr {
            if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                res.push(b.get("content").cloned().unwrap_or(Value::Null));
            }
        }
    }
    res
}

/// 判"工具死循环"：最后 `TOOL_LOOP_REPEATS` 轮交换完全一样 → 返回详情。
pub struct ToolLoopInfo {
    pub repeats: usize,
    pub names: Vec<String>,
}

pub fn detect_tool_loop(body: &Value, wire: &str) -> Option<ToolLoopInfo> {
    let ex = tool_exchanges(body, wire);
    if ex.len() < TOOL_LOOP_REPEATS {
        return None;
    }
    let last = &ex[ex.len() - TOOL_LOOP_REPEATS..];
    let h = last[0].hash;
    if !last.iter().all(|e| e.hash == h) {
        return None;
    }
    let mut repeats = 0;
    for e in ex.iter().rev() {
        if e.hash != h {
            break;
        }
        repeats += 1;
    }
    Some(ToolLoopInfo {
        repeats,
        names: last[0].names.clone(),
    })
}

pub fn tool_loop_notice(info: &ToolLoopInfo) -> String {
    let names: Vec<&str> = info
        .names
        .iter()
        .filter(|n| !n.is_empty())
        .take(3)
        .map(|s| s.as_str())
        .collect();
    let label = if names.is_empty() {
        "未命名".to_string()
    } else {
        names.join("、")
    };
    format!(
        "网关拦下了一个死循环：agent 已经连续 {} 次发起**同一批**工具调用（{}），每次结果也完全一样。\
         这一轮没有再发给模型，也没有消耗任何额度。\n\n\
         通常意味着：① 工具返回的内容没有变化，agent 在等一个不会到来的变化；\
         ② 命令行里的超时/分页/等待参数没有生效。请检查这一步的工具输出，换个做法再试。",
        info.repeats, label
    )
}

// ==================== ③ roomy ====================

/// 单张图片在上下文窗口估算里的预算。
///
/// 不能把图片的 base64 当文本按「字符数 / 4」算：一张 ~176KB 的截图 base64 后约 23.5 万字符，
/// 会被算成 ~5.9 万 token，40 多张就能把 1M 窗口算成 2.3M+，于是 roomy 把本来装得下的候选
/// 全部排到最后（2026-12-15 实测网关估算 266 万、上游真实 usage 仅 15.7 万）。
/// 图片的真实 token 由尺寸/清晰度决定，量级是几千；这里按每张 2048 保守计入。
pub const IMAGE_TOKEN_ESTIMATE: usize = 2048;

/// 这个对象是不是一个图片内容块（Anthropic / OpenAI chat / OpenAI responses）。
fn is_image_block(o: &serde_json::Map<String, Value>) -> bool {
    matches!(
        o.get("type").and_then(Value::as_str),
        Some("image" | "image_url" | "input_image")
    )
}

/// 粗略 token 估算。
///
/// 文本走 `translate::estimate_tokens`（ASCII 4 字符 ≈ 1 token、CJK 等宽字符 ≈ 1 字符 1 token），
/// 图片块和 `data:image/...` 按每张 [`IMAGE_TOKEN_ESTIMATE`] 计，**不再**把 base64 当正文。
/// 这个值只用于 roomy 的窗口比较与 `[req]` 日志，不参与计费记账（记账用上游返回的 usage）。
pub fn rough_tokens(v: &Value) -> usize {
    match v {
        Value::String(s) if s.starts_with("data:image/") => IMAGE_TOKEN_ESTIMATE,
        Value::String(s) => crate::translate::estimate_tokens(s) as usize,
        Value::Array(a) => a.iter().map(rough_tokens).sum(),
        Value::Object(o) => {
            if is_image_block(o) {
                IMAGE_TOKEN_ESTIMATE
            } else {
                o.values().map(rough_tokens).sum()
            }
        }
        _ => 0,
    }
}

// ==================== 流式接线与本地作答 ====================

/// 上游 SSE 的环守卫包装：边转发边嗅探正文，判出循环就**停止拉取上游**并在流尾补错误帧。
///
/// 为什么必须在转发时判而不是等流结束：循环动辄几百个单元、跑到 token 上限才停，
/// 等结束再判等于钱已经烧完。
///
/// 为什么命中那一片仍照原样转发：客户端已经收到的内容不能凭空消失 —— 少一片会让
/// 客户端的 SSE 解析器卡在半条 JSON 上；收尾由下一轮的 `tail` 帧负责。
pub struct LoopGuardStream<S> {
    inner: S,
    guard: LoopGuard,
    buf: String,
    done: bool,
    /// 命中后待发出的收尾帧
    tail: Option<Bytes>,
    wire: &'static str,
    on_trip: Option<Box<dyn FnMut(String) + Send>>,
}

impl<S> LoopGuardStream<S> {
    pub fn new(inner: S, wire: &'static str) -> Self {
        Self {
            inner,
            guard: LoopGuard::new(),
            buf: String::new(),
            done: false,
            tail: None,
            wire,
            on_trip: None,
        }
    }

    /// 命中时回调（记计数、写日志、记账）。
    pub fn on_trip(mut self, f: impl FnMut(String) + Send + 'static) -> Self {
        self.on_trip = Some(Box::new(f));
        self
    }
}

/// 按协议生成"上游被网关切断"的收尾帧。
pub fn trip_frame(wire: &str, text: &str) -> String {
    match wire {
        "openai-responses" => format!(
            "event: response.failed\ndata: {}\n\n",
            json!({
                "type": "response.failed",
                "response": {
                    "status": "failed",
                    "error": { "code": "loop_guard", "message": text }
                }
            })
        ),
        "anthropic-messages" => format!(
            "event: error\ndata: {}\n\n",
            json!({ "type": "error", "error": { "type": "api_error", "message": text } })
        ),
        _ => format!(
            "data: {}\n\ndata: [DONE]\n\n",
            json!({ "error": { "message": text, "type": "loop_guard", "code": "loop_guard" } })
        ),
    }
}

impl<S, E> Stream for LoopGuardStream<S>
where
    S: Stream<Item = Result<Bytes, E>> + Unpin,
{
    type Item = Result<Bytes, E>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let me = self.get_mut();
        if me.done {
            return Poll::Ready(None);
        }
        // 命中后的收尾帧优先发，发完即结束（不再碰 inner）
        if let Some(t) = me.tail.take() {
            me.done = true;
            return Poll::Ready(Some(Ok(t)));
        }
        match Pin::new(&mut me.inner).poll_next(cx) {
            Poll::Ready(Some(Ok(chunk))) => {
                me.buf.push_str(&String::from_utf8_lossy(&chunk));
                let mut hit: Option<String> = None;
                while let Some(pos) = me.buf.find('\n') {
                    let line: String = me.buf.drain(..=pos).collect();
                    let line = line.trim_end_matches(['\r', '\n']);
                    let Some(rest) = line.strip_prefix("data:") else {
                        continue;
                    };
                    let data = rest.trim();
                    if data.is_empty() || data == "[DONE]" {
                        continue;
                    }
                    // 预筛：正文增量一定带 delta 或 parts，其余帧（ping/role/usage）不必解析
                    if !data.contains("delta") && !data.contains("parts") {
                        continue;
                    }
                    let Ok(v) = serde_json::from_str::<Value>(data) else {
                        continue;
                    };
                    let words = loop_guard_words_of(&v);
                    if words.is_empty() {
                        continue;
                    }
                    if let Some(msg) = me.guard.feed(&words) {
                        hit = Some(msg);
                        break;
                    }
                }
                if let Some(msg) = hit {
                    me.tail = Some(Bytes::from(trip_frame(me.wire, &msg)));
                    if let Some(cb) = me.on_trip.as_mut() {
                        cb(msg);
                    }
                }
                Poll::Ready(Some(Ok(chunk)))
            }
            other => other,
        }
    }
}

/// 三协议的"本地作答"整包 body（toolLoop 命中时用，不发给任何上游）。
pub fn local_whole_body(wire: &str, model: &str, text: &str) -> Value {
    let out_tok = rough_tokens(&Value::String(text.to_string())) as u64;
    match wire {
        "openai-responses" => json!({
            "id": format!("resp_{}", crate::translate::short_id()),
            "object": "response",
            "created_at": chrono::Utc::now().timestamp(),
            "status": "completed",
            "model": model,
            "output": [{
                "type": "message",
                "id": format!("msg_{}", crate::translate::short_id()),
                "role": "assistant",
                "status": "completed",
                "content": [{ "type": "output_text", "text": text, "annotations": [] }]
            }],
            "usage": { "input_tokens": 0, "output_tokens": out_tok, "total_tokens": out_tok }
        }),
        "anthropic-messages" => json!({
            "id": format!("msg_{}", crate::translate::short_id()),
            "type": "message",
            "role": "assistant",
            "model": model,
            "content": [{ "type": "text", "text": text }],
            "stop_reason": "end_turn",
            "stop_sequence": Value::Null,
            "usage": { "input_tokens": 0, "output_tokens": out_tok }
        }),
        _ => json!({
            "id": format!("chatcmpl-{}", crate::translate::short_id()),
            "object": "chat.completion",
            "created": chrono::Utc::now().timestamp(),
            "model": model,
            "choices": [{
                "index": 0,
                "message": { "role": "assistant", "content": text },
                "finish_reason": "stop"
            }],
            "usage": {
                "prompt_tokens": 0,
                "completion_tokens": out_tok,
                "total_tokens": out_tok
            }
        }),
    }
}

/// 三协议的"本地作答"流式帧（toolLoop 命中 + 客户端要流式时用）。
pub fn local_sse(wire: &str, model: &str, text: &str) -> String {
    let id = crate::translate::short_id();
    match wire {
        "openai-responses" => format!(
            "event: response.output_text.delta\ndata: {}\n\nevent: response.completed\ndata: {}\n\n",
            json!({
                "type": "response.output_text.delta",
                "item_id": format!("msg_{id}"),
                "output_index": 0,
                "content_index": 0,
                "delta": text
            }),
            json!({
                "type": "response.completed",
                "response": {
                    "id": format!("resp_{id}"),
                    "object": "response",
                    "status": "completed",
                    "model": model,
                    "output": [{
                        "type": "message",
                        "id": format!("msg_{id}"),
                        "role": "assistant",
                        "status": "completed",
                        "content": [{ "type": "output_text", "text": text, "annotations": [] }]
                    }],
                    "usage": { "input_tokens": 0, "output_tokens": rough_tokens(&Value::String(text.to_string())) }
                }
            })
        ),
        "anthropic-messages" => {
            let mut s = crate::sse::AnthropicStream::new(model);
            s.push(&json!({
                "choices": [{ "index": 0, "delta": { "content": text } }]
            }));
            let mut out = s.finish();
            out.push_str(&format!(
                "event: message_stop\ndata: {}\n\n",
                json!({ "type": "message_stop" })
            ));
            out
        }
        _ => format!(
            "data: {}\n\ndata: {}\n\ndata: [DONE]\n\n",
            json!({
                "id": format!("chatcmpl-{id}"),
                "object": "chat.completion.chunk",
                "created": chrono::Utc::now().timestamp(),
                "model": model,
                "choices": [{ "index": 0, "delta": { "role": "assistant", "content": text }, "finish_reason": Value::Null }]
            }),
            json!({
                "id": format!("chatcmpl-{id}"),
                "object": "chat.completion.chunk",
                "created": chrono::Utc::now().timestamp(),
                "model": model,
                "choices": [{ "index": 0, "delta": {}, "finish_reason": "stop" }]
            })
        ),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn unit_has_word_skips_pure_numbers_and_hex() {
        assert!(loop_unit_has_word("Now."));
        // "0x00" 按 /[^\p{L}]+/u 切出 "x" —— 有字母、无数字 → 仍算"有词"。
        // 与 Node 版一致：这一层只负责滤掉 "12345"、"0x00 0x01" 这类纯数字单元。
        assert!(loop_unit_has_word("0x00"));
        assert!(!loop_unit_has_word("12345"));
        assert!(loop_unit_has_word("Step 1 done"));
        assert!(!loop_unit_has_word("   \n  "));
    }

    #[test]
    fn unit_key_folds_whitespace_and_trailing_punct() {
        assert_eq!(loop_unit_key("  Writing.  "), "writing");
        // 尾部标点先于小写被剥掉：`Go!` 与 `go` 归一成同一个键。
        assert_eq!(loop_unit_key("Go!\n"), "go");
        assert_eq!(loop_unit_key("a\tb"), "a b");
        // 纯标点归一后是空串；这种单元在上游就被 `loop_unit_has_word` 滤掉，
        // 不会进窗口 —— 所以这里只要能返回空即可，不能留下一个"永远重复"的键。
        assert_eq!(loop_unit_key("。"), "");
    }

    #[test]
    fn loop_guard_trips_on_repetition() {
        let mut g = LoopGuard::new();
        let mut tripped = None;
        // 三个单元反复循环：256 个单元后必定命中（不同单元数 3 ≤ 24）。
        // ⚠ 每个单元后面必须带空白 —— 句号后紧跟字母不切分（防 "Step. 1" 被切开），
        //   真实流式增量里标点后总有空格或换行。
        for i in 0..400 {
            let u = match i % 3 {
                0 => "Now. ",
                1 => "Writing. ",
                _ => "Go.\n",
            };
            if let Some(t) = g.feed(u) {
                tripped = Some(t);
                break;
            }
        }
        let t = tripped.expect("必须判出循环");
        assert!(t.contains("模型陷进了重复"), "{t}");
        assert!(t.contains("网关已替你切断"), "{t}");
    }

    #[test]
    fn loop_guard_does_not_trip_on_varied_text() {
        let mut g = LoopGuard::new();
        for i in 0..400 {
            let s = format!("This is a distinct sentence number {i} with unique words alpha{i} beta{i}.");
            assert!(g.feed(&s).is_none(), "正常文本被误判：{s}");
        }
    }

    #[test]
    fn loop_guard_words_of_covers_four_protocols() {
        assert_eq!(
            loop_guard_words_of(&json!({"type":"content_block_delta","delta":{"type":"text_delta","text":"hi"}})),
            "hi"
        );
        assert_eq!(
            loop_guard_words_of(&json!({"type":"response.output_text.delta","delta":"yo"})),
            "yo"
        );
        assert_eq!(
            loop_guard_words_of(&json!({"choices":[{"delta":{"content":"a"}},{"delta":{"content":"b"}}]})),
            "ab"
        );
        assert_eq!(
            loop_guard_words_of(&json!({"candidates":[{"content":{"parts":[{"thought":true,"text":"skip"},{"text":"keep"}]}}]})),
            "keep"
        );
        // reasoning 不取
        assert_eq!(
            loop_guard_words_of(&json!({"type":"content_block_delta","delta":{"type":"thinking_delta","thinking":"x"}})),
            ""
        );
    }

    #[test]
    fn stable_json_sorts_keys() {
        assert_eq!(
            stable_json(&json!({"b":1,"a":[2,{"d":3,"c":4}]})),
            "{\"a\":[2,{\"c\":4,\"d\":3}],\"b\":1}"
        );
    }

    #[test]
    fn tool_loop_detected_after_n_repeats() {
        let mut msgs = Vec::new();
        for _ in 0..TOOL_LOOP_REPEATS {
            msgs.push(json!({"role":"assistant","tool_calls":[{"function":{"name":"read","arguments":"{\"p\":\"a\"}"}}]}));
            msgs.push(json!({"role":"tool","content":"same output"}));
        }
        let body = json!({"messages": msgs});
        let info = detect_tool_loop(&body, "openai-chat").expect("必须判出工具死循环");
        assert_eq!(info.repeats, TOOL_LOOP_REPEATS);
        assert_eq!(info.names, vec!["read".to_string()]);
        let notice = tool_loop_notice(&info);
        assert!(notice.contains("同一批**工具调用（read）"), "{notice}");
        assert!(notice.contains("没有消耗任何额度"), "{notice}");
    }

    #[test]
    fn tool_loop_ignores_changing_results() {
        let mut msgs = Vec::new();
        for i in 0..TOOL_LOOP_REPEATS {
            msgs.push(json!({"role":"assistant","tool_calls":[{"function":{"name":"read","arguments":"{\"p\":\"a\"}"}}]}));
            msgs.push(json!({"role":"tool","content": format!("different {i}")}));
        }
        assert!(detect_tool_loop(&json!({"messages": msgs}), "openai-chat").is_none());
    }

    #[test]
    fn tool_loop_ignores_wall_time_noise() {
        let mut msgs = Vec::new();
        for i in 0..TOOL_LOOP_REPEATS {
            msgs.push(json!({"role":"assistant","tool_calls":[{"function":{"name":"read","arguments":"{\"p\":\"a\"}"}}]}));
            msgs.push(json!({"role":"tool","content": format!("ok\nWall time: {i}.{i} seconds")}));
        }
        let info = detect_tool_loop(&json!({"messages": msgs}), "openai-chat")
            .expect("Wall time 噪声必须被抹掉");
        assert_eq!(info.repeats, TOOL_LOOP_REPEATS);
    }

    #[test]
    fn tool_loop_undetectable_under_previous_response_id() {
        let body = json!({"previous_response_id":"resp_1","input":[{"type":"message","role":"user","content":"hi"}]});
        assert!(tool_exchanges(&body, "openai-responses").is_empty());
        assert!(detect_tool_loop(&body, "openai-responses").is_none());
    }

    #[test]
    fn rough_tokens_matches_length_over_four() {
        assert_eq!(rough_tokens(&json!("12345678")), 2);
        assert_eq!(rough_tokens(&json!({"a":"1234","b":"12345678"})), 3);
        assert_eq!(rough_tokens(&json!(5)), 0);
    }

    #[test]
    fn rough_tokens_does_not_count_image_base64_as_text() {
        // 回归 2026-12-15：Anthropic image 块里的 base64 曾被按字符数 / 4 计成数万 token，
        // 40 多张截图就把 1M 窗口算成 2.3M+，导致 roomy 错杀全部有窗口声明的候选。
        let b64 = "A".repeat(4_000_000);
        let anthropic = json!({
            "messages": [{"role": "user", "content": [
                {"type": "text", "text": "看图"},
                {"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": &b64}}
            ]}]
        });
        // 额外 2 是 role="user" (1) 与 text 块的 type="text" (1)；图块整体只按预算计，不深入 source。
        assert_eq!(rough_tokens(&anthropic), 2 + 2 + IMAGE_TOKEN_ESTIMATE);

        // OpenAI chat 与 Responses 的图片形状也按同样预算，不递归进 base64。
        let openai = json!({"messages": [{"role": "user", "content": [
            {"type": "image_url", "image_url": {"url": format!("data:image/jpeg;base64,{b64}")}}
        ]}]});
        // 额外 1 是 role="user"；图片块本身只按预算计，不递归进 image_url.url 的 base64。
        assert_eq!(rough_tokens(&openai), 1 + IMAGE_TOKEN_ESTIMATE);
        let responses = json!({"input": [{"role": "user", "content": [
            {"type": "input_image", "image_url": format!("data:image/png;base64,{b64}")}
        ]}]});
        assert_eq!(rough_tokens(&responses), 1 + IMAGE_TOKEN_ESTIMATE);
    }

    #[test]
    fn rough_tokens_weights_cjk_and_ascii_like_estimate_tokens() {
        assert_eq!(rough_tokens(&json!("你好")), 2);
        assert_eq!(rough_tokens(&json!("12345678")), 2);
        assert_eq!(rough_tokens(&Value::Null), 0);
    }

    #[test]
    fn cfg_bool_accepts_all_forms() {
        assert!(cfg_bool(Some(&json!(true)), false));
        assert!(!cfg_bool(Some(&json!("off")), true));
        assert!(cfg_bool(Some(&json!("YES")), false));
        assert!(!cfg_bool(Some(&json!(0)), true));
        assert!(cfg_bool(None, true));
        assert!(cfg_bool(Some(&json!("garbage")), true));
    }
}
