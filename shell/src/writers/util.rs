// util.rs — 一键写入的公共底座（原子写、备份、恢复、TOML 定点改）
//
// 逐条移植自 `desktop/src/writers/util.js`（1007 行）。三条铁律（都是被真实事故逼出来的）：
//   ① **写前必须备份，备份失败就中止**。这些文件里装着用户已有的模型配置，覆盖不可逆。
//   ② **原子写**（临时文件 + rename）。半截 JSON/TOML 会让客户端下次直接起不来。
//   ③ **只动自己那一小块**。绝不整份重写别人的配置文件——用户在里面还有很多别的设置。

#![allow(dead_code)]

use serde_json::{Map, Value};
use std::fs;
use std::path::{Path, PathBuf};

pub const BACKUP_SUFFIX: &str = ".bak-llmgateway";
/// `.bak-gateway` 是**引擎自己**的 `--write-dsh` 留下的后缀。dsh 目标的恢复只能按这个
/// 后缀去找 —— 只认前者的实现会让界面上 dsh 的「恢复备份」永远失败（磁盘上明明躺着备份）。
pub const BACKUP_SUFFIXES: [&str; 2] = [BACKUP_SUFFIX, ".bak-gateway"];

pub const BOM: char = '\u{FEFF}';

/* ---------------- 读 ---------------- */

pub fn exists(p: impl AsRef<Path>) -> bool {
    p.as_ref().exists()
}

pub fn read_text(p: impl AsRef<Path>) -> String {
    fs::read_to_string(p.as_ref()).unwrap_or_default()
}

pub fn strip_bom(text: &str) -> &str {
    text.strip_prefix(BOM).unwrap_or(text)
}

pub fn has_bom(text: &str) -> bool {
    text.starts_with(BOM)
}

/// 写回时按"原文件是否带 BOM"决定补不补。
pub fn with_bom(text: &str, original_text: &str, bom_at_start: Option<bool>) -> String {
    let body = strip_bom(text);
    let bom = bom_at_start.unwrap_or_else(|| has_bom(original_text));
    if bom {
        format!("{BOM}{body}")
    } else {
        body.to_string()
    }
}

/// 读 JSON；文件不存在返回空对象；解析失败返回 `{"__parseError": "…"}`。
pub fn read_json(p: impl AsRef<Path>) -> Value {
    if !exists(&p) {
        return Value::Object(Map::new());
    }
    // 剥 BOM 再 parse：`JSON.parse` 对 `\uFEFF` 开头会直接抛，
    // 于是一份"只是带 BOM"的合法 JSON 会被判成坏文件。
    let raw = read_text(&p);
    let t = strip_bom(&raw);
    if t.trim().is_empty() {
        return Value::Object(Map::new());
    }
    match serde_json::from_str::<Value>(t) {
        Ok(v @ Value::Object(_)) => v,
        Ok(_) => {
            let mut m = Map::new();
            m.insert("__parseError".into(), Value::String("根节点不是对象".into()));
            Value::Object(m)
        }
        Err(e) => {
            let mut m = Map::new();
            m.insert("__parseError".into(), Value::String(e.to_string()));
            Value::Object(m)
        }
    }
}

/// 解析 JSON 对象。空文本 → 空对象（与 JS 版一致）。
pub fn parse_json_object(text: &str) -> Result<Value, String> {
    if text.trim().is_empty() {
        return Ok(Value::Object(Map::new()));
    }
    let v: Value = serde_json::from_str(text).map_err(|e| e.to_string())?;
    if v.is_object() {
        Ok(v)
    } else {
        Err("根节点不是对象".into())
    }
}

pub fn ensure_dir(file: impl AsRef<Path>) {
    if let Some(dir) = file.as_ref().parent() {
        let _ = fs::create_dir_all(dir);
    }
}

/* ---------------- 写 ---------------- */

#[derive(Debug, Clone, Default)]
pub struct WriteResult {
    pub ok: bool,
    pub backup: Option<String>,
    pub error: Option<String>,
}

/// 原子写。目标已存在时先留一份 `<file>.bak-llmgateway`。
///
/// ⚠ 目标已存在时，必须先能把它读回来，否则一律中止：当文件存在但读不出来（ACL 拒绝、
/// 被独占锁定、磁盘错误）时，合成出来的"新文本"里只剩本程序受管的那几个键，
/// 用户原有的配置全部消失 —— 而且调用方还会报成功。
pub fn write_atomic(file: &Path, text: &str) -> WriteResult {
    // backup 必须在失败路径上也返回：写入失败时备份**已经生成**了，
    // 界面若拿不到这个路径，用户会在"写入失败"的困惑里把唯一的原始备份当垃圾删掉。
    let mut backup: Option<String> = None;
    ensure_dir(file);

    if exists(file) {
        if fs::read(file).is_err() {
            return WriteResult {
                ok: false,
                backup: None,
                error: Some(
                    "目标文件已存在但读不出来，已中止写入以免覆盖掉你原有的内容。请检查文件权限/是否被其它程序占用。".into(),
                ),
            };
        }
        // 备份语义：`.bak-llmgateway` **永远**等于"上一次写入前的内容"。
        // 写入前把现有 bak 轮转成 `.prev`（只留一层），再用当前内容刷新 bak。
        let bak = PathBuf::from(format!("{}{}", file.display(), BACKUP_SUFFIX));
        let prev_bak = PathBuf::from(format!("{}.prev", bak.display()));
        if exists(&bak) {
            let _ = fs::copy(&bak, &prev_bak); // 轮转失败不中止（只是少一层历史）
        }
        if fs::copy(file, &bak).is_err() {
            return WriteResult {
                ok: false,
                backup: None,
                error: Some("备份失败，已中止写入".into()),
            };
        }
        backup = Some(bak.display().to_string());
    }

    // 临时名带随机后缀：只带 pid 时同进程内并发写同一文件会共用同一路径。
    let tmp = PathBuf::from(format!(
        "{}.tmp-llmgateway-{}-{}",
        file.display(),
        std::process::id(),
        random_tag()
    ));
    if let Err(e) = fs::write(&tmp, text) {
        let _ = fs::remove_file(&tmp);
        return WriteResult { ok: false, backup, error: Some(e.to_string()) };
    }
    if let Err(e) = fs::rename(&tmp, file) {
        // rename 失败必须清掉临时文件：它是刚合成的完整内容（含明文密钥）。
        let _ = fs::remove_file(&tmp);
        return WriteResult { ok: false, backup, error: Some(e.to_string()) };
    }
    WriteResult { ok: true, backup, error: None }
}

fn random_tag() -> String {
    use std::time::{SystemTime, UNIX_EPOCH};
    let n = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.subsec_nanos()).unwrap_or(0);
    format!("{:08x}{:04x}", n, std::process::id() & 0xffff)
}

/// 读取"将要被改写的现有文件"，**区分"不存在"与"读不到"**。
#[derive(Debug, Clone, Default)]
pub struct TargetRead {
    pub ok: bool,
    pub exists: bool,
    pub text: String,
    pub bom: bool,
    pub error: Option<String>,
}

pub fn read_target(file: &Path) -> TargetRead {
    if !exists(file) {
        return TargetRead { ok: true, exists: false, text: String::new(), bom: false, error: None };
    }
    match fs::read(file) {
        Ok(bytes) => {
            let raw = String::from_utf8_lossy(&bytes).to_string();
            let bom = has_bom(&raw);
            TargetRead { ok: true, exists: true, text: strip_bom(&raw).to_string(), bom, error: None }
        }
        Err(e) => {
            TargetRead { ok: false, exists: true, text: String::new(), bom: false, error: Some(e.to_string()) }
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct RestoreResult {
    pub ok: bool,
    pub from: Option<String>,
    pub before: Option<String>,
    pub error: Option<String>,
}

/// 恢复备份。恢复前先把当前内容另存 `.bak-llmgateway-before-restore`（已存在则 .1~.100，
/// **绝不覆盖**：第二次点「恢复」会把你第一次恢复前那份内容盖掉）。
pub fn restore(file: &Path, suffixes: Option<&[&str]>) -> RestoreResult {
    let info = match backup_info(file, suffixes) {
        Some(i) => i,
        None => {
            let cand = suffixes
                .map(|s| s.join(" / "))
                .unwrap_or_else(|| BACKUP_SUFFIXES.join(" / "));
            return RestoreResult {
                ok: false,
                from: None,
                before: None,
                error: Some(format!("没有可用的备份：{}（找过 {}）", file.display(), cand)),
            };
        }
    };

    let mut before: Option<String> = None;
    if exists(file) {
        let mut cand = PathBuf::from(format!("{}.bak-llmgateway-before-restore", file.display()));
        if exists(&cand) {
            let base = cand.display().to_string();
            let mut found = false;
            for n in 1..=100 {
                let c = PathBuf::from(format!("{base}.{n}"));
                if !exists(&c) {
                    cand = c;
                    found = true;
                    break;
                }
            }
            if !found {
                return RestoreResult {
                    ok: false,
                    from: None,
                    before: None,
                    error: Some(
                        "恢复前无法备份当前内容，已中止（不动原文件）：.bak-llmgateway-before-restore 及其 .1~.100 都已存在，请先清理"
                            .into(),
                    ),
                };
            }
        }
        if let Err(e) = fs::copy(file, &cand) {
            return RestoreResult {
                ok: false,
                from: None,
                before: None,
                error: Some(format!("恢复前无法备份当前内容，已中止（不动原文件）：{e}")),
            };
        }
        before = Some(cand.display().to_string());
    }

    // ⚠ 必须 tmp + rename，不能直接 copy 到目标：copy 是就地覆盖，中途失败（ENOSPC / EIO /
    // 权限 / 被占用）会把用户的配置留成半截 —— 既不是原文、也不是备份。
    let tmp = PathBuf::from(format!(
        "{}.tmp-llmgateway-restore-{}-{}",
        file.display(),
        std::process::id(),
        random_tag()
    ));
    match fs::copy(&info, &tmp).and_then(|_| fs::rename(&tmp, file)) {
        Ok(_) => RestoreResult { ok: true, from: Some(info.display().to_string()), before, error: None },
        Err(e) => {
            let _ = fs::remove_file(&tmp);
            RestoreResult { ok: false, from: None, before, error: Some(e.to_string()) }
        }
    }
}

pub fn backup_info(file: &Path, suffixes: Option<&[&str]>) -> Option<PathBuf> {
    let list: Vec<&str> = match suffixes {
        Some(s) => s.to_vec(),
        None => BACKUP_SUFFIXES.to_vec(),
    };
    for suf in list {
        let bak = PathBuf::from(format!("{}{}", file.display(), suf));
        if exists(&bak) {
            return Some(bak);
        }
    }
    None
}

/* ---------------- 脱敏 ---------------- */

fn sensitive_key(k: &str) -> bool {
    let low = k.to_ascii_lowercase();
    ["key", "token", "secret", "password", "authorization", "cookie"]
        .iter()
        .any(|p| low.contains(p))
}

/// 递归脱敏。这里刻意**不留前缀**：redact 的产物是"写入预览的 diff"，那个框会被截图外传。
pub fn redact(value: &Value, depth: usize) -> Value {
    if depth > 8 {
        return Value::String("<deep>".into());
    }
    match value {
        Value::Null | Value::Bool(_) | Value::Number(_) => value.clone(),
        Value::String(s) => {
            // URL 里的 user:password@ 先抠掉：它"长得像 URL"，其它规则都会放过它。
            Value::String(crate::logger::mask_secrets_full(&strip_url_userinfo(s)))
        }
        Value::Array(a) => Value::Array(a.iter().take(100).map(|x| redact(x, depth + 1)).collect()),
        Value::Object(o) => {
            let mut out = Map::new();
            for (k, v) in o {
                out.insert(
                    k.clone(),
                    if sensitive_key(k) { Value::String("<masked>".into()) } else { redact(v, depth + 1) },
                );
            }
            Value::Object(out)
        }
    }
}

fn strip_url_userinfo(s: &str) -> String {
    if let Some(scheme_end) = s.find("://") {
        let scheme = &s[..scheme_end];
        let scheme_ok = !scheme.is_empty()
            && scheme.chars().next().map(|c| c.is_ascii_alphabetic()).unwrap_or(false)
            && scheme.chars().all(|c| c.is_ascii_alphanumeric() || "+.-".contains(c));
        if scheme_ok {
            let rest = &s[scheme_end + 3..];
            if let Some(at) = rest.find('@') {
                let cred = &rest[..at];
                if !cred.is_empty() && !cred.contains('/') && !cred.chars().any(char::is_whitespace) {
                    return format!("{}://<masked-userinfo>@{}", scheme, &rest[at + 1..]);
                }
            }
        }
    }
    s.to_string()
}

/// 带前缀的轻量打码（仅用于界面上显示当前值，便于辨认是哪一把）。
pub fn mask_value(v: &str) -> String {
    let n = v.chars().count();
    if n <= 6 {
        return "<masked>".into();
    }
    let head: String = v.chars().take(4).collect();
    format!("{head}…<masked:{n}>")
}

/// 预览用：把一整段文本里的密钥打码（**只用于显示，绝不用于落盘**）。
pub fn redact_text(text: &str) -> String {
    crate::logger::mask_secrets_full(text)
}

/* ---------------- EOL / JSON 序列化 ---------------- */

/// 还原原文的行尾风格。判据用"哪种行尾更多"而不是"有没有 CR"：混排文件按主要风格走。
pub fn keep_eol(result: &str, original_text: &str) -> String {
    let crlf = original_text.matches("\r\n").count();
    if crlf == 0 {
        return result.to_string();
    }
    let lf = original_text.matches('\n').count();
    let lf_only = lf.saturating_sub(crlf);
    if crlf < lf_only {
        return result.to_string();
    }
    result.replace("\r\n", "\n").replace('\n', "\r\n")
}

pub fn stringify_json(value: &Value, original_text: &str, bom_at_start: Option<bool>) -> String {
    let json = format!("{}\n", serde_json::to_string_pretty(value).unwrap_or_default());
    let body = keep_eol(&json, strip_bom(original_text));
    with_bom(&body, original_text, bom_at_start)
}

/* ---------------- TOML 定点编辑 ---------------- */

pub struct TomlLex {
    /// 第 i 行**开始时**是否处于多行串内部
    pub in_multi_at: Vec<bool>,
    /// 去掉注释与**字符串内容**后的骨架（列位置补空格）
    pub code_of: Vec<String>,
    /// 真正的表头
    pub headers: Vec<TomlHeader>,
    /// 文件结束时仍在多行串内部（= 未闭合）
    pub ends_in_multi: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TomlHeader {
    pub line: usize,
    pub name: String,
    pub key: String,
    pub is_array: bool,
}

/// 字符级 TOML 词法扫描。
///
/// 为什么必须字符级：旧实现是"数 `"""` / `'''` 出现次数的奇偶"，而
/// `a = """x'''y"""` 里的 `'''` 只是 `"""` 内部的普通字符，一数就成了"奇数个 `'''`"，
/// 一份**合法**的 TOML 被判成未闭合。
pub fn toml_lex(lines: &[String]) -> TomlLex {
    let mut in_multi_at = Vec::with_capacity(lines.len());
    let mut code_of = Vec::with_capacity(lines.len());
    let mut headers: Vec<TomlHeader> = Vec::new();
    let mut in_multi: Option<String> = None;

    for (i, raw) in lines.iter().enumerate() {
        in_multi_at.push(in_multi.is_some());

        if let Some(delim) = in_multi.clone() {
            match raw.find(&delim) {
                Some(pos) => {
                    in_multi = None;
                    code_of.push(" ".repeat(pos));
                }
                None => code_of.push(String::new()),
            }
            continue;
        }

        let chars: Vec<char> = raw.chars().collect();
        let mut out = String::new();
        let mut j = 0usize;
        while j < chars.len() {
            let c = chars[j];
            if c == '#' {
                break;
            }
            if c == '"' || c == '\'' {
                let trip: String = std::iter::repeat(c).take(3).collect();
                let rest: String = chars[j..].iter().collect();
                if rest.starts_with(&trip) {
                    let after = &rest[3..];
                    match after.find(&trip) {
                        Some(byte_rel) => {
                            let rel = after[..byte_rel].chars().count();
                            let close = j + 3 + rel;
                            out.push_str(&" ".repeat(close + 3 - j));
                            j = close + 3;
                        }
                        None => {
                            in_multi = Some(trip);
                            out.push_str(&" ".repeat(chars.len() - j));
                            j = chars.len();
                        }
                    }
                    continue;
                }
                if c == '"' {
                    let mut k = j + 1;
                    while k < chars.len() {
                        if chars[k] == '\\' {
                            k += 2;
                            continue;
                        }
                        if chars[k] == '"' {
                            k += 1;
                            break;
                        }
                        k += 1;
                    }
                    let end = k.min(chars.len());
                    out.push_str(&" ".repeat(end - j));
                    j = end;
                } else {
                    let close = chars[j + 1..].iter().position(|&x| x == '\'').map(|p| j + 1 + p);
                    let end = close.map(|c| c + 1).unwrap_or(chars.len());
                    out.push_str(&" ".repeat(end - j));
                    j = end;
                }
                continue;
            }
            out.push(c);
            j += 1;
        }
        code_of.push(out);

        // 表头名必须从**只去注释的原文**里取：经过"抹掉字符串内容"的骨架之后
        // `["model_providers"."llmgateway"]` 的名字整个丢了。
        let stripped = strip_toml_comment(raw);
        if let Some((name, is_array)) = parse_header(&stripped) {
            let key = toml_header_key(&name);
            headers.push(TomlHeader { line: i, name, key, is_array });
        }
    }

    TomlLex { in_multi_at, code_of, headers, ends_in_multi: in_multi }
}

/// 匹配 `[[name]]` / `[name]`。
fn parse_header(line: &str) -> Option<(String, bool)> {
    let t = line.trim();
    let (is_array, body) = if let Some(rest) = t.strip_prefix("[[") {
        (true, rest)
    } else if let Some(rest) = t.strip_prefix('[') {
        (false, rest)
    } else {
        return None;
    };
    let body = if is_array { body.strip_suffix("]]")? } else { body.strip_suffix(']')? };
    if body.contains('[') || body.contains(']') {
        return None;
    }
    let name = body.trim();
    if name.is_empty() {
        return None;
    }
    Some((name.to_string(), is_array))
}

/// 去掉一行里的 TOML 注释，但**保留引号内的 `#`**。
pub fn strip_toml_comment(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    let mut quote: Option<char> = None;
    let mut out = String::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if let Some(q) = quote {
            out.push(c);
            if c == q {
                quote = None;
            } else if c == '\\' && q == '"' {
                i += 1;
                if i < chars.len() {
                    out.push(chars[i]);
                }
            }
            i += 1;
            continue;
        }
        if c == '#' {
            break;
        }
        if c == '"' || c == '\'' {
            quote = Some(c);
        }
        out.push(c);
        i += 1;
    }
    out
}

/// 把表头原文归一化成**唯一的表标识**。
///
/// TOML 里 `[a.b]`、`[a . b]`、`["a"."b"]` 是同一张表；用原始串比较会漏判，
/// upsert 就会再追加一张同名表，整份文件变成非法。用 JSON 编码每段再拼接，
/// 是为了让 `["a.b"]`（一个键叫 `a.b`）与 `[a.b]`（两层）可区分。
pub fn toml_header_key(raw: &str) -> String {
    let chars: Vec<char> = raw.chars().collect();
    let mut parts: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if let Some(q) = quote {
            if c == '\\' && q == '"' {
                i += 1;
                if i >= chars.len() {
                    cur.push('\\');
                    break;
                }
                match chars[i] {
                    'n' => cur.push('\n'),
                    't' => cur.push('\t'),
                    'r' => cur.push('\r'),
                    'b' => cur.push('\u{8}'),
                    'f' => cur.push('\u{c}'),
                    '"' => cur.push('"'),
                    '\\' => cur.push('\\'),
                    other => {
                        cur.push('\\');
                        cur.push(other);
                    }
                }
                i += 1;
                continue;
            }
            if c == q {
                quote = None;
                if c == '"' && i + 1 < chars.len() && chars[i + 1] == '"' {
                    i += 1;
                }
                i += 1;
                continue;
            }
            cur.push(c);
            i += 1;
            continue;
        }
        if c == '"' || c == '\'' {
            quote = Some(c);
            i += 1;
            continue;
        }
        if c == '.' {
            parts.push(cur.trim().to_string());
            cur.clear();
            i += 1;
            continue;
        }
        cur.push(c);
        i += 1;
    }
    parts.push(cur.trim().to_string());
    parts
        .into_iter()
        .filter(|x| !x.is_empty())
        .map(|x| serde_json::to_string(&x).unwrap_or_default())
        .collect::<Vec<_>>()
        .join(".")
}

/// 遍历"代码行"（跳过处于多行字符串内部的行）。
/// 回调返回 `Some(true)` = 命中并立即返回该行下标；`Some(false)`/`None` = 继续。
pub fn for_each_code_line<F>(lex: &TomlLex, lines: &[String], limit: usize, from: usize, mut f: F) -> Option<usize>
where
    F: FnMut(&str, usize, &str) -> Option<bool>,
{
    let end = limit.min(lines.len());
    for i in from..end {
        if lex.in_multi_at.get(i).copied().unwrap_or(false) {
            continue;
        }
        let raw = lines.get(i).map(|s| s.as_str()).unwrap_or("");
        let code = lex.code_of.get(i).map(|s| s.as_str()).unwrap_or("");
        if f(raw, i, code).unwrap_or(false) {
            return Some(i);
        }
    }
    None
}

/// 找表头 `[header]` 的行号范围（含表头行，到下一个表头或文件尾）。
pub fn toml_section_range(lex: &TomlLex, lines: &[String], header: &str) -> Option<(usize, usize)> {
    let want = toml_header_key(header.trim_matches(|c| c == '[' || c == ']').trim());
    let idx = lex.headers.iter().position(|h| !h.is_array && h.key == want)?;
    let start = lex.headers[idx].line;
    let end = lex.headers.get(idx + 1).map(|h| h.line).unwrap_or(lines.len());
    Some((start, end))
}

/// 找顶层（第一个表头之前）某标量的行号。
pub fn toml_top_key_line(lex: &TomlLex, lines: &[String], key: &str) -> Option<usize> {
    let limit = lex.headers.first().map(|h| h.line).unwrap_or(lines.len());
    for_each_code_line(lex, lines, limit, 0, |_raw, _i, code| {
        let t = code.trim_start();
        if let Some(eq) = t.find('=') {
            if t[..eq].trim() == key {
                return Some(true);
            }
        }
        Some(false)
    })
}

/// TOML 标量的字面量转义（字符串值）。
pub fn toml_string(s: &str) -> String {
    let mut out = String::from("\"");
    for c in s.chars() {
        match c {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' | '\r' | '\t' => out.push(' '),
            c if (c as u32) < 0x20 => out.push(' '),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}

/// 把 TOML 值反引号内的内容还原（`"x"` / `'x'` → `x`）。
pub fn toml_unquote(s: &str) -> String {
    let t = s.trim();
    if t.len() >= 2 {
        let b = t.as_bytes();
        if (b[0] == b'"' && b[t.len() - 1] == b'"') || (b[0] == b'\'' && b[t.len() - 1] == b'\'') {
            return t[1..t.len() - 1].to_string();
        }
    }
    t.to_string()
}

/// 折叠连续空行（只折代码区；多行字符串内部的空行原样保留）。
pub fn fold_blank_lines(lex: &TomlLex, lines: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::with_capacity(lines.len());
    let mut prev_blank = false;
    for (i, l) in lines.iter().enumerate() {
        let blank = l.trim().is_empty();
        let in_multi = lex.in_multi_at.get(i).copied().unwrap_or(false);
        if blank && prev_blank && !in_multi {
            continue;
        }
        out.push(l.clone());
        prev_blank = blank;
    }
    out
}

/// upsert 一个顶层标量（值已是 TOML 字面量）。
pub fn toml_upsert_top_key(text: &str, key: &str, raw_value: &str) -> String {
    let mut lines: Vec<String> = split_lines(text);
    let lex = toml_lex(&lines);
    if let Some(line) = toml_top_key_line(&lex, &lines, key) {
        lines[line] = format!("{key} = {raw_value}");
        return join_lines(&fold_blank_lines(&lex, &lines), text);
    }
    // 插到首个表头之前（跳过开头的空行与注释块之外的位置）
    let insert_at = lex.headers.first().map(|h| h.line).unwrap_or(lines.len());
    let mut idx = insert_at;
    while idx > 0 && lines[idx - 1].trim().is_empty() {
        idx -= 1;
    }
    lines.insert(idx, format!("{key} = {raw_value}"));
    let lex2 = toml_lex(&lines);
    join_lines(&fold_blank_lines(&lex2, &lines), text)
}

/// upsert 一整张表（表体给的是若干行，不含表头）。
pub fn toml_upsert_table(text: &str, header: &str, body_lines: &[String]) -> String {
    let mut lines: Vec<String> = split_lines(text);
    let lex = toml_lex(&lines);
    let block: Vec<String> = std::iter::once(format!("[{header}]"))
        .chain(body_lines.iter().cloned())
        .collect();

    if let Some((start, end)) = toml_section_range(&lex, &lines, header) {
        let mut next: Vec<String> = lines[..start].to_vec();
        next.extend(block);
        if end < lines.len() {
            next.push(String::new());
        }
        next.extend_from_slice(&lines[end..]);
        let lex2 = toml_lex(&next);
        return join_lines(&fold_blank_lines(&lex2, &next), text);
    }

    // 不存在：去尾部空行后追加空行 + 块
    while lines.last().map(|l| l.trim().is_empty()).unwrap_or(false) {
        lines.pop();
    }
    if !lines.is_empty() {
        lines.push(String::new());
    }
    lines.extend(block);
    let lex2 = toml_lex(&lines);
    join_lines(&fold_blank_lines(&lex2, &lines), text)
}

/// 取某张表的键值对（只取标量行）。
pub fn toml_read_table(text: &str, header: &str) -> std::collections::BTreeMap<String, String> {
    let lines = split_lines(text);
    let lex = toml_lex(&lines);
    let mut out = std::collections::BTreeMap::new();
    if let Some((start, end)) = toml_section_range(&lex, &lines, header) {
        for i in start + 1..end {
            if lex.in_multi_at.get(i).copied().unwrap_or(false) {
                continue;
            }
            let code = lex.code_of.get(i).cloned().unwrap_or_default();
            if let Some(eq) = code.find('=') {
                let k = code[..eq].trim().to_string();
                if !k.is_empty() {
                    out.insert(k, lines[i][eq + 1..].trim().to_string());
                }
            }
        }
    }
    out
}

pub fn split_lines(text: &str) -> Vec<String> {
    let t = strip_bom(text).replace("\r\n", "\n");
    t.split('\n').map(|s| s.to_string()).collect()
}

fn join_lines(lines: &[String], original_text: &str) -> String {
    let body = format!("{}\n", lines.join("\n").trim_end_matches('\n').to_string());
    let eol = keep_eol(&body, strip_bom(original_text));
    with_bom(&eol, original_text, None)
}

/* ---------------- 密钥校验 ---------------- */

const PLACEHOLDER_KEYS: [&str; 5] = [
    "dsh-gateway-change-me",
    "dsh-gateway-xxxxxxxx",
    "sk-xxxxxxxx",
    "changeme",
    "placeholder",
];

/// 网关统一 Key 的问题描述，空串表示没问题。
pub fn api_key_problem(key: &str) -> String {
    let k = key.trim();
    if k.is_empty() {
        return "网关统一 Key 未设置 —— 请到「概览」页复制或重新生成".into();
    }
    if PLACEHOLDER_KEYS.iter().any(|p| p.eq_ignore_ascii_case(k)) {
        return format!("网关统一 Key 仍是示例占位值（{k}）。写进客户端后每次请求都会 401。请到「概览」页重新生成。");
    }
    let low = k.to_ascii_lowercase();
    let tmpl = ["sk-", "lgw-", "dsh-gateway-"].iter().any(|p| {
        low.strip_prefix(p)
            .map(|rest| rest.len() >= 6 && rest.chars().all(|c| c == 'x'))
            .unwrap_or(false)
    });
    if tmpl {
        return "网关统一 Key 看起来是模板占位值，请换成真实随机 Key".into();
    }
    let n = k.chars().count();
    if n < 16 {
        return format!("网关统一 Key 太短（{n} 字符）—— 网关鉴权要求 ≥16 字符，否则所有请求都会 401");
    }
    if k.contains('\n') || k.contains('\r') {
        return "网关统一 Key 含换行 —— 写进配置文件会破坏文件格式".into();
    }
    String::new()
}

/* ---------------- TOML 校验 ---------------- */

/// TOML 自检。返回空串表示看起来没问题。
///
/// 只覆盖"本程序可能造成"的那几类错误，不是完整 TOML 解析器：中段 BOM、
/// 括号未闭合、字符串未闭合、同表重复声明、同表键重复。
pub fn toml_validate(text: &str) -> String {
    let raw = text;
    let body = strip_bom(raw);
    let lines = split_lines(body);

    // ① 中段 BOM：只允许出现在文件最开头
    for (i, l) in lines.iter().enumerate() {
        if i == 0 {
            continue;
        }
        if l.contains(BOM) {
            return format!(
                "第 {} 行出现多余的 BOM（U+FEFF）—— 文件开头之外不允许 BOM，Codex 的 TOML 解析器会拒绝整份文件",
                i + 1
            );
        }
    }
    if let Some(i) = lines.iter().position(|l| l.contains(BOM) && !l.trim_start().starts_with(BOM)) {
        return format!("第 {} 行的 BOM 不在行首 —— 会导致 TOML 解析失败", i + 1);
    }

    // ② 行形状 + 括号
    let mut depth: i32 = 0;
    for (i, l) in lines.iter().enumerate() {
        let code = strip_toml_comment(l);
        let t = code.trim();
        if t.is_empty() {
            continue;
        }
        if t.starts_with('[') {
            if !t.ends_with(']') {
                return format!("第 {} 行是表头但缺少右括号：{t}", i + 1);
            }
            continue;
        }
        if !t.contains('=') {
            // 多行数组/内联表续行、或纯值续行
            let before = depth;
            depth += bracket_delta(&code);
            if depth < 0 {
                return format!("第 {} 行的方括号/花括号多了闭合符号", i + 1);
            }
            if before == 0 && depth == 0 {
                return format!("第 {} 行既不是 `键 = 值` 也不是表头/注释：{t}", i + 1);
            }
            continue;
        }
        depth += bracket_delta(&code);
        if depth < 0 {
            return format!("第 {} 行的方括号/花括号多了闭合符号", i + 1);
        }
        if ends_inside_quote(&code) {
            return format!("第 {} 行的字符串没有闭合：{t}", i + 1);
        }
    }
    if depth != 0 {
        return "TOML 语法有问题：方括号/花括号没有闭合（多半是少写了一个 ] 或 }）".into();
    }

    let lex = toml_lex(&lines);
    // ③ 未闭合的多行串
    if let Some(delim) = lex.ends_in_multi {
        let at = lex.in_multi_at.iter().position(|b| *b).map(|i| i + 1).unwrap_or(0);
        return format!("TOML 里有未闭合的多行字符串（{delim}），从第 {at} 行开始");
    }

    // ④ 同表声明两次（数组表允许重复）
    let mut seen: std::collections::HashMap<String, usize> = std::collections::HashMap::new();
    for h in &lex.headers {
        if h.is_array {
            continue;
        }
        if let Some(first) = seen.get(&h.key) {
            return format!(
                "表 [{}] 被声明了两次（第 {} 行与第 {} 行）—— TOML 不允许重复定义同一张表",
                h.name,
                first + 1,
                h.line + 1
            );
        }
        seen.insert(h.key.clone(), h.line);
    }

    // ⑤ 顶层 dotted-key 隐含声明的表不能再显式声明
    for h in &lex.headers {
        if h.is_array {
            continue;
        }
        let parts: Vec<&str> = h.key.split('.').collect();
        for n in 1..parts.len() {
            let prefix = parts[..n].join(".");
            if seen.contains_key(&prefix) {
                return format!(
                    "表 [{}] 的上级 [{}] 已在第 {} 行显式声明，随后又用 [{}] 继续定义 —— TOML 不允许这样重复声明",
                    h.name,
                    prefix,
                    seen[&prefix] + 1,
                    h.name
                );
            }
        }
    }

    // ⑥ 同表内键重复（含第一个表头之前的顶层区）
    let mut cur_key = String::new();
    let mut cur_name = String::from("<顶层>");
    let mut keys: std::collections::HashSet<String> = std::collections::HashSet::new();
    let mut header_of: std::collections::HashMap<usize, &TomlHeader> = std::collections::HashMap::new();
    for h in &lex.headers {
        header_of.insert(h.line, h);
    }
    for i in 0..lines.len() {
        if let Some(h) = header_of.get(&i) {
            cur_key = h.key.clone();
            cur_name = h.name.clone();
            keys.clear();
            continue;
        }
        if lex.in_multi_at.get(i).copied().unwrap_or(false) {
            continue;
        }
        let code = lex.code_of.get(i).cloned().unwrap_or_default();
        let t = code.trim();
        if t.is_empty() {
            continue;
        }
        if let Some(eq) = t.find('=') {
            let k = t[..eq].trim();
            if k.is_empty() || k.contains(' ') || k.contains('.') {
                continue; // 内联表/嵌套键不在本检查范围
            }
            if !keys.insert(k.to_string()) {
                return format!("表 [{cur_name}] 里的键 `{k}` 出现了两次（第 {} 行附近）", i + 1);
            }
            let _ = &cur_key;
        }
    }

    String::new()
}

fn bracket_delta(code: &str) -> i32 {
    let mut d = 0i32;
    let chars: Vec<char> = code.chars().collect();
    let mut quote: Option<char> = None;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if let Some(q) = quote {
            if c == '\\' && q == '"' {
                i += 2;
                continue;
            }
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        match c {
            '"' | '\'' => quote = Some(c),
            '[' | '{' => d += 1,
            ']' | '}' => d -= 1,
            _ => {}
        }
        i += 1;
    }
    d
}

fn ends_inside_quote(code: &str) -> bool {
    let mut quote: Option<char> = None;
    let chars: Vec<char> = code.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if let Some(q) = quote {
            if c == '\\' && q == '"' {
                i += 2;
                continue;
            }
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        if c == '"' || c == '\'' {
            quote = Some(c);
        }
        i += 1;
    }
    quote.is_some()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn header_key_normalizes_quotes_and_spaces() {
        assert_eq!(toml_header_key("a.b"), toml_header_key("a . b"));
        assert_eq!(toml_header_key("\"a\".\"b\""), toml_header_key("a.b"));
        assert_ne!(toml_header_key("\"a.b\""), toml_header_key("a.b"));
    }

    #[test]
    fn lex_ignores_quotes_inside_multiline() {
        let lines: Vec<String> =
            vec!["a = \"\"\"x'''y\"\"\"".to_string(), "b = 1".to_string()];
        let lex = toml_lex(&lines);
        assert!(lex.ends_in_multi.is_none());
        assert!(lex.headers.is_empty());
    }

    #[test]
    fn upsert_top_key_replaces_in_place() {
        let src = "model = \"old\"\n\n[model_providers.x]\nbase_url = \"u\"\n";
        let out = toml_upsert_top_key(src, "model", "\"new\"");
        assert!(out.contains("model = \"new\""));
        assert!(!out.contains("\"old\""));
    }

    #[test]
    fn upsert_table_creates_then_replaces() {
        let src = "model = \"m\"\n";
        let body = vec!["name = \"LLM Gateway\"".to_string(), "base_url = \"http://127.0.0.1:1/v1\"".to_string()];
        let once = toml_upsert_table(src, "model_providers.llmgateway", &body);
        assert!(once.contains("[model_providers.llmgateway]"));
        let twice = toml_upsert_table(&once, "model_providers.llmgateway", &body);
        assert_eq!(twice.matches("[model_providers.llmgateway]").count(), 1);
        assert!(toml_validate(&twice).is_empty(), "{}", toml_validate(&twice));
    }

    #[test]
    fn validate_catches_duplicate_table_and_bom() {
        assert!(!toml_validate("[a]\nx = 1\n[a]\ny = 2\n").is_empty());
        assert!(!toml_validate("a = 1\n\u{FEFF}b = 2\n").is_empty());
        assert!(toml_validate("a = 1\n[b]\nc = 2\n").is_empty());
    }

    #[test]
    fn api_key_problem_matches_node_rules() {
        assert!(!api_key_problem("").is_empty());
        assert!(!api_key_problem("dsh-gateway-change-me").is_empty());
        assert!(!api_key_problem("sk-xxxxxxxxxx").is_empty());
        assert!(!api_key_problem("short").is_empty());
        assert!(api_key_problem("lgw-0123456789abcdef0123456789abcdef").is_empty());
    }

    #[test]
    fn keep_eol_follows_majority() {
        assert_eq!(keep_eol("a\nb\n", "a\r\nb\r\n"), "a\r\nb\r\n");
        assert_eq!(keep_eol("a\nb\n", "a\nb\nc\n"), "a\nb\n");
    }

    #[test]
    fn write_atomic_makes_backup_and_restores() {
        let dir = std::env::temp_dir().join(format!("lgw-util-test-{}", random_tag()));
        fs::create_dir_all(&dir).unwrap();
        let f = dir.join("x.json");
        fs::write(&f, "{\"a\":1}\n").unwrap();
        let w = write_atomic(&f, "{\"a\":2}\n");
        assert!(w.ok);
        assert!(w.backup.is_some());
        assert_eq!(fs::read_to_string(&f).unwrap(), "{\"a\":2}\n");
        let r = restore(&f, None);
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(fs::read_to_string(&f).unwrap(), "{\"a\":1}\n");
        let _ = fs::remove_dir_all(&dir);
    }
}
