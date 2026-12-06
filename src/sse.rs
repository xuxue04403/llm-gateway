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
        if let Some(fr) = choice.get("finish_reason").and_then(Value::as_str) {
            if !fr.is_empty() {
                if !self.tool_blocks.is_empty() {
                    self.stop_reason = "tool_use";
                } else {
                    self.stop_reason = crate::translate::stop_reason_from_finish(Some(fr));
                }
                out.push_str(&self.finish());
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
        let mut usage = json!({
            "input_tokens": self.input_tokens,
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
        assert!(b.contains("content_block_stop"));
        assert!(b.contains("message_delta"));
        assert!(b.contains("message_stop"));
        assert!(b.contains("\"stop_reason\":\"end_turn\""));
    }

    #[test]
    fn tool_calls_produce_tool_use_blocks() {
        let mut s = AnthropicStream::new("m");
        let out = s.push(&serde_json::from_str(&chunk(json!({
            "choices":[{"delta":{"tool_calls":[{"index":0,"id":"t1","function":{"name":"read","arguments":"{\"p\":1}"}}]},"finish_reason":"tool_calls"}]
        }))).unwrap());
        assert!(out.contains("tool_use"));
        assert!(out.contains("input_json_delta"));
        assert!(out.contains("\"stop_reason\":\"tool_use\""));
    }

    #[test]
    fn finish_is_idempotent() {
        let mut s = AnthropicStream::new("m");
        s.push(&serde_json::from_str(&chunk(json!({"choices":[{"delta":{"content":"x"},"finish_reason":"stop"}]}))).unwrap());
        assert!(s.finish().is_empty());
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
        assert!(c.contains("content_block_stop"));
        assert!(c.contains("message_stop"));
        assert!(c.contains("\"stop_reason\":\"end_turn\""));
    }
}
