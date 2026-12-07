// targets.rs — 五个「一键写入」目标
//
// 对应 `desktop/src/writers/target-{claude-code,codex,opencode,envscript,dsh}.js`。
// 每个目标都遵守同一套契约：
//   preview(ctx) → { ok, guard[], warnings[], files[{action,path,before,after,note}], summary, baseUrl }
//   apply(ctx)   → { ok, files[], backups[], nextSteps[], error? }
//   restore(ctx) → { ok, files[], from? }
//
// ⚠ preview 的 `after` **必须打码**（它会被截图外传），apply 才写明文。

#![allow(dead_code)]

use super::models;
use super::util;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};

pub const TARGETS: [(&str, &str, &str, &str); 5] = [
    ("dsh", "dsh（DSH harness / DSH 桌面版）", "写入 settings.yaml 的提供商配置（需引擎支持）", "http://127.0.0.1:{port} 或 /v1"),
    ("claude-code", "Claude Code", "写入 ~/.claude/settings.json 的 env 变量", "http://127.0.0.1:{port}"),
    ("codex", "Codex CLI", "写入 ~/.codex/config.toml 与 auth.json", "http://127.0.0.1:{port}/v1"),
    ("opencode", "opencode", "写入 ~/.config/opencode/opencode.json", "http://127.0.0.1:{port}/v1"),
    ("envscript", "通用环境变量脚本", "在数据目录生成 cmd/ps1/sh 三个脚本", "http://127.0.0.1:{port}/v1"),
];

/// 写入上下文。
#[derive(Clone)]
pub struct Ctx {
    pub port: u16,
    pub api_key: String,
    pub config: Value,
    pub config_path: PathBuf,
    pub data_dir: PathBuf,
    pub home: PathBuf,
    /// 用户在界面上选的模型（空 = 用默认）
    pub model: Option<String>,
    pub wire_api: String,
    pub auth_mode: String,
    pub small_model: Option<String>,
}

impl Ctx {
    pub fn base_url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }
    fn openai_base(&self) -> String {
        format!("{}/v1", self.base_url())
    }
    fn chosen(&self) -> String {
        // ⚠ 这里**不能**走 `pick_default_model`：它会静默把不存在的模型换成清单
        // 第一个，于是"用户指定的模型已失效"这件事被吞掉，界面照样显示可以写入。
        // 只有用户没指定时才回落默认。
        match self.model.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(m) => m.to_string(),
            None => models::pick_default_model(&self.config, None),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct Preview {
    pub ok: bool,
    pub guard: Vec<String>,
    pub warnings: Vec<String>,
    pub files: Vec<Value>,
    pub summary: String,
    pub base_url: String,
}

impl Preview {
    fn fail(mut self, msg: impl Into<String>) -> Self {
        self.ok = false;
        self.guard.push(msg.into());
        self
    }
    pub fn to_json(&self) -> Value {
        json!({
            "ok": self.ok,
            "guard": self.guard,
            "warnings": self.warnings,
            "files": self.files,
            "summary": self.summary,
            "baseUrl": self.base_url,
        })
    }
}

fn file_obj(action: &str, path: &Path, before: &str, after: &str, note: &str) -> Value {
    json!({
        "action": action,
        "path": path.display().to_string(),
        "before": before,
        "after": after,       // 已打码
        "note": note,
    })
}

fn action_of(exists: bool) -> &'static str {
    if exists { "modify" } else { "create" }
}

/// 所有目标共用的前置闸门：统一 Key 必须可用、清单里必须有模型。
fn common_guard(p: Preview, ctx: &Ctx) -> Preview {
    let key_problem = util::api_key_problem(&ctx.api_key);
    let p = if key_problem.is_empty() { p } else { p.fail(key_problem) };
    if models::collect_model_names(&ctx.config).is_empty() {
        return p.fail("网关配置里一家启用的供应商都没有模型 —— 请先在「供应商」页添加模型");
    }
    p
}

/* ---------------- Claude Code ---------------- */

pub const CLAUDE_MANAGED_KEYS: [&str; 7] = [
    "ANTHROPIC_BASE_URL",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_MODEL",
    "ANTHROPIC_DEFAULT_OPUS_MODEL",
    "ANTHROPIC_DEFAULT_SONNET_MODEL",
    "ANTHROPIC_DEFAULT_HAIKU_MODEL",
    "ANTHROPIC_SMALL_FAST_MODEL",
];

pub fn claude_path(ctx: &Ctx) -> PathBuf {
    ctx.home.join(".claude").join("settings.json")
}

fn claude_env_patch(ctx: &Ctx) -> Vec<(String, String)> {
    let main = ctx.chosen();
    let small = ctx
        .small_model
        .clone()
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| main.clone());
    vec![
        ("ANTHROPIC_BASE_URL".into(), ctx.base_url()),
        ("ANTHROPIC_AUTH_TOKEN".into(), ctx.api_key.clone()),
        ("ANTHROPIC_MODEL".into(), main.clone()),
        ("ANTHROPIC_DEFAULT_OPUS_MODEL".into(), main.clone()),
        ("ANTHROPIC_DEFAULT_SONNET_MODEL".into(), main.clone()),
        ("ANTHROPIC_DEFAULT_HAIKU_MODEL".into(), small.clone()),
        ("ANTHROPIC_SMALL_FAST_MODEL".into(), small),
    ]
}

/// 生成写后的 settings.json 值（evn 键按字母序重排，顶层 model 一并改写）。
pub fn claude_build(ctx: &Ctx, before: &Value) -> Value {
    let mut root = before.clone();
    if !root.is_object() {
        root = Value::Object(Map::new());
    }
    if let Value::Object(o) = &mut root {
        o.remove("__parseError");
        let mut env: Map<String, Value> = match o.get("env") {
            Some(Value::Object(e)) => e.clone(),
            _ => Map::new(),
        };
        for (k, v) in claude_env_patch(ctx) {
            env.insert(k, Value::String(v));
        }
        let mut sorted = Map::new();
        let mut keys: Vec<&String> = env.keys().collect();
        keys.sort();
        for k in keys {
            sorted.insert(k.clone(), env[k].clone());
        }
        o.insert("env".into(), Value::Object(sorted));
        o.insert("model".into(), Value::String(ctx.chosen()));
    }
    root
}

pub fn claude_preview(ctx: &Ctx) -> Preview {
    let mut p = Preview {
        ok: true,
        base_url: ctx.base_url(),
        ..Default::default()
    };
    p = common_guard(p, ctx);
    let path = claude_path(ctx);
    let before = util::read_json(&path);
    if let Some(err) = before.get("__parseError").and_then(|v| v.as_str()) {
        return p.fail(format!("现有的 settings.json 无法解析（{err}）—— 请先修好它，或删掉它再写入"));
    }
    let mut p = p;
    p.guard.extend(
        [
            models::chosen_model_problem(&ctx.config, &ctx.chosen()),
            models::chosen_model_problem(
                &ctx.config,
                ctx.small_model.as_deref().unwrap_or(&ctx.chosen()),
            ),
        ]
        .into_iter()
        .filter(|s| !s.is_empty()),
    );
    let after = claude_build(ctx, &before);
    let existed = util::exists(&path);
    let before_text = if existed {
        serde_json::to_string_pretty(&before).unwrap_or_default()
    } else {
        String::new()
    };
    let after_text = serde_json::to_string_pretty(&util::redact(&after, 0)).unwrap_or_default();
    // 打印到预览时也用与写入完全一致的序列化（缩进 2 + 行尾跟随原文）
    p.files.push(file_obj(
        action_of(existed),
        &path,
        &before_text,
        &util::keep_eol(&after_text, &before_text),
        "设置 ANTHROPIC_BASE_URL / ANTHROPIC_AUTH_TOKEN / ANTHROPIC_MODEL 等 7 个环境变量",
    ));
    if !p.ok {
        return p;
    }
    p.summary = format!(
        "把 Claude Code 指向 http://127.0.0.1:{}/v1（模型 {}{}）",
        ctx.port,
        ctx.chosen(),
        if ctx.small_model.is_some() { "，另有小快模型" } else { "" }
    );
    p
}

pub fn claude_apply(ctx: &Ctx) -> ApplyResult {
    let path = claude_path(ctx);
    let target = util::read_target(&path);
    if !target.ok {
        return ApplyResult::fail(format!(
            "现有 settings.json 存在但读不出来（{}），已中止以免覆盖你的原有内容",
            target.error.unwrap_or_default()
        ));
    }
    let before = match util::parse_json_object(&target.text) {
        Ok(v) => v,
        Err(e) => {
            return ApplyResult::fail(format!(
                "目标文件当前无法解析（{e}），已中止以免覆盖你的原有内容"
            ))
        }
    };
    let after = claude_build(ctx, &before);
    let text = util::stringify_json(&after, &target.text, Some(target.bom));
    let w = util::write_atomic(&path, &text);
    if !w.ok {
        return ApplyResult::fail(w.error.unwrap_or_default());
    }
    let mut r = ApplyResult::ok(vec![path.display().to_string()]);
    if let Some(b) = w.backup {
        r.backups.push(b);
    }
    r.next_steps = vec![
        "重启 Claude Code（已在运行的会话不会重新读取配置）".into(),
        "用 `claude doctor` 复核配置；状态栏里应能看到新的 base URL 与模型".into(),
    ];
    r
}

/* ---------------- Codex CLI ---------------- */

const CODEX_PROVIDER_ID: &str = "llmgateway";
const CODEX_ENV_VAR: &str = "LLM_GATEWAY_API_KEY";

pub fn codex_paths(ctx: &Ctx) -> (PathBuf, PathBuf) {
    let dir = ctx.home.join(".codex");
    (dir.join("config.toml"), dir.join("auth.json"))
}

fn codex_wire(ctx: &Ctx) -> &'static str {
    if ctx.wire_api == "chat" { "chat" } else { "responses" }
}

fn codex_auth_mode(ctx: &Ctx) -> &'static str {
    match ctx.auth_mode.as_str() {
        "bearer" => "bearer",
        "envKey" => "envKey",
        _ => "authJson",
    }
}

pub fn codex_build(ctx: &Ctx, before: &str) -> String {
    let wire = codex_wire(ctx);
    let base = ctx.openai_base();
    let mut text = before.to_string();
    // ⚠ TOML 要求顶层键在表头之前：先写顶层键，再写表，否则新键会落进最后一张表里。
    text = util::toml_upsert_top_key(&text, "model_provider", &util::toml_string(CODEX_PROVIDER_ID));
    text = util::toml_upsert_top_key(&text, "model", &util::toml_string(&ctx.chosen()));
    if codex_auth_mode(ctx) == "authJson" {
        // auth.json 模式：让 Codex 把凭据存在文件里，而不是走 keyring
        text = util::toml_upsert_top_key(&text, "cli_auth_credentials_store", &util::toml_string("file"));
    }
    let mut body = vec![
        format!("name = {}", util::toml_string("LLM Gateway")),
        format!("base_url = {}", util::toml_string(&base)),
        format!("wire_api = {}", util::toml_string(wire)),
    ];
    match codex_auth_mode(ctx) {
        "bearer" => body.push(format!(
            "experimental_bearer_token = {}",
            util::toml_string(&ctx.api_key)
        )),
        "envKey" => body.push(format!("env_key = {}", util::toml_string(CODEX_ENV_VAR))),
        _ => {}
    }
    util::toml_upsert_table(&text, &format!("model_providers.{CODEX_PROVIDER_ID}"), &body)
}

fn codex_auth_json(ctx: &Ctx, before: &Value) -> Value {
    let mut root = if before.is_object() { before.clone() } else { Value::Object(Map::new()) };
    if let Value::Object(o) = &mut root {
        o.remove("__parseError");
        o.insert("OPENAI_API_KEY".into(), Value::String(ctx.api_key.clone()));
    }
    root
}

pub fn codex_preview(ctx: &Ctx) -> Preview {
    let mut p = Preview { ok: true, base_url: ctx.openai_base(), ..Default::default() };
    p = common_guard(p, ctx);
    let (cfg_path, auth_path) = codex_paths(ctx);
    let target = util::read_target(&cfg_path);
    if !target.ok {
        return p.fail(format!(
            "现有 config.toml 读不出来（{}）",
            target.error.unwrap_or_default()
        ));
    }
    let problem = util::toml_validate(&target.text);
    if !problem.is_empty() {
        return p.fail(format!(
            "现有 config.toml 本身就不是合法 TOML（{problem}）—— 请先修好它。若不确定，可以先把它改名备份，再点写入"
        ));
    }
    p.guard.push(models::chosen_model_problem(&ctx.config, &ctx.chosen()));
    p.guard.retain(|s| !s.is_empty());
    if !p.ok {
        return p;
    }
    let after = codex_build(ctx, &target.text);
    let problem = util::toml_validate(&after);
    if !problem.is_empty() {
        return p.fail(format!("改完的 config.toml 不是合法 TOML（{problem}）—— 已拦下，未写入"));
    }
    let existed = util::exists(&cfg_path);
    p.files.push(file_obj(
        action_of(existed),
        &cfg_path,
        &target.text,
        &util::redact(&Value::String(after.clone()), 0)
            .as_str()
            .unwrap_or("")
            .to_string(),
        "写入 model_provider / model 与 [model_providers.llmgateway] 表",
    ));
    if codex_auth_mode(ctx) == "authJson" {
        let before_auth = util::read_json(&auth_path);
        if let Some(err) = before_auth.get("__parseError").and_then(|v| v.as_str()) {
            return p.fail(format!("现有的 auth.json 无法解析（{err}）—— 请先修好它"));
        }
        let after_auth = codex_auth_json(ctx, &before_auth);
        p.files.push(file_obj(
            action_of(util::exists(&auth_path)),
            &auth_path,
            &serde_json::to_string_pretty(&before_auth).unwrap_or_default(),
            &serde_json::to_string_pretty(&util::redact(&after_auth, 0)).unwrap_or_default(),
            "写入 OPENAI_API_KEY（Codex 从这里读凭据）",
        ));
    }
    p.summary = format!(
        "把 Codex CLI 指向 {}（wire_api={}，模型 {}）",
        ctx.openai_base(),
        codex_wire(ctx),
        ctx.chosen()
    );
    p
}

pub fn codex_apply(ctx: &Ctx) -> ApplyResult {
    let (cfg_path, auth_path) = codex_paths(ctx);
    let target = util::read_target(&cfg_path);
    if !target.ok {
        return ApplyResult::fail(format!(
            "现有 config.toml 读不出来（{}）",
            target.error.unwrap_or_default()
        ));
    }
    let problem = util::toml_validate(&target.text);
    if !problem.is_empty() {
        return ApplyResult::fail(format!("现有 config.toml 本身就不是合法 TOML（{problem}），已中止"));
    }
    let after = codex_build(ctx, &target.text);
    let problem = util::toml_validate(&after);
    if !problem.is_empty() {
        return ApplyResult::fail(format!("改完的 config.toml 不是合法 TOML（{problem}），已拦下未写入"));
    }
    let w = util::write_atomic(&cfg_path, &after);
    if !w.ok {
        return ApplyResult::fail(w.error.unwrap_or_default());
    }
    let mut backups: Vec<String> = w.backup.clone().into_iter().collect();
    let before_cfg_text = target.text.clone();

    if codex_auth_mode(ctx) == "authJson" {
        let before_auth = util::read_json(&auth_path);
        let after_auth = codex_auth_json(ctx, &before_auth);
        let text = util::stringify_json(&after_auth, "", None);
        let w2 = util::write_atomic(&auth_path, &text);
        if !w2.ok {
            // ⚠ 两个文件要么一起生效、要么都不动：auth.json 写失败就把 config.toml 回滚
            let rollback = if target.exists {
                util::write_atomic(&cfg_path, &before_cfg_text)
            } else {
                let _ = std::fs::remove_file(&cfg_path);
                util::WriteResult { ok: true, backup: None, error: None }
            };
            return ApplyResult::fail(format!(
                "写入 auth.json 失败（{}）；{}",
                w2.error.unwrap_or_default(),
                if rollback.ok {
                    "已用备份回滚 config.toml，原文件未受影响。".to_string()
                } else {
                    format!("且自动回滚失败，请用 {} 手工恢复。", w.backup.clone().unwrap_or_default())
                }
            ));
        }
        backups.extend(w2.backup);
        return ApplyResult {
            ok: true,
            files: vec![cfg_path.display().to_string(), auth_path.display().to_string()],
            backups,
            next_steps: vec![
                "重启 Codex CLI 使其重新读取 config.toml".into(),
                "用 `codex --help` 或一次简单对话确认 base_url 生效".into(),
            ],
            error: None,
        };
    }

    ApplyResult {
        ok: true,
        files: vec![cfg_path.display().to_string()],
        backups,
        next_steps: vec![
            "重启 Codex CLI 使其重新读取 config.toml".into(),
            if codex_auth_mode(ctx) == "envKey" {
                format!("请确保环境变量 {CODEX_ENV_VAR} 已设为网关统一 Key（本程序没有替你设置它，免得把 Key 写进系统环境）")
            } else {
                "用的是 bearer 模式：Key 已写进 config.toml，注意别把该文件提交到仓库".into()
            },
        ],
        error: None,
    }
}

/* ---------------- opencode ---------------- */

pub fn opencode_path(ctx: &Ctx) -> PathBuf {
    let primary = ctx.home.join(".config").join("opencode").join("opencode.json");
    if util::exists(&primary) {
        return primary;
    }
    // 回落到 %APPDATA%\opencode\opencode.json
    if let Ok(appdata) = std::env::var("APPDATA") {
        let fallback = PathBuf::from(appdata).join("opencode").join("opencode.json");
        if util::exists(&fallback) {
            return fallback;
        }
    }
    primary
}

pub fn opencode_build(ctx: &Ctx, before: &Value) -> Value {
    let mut root = if before.is_object() { before.clone() } else { Value::Object(Map::new()) };
    if let Value::Object(o) = &mut root {
        o.remove("__parseError");
        o.entry("$schema".to_string())
            .or_insert_with(|| Value::String("https://opencode.ai/config.json".into()));
        let mut provider = match o.get("provider") {
            Some(Value::Object(p)) => p.clone(),
            _ => Map::new(),
        };
        let mut models_map = Map::new();
        for name in models::collect_model_names(&ctx.config) {
            let mut m = Map::new();
            m.insert("name".into(), Value::String(name.clone()));
            models_map.insert(name, Value::Object(m));
        }
        let mut entry = Map::new();
        entry.insert(
            "npm".into(),
            Value::String("@ai-sdk/openai-compatible".into()),
        );
        entry.insert("name".into(), Value::String("LLM Gateway".into()));
        let mut options = Map::new();
        options.insert("baseURL".into(), Value::String(ctx.openai_base()));
        options.insert("apiKey".into(), Value::String(ctx.api_key.clone()));
        entry.insert("options".into(), Value::Object(options));
        entry.insert("models".into(), Value::Object(models_map));
        provider.insert("llmgateway".into(), Value::Object(entry));
        o.insert("provider".into(), Value::Object(provider));
        o.insert(
            "model".into(),
            Value::String(format!("llmgateway/{}", ctx.chosen())),
        );
    }
    root
}

pub fn opencode_preview(ctx: &Ctx) -> Preview {
    let mut p = Preview { ok: true, base_url: ctx.openai_base(), ..Default::default() };
    p = common_guard(p, ctx);
    let path = opencode_path(ctx);
    let before = util::read_json(&path);
    if let Some(err) = before.get("__parseError").and_then(|v| v.as_str()) {
        return p.fail(format!("现有的 opencode.json 无法解析（{err}）—— 请先修好它"));
    }
    p.guard.push(models::chosen_model_problem(&ctx.config, &ctx.chosen()));
    p.guard.retain(|s| !s.is_empty());
    if !p.ok {
        return p;
    }
    let after = opencode_build(ctx, &before);
    let existed = util::exists(&path);
    p.files.push(file_obj(
        action_of(existed),
        &path,
        &serde_json::to_string_pretty(&before).unwrap_or_default(),
        &serde_json::to_string_pretty(&util::redact(&after, 0)).unwrap_or_default(),
        "新增 provider.llmgateway（@ai-sdk/openai-compatible）并设为默认模型",
    ));
    p.summary = format!(
        "把 opencode 指向 {}（模型 llmgateway/{}）",
        ctx.openai_base(),
        ctx.chosen()
    );
    p
}

pub fn opencode_apply(ctx: &Ctx) -> ApplyResult {
    let path = opencode_path(ctx);
    let target = util::read_target(&path);
    if !target.ok {
        return ApplyResult::fail(format!(
            "现有 opencode.json 读不出来（{}），已中止",
            target.error.unwrap_or_default()
        ));
    }
    let before = match util::parse_json_object(&target.text) {
        Ok(v) => v,
        Err(e) => return ApplyResult::fail(format!("目标文件当前无法解析（{e}），已中止")),
    };
    let after = opencode_build(ctx, &before);
    let text = util::stringify_json(&after, &target.text, Some(target.bom));
    let w = util::write_atomic(&path, &text);
    if !w.ok {
        return ApplyResult::fail(w.error.unwrap_or_default());
    }
    ApplyResult {
        ok: true,
        files: vec![path.display().to_string()],
        backups: w.backup.into_iter().collect(),
        next_steps: vec!["重启 opencode（它只在启动时读配置）".into()],
        error: None,
    }
}

/* ---------------- 环境变量脚本 ---------------- */

pub fn envscript_paths(ctx: &Ctx) -> Vec<PathBuf> {
    let dir = ctx.data_dir.join("clients");
    vec![
        dir.join("llm-gateway-env.cmd"),
        dir.join("llm-gateway-env.ps1"),
        dir.join("llm-gateway-env.sh"),
        dir.join("endpoints.txt"),
    ]
}

/// 给"给人照抄的命令"净化模型名：`x&calc` 这种会真的执行后面的命令。
fn safe_name(s: &str) -> String {
    s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "._:/-".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect()
}

fn q_cmd(s: &str) -> Option<String> {
    if s.contains('"') {
        return None;
    }
    Some(s.replace('%', "%%"))
}

fn disp_cmd(s: &str) -> String {
    s.chars()
        .filter(|c| !"&|<>^%\"()".contains(*c))
        .collect()
}

fn q_ps(s: &str) -> String {
    s.replace('\'', "''")
}

fn q_sh(s: &str) -> String {
    s.replace('\'', "'\\''")
}

fn envscript_contents(ctx: &Ctx) -> Vec<(PathBuf, String)> {
    let paths = envscript_paths(ctx);
    let openai = ctx.openai_base();
    let anthropic = ctx.base_url();
    let key = ctx.api_key.clone();
    let models_list = models::collect_model_names(&ctx.config);
    let main = ctx.chosen();

    let mut cmd = String::from("@echo off\r\n");
    cmd.push_str("REM 由 LLM Gateway Rust 生成 —— 把当前终端指向本机网关\r\n");
    cmd.push_str("REM 用法：在 cmd 里执行  call \"%~f0\"\r\n");
    for (name, val) in [
        ("OPENAI_BASE_URL", &openai),
        ("OPENAI_API_BASE", &openai),
        ("ANTHROPIC_BASE_URL", &anthropic),
    ] {
        cmd.push_str(&format!("set \"{name}={}\"\r\n", disp_cmd(val)));
    }
    for name in ["OPENAI_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY", "LLM_GATEWAY_API_KEY"] {
        match q_cmd(&key) {
            Some(v) => cmd.push_str(&format!("set \"{name}={v}\"\r\n")),
            None => cmd.push_str(&format!("REM {name} 含双引号，已省略以免破坏脚本\r\n")),
        }
    }
    cmd.push_str(&format!("set \"LLM_GATEWAY_MODEL={}\"\r\n", disp_cmd(&safe_name(&main))));
    cmd.push_str("echo 已指向 LLM Gateway（%OPENAI_BASE_URL%）\r\n");

    let mut ps = String::from("# 由 LLM Gateway Rust 生成 —— 在当前 PowerShell 会话里指向本机网关\n");
    ps.push_str("# 用法：. \".\\llm-gateway-env.ps1\"\n");
    for (name, val) in [
        ("OPENAI_BASE_URL", &openai),
        ("OPENAI_API_BASE", &openai),
        ("ANTHROPIC_BASE_URL", &anthropic),
        ("OPENAI_API_KEY", &key),
        ("ANTHROPIC_AUTH_TOKEN", &key),
        ("ANTHROPIC_API_KEY", &key),
        ("LLM_GATEWAY_API_KEY", &key),
    ] {
        ps.push_str(&format!("$env:{name} = '{}'\n", q_ps(val)));
    }
    ps.push_str(&format!("$env:LLM_GATEWAY_MODEL = '{}'\n", q_ps(&safe_name(&main))));
    ps.push_str(&format!("Write-Host \"已指向 LLM Gateway（{openai}）\"\n"));

    let mut sh = String::from("#!/bin/sh\n# 由 LLM Gateway Rust 生成 —— 在当前 shell 里指向本机网关\n");
    sh.push_str("# 用法：. ./llm-gateway-env.sh\n");
    for (name, val) in [
        ("OPENAI_BASE_URL", &openai),
        ("OPENAI_API_BASE", &openai),
        ("ANTHROPIC_BASE_URL", &anthropic),
        ("OPENAI_API_KEY", &key),
        ("ANTHROPIC_AUTH_TOKEN", &key),
        ("ANTHROPIC_API_KEY", &key),
        ("LLM_GATEWAY_API_KEY", &key),
    ] {
        sh.push_str(&format!("export {name}='{}'\n", q_sh(val)));
    }
    sh.push_str(&format!("export LLM_GATEWAY_MODEL='{}'\n", q_sh(&safe_name(&main))));
    sh.push_str(&format!("echo \"已指向 LLM Gateway（{openai}）\"\n"));

    let mut ep = String::from("LLM Gateway —— 各客户端填法速查\r\n");
    ep.push_str(&format!(
        "\r\nOpenAI 兼容 Base URL: {openai}\r\nAnthropic 兼容 Base URL: {anthropic}\r\n统一 Key: {key}\r\n"
    ));
    ep.push_str(&format!("\r\n模型清单（{} 个）:\r\n", models_list.len()));
    for m in &models_list {
        ep.push_str(&format!("  - {m}\r\n"));
    }
    ep.push_str(&format!(
        "\r\n自检: curl {openai}/models -H \"Authorization: Bearer <key>\"\r\n"
    ));
    ep.push_str(
        "\r\nAider:            aide --openai-api-base <OpenAI Base URL> --openai-api-key <key> --model openai/<模型>\r\n",
    );
    ep.push_str("Continue / Cline / Chatbox: 选 OpenAI 兼容，Base URL 填上面的 OpenAI 地址，Key 填上面的统一 Key\r\n");
    ep.push_str("（Gemini CLI 走 /v1beta，本网关不提供该协议，接不进来）\r\n");

    vec![
        (paths[0].clone(), cmd),
        (paths[1].clone(), ps),
        (paths[2].clone(), sh),
        (paths[3].clone(), ep),
    ]
}

pub fn envscript_preview(ctx: &Ctx) -> Preview {
    let mut p = Preview { ok: true, base_url: ctx.openai_base(), ..Default::default() };
    p = common_guard(p, ctx);
    if !p.ok {
        return p;
    }
    for (path, content) in envscript_contents(ctx) {
        let before = util::read_text(&path);
        p.files.push(file_obj(
            if util::exists(&path) { "replace" } else { "create" },
            &path,
            "",
            &content,
            "生成可直接 call / dot-source 的环境变量脚本",
        ));
        let _ = before;
    }
    p.summary = format!(
        "在 {} 生成 4 个文件：cmd / ps1 / sh 三个环境变量脚本 + endpoints.txt 速查",
        ctx.data_dir.join("clients").display()
    );
    p
}

pub fn envscript_apply(ctx: &Ctx) -> ApplyResult {
    let mut files = Vec::new();
    let mut backups = Vec::new();
    for (path, content) in envscript_contents(ctx) {
        let w = util::write_atomic(&path, &content);
        if !w.ok {
            return ApplyResult::fail(format!(
                "写入 {} 失败：{}",
                path.display(),
                w.error.unwrap_or_default()
            ));
        }
        if let Some(b) = w.backup {
            backups.push(b);
        }
        files.push(path.display().to_string());
    }
    ApplyResult {
        ok: true,
        files,
        backups,
        next_steps: vec![
            "cmd：`call \"<数据目录>\\clients\\llm-gateway-env.cmd\"`".into(),
            "PowerShell：`. \"<数据目录>\\clients\\llm-gateway-env.ps1\"`".into(),
            "bash/sh：`. <数据目录>/clients/llm-gateway-env.sh`".into(),
        ],
        error: None,
    }
}

/* ---------------- 统一入口 ---------------- */

#[derive(Debug, Clone, Default)]
pub struct ApplyResult {
    pub ok: bool,
    pub files: Vec<String>,
    pub backups: Vec<String>,
    pub next_steps: Vec<String>,
    pub error: Option<String>,
}

impl ApplyResult {
    pub fn ok(files: Vec<String>) -> Self {
        Self { ok: true, files, backups: Vec::new(), next_steps: Vec::new(), error: None }
    }
    pub fn fail(err: impl Into<String>) -> Self {
        Self { ok: false, files: Vec::new(), backups: Vec::new(), next_steps: Vec::new(), error: Some(err.into()) }
    }
    pub fn to_json(&self) -> Value {
        json!({
            "ok": self.ok,
            "files": self.files,
            "backups": self.backups,
            "nextSteps": self.next_steps,
            "error": self.error,
        })
    }
}

#[derive(Debug, Clone, Default)]
pub struct RestoreOut {
    pub ok: bool,
    pub files: Vec<String>,
    pub from: Option<String>,
    pub error: Option<String>,
}

impl RestoreOut {
    pub fn to_json(&self) -> Value {
        json!({
            "ok": self.ok,
            "files": self.files,
            "from": self.from,
            "error": self.error,
        })
    }
}

pub fn paths_of(id: &str, ctx: &Ctx) -> Vec<PathBuf> {
    match id {
        "claude-code" => vec![claude_path(ctx)],
        "codex" => {
            let (a, b) = codex_paths(ctx);
            vec![a, b]
        }
        "opencode" => vec![opencode_path(ctx)],
        "envscript" => envscript_paths(ctx),
        _ => Vec::new(),
    }
}

pub fn preview(id: &str, ctx: &Ctx) -> Preview {
    match id {
        "claude-code" => claude_preview(ctx),
        "codex" => codex_preview(ctx),
        "opencode" => opencode_preview(ctx),
        "envscript" => envscript_preview(ctx),
        "dsh" => Preview {
            ok: false,
            base_url: ctx.base_url(),
            guard: vec![
                "「dsh」目标需要引擎的 `--write-dsh` 子命令，当前 Rust 引擎尚未实现；本版请用 Electron 版写入，或手工把 gateway 提供商加进 settings.yaml".into(),
            ],
            summary: String::new(),
            ..Default::default()
        },
        _ => Preview {
            ok: false,
            guard: vec![format!("未知的写入目标：{id}")],
            ..Default::default()
        },
    }
}

pub fn apply(id: &str, ctx: &Ctx) -> ApplyResult {
    match id {
        "claude-code" => claude_apply(ctx),
        "codex" => codex_apply(ctx),
        "opencode" => opencode_apply(ctx),
        "envscript" => envscript_apply(ctx),
        "dsh" => ApplyResult::fail(
            "「dsh」目标的写入需要引擎的 `--write-dsh`（当前 Rust 引擎未实现）。为了不弄坏你的 settings.yaml，本版不代写；请用同功能的 Electron 版完成这一步。",
        ),
        _ => ApplyResult::fail(format!("未知的写入目标：{id}")),
    }
}

pub fn restore(id: &str, ctx: &Ctx) -> RestoreOut {
    let files = paths_of(id, ctx);
    if files.is_empty() {
        return RestoreOut {
            ok: false,
            files: Vec::new(),
            from: None,
            error: Some(format!("该目标没有可恢复的文件：{id}")),
        };
    }
    let mut restored = Vec::new();
    let mut froms = Vec::new();
    let mut errors = Vec::new();
    for f in files {
        if util::backup_info(&f, None).is_none() {
            continue;
        }
        let r = util::restore(&f, None);
        if r.ok {
            restored.push(f.display().to_string());
            if let Some(from) = r.from {
                froms.push(from);
            }
        } else {
            errors.push(format!("{}：{}", f.display(), r.error.unwrap_or_default()));
        }
    }
    if restored.is_empty() && !errors.is_empty() {
        return RestoreOut { ok: false, files: Vec::new(), from: None, error: Some(errors.join("；")) };
    }
    if restored.is_empty() {
        return RestoreOut {
            ok: false,
            files: Vec::new(),
            from: None,
            error: Some("没有找到备份 —— 这个目标还没有被本程序写入过，无需恢复".into()),
        };
    }
    RestoreOut { ok: true, files: restored, from: froms.into_iter().next(), error: None }
}

/// `write:detect` —— 只读探测每个目标是否已装/已被本程序写入。
pub fn detect(ctx: &Ctx) -> Value {
    let mut out = Vec::new();
    for (id, name, method, hint) in TARGETS {
        let paths = paths_of(id, ctx);
        let primary = paths.first().cloned();
        let installed = primary.as_ref().map(|p| util::exists(p)).unwrap_or(false);
        let backed_up = paths.iter().any(|p| util::backup_info(p, None).is_some());
        out.push(json!({
            "id": id,
            "name": name,
            "method": method,
            "baseUrlHint": hint.replace("{port}", &ctx.port.to_string()),
            "exists": installed,
            "installed": installed || backed_up,
            "path": primary.map(|p| p.display().to_string()).unwrap_or_default(),
        }));
    }
    json!({
        "ok": true,
        "targets": out,
        "migratedApply": true,
        "home": ctx.home.display().to_string(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ctx() -> Ctx {
        let home = std::env::temp_dir().join("lgw-targets-home");
        Ctx {
            port: 3091,
            api_key: "lgw-0123456789abcdef0123456789abcdef".into(),
            config: json!({"providers":[{"id":"p","models":["m1","m2"]}]}),
            config_path: home.join("gateway.config.json"),
            data_dir: home.join("data"),
            home,
            model: None,
            wire_api: "responses".into(),
            auth_mode: "authJson".into(),
            small_model: None,
        }
    }

    #[test]
    fn claude_preview_has_all_keys_and_no_plain_key() {
        let p = claude_preview(&ctx());
        assert!(p.ok, "{:?}", p.guard);
        let after = p.files[0]["after"].as_str().unwrap();
        assert!(after.contains("ANTHROPIC_BASE_URL"));
        assert!(after.contains("ANTHROPIC_SMALL_FAST_MODEL"));
        assert!(!after.contains("lgw-0123456789"), "预览必须打码");
        assert!(p.files[0]["path"].as_str().unwrap().ends_with("settings.json"));
    }

    #[test]
    fn codex_build_is_valid_toml_and_has_top_keys_first() {
        let c = ctx();
        let out = codex_build(&c, "");
        assert!(util::toml_validate(&out).is_empty(), "{out}");
        let first_header = out.find("[model_providers.llmgateway]").unwrap();
        assert!(out[..first_header].contains("model ="));
        assert!(out.contains("wire_api = \"responses\""));
        assert!(out.contains("http://127.0.0.1:3091/v1"));
    }

    #[test]
    fn codex_bearer_keeps_key_in_table() {
        let mut c = ctx();
        c.auth_mode = "bearer".into();
        let out = codex_build(&c, "");
        let header = out.find("[model_providers.llmgateway]").unwrap();
        assert!(out[header..].contains("experimental_bearer_token"));
    }

    #[test]
    fn opencode_build_sets_schema_and_model() {
        let c = ctx();
        let v = opencode_build(&c, &json!({}));
        assert_eq!(v["$schema"], json!("https://opencode.ai/config.json"));
        assert_eq!(v["model"], json!("llmgateway/m1"));
        assert_eq!(
            v["provider"]["llmgateway"]["options"]["baseURL"],
            json!("http://127.0.0.1:3091/v1")
        );
    }

    #[test]
    fn envscript_escapes_and_sanitizes() {
        let mut c = ctx();
        c.api_key = "abc%def".into();
        c.config = json!({"providers":[{"id":"p","models":["x&calc"]}]});
        let files = envscript_contents(&c);
        let cmd = &files[0].1;
        // cmd 里 `%` 必须转义成 `%%`，否则 `set` 会把它当变量展开
        assert!(cmd.contains("%%"), "cmd 里 % 必须转义成 %%");
        assert!(!cmd.contains("abc%def"), "cmd 里不该出现未转义的 %");
        // 进"给人照抄的命令"的模型名必须净化：x&calc 会真的执行 calc
        assert_eq!(safe_name("x&calc"), "x_calc");
        let ps = &files[1].1;
        assert!(ps.contains("x_calc"), "ps1 里的模型名应已净化：{ps}");
        // endpoints.txt 是**速查表**不是脚本，保留原始模型名才对用户有用
        let ep = &files[3].1;
        assert!(ep.contains("x&calc"), "速查表应保留原始模型名");
    }

    #[test]
    fn bad_key_blocks_preview() {
        let mut c = ctx();
        c.api_key = "short".into();
        let p = claude_preview(&c);
        assert!(!p.ok);
        assert!(p.guard.iter().any(|g| g.contains("太短")));
    }

    #[test]
    fn detect_lists_five_targets() {
        let v = detect(&ctx());
        assert_eq!(v["targets"].as_array().unwrap().len(), 5);
    }
}
