//! Anthropic ⇄ OpenAI 协议翻译。
//!
//! 对齐 Node 版 `anthropicToOpenAIRequest` / `openaiToAnthropicMessage`。
//! 这里只做**请求方向**与**非流式响应方向**；SSE 逐帧翻译在 `sse.rs`。

use serde_json::{json, Map, Value};

/// 从 Anthropic 请求体抽出 system 文本（字符串或 blocks 数组）。
pub fn system_text(body: &Value) -> String {
    match body.get("system") {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(arr)) => arr
            .iter()
            .filter_map(|b| {
                if b.get("type").and_then(Value::as_str) == Some("text") {
                    b.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

fn tool_result_text(content: &Value) -> String {
    match content {
        Value::String(s) => s.clone(),
        Value::Array(arr) => arr
            .iter()
            .filter_map(|b| {
                if b.get("type").and_then(Value::as_str) == Some("text") {
                    b.get("text").and_then(Value::as_str)
                } else {
                    None
                }
            })
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

fn anthropic_parts_to_openai(content: &[Value]) -> Vec<Value> {
    let mut parts = Vec::new();
    for b in content {
        match b.get("type").and_then(Value::as_str) {
            Some("text") => {
                if let Some(t) = b.get("text").and_then(Value::as_str) {
                    parts.push(json!({ "type": "text", "text": t }));
                }
            }
            Some("image") => {
                // Anthropic: {source:{type:base64,media_type,data}} / {type:url,url}
                if let Some(src) = b.get("source") {
                    if src.get("type").and_then(Value::as_str) == Some("base64") {
                        let media = src.get("media_type").and_then(Value::as_str).unwrap_or("image/png");
                        let data = src.get("data").and_then(Value::as_str).unwrap_or("");
                        parts.push(json!({
                            "type": "image_url",
                            "image_url": { "url": format!("data:{media};base64,{data}") }
                        }));
                    } else if src.get("type").and_then(Value::as_str) == Some("url") {
                        if let Some(u) = src.get("url").and_then(Value::as_str) {
                            parts.push(json!({ "type": "image_url", "image_url": { "url": u } }));
                        }
                    }
                }
            }
            _ => {}
        }
    }
    parts
}

/// Anthropic Messages 请求体 → OpenAI chat/completions 请求体。
pub fn anthropic_to_openai_request(body: &Value) -> Result<Value, String> {
    let mut messages: Vec<Value> = Vec::new();
    let mut dropped_tool_ids: Vec<String> = Vec::new();
    let mut dropped_count = 0usize;

    let sys = system_text(body);
    if !sys.trim().is_empty() {
        messages.push(json!({ "role": "system", "content": sys }));
    }

    let empty: Vec<Value> = Vec::new();
    let src_msgs = body
        .get("messages")
        .and_then(Value::as_array)
        .unwrap_or(&empty);

    for msg in src_msgs {
        if !msg.is_object() {
            continue;
        }
        let is_assistant = msg.get("role").and_then(Value::as_str) == Some("assistant");
        let role = if is_assistant { "assistant" } else { "user" };
        let content = match msg.get("content") {
            Some(v) => v,
            None => continue,
        };

        if let Value::String(s) = content {
            messages.push(json!({ "role": role, "content": s }));
            continue;
        }
        let blocks = match content.as_array() {
            Some(a) => a,
            None => continue,
        };

        if is_assistant {
            let text: String = blocks
                .iter()
                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                .filter_map(|b| b.get("text").and_then(Value::as_str))
                .collect::<Vec<_>>()
                .join("");
            let mut calls: Vec<Value> = Vec::new();
            for b in blocks {
                if b.get("type").and_then(Value::as_str) != Some("tool_use") {
                    continue;
                }
                let name = b
                    .get("name")
                    .and_then(Value::as_str)
                    .unwrap_or("")
                    .trim()
                    .to_string();
                if name.is_empty() {
                    // 空名工具调用：丢弃（连它的 tool_result 一起），否则整轮 400
                    if let Some(id) = b.get("id").and_then(Value::as_str) {
                        dropped_tool_ids.push(id.to_string());
                    }
                    dropped_count += 1;
                    continue;
                }
                let id = b
                    .get("id")
                    .and_then(Value::as_str)
                    .map(str::to_string)
                    .unwrap_or_else(|| format!("call_{}", short_id()));
                let input = b.get("input").cloned().unwrap_or_else(|| json!({}));
                let args = serde_json::to_string(&input).unwrap_or_else(|_| "{}".into());
                calls.push(json!({
                    "id": id,
                    "type": "function",
                    "function": { "name": name, "arguments": args }
                }));
            }
            // 对齐 Node：text 为空**且**没有 calls 时整条 assistant 消息不落库
            if calls.is_empty() && text.is_empty() {
                continue;
            }
            let text_val = if text.is_empty() {
                Value::Null
            } else {
                Value::String(text)
            };
            {
                let mut m = Map::new();
                m.insert("role".into(), json!("assistant"));
                m.insert("content".into(), text_val);
                if !calls.is_empty() {
                    m.insert("tool_calls".into(), Value::Array(calls));
                }
                messages.push(Value::Object(m));
            }
            continue;
        }

        // user：tool_result 必须拆成独立的 role:'tool' 消息（顺序要紧：紧跟发起调用的 assistant 轮）
        for b in blocks {
            if b.get("type").and_then(Value::as_str) != Some("tool_result") {
                continue;
            }
            let tuid = b.get("tool_use_id").and_then(Value::as_str).unwrap_or("");
            if dropped_tool_ids.iter().any(|x| x == tuid) {
                continue;
            }
            let text = tool_result_text(b.get("content").unwrap_or(&Value::Null));
            let is_err = b.get("is_error").and_then(Value::as_bool).unwrap_or(false);
            let content = if is_err {
                format!(
                    "[tool_error] {}",
                    if text.is_empty() { "(no output)" } else { &text }
                )
            } else {
                text
            };
            messages.push(json!({
                "role": "tool",
                "tool_call_id": tuid,
                "content": content
            }));
        }
        let parts = anthropic_parts_to_openai(blocks);
        if !parts.is_empty() {
            let one_text = parts.len() == 1
                && parts[0].get("type").and_then(Value::as_str) == Some("text");
            let content = if one_text {
                parts[0].get("text").cloned().unwrap_or(json!(""))
            } else {
                Value::Array(parts)
            };
            messages.push(json!({ "role": "user", "content": content }));
        }
    }

    let mut out = Map::new();
    out.insert(
        "model".into(),
        body.get("model").cloned().unwrap_or(json!("")),
    );
    out.insert("messages".into(), Value::Array(messages));
    // Anthropic 协议规定 max_tokens 必填，缺键部分 OpenAI 上游直接 400 → 兜底 4096
    let max_tokens = body
        .get("max_tokens")
        .and_then(Value::as_i64)
        .filter(|n| *n > 0)
        .unwrap_or(4096);
    out.insert("max_tokens".into(), json!(max_tokens));

    if let Some(tools) = body.get("tools").and_then(Value::as_array) {
        if !tools.is_empty() {
            let mapped: Vec<Value> = tools
                .iter()
                .map(|t| {
                    let mut f = Map::new();
                    f.insert("name".into(), json!(t.get("name").and_then(Value::as_str).unwrap_or("")));
                    if let Some(d) = t.get("description").filter(|d| !d.is_null()) {
                        f.insert("description".into(), d.clone());
                    }
                    f.insert(
                        "parameters".into(),
                        t.get("input_schema")
                            .cloned()
                            .unwrap_or_else(|| json!({"type":"object","properties":{}})),
                    );
                    json!({ "type": "function", "function": Value::Object(f) })
                })
                .collect();
            out.insert("tools".into(), Value::Array(mapped));
        }
    }

    if let Some(tc) = body.get("tool_choice").filter(|v| v.is_object()) {
        match tc.get("type").and_then(Value::as_str) {
            Some("auto") => {
                out.insert("tool_choice".into(), json!("auto"));
            }
            Some("any") => {
                out.insert("tool_choice".into(), json!("required"));
            }
            Some("none") => {
                out.insert("tool_choice".into(), json!("none"));
            }
            Some("tool") => {
                if let Some(n) = tc.get("name").and_then(Value::as_str) {
                    out.insert(
                        "tool_choice".into(),
                        json!({"type":"function","function":{"name":n}}),
                    );
                }
            }
            _ => {}
        }
    }

    if let Some(t) = body.get("temperature").and_then(Value::as_f64) {
        out.insert("temperature".into(), json!(t));
    }
    if let Some(t) = body.get("top_p").and_then(Value::as_f64) {
        out.insert("top_p".into(), json!(t));
    }
    if let Some(s) = body.get("stop_sequences").and_then(Value::as_array) {
        if !s.is_empty() {
            out.insert("stop".into(), Value::Array(s.clone()));
        }
    }
    if let Some(st) = body.get("stream").and_then(Value::as_bool) {
        if st {
            out.insert("stream".into(), json!(true));
        }
    }

    // thinking(budget_tokens) → reasoning_effort 粗映射
    if let Some(th) = body.get("thinking").filter(|v| v.is_object()) {
        if th.get("type").and_then(Value::as_str) != Some("disabled") {
            let budget = th.get("budget_tokens").and_then(Value::as_i64).unwrap_or(0);
            if budget > 0 {
                let effort = if budget >= 16384 {
                    "max"
                } else if budget >= 8192 {
                    "high"
                } else if budget >= 2048 {
                    "medium"
                } else {
                    "low"
                };
                out.insert("reasoning_effort".into(), json!(effort));
            }
        }
    }

    if dropped_count > 0 {
        crate::log::log(&format!(
            "翻译告警：历史里有 {dropped_count} 个名字为空的 tool_use（及其 tool_result）已丢弃"
        ));
    }

    Ok(Value::Object(out))
}

/// OpenAI finish_reason → Anthropic stop_reason。
pub fn stop_reason_from_finish(finish: Option<&str>) -> &'static str {
    match finish {
        Some("length") => "max_tokens",
        Some("tool_calls") | Some("function_call") => "tool_use",
        Some("content_filter") => "end_turn",
        _ => "end_turn",
    }
}

/// 从消息里挑出推理文本（对齐 Node `reasoningTextOf`）：
/// `reasoning_content` → `reasoning`(字符串) → `reasoning.text|content` → `reasoning_details[].text` 拼接。
fn reasoning_text_of(msg: &Value) -> Option<String> {
    for k in ["reasoning_content", "reasoning"] {
        if let Some(Value::String(s)) = msg.get(k) {
            if !s.is_empty() {
                return Some(s.clone());
            }
        }
    }
    if let Some(obj) = msg.get("reasoning").and_then(Value::as_object) {
        let t = obj.get("text").or_else(|| obj.get("content"));
        if let Some(Value::String(s)) = t {
            if !s.is_empty() {
                return Some(s.clone());
            }
        }
    }
    if let Some(Value::Array(items)) = msg.get("reasoning_details") {
        let mut out = String::new();
        for d in items {
            if let Some(Value::String(t)) = d.get("text") {
                if !t.is_empty() {
                    out.push_str(t);
                }
            }
        }
        if !out.is_empty() {
            return Some(out);
        }
    }
    None
}

/// 估算 token（无 usage 时的兜底）。
///
/// 不能一律「4 字符 ≈ 1 token」：实测同一上游（cl100k_base 复核）中文约 **1.4 字符/token**，
/// 英文约 **4.9 字符/token**。混排时按字符类别加权：
///   · ASCII 字母/数字/标点 ≈ 4 字符 1 token
///   · CJK 等非 ASCII 字符 ≈ 1 字符 1 token（偏保守，宁可略多）
///   · 换行/空格单独计入但权重很低
/// 2026-12-09 实测：数到60 文本 170 字/119 tok（1.43）、英文 200 词 1456/300（4.85）。
pub fn estimate_tokens(s: &str) -> u64 {
    let mut ascii = 0usize;
    let mut wide = 0usize;
    for c in s.chars() {
        if c.is_ascii() {
            ascii += 1;
        } else {
            wide += 1;
        }
    }
    let est = (ascii as f64) / 4.0 + (wide as f64);
    est.ceil() as u64
}

/// 组装 Anthropic 形状的 usage（保留缓存命中字段）。
///
/// **必须把缓存从 `input_tokens` 里减掉**：OpenAI 的 `prompt_tokens` 是「含缓存」的
/// 总量（`prompt_tokens_details.cached_tokens` 是它的子集），而 Anthropic 的
/// `input_tokens` 语义是「**不含**缓存的新增输入」。客户端拿到 Anthropic 形状后会按
/// 自家语义把三段相加 —— `input_tokens + cache_read + cache_write` 才是「计费输入」。
///
/// 不减的后果（实测）：DSH 界面显示缓存命中 40–46%，而网关 usage 记账里同一批请求是
/// 88–93%。原因就是这个分母被双计：`uncachedInputTokens` 里其实还含着缓存读，
/// 分母变成 `in + 2*cache_read`，命中率被腰斩。复算 amd 46.8% / opencode 47.3% /
/// workbuddy 44.1%，与界面数字逐项吻合。
///
/// 记账侧（`src/usage.rs`）不受影响：它吃的是**上游原始** usage，走 OpenAI 分支时
/// 自己按 `in_tok_includes_cache` 处理，不能改成减法（见 `src/server.rs` 翻译点上的注释）。
pub fn anthropic_usage(usage: &Value, in_tok: u64, out_tok: u64) -> Value {
    let cached = usage
        .get("prompt_tokens_details")
        .and_then(|d| d.get("cached_tokens"))
        .and_then(Value::as_u64);
    let mut m = Map::new();
    // 少数上游把 prompt_tokens 报成「不含缓存」，减法会得到负数，sat 到 0 即可。
    let uncached = match cached {
        Some(c) => in_tok.saturating_sub(c),
        None => in_tok,
    };
    m.insert("input_tokens".into(), json!(uncached));
    m.insert("output_tokens".into(), json!(out_tok));
    if let Some(c) = cached {
        m.insert("cache_read_input_tokens".into(), json!(c));
        m.insert("cache_creation_input_tokens".into(), json!(0));
    }
    Value::Object(m)
}

/// OpenAI chat.completion → Anthropic message。
pub fn openai_to_anthropic_message(json_in: &Value, model: &str, fallback_in: u64) -> Value {
    let choice = json_in
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|a| a.first())
        .cloned()
        .unwrap_or_else(|| json!({}));
    let msg = choice.get("message").cloned().unwrap_or_else(|| json!({}));

    let mut content: Vec<Value> = Vec::new();
    if let Some(r) = reasoning_text_of(&msg) {
        content.push(json!({ "type": "thinking", "thinking": r, "signature": "" }));
    }
    if let Some(Value::String(s)) = msg.get("content") {
        if !s.is_empty() {
            content.push(json!({ "type": "text", "text": s }));
        }
    }
    if let Some(calls) = msg.get("tool_calls").and_then(Value::as_array) {
        for call in calls {
            let args = call
                .get("function")
                .and_then(|f| f.get("arguments"))
                .and_then(Value::as_str)
                .unwrap_or("{}");
            let input: Value = serde_json::from_str(args).unwrap_or_else(|_| json!({}));
            content.push(json!({
                "type": "tool_use",
                "id": call.get("id").and_then(Value::as_str).map(str::to_string)
                    .unwrap_or_else(|| format!("call_{}", short_id())),
                "name": call.get("function").and_then(|f| f.get("name")).and_then(Value::as_str).unwrap_or(""),
                "input": input
            }));
        }
    }

    let usage = json_in.get("usage").cloned().unwrap_or_else(|| json!({}));
    let in_tok = usage
        .get("prompt_tokens")
        .and_then(Value::as_u64)
        .filter(|n| *n > 0)
        .unwrap_or(fallback_in);
    let mut joined = String::new();
    for c in content.iter() {
        if let Some(t) = c.get("text").or_else(|| c.get("thinking")).and_then(Value::as_str) {
            joined.push_str(t);
        } else if let Some(i) = c.get("input") {
            joined.push_str(&i.to_string());
        }
    }
    let out_tok = match usage.get("completion_tokens").and_then(Value::as_u64) {
        Some(n) if n > 0 => n,
        _ => estimate_tokens(&joined),
    };


    // ⚠ 有 tool_use 就必须是 tool_use，不能看 finish_reason
    let has_tool = content
        .iter()
        .any(|c| c.get("type").and_then(Value::as_str) == Some("tool_use"));
    let stop_reason = if has_tool {
        "tool_use"
    } else {
        stop_reason_from_finish(choice.get("finish_reason").and_then(Value::as_str))
    };

    json!({
        "id": json_in.get("id").and_then(Value::as_str).map(str::to_string)
            .unwrap_or_else(|| format!("msg_{}", short_id())),
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": if content.is_empty() { json!([{ "type": "text", "text": "" }]) } else { Value::Array(content) },
        "stop_reason": stop_reason,
        "stop_sequence": Value::Null,
        "usage": anthropic_usage(&usage, in_tok, out_tok),
    })
}

pub fn short_id() -> String {
    use rand::Rng;
    let mut rng = rand::thread_rng();
    (0..10)
        .map(|_| {
            let n = rng.gen_range(0..36);
            char::from_digit(n, 36).unwrap()
        })
        .collect()
}

/// 从增量里挑出推理文本，返回空串表示没有（内部复用 `reasoning_text_of`）。
fn reasoning_delta_text(src: &Value) -> String {
    reasoning_text_of(src).unwrap_or_default()
}

/// 一个工具调用分片该落到哪个槽位（对齐 Node `toolCallSlot`）。
///
/// 上游最常见的三种形态：
///   · 带 `index` → 直接用它（同 index = 同一调用的续片）
///   · 带新 `id` 但没 index → 新调用
///   · 既没 index 也没 id → 续写最近那个（`last`），没有任何调用时落到 0
fn tool_call_slot(call: &Value, seen_ids: &mut Vec<String>, last: &mut usize) -> usize {
    if let Some(idx) = call.get("index").and_then(Value::as_u64) {
        return idx as usize;
    }
    let id = call.get("id").and_then(Value::as_str).unwrap_or("").trim();
    if !id.is_empty() {
        if let Some(pos) = seen_ids.iter().position(|s| s == id) {
            *last = pos;
            return pos;
        }
        seen_ids.push(id.to_string());
        *last = seen_ids.len() - 1;
        return *last;
    }
    *last
}

/// 把整条上游 SSE 文本收成一条 `chat.completion`（对齐 Node `aggregateOpenAIStream`）。
///
/// 给定 `saw_done` 是为了区分"上游干净说完"与"被腰斩却看起来正常"：
/// `finish_reason` 与 `[DONE]` 都没出现时返回 `Err(reason)`，调用方据此刻意回 502，
/// 而不是把半截内容包装成 `finish_reason:"stop"` 交付（那是最难发现的静默失败）。
pub fn aggregate_openai_sse(sse_text: &str) -> Result<Value, String> {
    let mut id = String::new();
    let mut model = String::new();
    let mut content = String::new();
    let mut reasoning = String::new();
    let mut finish: Option<String> = None;
    let mut usage: Option<Value> = None;
    let mut saw_done = false;

    // index → 已累积的调用；用 BTreeMap 保证输出顺序稳定
    let mut tool_calls: std::collections::BTreeMap<usize, Value> = std::collections::BTreeMap::new();
    let mut seen_ids: Vec<String> = Vec::new();
    let mut last_slot: usize = 0;

    for line in sse_text.lines() {
        let line = line.trim_end_matches('\r');
        let payload = match line.strip_prefix("data:") {
            Some(rest) => rest.trim(),
            None => continue,
        };
        if payload.is_empty() {
            continue;
        }
        // ⚠ `[DONE]` 必须逐行精确比对，不能在整块文本里 `contains`：
        //   正文里出现字面量 `[DONE]` 会误判"上游说完了"，把真腰斩吞成正常结束。
        if payload == "[DONE]" {
            saw_done = true;
            continue;
        }
        let mut json: Value = match serde_json::from_str(payload) {
            Ok(v) => v,
            Err(_) => continue,
        };
        if let Some(s) = json.get("id").and_then(Value::as_str) {
            id = s.to_string();
        }
        if let Some(s) = json.get("model").and_then(Value::as_str) {
            model = s.to_string();
        }        if let Some(u) = json.get("usage") {
            if !u.is_null() {
                usage = Some(u.clone());
            }
        }
        let choice = json
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|a| a.first())
            .cloned()
            .unwrap_or_else(|| json!({}));
        let delta = choice.get("delta").cloned().unwrap_or_else(|| json!({}));
        if let Some(Value::String(s)) = delta.get("content") {
            content.push_str(s);
        }
        reasoning.push_str(&reasoning_delta_text(&delta));

        if let Some(Value::Array(calls)) = delta.get("tool_calls") {
            for call in calls {
                let idx = tool_call_slot(call, &mut seen_ids, &mut last_slot);
                let entry = tool_calls.entry(idx).or_insert_with(|| {
                    json!({
                        "id": "",
                        "type": "function",
                        "function": { "name": "", "arguments": "" }
                    })
                });
                if let Some(s) = call.get("id").and_then(Value::as_str) {
                    if !s.is_empty() {
                        entry["id"] = json!(s);
                    }
                }
                if let Some(f) = call.get("function") {
                    if let Some(s) = f.get("name").and_then(Value::as_str) {
                        if !s.is_empty() {
                            entry["function"]["name"] = json!(s);
                        }
                    }
                    if let Some(s) = f.get("arguments").and_then(Value::as_str) {
                        let merged = format!(
                            "{}{}",
                            entry["function"]["arguments"].as_str().unwrap_or(""),
                            s
                        );
                        entry["function"]["arguments"] = json!(merged);
                    }
                }
            }
        }
        if let Some(s) = choice.get("finish_reason").and_then(Value::as_str) {
            finish = Some(s.to_string());
        }
    }

    if finish.is_none() && !saw_done {
        return Err(format!(
            "上游响应被中断（未收到 finish_reason 也未收到 [DONE]）—— 已聚合 {} 字符，这条回复不完整，请重试",
            content.chars().count()
        ));
    }

    let mut message = Map::new();
    message.insert("role".into(), json!("assistant"));
    message.insert(
        "content".into(),
        if content.is_empty() && !tool_calls.is_empty() {
            Value::Null
        } else {
            json!(content)
        },
    );
    if !reasoning.is_empty() {
        message.insert("reasoning_content".into(), json!(reasoning));
    }
    if !tool_calls.is_empty() {
        let arr: Vec<Value> = tool_calls
            .into_values()
            .map(|mut t| {
                let id = t.get("id").and_then(Value::as_str).unwrap_or("").to_string();
                if id.is_empty() {
                    t["id"] = json!(format!("call_{}", short_id()));
                }
                t
            })
            .collect();
        message.insert("tool_calls".into(), Value::Array(arr));
    }

    let mut out = Map::new();
    out.insert(
        "id".into(),
        json!(if id.is_empty() {
            format!("chatcmpl-{}", short_id())
        } else {
            id
        }),
    );
    out.insert("object".into(), json!("chat.completion"));
    out.insert(
        "created".into(),
        json!(chrono::Utc::now().timestamp().max(0)),
    );
    out.insert("model".into(), json!(model));
    out.insert(
        "choices".into(),
        json!([{
            "index": 0,
            "message": Value::Object(message),
            "finish_reason": finish.unwrap_or_else(|| "stop".to_string()),
        }]),
    );
    if let Some(u) = usage {
        out.insert("usage".into(), u);
    }
    Ok(Value::Object(out))
}

/// 把 Anthropic SSE 事件文本收成一条 `message`（对齐 Node 的 Anthropic 流聚合）。
///
/// 用于"客户端要非流式、但上游（或本网关翻译层）只能给 SSE"的情况。
/// `usage` 取 `message_start.message.usage` 与 `message_delta.usage` 的合并结果。
pub fn aggregate_anthropic_sse(sse_text: &str) -> Result<Value, String> {
    let mut model = String::new();
    let mut msg_id = String::new();
    let mut stop_reason: Option<String> = None;
    let mut stop_sequence: Value = Value::Null;
    let mut usage = Map::new();
    // index → block 累积器
    let mut blocks: std::collections::BTreeMap<u64, Value> = std::collections::BTreeMap::new();
    let mut json_bufs: std::collections::HashMap<u64, String> = std::collections::HashMap::new();
    let mut saw_message_stop = false;

    for line in sse_text.lines() {
        let line = line.trim_end_matches('\r');
        let payload = match line.strip_prefix("data:") {
            Some(rest) => rest.trim(),
            None => continue,
        };
        if payload.is_empty() || payload == "[DONE]" {
            continue;
        }
        let ev: Value = match serde_json::from_str(payload) {
            Ok(v) => v,
            Err(_) => continue,
        };
        match ev.get("type").and_then(Value::as_str).unwrap_or("") {
            "message_start" => {
                if let Some(m) = ev.get("message") {
                    if let Some(s) = m.get("model").and_then(Value::as_str) {
                        model = s.to_string();
                    }
                    if let Some(s) = m.get("id").and_then(Value::as_str) {
                        msg_id = s.to_string();
                    }
                    if let Some(Value::Object(u)) = m.get("usage") {
                        for (k, v) in u {
                            usage.insert(k.clone(), v.clone());
                        }
                    }
                }
            }
            "content_block_start" => {
                let idx = ev.get("index").and_then(Value::as_u64).unwrap_or(0);
                if let Some(cb) = ev.get("content_block") {
                    blocks.insert(idx, cb.clone());
                }
            }
            "content_block_delta" => {
                let idx = ev.get("index").and_then(Value::as_u64).unwrap_or(0);
                let delta = ev.get("delta").cloned().unwrap_or_else(|| json!({}));
                let entry = blocks.entry(idx).or_insert_with(|| json!({"type":"text","text":""}));
                match delta.get("type").and_then(Value::as_str).unwrap_or("") {
                    "text_delta" => {
                        let add = delta.get("text").and_then(Value::as_str).unwrap_or("");
                        let merged = format!("{}{}", entry["text"].as_str().unwrap_or(""), add);
                        entry["text"] = json!(merged);
                    }
                    "thinking_delta" => {
                        let add = delta.get("thinking").and_then(Value::as_str).unwrap_or("");
                        let merged =
                            format!("{}{}", entry["thinking"].as_str().unwrap_or(""), add);
                        entry["thinking"] = json!(merged);
                    }
                    "input_json_delta" => {
                        let add = delta
                            .get("partial_json")
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        json_bufs.entry(idx).or_default().push_str(add);
                    }
                    "signature_delta" => {
                        let add = delta.get("signature").and_then(Value::as_str).unwrap_or("");
                        if !add.is_empty() {
                            entry["signature"] = json!(add);
                        }
                    }
                    _ => {}
                }
            }
            "message_delta" => {
                if let Some(d) = ev.get("delta") {
                    if let Some(s) = d.get("stop_reason").and_then(Value::as_str) {
                        stop_reason = Some(s.to_string());
                    }
                    if let Some(s) = d.get("stop_sequence") {
                        if !s.is_null() {
                            stop_sequence = s.clone();
                        }
                    }
                }
                if let Some(Value::Object(u)) = ev.get("usage") {
                    for (k, v) in u {
                        usage.insert(k.clone(), v.clone());
                    }
                }
            }
            "message_stop" => saw_message_stop = true,
            _ => {}
        }
    }

    if !saw_message_stop && stop_reason.is_none() {
        return Err("上游 Anthropic 流被中断（未收到 message_stop 也未收到 stop_reason）—— 这条回复不完整，请重试".to_string());
    }

    for (idx, buf) in json_bufs {
        if let Some(entry) = blocks.get_mut(&idx) {
            if !buf.trim().is_empty() {
                let input: Value = serde_json::from_str(&buf).unwrap_or_else(|_| json!({}));
                entry["input"] = input;
            }
        }
    }

    let mut content: Vec<Value> = blocks.into_values().collect();
    content.retain(|b| {
        b.get("type").and_then(Value::as_str) != Some("text")
            || b.get("text").and_then(Value::as_str).map(|s| !s.is_empty()).unwrap_or(true)
    });
    if content.is_empty() {
        content.push(json!({"type": "text", "text": ""}));
    }
    if !usage.contains_key("input_tokens") {
        usage.insert("input_tokens".into(), json!(0));
    }
    if !usage.contains_key("output_tokens") {
        usage.insert("output_tokens".into(), json!(0));
    }
    Ok(json!({
        "id": if msg_id.is_empty() { format!("msg_{}", short_id()) } else { msg_id },
        "type": "message",
        "role": "assistant",
        "model": model,
        "content": Value::Array(content),
        "stop_reason": stop_reason.unwrap_or_else(|| "end_turn".to_string()),
        "stop_sequence": stop_sequence,
        "usage": Value::Object(usage),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sys_string_and_blocks() {
        let b = json!({"system": "hi"});
        assert_eq!(system_text(&b), "hi");
        let b = json!({"system": [{"type":"text","text":"a"},{"type":"text","text":"b"}]});
        assert_eq!(system_text(&b), "ab");
    }

    #[test]
    fn estimate_tokens_weights_cjk_and_ascii() {
        // 纯 ASCII：4 字符 1 token
        assert_eq!(estimate_tokens("abcdefgh"), 2);
        // 纯中文：1 字符 1 token（实测 1.43 字符/token，这里偏保守）
        assert_eq!(estimate_tokens("一二三四五"), 5);
        // 混排：8 ASCII(=2) + 10 CJK(=10) = 12
        assert_eq!(estimate_tokens("abcdefgh一二三四五六七八九十"), 12);
        assert_eq!(estimate_tokens(""), 0);
    }

    #[test]
    fn tool_use_becomes_tool_calls() {
        let body = json!({
            "model": "m",
            "max_tokens": 100,
            "messages": [
                {"role":"assistant","content":[
                    {"type":"text","text":"calling"},
                    {"type":"tool_use","id":"t1","name":"read","input":{"p":"a.txt"}}
                ]}
            ]
        });
        let out = anthropic_to_openai_request(&body).unwrap();
        let m = &out["messages"][0];
        assert_eq!(m["tool_calls"][0]["id"], "t1");
        assert_eq!(m["tool_calls"][0]["function"]["name"], "read");
        assert_eq!(m["tool_calls"][0]["function"]["arguments"], r#"{"p":"a.txt"}"#);
        assert_eq!(out["max_tokens"], 100);
    }

    #[test]
    fn empty_tool_name_dropped_with_result() {
        let body = json!({
            "model":"m","max_tokens":1,
            "messages":[
                {"role":"assistant","content":[{"type":"tool_use","id":"bad","name":"","input":{}}]},
                {"role":"user","content":[{"type":"tool_result","tool_use_id":"bad","content":"x"}]}
            ]
        });
        let out = anthropic_to_openai_request(&body).unwrap();
        assert_eq!(out["messages"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn tool_result_with_error_prefix() {
        let body = json!({
            "model":"m","max_tokens":1,
            "messages":[
                {"role":"assistant","content":[{"type":"tool_use","id":"t1","name":"read","input":{}}]},
                {"role":"user","content":[{"type":"tool_result","tool_use_id":"t1","is_error":true,"content":"boom"}]}
            ]
        });
        let out = anthropic_to_openai_request(&body).unwrap();
        let msgs = out["messages"].as_array().unwrap();
        assert_eq!(msgs[1]["role"], "tool");
        assert_eq!(msgs[1]["content"], "[tool_error] boom");
    }

    #[test]
    fn tool_choice_mapping() {
        let body = json!({"model":"m","max_tokens":1,"messages":[],"tool_choice":{"type":"any"}});
        assert_eq!(anthropic_to_openai_request(&body).unwrap()["tool_choice"], "required");
        let body = json!({"model":"m","max_tokens":1,"messages":[],"tool_choice":{"type":"tool","name":"x"}});
        assert_eq!(
            anthropic_to_openai_request(&body).unwrap()["tool_choice"]["function"]["name"],
            "x"
        );
    }

    #[test]
    fn response_tool_calls_force_tool_use_stop() {
        let oa = json!({
            "id":"c1",
            "choices":[{"message":{"content":"","tool_calls":[{"id":"t1","function":{"name":"read","arguments":"{\"a\":1}"}}]},"finish_reason":"stop"}],
            "usage":{"prompt_tokens":10,"completion_tokens":5}
        });
        let a = openai_to_anthropic_message(&oa, "m", 0);
        assert_eq!(a["stop_reason"], "tool_use");
        assert_eq!(a["content"][0]["type"], "tool_use");
        assert_eq!(a["usage"]["input_tokens"], 10);
    }

    #[test]
    fn length_finish_maps_to_max_tokens() {
        let oa = json!({"choices":[{"message":{"content":"x"},"finish_reason":"length"}],"usage":{"prompt_tokens":1,"completion_tokens":1}});
        assert_eq!(openai_to_anthropic_message(&oa, "m", 0)["stop_reason"], "max_tokens");
    }

    #[test]
    fn cached_tokens_surface_as_cache_read() {
        let oa = json!({
            "choices":[{"message":{"content":"x"},"finish_reason":"stop"}],
            "usage":{"prompt_tokens":100,"completion_tokens":2,"prompt_tokens_details":{"cached_tokens":80}}
        });
        let a = openai_to_anthropic_message(&oa, "m", 0);
        assert_eq!(a["usage"]["cache_read_input_tokens"], 80);
        // Anthropic 的 input_tokens 不含缓存，三段相加必须回到上游 prompt_tokens。
        assert_eq!(a["usage"]["input_tokens"], 20);
        assert_eq!(a["usage"]["cache_creation_input_tokens"], 0);
        assert_eq!(
            a["usage"]["input_tokens"].as_u64().unwrap()
                + a["usage"]["cache_read_input_tokens"].as_u64().unwrap()
                + a["usage"]["cache_creation_input_tokens"].as_u64().unwrap(),
            100
        );
    }

    /// 上游把 prompt_tokens 报得比 cached_tokens 还小（不合规但真实存在）时不许下溢成
    /// 天文数字 —— `saturating_sub` 的护栏，否则界面会显示 -80 或 u64 环绕值。
    #[test]
    fn cached_tokens_larger_than_prompt_does_not_underflow() {
        let usage = json!({"prompt_tokens": 10, "completion_tokens": 1, "prompt_tokens_details": {"cached_tokens": 80}});
        let u = anthropic_usage(&usage, 10, 1);
        assert_eq!(u["input_tokens"], 0);
        assert_eq!(u["cache_read_input_tokens"], 80);
    }

    /// 没有缓存字段时 input_tokens 保持上游原值（不能因为减法逻辑把普通请求也改了）。
    #[test]
    fn no_cache_details_keeps_prompt_tokens() {
        let usage = json!({"prompt_tokens": 1234, "completion_tokens": 5});
        let u = anthropic_usage(&usage, 1234, 5);
        assert_eq!(u["input_tokens"], 1234);
        assert!(u.get("cache_read_input_tokens").is_none());
    }

    #[test]
    fn aggregate_openai_sse_basic() {
        let sse = concat!(
            "data: {\"id\":\"c1\",\"model\":\"freebuff/m\",\"choices\":[{\"index\":0,\"delta\":{\"role\":\"assistant\",\"content\":\"He\"}}]}\n\n",
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"llo\"}}]}\n\n",
            "data: {\"choices\":[{\"index\":0,\"delta\":{},\"finish_reason\":\"stop\"}],\"usage\":{\"prompt_tokens\":7,\"completion_tokens\":2}}\n\n",
            "data: [DONE]\n\n"
        );
        let v = aggregate_openai_sse(sse).unwrap();
        assert_eq!(v["choices"][0]["message"]["content"], "Hello");
        assert_eq!(v["choices"][0]["finish_reason"], "stop");
        assert_eq!(v["id"], "c1");
        assert_eq!(v["usage"]["prompt_tokens"], 7);
        assert_eq!(v["object"], "chat.completion");
    }

    /// `[DONE]` 落在首段、且上游不发 `finish_reason` —— 短流最常见的形态。
    /// 旧式实现在这里会误判"腰斩"→ 502；本实现必须聚合成功。
    #[test]
    fn aggregate_openai_sse_done_only_short_stream() {
        let sse = concat!(
            "data: {\"id\":\"c2\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"ok\"}}]}\n\n",
            "data: [DONE]\n\n"
        );
        let v = aggregate_openai_sse(sse).unwrap();
        assert_eq!(v["choices"][0]["message"]["content"], "ok");
        // 没有 finish_reason 时兜底 stop（因为已见到 [DONE]）
        assert_eq!(v["choices"][0]["finish_reason"], "stop");
    }

    #[test]
    fn aggregate_openai_sse_truncated_is_error() {
        let sse = "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"half\"}}]}\n\n";
        let err = aggregate_openai_sse(sse).unwrap_err();
        assert!(err.contains("未收到 finish_reason"));
        // 报错里必须带上"已聚合多少"，否则用户无从判断拿到的是不是半截
        assert!(err.contains("已聚合 4 字符"));
    }

    /// 正文里出现字面量 `[DONE]` 不得被当成结束信号。
    #[test]
    fn aggregate_openai_sse_literal_done_in_content() {
        let sse = concat!(
            "data: {\"choices\":[{\"index\":0,\"delta\":{\"content\":\"a [DONE] b\"}}]}\n\n"
        );
        assert!(aggregate_openai_sse(sse).is_err());
    }

    #[test]
    fn aggregate_openai_sse_tool_calls_by_index() {
        let sse = concat!(
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"id\":\"call_a\",\"function\":{\"name\":\"read\",\"arguments\":\"{\\\"p\\\":\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":0,\"function\":{\"arguments\":\"\\\"a.txt\\\"}\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"index\":1,\"id\":\"call_b\",\"function\":{\"name\":\"glob\",\"arguments\":\"{}\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n",
            "data: [DONE]\n\n"
        );
        let v = aggregate_openai_sse(sse).unwrap();
        let msg = &v["choices"][0]["message"];
        assert!(msg["content"].is_null());
        let calls = msg["tool_calls"].as_array().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0]["id"], "call_a");
        assert_eq!(calls[0]["function"]["name"], "read");
        assert_eq!(calls[0]["function"]["arguments"], r#"{"p":"a.txt"}"#);
        assert_eq!(calls[1]["id"], "call_b");
        assert_eq!(calls[1]["function"]["name"], "glob");
        assert_eq!(v["choices"][0]["finish_reason"], "tool_calls");
    }

    /// 缺 index 也缺 id 的续片要落到上一个槽位，而不是一律 0。
    #[test]
    fn aggregate_openai_sse_tool_call_no_index() {
        let sse = concat!(
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"id\":\"call_x\",\"function\":{\"name\":\"read\",\"arguments\":\"{}\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"tool_calls\":[{\"id\":\"call_y\",\"function\":{\"name\":\"glob\",\"arguments\":\"{}\"}}]}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{},\"finish_reason\":\"tool_calls\"}]}\n\n",
            "data: [DONE]\n\n"
        );
        let v = aggregate_openai_sse(sse).unwrap();
        let calls = v["choices"][0]["message"]["tool_calls"].as_array().unwrap();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0]["id"], "call_x");
        assert_eq!(calls[1]["id"], "call_y");
    }

    #[test]
    fn aggregate_openai_sse_reasoning() {
        let sse = concat!(
            "data: {\"choices\":[{\"delta\":{\"reasoning_content\":\"think \"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"reasoning\":\"more\"}}]}\n\n",
            "data: {\"choices\":[{\"delta\":{\"content\":\"ans\"},\"finish_reason\":\"stop\"}]}\n\n",
            "data: [DONE]\n\n"
        );
        let v = aggregate_openai_sse(sse).unwrap();
        let msg = &v["choices"][0]["message"];
        assert_eq!(msg["content"], "ans");
        assert_eq!(msg["reasoning_content"], "think more");
    }

    #[test]
    fn aggregate_anthropic_sse_basic() {
        let sse = concat!(
            "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_1\",\"model\":\"deepseek-v4.1-flash\",\"usage\":{\"input_tokens\":11,\"output_tokens\":1}}}\n\n",
            "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"text\",\"text\":\"\"}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"MOCK-\"}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"OK\"}}\n\n",
            "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":3}}\n\n",
            "data: {\"type\":\"message_stop\"}\n\n"
        );
        let v = aggregate_anthropic_sse(sse).unwrap();
        assert_eq!(v["type"], "message");
        assert_eq!(v["id"], "msg_1");
        assert_eq!(v["model"], "deepseek-v4.1-flash");
        assert_eq!(v["content"][0]["type"], "text");
        assert_eq!(v["content"][0]["text"], "MOCK-OK");
        assert_eq!(v["stop_reason"], "end_turn");
        assert_eq!(v["usage"]["input_tokens"], 11);
        assert_eq!(v["usage"]["output_tokens"], 3);
    }

    #[test]
    fn aggregate_anthropic_sse_tool_use_partial_json() {
        let sse = concat!(
            "data: {\"type\":\"message_start\",\"message\":{\"id\":\"msg_2\",\"model\":\"m\",\"usage\":{\"input_tokens\":5}}}\n\n",
            "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"tu1\",\"name\":\"read\",\"input\":{}}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"p\\\":\"}}\n\n",
            "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"\\\"a.txt\\\"}\"}}\n\n",
            "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":9}}\n\n",
            "data: {\"type\":\"message_stop\"}\n\n"
        );
        let v = aggregate_anthropic_sse(sse).unwrap();
        assert_eq!(v["content"][0]["type"], "tool_use");
        assert_eq!(v["content"][0]["name"], "read");
        assert_eq!(v["content"][0]["input"]["p"], "a.txt");
        assert_eq!(v["stop_reason"], "tool_use");
        assert_eq!(v["usage"]["output_tokens"], 9);
    }

    #[test]
    fn aggregate_anthropic_sse_truncated_is_error() {
        let sse = "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"x\"}}\n\n";
        assert!(aggregate_anthropic_sse(sse).is_err());
    }
}
