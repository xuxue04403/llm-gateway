//! 模型元数据：名称自动映射 + 参数补全（移植 `desktop/src/model-meta.js`）。
//!
//! **设计原则：不编数字。** 上游 `/models` 只回 `{id, object, created, owned_by}` 时，
//! 我们并不知道上下文长度、最大输出、图片能力 —— 这时正确的做法是**留空**，
//! 让用户自己决定（早先 dsh 写入曾因拿不到 contextWindow 而退回 1024000，
//! 等于向上游虚报 5 倍上下文）。
//!
//! 数据来源与优先级：① 上游 `/models` 自带的字段 → ② 本文件的 `KNOWN` 表 → ③ 留空。

use serde_json::{json, Map, Value};

/// `setTimeout` 的延时上限是 2^31-1，超出的值会被悄悄改成 1ms；
/// 上下文/输出长度没有运行时溢出问题，但虚报会让客户端真的按那个数字发包。
pub const MAX_CONTEXT_WINDOW: f64 = 10_000_000.0;
pub const MAX_MAX_TOKENS: f64 = 1_000_000.0;
pub const MAX_MODEL_TIMEOUT_MS: f64 = 600_000.0;

/// 拿掉厂商前缀与 `:free` 之类的后缀，用于"这是不是同一个模型"的比较。
pub fn normalize_model_name(id: &str) -> String {
    let mut s = id.trim().to_ascii_lowercase();
    // 去掉 `vendor/`
    if let Some(i) = s.find('/') {
        let head_ok = !s[..i].is_empty()
            && s[..i]
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '.' || c == '_' || c == '-');
        if head_ok {
            s = s[i + 1..].to_string();
        }
    }
    for suf in [":free", ":beta", ":preview", ":latest", ":extended", ":nitro", ":online"] {
        if s.ends_with(suf) {
            let n = s.len() - suf.len();
            s.truncate(n);
            break;
        }
    }
    // 去掉 `-20250514` / `-2024-07-18` 这类日期后缀
    // （两种形态都要认：OpenAI 用不带横线的，Anthropic 用带横线的）
    // 先试长的，否则 `-2024-07-18` 会被只切掉 `-20240718` 那一段判失败后漏掉。
    for dashed in [true, false] {
        let n = if dashed { 11 } else { 9 };
        if s.len() > n && date_tail_matches(&s[s.len() - n..], dashed) {
            s.truncate(s.len() - n);
            break;
        }
    }
    s.trim().to_string()
}

/// `tail` 形如 `-2024-07-18`（`dashed`）或 `-20240718`。
fn date_tail_matches(tail: &str, dashed: bool) -> bool {
    let b = tail.as_bytes();
    if dashed {
        b.len() == 11
            && b[0] == b'-'
            && b[1..5].iter().all(u8::is_ascii_digit)
            && b[5] == b'-'
            && b[6..8].iter().all(u8::is_ascii_digit)
            && b[8] == b'-'
            && b[9..11].iter().all(u8::is_ascii_digit)
            && (tail.starts_with("-19") || tail.starts_with("-20"))
    } else {
        b.len() == 9
            && b[0] == b'-'
            && b[1..].iter().all(u8::is_ascii_digit)
            && (tail.starts_with("-19") || tail.starts_with("-20"))
    }
}

/// 从「短名」尾巴上剥掉**不改变模型身份**的装饰（只剥尾巴，且每剥一刀都要还剩点东西）：
///
/// - `:free` / `-free`：免费通道标记。实测 orcarouter、unorouter 用它们区分「免费」与「付费」，
///   同一模型的免费/付费变体必须映射成**同一个逻辑名**，网关才能把两家/两通道的同一模型放进同一个候选组做失败转移。
/// - 尾部 `[..]` 上下文标签（如 `[1m]`、`[8k-m]`）：引擎 `clean_model_name()` 会把客户端请求名尾部的
///   `[...]` 当上下文标签剥掉，所以带 `[1m]` 的逻辑名客户端永远请求不到。
/// - 日期快照：`-YYYY-MM-DD`、`-YYYYMMDD`（与 `normalize_model_name` 的「同一个模型」判定对齐）
///   以及 4 位 `-MMDD`（实测 orcarouter/unorouter：`deepseek-v4.1-flash-1017`、`-1214`、`qwen3.8-max-0902`）。
///
/// 不会剥 `-preview`、`-lite`、`-thinking` 这类改变模型身份的修饰词。
fn strip_identity_decoration(base: &str) -> String {
    let mut cur = base.trim().to_string();
    loop {
        let mut changed = false;

        // ① 尾部 `[...]`（与引擎 clean_model_name 的判定一致：`[` 前必须非空，括号内非空）
        if cur.ends_with(']') {
            if let Some(open) = cur.rfind('[') {
                let inner = &cur[open + 1..cur.len() - 1];
                if open > 0
                    && !inner.is_empty()
                    && !inner.chars().any(|c| c == '[' || c == ']' || c.is_whitespace())
                {
                    let rest = cur[..open].trim_end().to_string();
                    if !rest.is_empty() && rest != cur {
                        cur = rest;
                        changed = true;
                    }
                }
            }
        }

        // ② `:free` / `-free`（大小写不敏感）；整串就是这些词时不动，免得剥出空名
        let lower = cur.to_ascii_lowercase();
        for suf in [":free", "-free"] {
            if lower.ends_with(suf) && cur.len() > suf.len() {
                let rest = cur[..cur.len() - suf.len()].trim_end().to_string();
                if !rest.is_empty() && rest != cur {
                    cur = rest;
                    changed = true;
                    break;
                }
            }
        }

        // ③ 日期快照。先判长的，再判 4 位 `-MMDD`。只对 ASCII 尾巴做字节切片，避免多字节字符边界 panic。
        let b = cur.as_bytes();
        if cur.is_ascii() {
            if b.len() > 11 && date_tail_matches(&cur[cur.len() - 11..], true) {
                cur.truncate(cur.len() - 11);
                changed = true;
            } else if b.len() > 9 && date_tail_matches(&cur[cur.len() - 9..], false) {
                cur.truncate(cur.len() - 9);
                changed = true;
            } else if b.len() > 5 && short_date_tail_matches(&cur[cur.len() - 5..]) {
                cur.truncate(cur.len() - 5);
                changed = true;
            }
        }

        if !changed {
            break;
        }
    }
    cur.trim().to_string()
}

/// 4 位 `-MMDD`（如 `-1017`）：月 01–12、日 01–31。
fn short_date_tail_matches(tail: &str) -> bool {
    let b = tail.as_bytes();
    if b.len() != 5 || b[0] != b'-' || !b[1..].iter().all(u8::is_ascii_digit) {
        return false;
    }
    let month: u8 = (b[1] - b'0') * 10 + (b[2] - b'0');
    let day: u8 = (b[3] - b'0') * 10 + (b[4] - b'0');
    (1..=12).contains(&month) && (1..=31).contains(&day)
}

/// 剥厂商前缀后做形状检查：合格则返回尾巴（无 `/` 时返回本身），畸形 ID 返回 `None`。
fn short_name_base(s: &str) -> Option<&str> {
    let Some(i) = s.find('/') else {
        return Some(s);
    };
    if i == 0 || i == s.len() - 1 {
        return None;
    }
    let tail = &s[i + 1..];
    if tail.contains('/') || tail.contains('\\') {
        return None;
    }
    if tail.chars().all(|c| c == '.') {
        return None;
    }
    let first = tail.chars().next().unwrap_or(' ');
    if !(first.is_alphanumeric() || first == '_') {
        return None;
    }
    Some(tail)
}

/// 自动把上游 ID 映射成"客户端用的短名"：
///
/// 1. 去掉厂商前缀（`deepseek/deepseek-v4.1-flash-1214-free` → `deepseek-v4.1-flash-1214-free`）；
/// 2. 剥掉不改变身份的尾巴：`:free`/`-free`、`[1m]` 这类上下文标签、日期快照
///    （`-1017`、`-1214`、`-20251001`、`-2025-10-01`）。
///
/// 实测 orcarouter / unorouter 的免费模型都长这样：
/// `deepseek/deepseek-v4.1-flash-1214-free`、`deepseek-v4.1-flash-1017:free`、`z-ai/glm-5.3-flash-free`、
/// `claude-haiku-5-5:free[1m]` —— 旧规则只剥 vendor，这些全都变成互不相同的逻辑名，
/// 客户端请求 `deepseek-v4.1-flash` 时这两家永远进不了候选，多供应商/多 Key 失败转移对它们不生效。
/// 现在它们统一映射成 `deepseek-v4.1-flash` / `glm-5.3-flash` / `claude-haiku-5-5`，与 amd、llm.pm 等对齐。
///
/// 结果必须**真的像一个模型名**才采用 —— 上游目录混进畸形 ID 时，
/// 朴素的"取第一个斜杠之后"会产出 `/b`、`../etc/passwd`、`...` 这类垃圾，
/// 而它们会被**真的写进客户端配置**当逻辑名。
pub fn auto_map_name(upstream_id: &str) -> String {
    let s = upstream_id.trim();
    if s.is_empty() {
        return String::new();
    }
    match short_name_base(s) {
        Some(base) => {
            let mapped = strip_identity_decoration(base);
            if mapped.is_empty() {
                s.to_string()
            } else {
                mapped
            }
        }
        None => s.to_string(),
    }
}

/// key = `normalize_model_name()` 的结果。
///
/// ⚠ 这些值是**实际见过的**（来自既有配置与公开目录），不是估算。
/// `timeoutMs` **刻意全部不填** —— 超时取决于本机到上游的网络，只能实测。
const KNOWN: &[(&str, u64, u64, bool)] = &[
    // —— DeepSeek 系 ——
    ("deepseek-v4-flash", 131_072, 65_536, false),
    ("deepseek-v4-pro", 1_000_000, 128_000, true),
    ("deepseek-v4.1-flash", 1_048_576, 384_000, true),
    // —— 智谱 GLM ——
    ("glm-5.2", 1_000_000, 64_000, true),
    ("glm-5.3", 200_000, 64_000, false),
    ("glm-5.3-flash", 200_000, 64_000, true),
    // —— 月之暗面 / 阶跃 / 百川 ——
    ("kimi-k3", 262_144, 65_536, true),
    ("hy3", 192_000, 64_000, true),
    ("hy4-preview", 1_000_000, 64_000, true),
    // —— 阿里 Qwen ——
    ("qwen3.8-flash-next", 262_144, 65_536, false),
    ("qwen3.8-flash", 262_144, 65_536, false),
    // —— 商汤 ——
    ("sensenova-6.8-flash-lite", 131_072, 32_768, true),
    // —— Google Gemma ——
    ("gemma-4-26b-a4b-it", 262_144, 32_768, true),
    ("gemma-4-31b-it", 262_144, 32_768, true),
    // —— NVIDIA Nemotron ——
    ("nemotron-3-ultra-550b-a55b", 1_000_000, 65_536, false),
    ("nemotron-3.5-lightning", 1_000_000, 65_536, false),
    // —— Nex AGI ——
    ("nex-n2.5-pro", 262_144, 235_929, true),
    ("nex-n2.5-mini", 262_144, 235_929, true),
    // —— Poolside / Dots / Stealth ——
    ("laguna-s-2.1", 262_144, 32_768, false),
    ("dots-3-note-preview", 512_000, 460_800, true),
    ("union-alpha", 200_000, 65_536, false),
    // —— xAI Grok ——
    ("grok-4.6", 256_000, 64_000, true),
    // —— 小米 MiMo ——
    ("mimo-v2.6-flash", 262_144, 32_768, false),
    ("mimo-v2.5", 262_144, 32_768, false),
    // —— Anthropic Claude ——
    ("claude-opus-5", 200_000, 64_000, true),
    ("claude-opus-4-8", 200_000, 32_000, true),
    ("claude-sonnet-4-5", 200_000, 64_000, true),
    ("claude-haiku-4-5", 200_000, 32_000, true),
    // —— OpenAI ——
    ("gpt-5", 400_000, 128_000, true),
    ("gpt-5-mini", 400_000, 128_000, true),
    ("gpt-4o", 128_000, 16_384, true),
    ("gpt-4o-mini", 128_000, 16_384, true),
];

pub struct Known {
    pub context_window: Option<u64>,
    pub max_tokens: Option<u64>,
    pub vision: bool,
    /// `"exact"` 或 `"prefix:<k>"` —— 只有后者才该说"按同族推测"。
    pub matched_by: String,
}

/// 查表（归一化后精确匹配；再退一步做"前缀命中"）。
pub fn lookup_known(upstream_id: &str) -> Option<Known> {
    let n = normalize_model_name(upstream_id);
    if n.is_empty() {
        return None;
    }
    if let Some((_, c, m, v)) = KNOWN.iter().find(|(k, _, _, _)| *k == n) {
        return Some(Known {
            context_window: Some(*c),
            max_tokens: Some(*m),
            vision: *v,
            matched_by: "exact".into(),
        });
    }
    for (k, c, m, v) in KNOWN {
        if n.starts_with(&format!("{k}-")) || n.starts_with(&format!("{k}.")) {
            return Some(Known {
                context_window: Some(*c),
                max_tokens: Some(*m),
                vision: *v,
                matched_by: format!("prefix:{k}"),
            });
        }
    }
    None
}

/// 数值字段的统一收敛：**只接受 number 或十进制数字字符串**（`true`/`[5]`/`'0x10'` 都不算），
/// 必须有限且 > 0，并夹上界。
fn pick_num(v: Option<&Value>, max: f64) -> u64 {
    let n = match v {
        Some(Value::Number(x)) => x.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => {
            let t = s.trim();
            if t.is_empty() || !t.chars().all(|c| c.is_ascii_digit() || c == '.') {
                return 0;
            }
            // 只允许 `\d+(\.\d+)?` 形状（不接受 `1.2.3`、`.`）
            let mut dots = 0;
            for c in t.chars() {
                if c == '.' {
                    dots += 1;
                }
            }
            if dots > 1 || t == "." || t.starts_with('.') || t.ends_with('.') {
                return 0;
            }
            t.parse::<f64>().unwrap_or(0.0)
        }
        _ => return 0,
    };
    if !n.is_finite() || n <= 0.0 {
        return 0;
    }
    n.floor().min(max) as u64
}

fn get<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    let o = v.as_object()?;
    for k in keys {
        if let Some(x) = o.get(*k) {
            if !x.is_null() {
                return Some(x);
            }
        }
    }
    None
}

fn pos(v: Option<&Value>) -> u64 {
    pick_num(v, MAX_CONTEXT_WINDOW)
}

/// 从各种中转的 `/models` 条目里尽力挖出可用参数。挖不到就不填。
pub fn parse_upstream_meta(entry: &Value) -> Map<String, Value> {
    let mut out = Map::new();
    if !entry.is_object() {
        return out;
    }
    let mut ctx = pos(get(
        entry,
        &["context_length", "contextLength", "context_window", "contextWindow"],
    ));
    let mut max_tok = pick_num(
        get(entry, &["max_completion_tokens", "max_output_tokens", "maxOutputTokens"]),
        MAX_MAX_TOKENS,
    );
    if let Some(tp) = get(entry, &["top_provider"]).and_then(|v| v.as_object()) {
        if max_tok == 0 {
            max_tok = pick_num(tp.get("max_completion_tokens"), MAX_MAX_TOKENS);
        }
        if ctx == 0 {
            ctx = pos(tp.get("context_length"));
        }
    }
    for k in ["metadata", "config", "limits"] {
        let Some(o) = get(entry, &[k]).and_then(|v| v.as_object()) else {
            continue;
        };
        if ctx == 0 {
            ctx = pos(
                o.get("context_length")
                    .or_else(|| o.get("context_window"))
                    .or_else(|| o.get("max_context_length"))
                    .or_else(|| o.get("contextLength")),
            );
        }
        if max_tok == 0 {
            max_tok = pick_num(
                o.get("max_output_tokens")
                    .or_else(|| o.get("max_completion_tokens"))
                    .or_else(|| o.get("maxTokens")),
                MAX_MAX_TOKENS,
            );
        }
    }
    if ctx > 0 {
        out.insert("contextWindow".into(), json!(ctx));
    }
    if max_tok > 0 {
        out.insert("maxTokens".into(), json!(max_tok));
    }

    // 图片能力：OpenRouter 的 architecture.input_modalities、或直接的 vision/modalities 标记
    let mods = get(entry, &["architecture"])
        .and_then(|a| a.get("input_modalities"))
        .and_then(|v| v.as_array())
        .or_else(|| get(entry, &["input_modalities"]).and_then(|v| v.as_array()));
    let has_image = |arr: &[Value]| {
        arr.iter()
            .any(|x| x.as_str().map(|s| s.eq_ignore_ascii_case("image")).unwrap_or(false))
    };
    let mut vision = mods.map(|m| has_image(m)).unwrap_or(false);
    if !vision && get(entry, &["vision"]).and_then(|v| v.as_bool()) == Some(true) {
        vision = true;
    }
    if !vision {
        if let Some(a) = get(entry, &["modalities"]).and_then(|v| v.as_array()) {
            vision = has_image(a);
        }
    }
    if !vision {
        if let Some(a) = get(entry, &["input"]).and_then(|v| v.as_array()) {
            vision = has_image(a);
        }
    }
    if vision {
        out.insert("vision".into(), json!(true));
    }

    let t = pick_num(get(entry, &["timeoutMs", "timeout_ms"]), MAX_MODEL_TIMEOUT_MS);
    if t >= 1000 {
        out.insert("timeoutMs".into(), json!(t));
    }
    out
}

/// 把一个上游模型条目补全成可写进配置的模型条目。返回 `None` 表示空 id（跳过）。
///
/// `_src` / `_matchedBy` 是**给界面看的**来源标注，不是配置字段 ——
/// 调用方落盘前必须剔除（见 `ipc.rs` 的 `gw_fetch_catalog`）。
pub fn enrich_model(raw: &Value, keep_vendor: bool) -> Option<Value> {
    let upstream_id = match raw {
        Value::String(s) => s.trim().to_string(),
        _ => get(raw, &["id", "model", "name"])
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .trim()
            .to_string(),
    };
    if upstream_id.is_empty() {
        return None;
    }
    let from_up = parse_upstream_meta(raw);
    let known = lookup_known(&upstream_id);

    let mut entry = Map::new();
    entry.insert("id".into(), json!(upstream_id));
    let mapped = if keep_vendor {
        upstream_id.clone()
    } else {
        auto_map_name(&upstream_id)
    };
    if mapped != upstream_id {
        entry.insert("as".into(), json!(mapped));
    }

    let up_vision = from_up.get("vision").and_then(|v| v.as_bool()) == Some(true);
    let known_vision = known.as_ref().map(|k| k.vision).unwrap_or(false);
    let vision = up_vision || known_vision;
    let ctx = from_up
        .get("contextWindow")
        .and_then(|v| v.as_u64())
        .or_else(|| known.as_ref().and_then(|k| k.context_window));
    let max_tok = from_up
        .get("maxTokens")
        .and_then(|v| v.as_u64())
        .or_else(|| known.as_ref().and_then(|k| k.max_tokens));
    let tmo = from_up.get("timeoutMs").and_then(|v| v.as_u64());

    if vision {
        entry.insert("vision".into(), json!(true));
    }
    if let Some(c) = ctx {
        entry.insert("contextWindow".into(), json!(c));
    }
    if let Some(m) = max_tok {
        entry.insert("maxTokens".into(), json!(m));
    }
    if let Some(t) = tmo {
        entry.insert("timeoutMs".into(), json!(t));
    }

    let approx = known
        .as_ref()
        .map(|k| k.matched_by.starts_with("prefix:"))
        .unwrap_or(false);
    let known_label = if approx { "已知表·按同族推测" } else { "已知表" };
    let mut src = Map::new();
    if from_up.contains_key("contextWindow") {
        src.insert("contextWindow".into(), json!("上游"));
    } else if known.as_ref().and_then(|k| k.context_window).is_some() {
        src.insert("contextWindow".into(), json!(known_label));
    }
    if from_up.contains_key("maxTokens") {
        src.insert("maxTokens".into(), json!("上游"));
    } else if known.as_ref().and_then(|k| k.max_tokens).is_some() {
        src.insert("maxTokens".into(), json!(known_label));
    }
    if up_vision {
        src.insert("vision".into(), json!("上游"));
    } else if known_vision {
        src.insert("vision".into(), json!(known_label));
    }
    if ctx.is_none() && max_tok.is_none() && !vision {
        src.insert(
            "note".into(),
            json!("上游未提供参数，且不在已知表里 —— 留空由你决定"),
        );
    }
    entry.insert("_src".into(), Value::Object(src));
    if let Some(k) = &known {
        if k.matched_by != "exact" {
            entry.insert("_matchedBy".into(), json!(k.matched_by));
        }
    }
    Some(Value::Object(entry))
}

/// 批量补全。返回 `(models, unknown)`：`unknown` 是完全没拿到参数的上游 ID。
pub fn enrich_all(list: &[Value], keep_vendor: bool) -> (Vec<Value>, Vec<String>) {
    let mut models = Vec::new();
    let mut unknown = Vec::new();
    let mut seen = std::collections::HashSet::new();
    for raw in list {
        let Some(e) = enrich_model(raw, keep_vendor) else {
            continue;
        };
        let id = e.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
        if !seen.insert(id.clone()) {
            continue;
        }
        if e.get("_src")
            .and_then(|s| s.get("note"))
            .and_then(|v| v.as_str())
            .is_some()
        {
            unknown.push(id);
        }
        models.push(e);
    }
    (models, unknown)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalize_strips_vendor_suffix_and_date() {
        assert_eq!(normalize_model_name("deepseek-ai/DeepSeek-V4.1-Flash"), "deepseek-v4.1-flash");
        assert_eq!(normalize_model_name("google/gemma-4-26b-a4b-it:free"), "gemma-4-26b-a4b-it");
        assert_eq!(normalize_model_name("gpt-4o-mini-2024-07-18"), "gpt-4o-mini");
    }

    #[test]
    fn auto_map_strips_vendor_free_date_and_context_decorations() {
        // 基础：去厂商前缀
        assert_eq!(auto_map_name("deepseek-ai/deepseek-v4.1-flash"), "deepseek-v4.1-flash");
        // 免费通道标记（orcarouter / unorouter 实测 ID）
        assert_eq!(auto_map_name("deepseek/deepseek-v4.1-flash-1214-free"), "deepseek-v4.1-flash");
        assert_eq!(auto_map_name("z-ai/glm-5.3-flash-free"), "glm-5.3-flash");
        assert_eq!(auto_map_name("deepseek-v4.1-flash-1017:free"), "deepseek-v4.1-flash");
        assert_eq!(auto_map_name("deepseek-v4.1-flash:free"), "deepseek-v4.1-flash");
        assert_eq!(auto_map_name("google/gemma-4-26b-a4b-it:free"), "gemma-4-26b-a4b-it");
        // 日期快照：4 位 `-MMDD`、8 位、带横线
        assert_eq!(auto_map_name("deepseek-v4.1-flash-1214-free"), "deepseek-v4.1-flash");
        assert_eq!(auto_map_name("deepseek-v4.1-flash-1017:free"), "deepseek-v4.1-flash");
        assert_eq!(auto_map_name("qwen/qwen3.8-max-0902"), "qwen3.8-max");
        assert_eq!(auto_map_name("deepseek-ai/DeepSeek-V4-Flash-0731"), "DeepSeek-V4-Flash");
        assert_eq!(auto_map_name("gpt-4o-mini-2024-07-18"), "gpt-4o-mini");
        assert_eq!(auto_map_name("gpt-4o-mini-20240718"), "gpt-4o-mini");
        // 上下文标签（引擎 clean_model_name 会剥掉尾部 `[1m]`，留着做逻辑名请求不到）
        assert_eq!(auto_map_name("claude-haiku-5-5:free[1m]"), "claude-haiku-5-5");
        assert_eq!(auto_map_name("gpt-6-luna:free[8k-m]"), "gpt-6-luna");
        // 改变身份的修饰词保留，大小写保留
        assert_eq!(auto_map_name("Qwen3.8-Flash-Next"), "Qwen3.8-Flash-Next");
        assert_eq!(auto_map_name("step-5-preview:free"), "step-5-preview");
        assert_eq!(auto_map_name("deepseek-v4.1-flash-fast"), "deepseek-v4.1-flash-fast");
        // 没有可剥的装饰时原样返回；不能剥出空名
        assert_eq!(auto_map_name("deepseek-v4.1-flash"), "deepseek-v4.1-flash");
        assert_eq!(auto_map_name("deepseek-v4.1-flash-2025"), "deepseek-v4.1-flash-2025");
        assert_eq!(auto_map_name("-free"), "-free");
        assert_eq!(auto_map_name("free"), "free");
        assert_eq!(auto_map_name("a-free:free"), "a");
        // 非 ASCII 名字不会因为日期切片 panic，原样返回
        assert_eq!(auto_map_name("智谱/GLM-5.3-闪速"), "GLM-5.3-闪速");
    }

    #[test]
    fn auto_map_rejects_junk() {
        // 畸形 ID 一律退回原文，绝不产出 `/b`、`../etc/passwd` 这类垃圾
        assert_eq!(auto_map_name("a//b"), "a//b");
        assert_eq!(auto_map_name("../../etc/passwd"), "../../etc/passwd");
        assert_eq!(auto_map_name(".../..."), ".../...");
        assert_eq!(auto_map_name("vendor/"), "vendor/");
    }

    #[test]
    fn known_lookup_exact_and_prefix() {
        let k = lookup_known("deepseek-v4.1-flash").unwrap();
        assert_eq!(k.matched_by, "exact");
        assert_eq!(k.context_window, Some(1_048_576));
        let k2 = lookup_known("nex-n2.5-pro-thinking").unwrap();
        assert_eq!(k2.matched_by, "prefix:nex-n2.5-pro");
    }

    #[test]
    fn pick_num_rejects_bools_and_hex_and_caps() {
        assert_eq!(pick_num(Some(&json!(true)), 100.0), 0);
        assert_eq!(pick_num(Some(&json!([5])), 100.0), 0);
        assert_eq!(pick_num(Some(&json!("0x10")), 100.0), 0);
        assert_eq!(pick_num(Some(&json!("128000")), 100.0), 100);
        assert_eq!(pick_num(Some(&json!(1e308)), 600_000.0), 600_000);
    }

    #[test]
    fn enrich_prefers_upstream_then_known_then_empty() {
        // 上游给值 → 用上游
        let e = enrich_model(
            &json!({"id":"z-ai/glm-5.3-flash","context_length":123456,"top_provider":{"max_completion_tokens":7777}}),
            false,
        )
        .unwrap();
        assert_eq!(e["as"], "glm-5.3-flash");
        assert_eq!(e["contextWindow"], 123456);
        assert_eq!(e["maxTokens"], 7777);
        assert_eq!(e["_src"]["contextWindow"], "上游");

        // 上游没给 → 用已知表
        let e2 = enrich_model(&json!({"id":"gpt-4o"}), false).unwrap();
        assert_eq!(e2["contextWindow"], 128_000);
        assert_eq!(e2["_src"]["maxTokens"], "已知表");

        // 两边都没有 → 留空，并标 unknown
        let (models, unknown) = enrich_all(&[json!({"id":"totally-new-model"})], false);
        assert_eq!(models.len(), 1);
        assert!(models[0].get("contextWindow").is_none(), "不编数字");
        assert_eq!(unknown, vec!["totally-new-model".to_string()]);

        // 重复 id 只留一条
        let (m2, _) = enrich_all(&[json!({"id":"gpt-4o"}), json!({"id":"gpt-4o"})], false);
        assert_eq!(m2.len(), 1);
    }
}
