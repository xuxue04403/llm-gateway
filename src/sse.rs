//! OpenAI SSE 流 → Anthropic SSE 流。
//!
//! 对齐 Node 版 `sseWrite` 那组事件：message_start → content_block_start →
//! content_block_delta* → content_block_stop → message_delta → message_stop。

use serde_json::{json, Value};

/// 流式翻译器的状态机。
pub struct AnthropicStream {
    pub model: String,
    started: bool,
    /// 当前打开的块索引（thinking / text / tool_use 各占一个）
    pub next_index: u64,
    pub text_index: Option<u64>,
    pub thinking_index: Option<u64>,
    /// tool_calls 的 index → 块索引
    pub tool_blocks: Vec<(u64, u64, String)>, // (openai index, anthropic index, tool id)
    pub finished: bool,
    pub stop_reason: &'static str,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read: u64,
    /// 上游**是否真的报过** `usage.completion_tokens`。没报就是 0，不是"0 个 token"——
    /// 收尾时要按实际吐出的字符数估一个，否则客户端拿 0 当分子算出 tps = 0.0。
    usage_seen: bool,
    /// 实际吐给客户端的正文 + 推理字符数（估算兜底用）
    emitted_chars: usize,
    /// 其中非 ASCII 的字符数（中文约 1 字符/token，见 `estimate_tokens`）
    emitted_cjk: usize,
    /// 首包是否已经发过 message_start
    pub id: String,
}

impl AnthropicStream {
    pub fn new(model: &str) -> Self {
        Self {
            model: model.to_string(),
            started: false,
            next_index: 0,
            text_index: None,
            thinking_index: None,
            tool_blocks: Vec::new(),
            finished: false,
            stop_reason: "end_turn",
            input_tokens: 0,
            output_tokens: 0,
            cache_read: 0,
            usage_seen: false,
            emitted_chars: 0,
            emitted_cjk: 0,
            id: format!("msg_{}", crate::translate::short_id()),
        }
    }

    fn ev(type_: &str, payload: Value) -> String {
        format!("event: {type_}\ndata: {payload}\n\n")
    }

    /// 上游首个 chunk 到达时发 message_start。
    fn ensure_started(&mut self) -> Option<String> {
        if self.started {
            return None;
        }
        self.started = true;
        Some(Self::ev(
            "message_start",
            json!({
                "type": "message_start",
                "message": {
                    "id": self.id,
                    "type": "message",
                    "role": "assistant",
                    "model": self.model,
                    "content": [],
                    "stop_reason": Value::Null,
                    "stop_sequence": Value::Null,
                    "usage": { "input_tokens": 0, "output_tokens": 0 }
                }
            }),
        ))
    }

    /// 把一个 OpenAI chunk 翻译成若干 Anthropic SSE 事件。
    pub fn push(&mut self, chunk: &Value) -> String {
        let mut out = String::new();
        if let Some(s) = self.ensure_started() {
            out.push_str(&s);
        }

        if let Some(usage) = chunk.get("usage") {
            if let Some(n) = usage.get("prompt_tokens").and_then(Value::as_u64) {
                if n > 0 {
                    self.input_tokens = n;
                }
            }
            if let Some(n) = usage.get("completion_tokens").and_then(Value::as_u64) {
                if n > 0 {
                    self.output_tokens = n;
                    self.usage_seen = true;
                }
            }
            if let Some(n) = usage
                .get("prompt_tokens_details")
                .and_then(|d| d.get("cached_tokens"))
                .and_then(Value::as_u64)
            {
                self.cache_read = n;
            }
        }

        let choice = chunk
            .get("choices")
            .and_then(Value::as_array)
            .and_then(|a| a.first());
        let Some(choice) = choice else {
            return out;
        };
        let delta = choice.get("delta").cloned().unwrap_or_else(|| json!({}));

        // 推理文本 → thinking 块
        for k in ["reasoning_content", "reasoning"] {
            if let Some(Value::String(s)) = delta.get(k) {
                if !s.is_empty() {
                    self.emitted_chars += s.chars().count();
                    self.emitted_cjk += s.chars().filter(|c| !c.is_ascii()).count();
                    if let Some(idx) = self.thinking_index {
                        out.push_str(&Self::ev(
                            "content_block_delta",
                            json!({
                                "type": "content_block_delta",
                                "index": idx,
                                "delta": { "type": "thinking_delta", "thinking": s }
                            }),
                        ));
                    } else {
                        let idx = self.next_index;
                        self.next_index += 1;
                        self.thinking_index = Some(idx);
                        out.push_str(&Self::ev(
                            "content_block_start",
                            json!({
                                "type": "content_block_start",
                                "index": idx,
                                "content_block": { "type": "thinking", "thinking": "", "signature": "" }
                            }),
                        ));
                        out.push_str(&Self::ev(
                            "content_block_delta",
                            json!({
                                "type": "content_block_delta",
                                "index": idx,
                                "delta": { "type": "thinking_delta", "thinking": s }
                            }),
                        ));
                    }
                }
            }
        }

        // 正文 → text 块
        if let Some(Value::String(s)) = delta.get("content") {
            if !s.is_empty() {
                self.emitted_chars += s.chars().count();
                self.emitted_cjk += s.chars().filter(|c| !c.is_ascii()).count();
                if let Some(idx) = self.text_index {
                    out.push_str(&Self::ev(
                        "content_block_delta",
                        json!({
                            "type": "content_block_delta",
                            "index": idx,
                            "delta": { "type": "text_delta", "text": s }
                        }),
                    ));
                } else {
                    let idx = self.next_index;
                    self.next_index += 1;
                    self.text_index = Some(idx);
                    out.push_str(&Self::ev(
                        "content_block_start",
                        json!({
                            "type": "content_block_start",
                            "index": idx,
                            "content_block": { "type": "text", "text": "" }
                        }),
                    ));
                    out.push_str(&Self::ev(
                        "content_block_delta",
                        json!({
                            "type": "content_block_delta",
                            "index": idx,
                            "delta": { "type": "text_delta", "text": s }
                        }),
                    ));
                }
            }
        }

        // 工具调用 → tool_use 块
        if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
            for call in calls {
                let oa_idx = call.get("index").and_then(Value::as_u64).unwrap_or(0);
                let existing = self.tool_blocks.iter().find(|(i, _, _)| *i == oa_idx).cloned();

                match existing {
                    None => {
                        let id = call
                            .get("id")
                            .and_then(Value::as_str)
                            .map(str::to_string)
                            .unwrap_or_else(|| format!("call_{}", crate::translate::short_id()));
                        let name = call
                            .get("function")
                            .and_then(|f| f.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or("");
                        let idx = self.next_index;
                        self.next_index += 1;
                        self.tool_blocks.push((oa_idx, idx, id.clone()));
                        out.push_str(&Self::ev(
                            "content_block_start",
                            json!({
                                "type": "content_block_start",
                                "index": idx,
                                "content_block": { "type": "tool_use", "id": id, "name": name, "input": {} }
                            }),
                        ));
                        if let Some(args) = call
                            .get("function")
                            .and_then(|f| f.get("arguments"))
                            .and_then(Value::as_str)
                        {
                            if !args.is_empty() {
                                out.push_str(&Self::ev(
                                    "content_block_delta",
                                    json!({
                                        "type": "content_block_delta",
                                        "index": idx,
                                        "delta": { "type": "input_json_delta", "partial_json": args }
                                    }),
                                ));
                            }
                        }
                        self.stop_reason = "tool_use";
                    }
                    Some((_, idx, _)) => {
                        if let Some(args) = call
                            .get("function")
                            .and_then(|f| f.get("arguments"))
                            .and_then(Value::as_str)
                        {
                            if !args.is_empty() {
                                out.push_str(&Self::ev(
                                    "content_block_delta",
                                    json!({
                                        "type": "content_block_delta",
                                        "index": idx,
                                        "delta": { "type": "input_json_delta", "partial_json": args }
                                    }),
                                ));
                            }
                        }
                        self.stop_reason = "tool_use";
                    }
                }
            }
        }

        // WorkBuddy 每帧都带 `"finish_reason": ""`（空串，表示"还没结束"）。
        // 这里必须判非空：`Some("")` 会让第一帧就收尾，客户端会看到
        // message_delta/message_stop 跑到 content_block 前面的错乱顺序。
        //
        // ⚠ 这里**只记停止原因，不立刻收尾**。OpenAI 的流把 `finish_reason` 放在倒数
        // 第二个分片，真正的 `usage`（`prompt_tokens` / `cached_tokens`）在那之后的
        // 独立分片里（`choices: []`）才到 —— 边到边就 `finish()` 的话，`message_delta`
        // 里的 usage 永远是 0/0，客户端算缓存命中率时分母只有缓存项、或者干脆 0，
        // 界面就显示成「缓存命中 0%」。实测 amd/glm-5.3-flash 流式：日志 `cache=3584`
        // 而客户端收到 `input_tokens:0`，就是这个坑。
        // 收尾统一交给 `[DONE]` 或流自然结束（`src/server.rs` 两处都调 `tr.finish()`）。
        if let Some(fr) = choice.get("finish_reason").and_then(Value::as_str) {
            if !fr.is_empty() {
                if !self.tool_blocks.is_empty() {
                    self.stop_reason = "tool_use";
                } else {
                    self.stop_reason = crate::translate::stop_reason_from_finish(Some(fr));
                }
            }
        }

        out
    }

    /// 收尾：关块 + message_delta + message_stop。可重复调用（只生效一次）。
    pub fn finish(&mut self) -> String {
        if self.finished {
            return String::new();
        }
        self.finished = true;
        let mut out = String::new();
        if let Some(s) = self.ensure_started() {
            out.push_str(&s);
        }
        for idx in [self.thinking_index, self.text_index]
            .into_iter()
            .flatten()
            .chain(self.tool_blocks.iter().map(|(_, i, _)| *i))
        {
            out.push_str(&Self::ev(
                "content_block_stop",
                json!({ "type": "content_block_stop", "index": idx }),
            ));
        }
        // 与 `translate::anthropic_usage` 同一个坑：`self.input_tokens` 取的是上游
        // `prompt_tokens`（OpenAI 语义，**含**缓存），而 Anthropic 的 `input_tokens`
        // 语义是**不含**缓存。不减就会让客户端按 `input + cache_read` 相加时分母双计，
        // 缓存命中率被腰斩（实测界面 40–46% vs 真实 88–93%）。
        let uncached_in = self.input_tokens.saturating_sub(self.cache_read);
        // 上游没报 `completion_tokens`（部分中转只在 include_usage 时给，给了也不一定
        // 放在最后一帧）→ 按已吐出的字符数估一个。宁可估准 ±15%，也别报 0：
        // 客户端 tps = 输出 token 数 / 生成秒数，分子为 0 时界面直接显示 0.0 tok/s。
        //
        // 用 `emitted_cjk` 而不是只靠 `emitted_chars`：中文约 1.43 字符/token、
        // 英文约 4.85 字符/token，只按 ASCII 长度算会低估中文 3 倍。
        if !self.usage_seen && self.emitted_chars > 0 {
            let ascii = (self.emitted_chars - self.emitted_cjk) as f64;
            let est = (ascii / 4.0 + self.emitted_cjk as f64).ceil() as u64;
            self.output_tokens = est.max(1);
        }
        let mut usage = json!({
            "input_tokens": uncached_in,
            "output_tokens": self.output_tokens,
        });
        if self.cache_read > 0 {
            usage["cache_read_input_tokens"] = json!(self.cache_read);
            usage["cache_creation_input_tokens"] = json!(0);
        }
        out.push_str(&Self::ev(
            "message_delta",
            json!({
                "type": "message_delta",
                "delta": { "stop_reason": self.stop_reason, "stop_sequence": Value::Null },
                "usage": usage
            }),
        ));
        out.push_str(&Self::ev(
            "message_stop",
            json!({ "type": "message_stop" }),
        ));
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn chunk(v: Value) -> String {
        v.to_string()
    }

    #[test]
    fn text_stream_sequence() {
        let mut s = AnthropicStream::new("m");
        let a = s.push(&serde_json::from_str(&chunk(json!({
            "choices":[{"delta":{"content":"He"}}]
        }))).unwrap());
        assert!(a.contains("event: message_start"));
        assert!(a.contains("content_block_start"));
        assert!(a.contains("text_delta"));
        let b = s.push(&serde_json::from_str(&chunk(json!({
            "choices":[{"delta":{"content":"llo"},"finish_reason":"stop"}]
        }))).unwrap());
        // finish_reason 分片**不收尾** —— 只收下剩余 delta 与停止原因。
        assert!(b.contains("text_delta"));
        assert!(!b.contains("message_stop"), "finish_reason 不应立刻收尾");
        // 收尾由 [DONE] / 流结束触发，此时 usage 已到。
        let c = s.finish();
        assert!(c.contains("content_block_stop"));
        assert!(c.contains("message_delta"));
        assert!(c.contains("message_stop"));
        assert!(c.contains("\"stop_reason\":\"end_turn\""));
    }

    /// usage 分片在 finish_reason **之后**才到（OpenAI 带 `include_usage` 的标准顺序：
    /// 倒数第二片 finish_reason，最后一片 `choices: []` + usage）。
    /// 收尾若提前到 finish_reason，message_delta 里的 usage 必然是 0/0 —— 实测
    /// 界面缓存命中率因此显示 0%。这条用例把顺序钉死。
    #[test]
    fn usage_arriving_after_finish_reason_is_reported() {
        let mut s = AnthropicStream::new("m");
        s.push(&serde_json::from_str(&chunk(json!({
            "choices":[{"delta":{"content":"hi"},"finish_reason":null}]
        }))).unwrap());
        s.push(&serde_json::from_str(&chunk(json!({
            "choices":[{"delta":{},"finish_reason":"stop"}]
        }))).unwrap());
        let usage_chunk = s.push(&serde_json::from_str(&chunk(json!({
            "choices":[],
            "usage":{"prompt_tokens":3820,"completion_tokens":16,
                     "prompt_tokens_details":{"cached_tokens":3584}}
        }))).unwrap());
        assert!(usage_chunk.is_empty(), "纯 usage 分片不该吐事件");
        let tail = s.finish();
        let delta = tail
            .lines()
            .filter_map(|l| l.strip_prefix("data: "))
            .filter_map(|d| serde_json::from_str::<Value>(d).ok())
            .find(|v| v["type"] == "message_delta")
            .expect("message_delta 缺失");
        assert_eq!(delta["usage"]["input_tokens"], 236, "3820 - 3584");
        assert_eq!(delta["usage"]["cache_read_input_tokens"], 3584);
        assert_eq!(delta["usage"]["output_tokens"], 16);
    }

    /// 上游整条流都没报 `completion_tokens` → 必须按实际吐出的字符数估一个。
    /// 报 0 的后果：客户端 tps = 输出 token / 生成秒数，分子 0 → 界面显示 0.0 tok/s。
    #[test]
    fn missing_stream_usage_is_estimated_from_output() {
        let mut s = AnthropicStream::new("m");
        // 20 个中文字符 + 20 个英文字符
        s.push(&serde_json::from_str(&chunk(json!({
            "choices":[{"delta":{"content":"一二三四五六七八九十一二三四五六七八九十"}}]
        }))).unwrap());
        s.push(&serde_json::from_str(&chunk(json!({
            "choices":[{"delta":{"content":"abcdefghijabcdefghij"},"finish_reason":"stop"}]
        }))).unwrap());
        let delta = s
            .finish()
            .lines()
            .filter_map(|l| l.strip_prefix("data: "))
            .filter_map(|d| serde_json::from_str::<Value>(d).ok())
            .find(|v| v["type"] == "message_delta")
            .expect("message_delta 缺失");
        // 20 个中文(=20) + 20 个 ASCII(=5) = 25
        assert_eq!(delta["usage"]["output_tokens"], 25, "中文按 1 字符 1 token、ASCII 按 4:1");
    }

    /// 中文按 1 字符 1 token 估（实测 1.43 字符/token），不能套 ASCII 的 4:1。
    #[test]
    fn missing_stream_usage_weights_cjk() {
        let mut s = AnthropicStream::new("m");
        s.push(&serde_json::from_str(&chunk(json!({
            "choices":[{"delta":{"content":"一二三四五六七八九十"}}]
        }))).unwrap());
        let delta = s
            .finish()
            .lines()
            .filter_map(|l| l.strip_prefix("data: "))
            .filter_map(|d| serde_json::from_str::<Value>(d).ok())
            .find(|v| v["type"] == "message_delta")
            .expect("message_delta 缺失");
        assert_eq!(delta["usage"]["output_tokens"], 10, "10 个中文 ≈ 10 token，不是 3");
    }

    #[test]
    fn report_usage_wins_over_estimate() {
        let mut s = AnthropicStream::new("m");
        s.push(&serde_json::from_str(&chunk(json!({
            "choices":[{"delta":{"content":"hi"}}]
        }))).unwrap());
        s.push(&serde_json::from_str(&chunk(json!({
            "choices":[],"usage":{"prompt_tokens":10,"completion_tokens":300}
        }))).unwrap());
        let delta = s
            .finish()
            .lines()
            .filter_map(|l| l.strip_prefix("data: "))
            .filter_map(|d| serde_json::from_str::<Value>(d).ok())
            .find(|v| v["type"] == "message_delta")
            .expect("message_delta 缺失");
        assert_eq!(delta["usage"]["output_tokens"], 300, "上游报了就用上游的");
    }

    #[test]
    fn tool_calls_produce_tool_use_blocks() {
        let mut s = AnthropicStream::new("m");
        let out = s.push(&serde_json::from_str(&chunk(json!({
            "choices":[{"delta":{"tool_calls":[{"index":0,"id":"t1","function":{"name":"read","arguments":"{\"p\":1}"}}]},"finish_reason":"tool_calls"}]
        }))).unwrap());
        assert!(out.contains("tool_use"));
        assert!(out.contains("input_json_delta"));
        // 停止原因在 finish_reason 上记下，事件留给 finish() 发。
        let tail = s.finish();
        assert!(tail.contains("\"stop_reason\":\"tool_use\""));
    }

    #[test]
    fn finish_is_idempotent() {
        let mut s = AnthropicStream::new("m");
        s.push(&serde_json::from_str(&chunk(json!({"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}]}))).unwrap());
        assert!(!s.finish().is_empty());
        assert!(s.finish().is_empty(), "重复 finish 只生效一次");
    }

    /// WorkBuddy 的每帧都带 `"finish_reason": ""`。空串是"还没结束"，
    /// 不能当收尾信号，否则 message_delta/message_stop 会跑到正文前面。
    #[test]
    fn empty_finish_reason_keeps_stream_open() {
        let mut s = AnthropicStream::new("m");
        let a = s.push(&serde_json::from_str(&chunk(json!({
            "choices":[{"delta":{"content":""},"finish_reason":""}]
        }))).unwrap());
        assert!(a.contains("message_start"));
        assert!(!a.contains("message_stop"), "空 finish_reason 不应收尾");

        let b = s.push(&serde_json::from_str(&chunk(json!({
            "choices":[{"delta":{"content":"Hi"},"finish_reason":""}]
        }))).unwrap());
        assert!(b.contains("text_delta"));
        assert!(!b.contains("message_stop"));

        let c = s.push(&serde_json::from_str(&chunk(json!({
            "choices":[{"delta":{"content":""},"finish_reason":"stop"}]
        }))).unwrap());
        assert!(!c.contains("message_stop"), "收尾留给 finish()");
        let d = s.finish();
        assert!(d.contains("content_block_stop"));
        assert!(d.contains("message_stop"));
        assert!(d.contains("\"stop_reason\":\"end_turn\""));
    }
}
