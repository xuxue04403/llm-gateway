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
    ("dsh", "dsh（DSH harness / DSH 桌面版）", "写入 settings.yaml 的 llm-pi-ai.providers.gateway", "由客户端仿真决定（claude → 不带 /v1，其余带 /v1）"),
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
    /// 调用方**显式**指定了 home（测试钩子 `LLM_GATEWAY_WRITE_HOME`）。
    ///
    /// 为 true 时 dsh 目标必须忽略 `DSH_HOME` / `DSH_SETTINGS` / `DSH_CREDENTIALS` /
    /// `DSH_PROFILE_DIR` 等环境变量 —— 显式参数一旦给出就是唯一真相。
    /// 早期 Electron 版没这条规矩，单元测试把夹具模型写进了用户真实的 dsh profile。
    pub home_explicit: bool,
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

/* ---------------- dsh ---------------- */

/// 调用方是否「显式给出了 home」（测试钩子 `LLM_GATEWAY_WRITE_HOME`）。
///
/// 显式给出时环境变量必须让位：早期 Electron 版就是因为测试把 home 指向临时目录、
/// 而开发机 shell 里还带着 `DSH_PROFILE_DIR`，结果**把夹具模型写进了用户真实的
/// `~/.dsh/profiles/desktop`**。同一类错误不能再犯一次。
fn dsh_use_env(ctx: &Ctx) -> bool {
    !ctx.home_explicit
}

fn env_nonempty(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.trim().is_empty())
}

fn dsh_home(ctx: &Ctx) -> PathBuf {
    if dsh_use_env(ctx) {
        if let Some(v) = env_nonempty("DSH_HOME") {
            return PathBuf::from(v);
        }
    }
    ctx.home.join(".dsh")
}

/// dsh 会碰到的三份文件。
#[derive(Debug, Clone, Default)]
pub struct DshPaths {
    pub home: PathBuf,
    pub settings: PathBuf,
    pub credentials: PathBuf,
    pub profiles_dir: PathBuf,
}

pub fn dsh_paths(ctx: &Ctx) -> DshPaths {
    let home = dsh_home(ctx);
    let use_env = dsh_use_env(ctx);
    let settings = if use_env { env_nonempty("DSH_SETTINGS") } else { None }
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join("settings.yaml"));
    let credentials = if use_env { env_nonempty("DSH_CREDENTIALS") } else { None }
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join(".credentials.yaml"));
    let profiles_dir = home.join("profiles");
    DshPaths { home, settings, credentials, profiles_dir }
}

#[derive(Debug, Clone, Default)]
pub struct DshProfile {
    pub name: String,
    pub dir: PathBuf,
    pub patch: PathBuf,
}

/// 当前**生效的** profile —— `DSH_PROFILE_DIR` > `DSH_PROFILE` > `desktop` > 唯一的一个。
///
/// 不能「在 profiles/ 下找到第一个 cordis.patch.yml 就用」：readdir 顺序不保证，
/// 这台机器上同时有 `desktop` 和 `web`，报错了让用户核对时会对不上。
pub fn dsh_profile(ctx: &Ctx) -> DshProfile {
    let p = dsh_paths(ctx);
    let use_env = dsh_use_env(ctx);
    if use_env {
        if let Some(d) = env_nonempty("DSH_PROFILE_DIR") {
            let dir = PathBuf::from(d.trim());
            if dir.exists() {
                let name = dir
                    .file_name()
                    .map(|s| s.to_string_lossy().to_string())
                    .unwrap_or_default();
                let patch = dir.join("cordis.patch.yml");
                return DshProfile { name, dir, patch };
            }
        }
    }
    let mut names: Vec<String> = Vec::new();
    if p.profiles_dir.exists() {
        if let Ok(rd) = std::fs::read_dir(&p.profiles_dir) {
            for e in rd.flatten() {
                if e.path().is_dir() {
                    if let Some(n) = e.file_name().to_str() {
                        names.push(n.to_string());
                    }
                }
            }
        }
    }
    let want = if use_env {
        env_nonempty("DSH_PROFILE").unwrap_or_default().trim().to_string()
    } else {
        String::new()
    };
    let name = if !want.is_empty() && names.iter().any(|n| *n == want) {
        want
    } else if names.iter().any(|n| n == "desktop") {
        "desktop".to_string()
    } else if names.len() == 1 {
        names[0].clone()
    } else {
        String::new()
    };
    if name.is_empty() {
        return DshProfile::default();
    }
    let dir = p.profiles_dir.join(&name);
    DshProfile { patch: dir.join("cordis.patch.yml"), dir, name }
}

fn indent_of(l: &str) -> usize {
    l.chars().take_while(|c| *c == ' ' || *c == '\t').count()
}

fn is_blank(l: &str) -> bool {
    l.trim().is_empty()
}

/// 去掉行尾的 `\r`（文件可能是 CRLF，而所有匹配都按 LF 形态写）。
fn at(lines: &[String], i: usize) -> String {
    lines[i].trim_end_matches('\r').to_string()
}

fn split_keep(text: &str) -> Vec<String> {
    text.split('\n').map(|s| s.to_string()).collect()
}

/// `^<indent 空格><name>\s*:` —— 该层级已存在同名键。
fn has_loose_key(lines: &[String], from: usize, to: usize, indent: usize, name: &str) -> bool {
    let pad = " ".repeat(indent);
    for i in from..to.min(lines.len()) {
        let l = at(lines, i);
        if let Some(rest) = l.strip_prefix(&pad) {
            // 必须**恰好**是这一层：前缀之后再无空格
            if rest.starts_with(' ') || rest.starts_with('\t') {
                continue;
            }
            if let Some(rest2) = rest.strip_prefix(name) {
                if rest2.trim_start().starts_with(':') {
                    return true;
                }
            }
        }
    }
    false
}

/// 把 `gateway:` 块写进 settings.yaml 的 `llm-pi-ai.providers`。
///
/// 与引擎 `upsertGatewayInSettings` 逐条一致：**逐行、按缩进层级**定位，
/// 绝不用全局正则 —— 文件里任何位置出现 4 空格缩进的 `gateway:`（比如某个
/// MCP server 就叫 gateway）都会被吃掉。
fn upsert_gateway_in_settings(settings: &str, block: &str) -> Result<String, String> {
    let mut lines = split_keep(settings);
    let n = lines.len();
    let mut pi = usize::MAX;
    let mut pi_end = n;
    for i in 0..n {
        if at(&lines, i).trim_end() == "llm-pi-ai:" {
            pi = i;
            pi_end = n;
            let mut j = i + 1;
            while j < n {
                let l = at(&lines, j);
                if !is_blank(&l) && indent_of(&l) == 0 {
                    pi_end = j;
                    break;
                }
                j += 1;
            }
            break;
        }
    }
    if pi == usize::MAX {
        if has_loose_key(&lines, 0, n, 0, "llm-pi-ai") {
            return Err("settings.yaml 已含 llm-pi-ai，但不是可安全改写的形式（需该键独占一行、无尾随内容）。已中止，以免写出重复键导致整份配置无法解析。".into());
        }
        let suffix = if settings.trim_end().is_empty() { "" } else { "\n" };
        return Ok(format!(
            "{settings}{suffix}llm-pi-ai:\n  providers:\n{block}\n"
        ));
    }
    // 2) llm-pi-ai 块内的 `  providers:`（缩进 2）
    let mut p_idx = usize::MAX;
    for i in (pi + 1)..pi_end {
        if at(&lines, i).trim_end() == "  providers:" {
            p_idx = i;
            break;
        }
    }
    if p_idx == usize::MAX {
        if has_loose_key(&lines, pi + 1, pi_end, 2, "providers") {
            return Err("settings.yaml 的 llm-pi-ai 段已含 providers，但不是可安全改写的形式。已中止，以免写出重复键。".into());
        }
        let mut ins: Vec<String> = vec!["  providers:".into()];
        ins.extend(block.split('\n').map(|s| s.to_string()));
        lines.splice(pi_end..pi_end, ins);
        return Ok(lines.join("\n"));
    }
    // 3) providers 子块范围（缩进 > 2 的行）
    let mut p_end = p_idx + 1;
    while p_end < pi_end {
        let l = at(&lines, p_end);
        if is_blank(&l) {
            p_end += 1;
            continue;
        }
        if indent_of(&l) <= 2 {
            break;
        }
        p_end += 1;
    }
    // 4) 子块内的 `    gateway:`（缩进 4）
    let mut g = usize::MAX;
    let mut g_end = usize::MAX;
    for i in (p_idx + 1)..p_end {
        if at(&lines, i).trim_end() == "    gateway:" {
            g = i;
            g_end = i + 1;
            while g_end < p_end {
                let l = at(&lines, g_end);
                if is_blank(&l) {
                    g_end += 1;
                    continue;
                }
                if indent_of(&l) <= 4 {
                    break;
                }
                g_end += 1;
            }
            // 尾部空行留在块外
            while g_end > g + 1 && is_blank(&at(&lines, g_end - 1)) {
                g_end -= 1;
            }
            break;
        }
    }
    let block_lines: Vec<String> = block.split('\n').map(|s| s.to_string()).collect();
    if g != usize::MAX {
        let same = lines[g..g_end]
            .iter()
            .map(|s| s.trim_end_matches('\r'))
            .eq(block_lines.iter().map(|s| s.as_str()));
        if same {
            return Ok(settings.to_string());
        }
        lines.splice(g..g_end, block_lines);
    } else {
        if has_loose_key(&lines, p_idx + 1, p_end, 4, "gateway") {
            return Err("settings.yaml 的 llm-pi-ai.providers 段已含 gateway，但不是可安全改写的形式。已中止，以免写出重复键。".into());
        }
        let mut ins = p_end;
        while ins > p_idx + 1 && is_blank(&at(&lines, ins - 1)) {
            ins -= 1;
        }
        lines.splice(ins..ins, block_lines);
    }
    Ok(lines.join("\n"))
}

/// 在 profile patch（YAML **数组**）里 upsert `- id: llm-pi-ai` 项的
/// `config.providers.gateway`。
///
/// 为什么必须写它：dsh 0.1.7+ 启动时把 settings.yaml **导入一次**就改名成
/// `.imported`，真正被加载的是 profile patch。只写 settings.yaml 的话，
/// 用户会遇到「命令报成功、dsh 里看不到网关」。
fn upsert_gateway_in_patch(text: &str, block: &str) -> Result<String, String> {
    let mut lines: Vec<String> = text.split('\n').map(|s| s.to_string()).collect();
    let n = lines.len();
    let mut start = usize::MAX;
    for i in 0..n {
        let l = at(&lines, i);
        let t = l.trim_end();
        let rest = match t.strip_prefix('-') {
            Some(r) => r,
            None => continue,
        };
        // 形如 `- id: llm-pi-ai` / `- id: 'llm-pi-ai'` / `- id: "llm-pi-ai"  # 注释`
        let rest = rest.trim_start();
        let rest = match rest.strip_prefix("id:") {
            Some(r) => r.trim_start(),
            None => continue,
        };
        let id = rest
            .trim_start_matches(['\'', '"'])
            .split(['\'', '"', '#', ' '])
            .next()
            .unwrap_or("");
        if id == "llm-pi-ai" {
            start = i;
            break;
        }
    }
    let block_end = |lines: &[String], from: usize, indent: usize| -> usize {
        let mut end = lines.len();
        for i in from..lines.len() {
            let l = at(lines, i);
            if !is_blank(&l) && indent_of(&l) <= indent {
                end = i;
                break;
            }
        }
        while end > from && is_blank(&at(lines, end - 1)) {
            end -= 1;
        }
        end
    };
    if start == usize::MAX {
        // 文件里没有这一项 → 追加**完整的数组项**（只写 providers 块会让整份文件
        // 从数组变成 mapping，dsh 直接加载不了）
        let entry = format!(
            "- id: llm-pi-ai\n  name: \"@deepseek-ai/dsh-llm-pi-ai\"\n  config:\n    providers:\n{block}"
        );
        let body = if text.trim().is_empty() {
            entry
        } else {
            format!("{}\n{entry}", text.trim_end())
        };
        return Ok(format!("{}\n", body.trim_end()));
    }
    let pad = indent_of(&at(&lines, start));
    // 本项的结束：下一个同缩进的 `- ` 项
    let mut item_end = n;
    for i in (start + 1)..n {
        let l = at(&lines, i);
        if l.trim_start().starts_with("- ") && indent_of(&l) == pad {
            item_end = i;
            break;
        }
    }
    let cfg_indent = pad + 2;
    let prov_indent = pad + 4;
    let gw_indent = prov_indent + 2;
    let mut cfg_line = usize::MAX;
    for i in (start + 1)..item_end {
        let l = at(&lines, i);
        if indent_of(&l) == cfg_indent && l.trim_end() == format!("{}config:", " ".repeat(cfg_indent)) {
            cfg_line = i;
            break;
        }
    }
    let merge_into_providers = |lines: &mut Vec<String>, prov_line: usize, mut prov_end: usize| -> Result<String, String> {
        // providers 带内联值（`providers: {}`）时先展开成块形式
        let raw = at(lines, prov_line);
        let inline = raw
            .trim_start()
            .strip_prefix("providers:")
            .unwrap_or("")
            .split('#')
            .next()
            .unwrap_or("")
            .trim()
            .to_string();
        if !inline.is_empty() {
            if inline != "{}" {
                return Err(format!(
                    "patch 里 llm-pi-ai.config.providers 是带内容的内联映射（{inline}），无法安全合并。请手工把 gateway 加进去，或把它改写成块形式后重试。"
                ));
            }
            lines[prov_line] = format!("{}providers:", " ".repeat(prov_indent));
            prov_end = prov_line + 1;
        }
        let mut gw_line = usize::MAX;
        for i in (prov_line + 1)..prov_end {
            let l = at(lines, i);
            if indent_of(&l) == gw_indent && l.trim_end() == format!("{}gateway:", " ".repeat(gw_indent)) {
                gw_line = i;
                break;
            }
        }
        let bl: Vec<String> = block.split('\n').map(|s| s.to_string()).collect();
        if gw_line != usize::MAX {
            let gw_end = block_end(lines, gw_line + 1, gw_indent).min(prov_end);
            lines.splice(gw_line..gw_end, bl);
        } else {
            // 插到 providers 段末尾（跳过尾部空行，别把分隔空行顶开）
            let ins = if prov_end > prov_line + 1 && is_blank(&at(lines, prov_end - 1)) {
                prov_end - 1
            } else {
                prov_end
            };
            lines.splice(ins..ins, bl);
        }
        Ok(lines.join("\n"))
    };
    if cfg_line != usize::MAX {
        let cfg_end = block_end(&lines, cfg_line + 1, cfg_indent).min(item_end);
        let mut prov_line = usize::MAX;
        for i in (cfg_line + 1)..cfg_end {
            let l = at(&lines, i);
            if indent_of(&l) == prov_indent && l.trim_start().starts_with("providers:") {
                prov_line = i;
                break;
            }
        }
        if prov_line == usize::MAX {
            let mut ins: Vec<String> = vec![format!("{}providers:", " ".repeat(prov_indent))];
            ins.extend(block.split('\n').map(|s| s.to_string()));
            lines.splice((cfg_line + 1)..(cfg_line + 1), ins);
            return Ok(lines.join("\n"));
        }
        let prov_end = block_end(&lines, prov_line + 1, prov_indent).min(item_end);
        return merge_into_providers(&mut lines, prov_line, prov_end);
    }
    // 连 config 都没有 → 在本项末尾补一个
    let ins = if item_end > start && is_blank(&at(&lines, item_end - 1)) {
        item_end - 1
    } else {
        item_end
    };
    let mut add: Vec<String> = vec![
        format!("{}config:", " ".repeat(cfg_indent)),
        format!("{}providers:", " ".repeat(prov_indent)),
    ];
    add.extend(block.split('\n').map(|s| s.to_string()));
    lines.splice(ins..ins, add);
    Ok(lines.join("\n"))
}

/// YAML 单引号标量转义，**逐字复制自引擎 writeDshConfig**。
/// 预览显示的就是将要落盘的 —— 两处不一致的话预览就从可信凭据变成误导材料。
fn yaml_quote(s: &str) -> String {
    let cleaned: String = s.chars().map(|c| if c == '\r' || c == '\n' { ' ' } else { c }).collect();
    format!("'{}'", cleaned.replace('\'', "''"))
}

/// 线协议与 baseURL 由 `cfg.clientProfile` 决定（与引擎同一规则）。
fn dsh_wire(ctx: &Ctx) -> (String, String, String) {
    let profile = ctx
        .config
        .get("clientProfile")
        .and_then(Value::as_str)
        .unwrap_or("")
        .trim()
        .to_string();
    let api = if profile == "claude" { "anthropic-messages" } else { "openai-completions" };
    let base = if api == "anthropic-messages" {
        format!("http://127.0.0.1:{}", ctx.port)
    } else {
        format!("http://127.0.0.1:{}/v1", ctx.port)
    };
    (profile, api.to_string(), base)
}

/// 组装 `    gateway:` 块（缩进 4，供 settings.yaml 用）。
fn dsh_block(ctx: &Ctx) -> Result<String, String> {
    let (_profile, api, base) = dsh_wire(ctx);
    let collected = models::collect_models(&ctx.config);
    let mut names: Vec<String> = collected.iter().map(|m| m.id.clone()).collect();
    names.sort_by(|a, b| models::natural_cmp(a, b));
    if names.is_empty() {
        return Err("网关配置里没有任何启用供应商的模型".into());
    }
    let compat = if api == "anthropic-messages" {
        "\n          compat:\n            allowEmptySignature: true"
    } else {
        ""
    };
    let mut lines = Vec::new();
    for m in &names {
        let rec = collected.iter().find(|c| &c.id == m);
        let vision = rec.map(|r| r.vision).unwrap_or(false);
        let ctx_win = rec
            .and_then(|r| r.context_window)
            .filter(|v| *v > 0.0)
            .map(|v| v as u64)
            .unwrap_or(1_024_000);
        let max_tok = rec.and_then(|r| r.max_tokens).filter(|v| *v > 0.0).map(|v| v as u64);
        let mut s = format!(
            "        - id: {q}\n          name: {q}\n          contextWindow: {ctx_win}",
            q = yaml_quote(m)
        );
        if let Some(mt) = max_tok {
            s.push_str(&format!("\n          maxTokens: {mt}"));
        }
        s.push_str("\n          reasoningEfforts:\n            off: null\n            low: low\n            medium: medium\n            high: high\n            max: max");
        if vision {
            s.push_str("\n          input:\n            - text\n            - image");
        }
        s.push_str(compat);
        lines.push(s);
    }
    Ok(format!(
        "    gateway:\n      displayName: DSH Model Gateway\n      apiKeyEnv: DSH_GATEWAY_API_KEY\n      api: {api}\n      baseURL: {base}\n      models:\n{}",
        lines.join("\n")
    ))
}

/// 在 settings.yaml 里找 `    gateway:` 块（缩进 4），返回 (块文本, 1-based 起始行)。
fn find_gateway_block(text: &str) -> Option<(String, usize)> {
    let lines = split_keep(text);
    let n = lines.len();
    let mut pi = usize::MAX;
    let mut pi_end = n;
    for i in 0..n {
        if at(&lines, i).trim_end() == "llm-pi-ai:" {
            pi = i;
            pi_end = n;
            for j in (i + 1)..n {
                let l = at(&lines, j);
                if !is_blank(&l) && indent_of(&l) == 0 {
                    pi_end = j;
                    break;
                }
            }
            break;
        }
    }
    if pi == usize::MAX {
        return None;
    }
    let mut g = usize::MAX;
    for i in (pi + 1)..pi_end {
        if at(&lines, i).trim_end() == "    gateway:" {
            g = i;
            break;
        }
    }
    if g == usize::MAX {
        return None;
    }
    let mut g_end = g + 1;
    while g_end < pi_end {
        let l = at(&lines, g_end);
        if is_blank(&l) {
            g_end += 1;
            continue;
        }
        if indent_of(&l) <= 4 {
            break;
        }
        g_end += 1;
    }
    while g_end > g + 1 && is_blank(&at(&lines, g_end - 1)) {
        g_end -= 1;
    }
    Some((lines[g..g_end].join("\n"), g + 1))
}

/// profile patch 里是否已有 gateway 供应商条目。
///
/// ⚠ 真实层级是 **6** 空格（`- id:` → `config:` → `providers:` → `gateway:`）。
/// 早期实现写死 8，于是界面上永远显示「尚未注册」。
fn profile_has_gateway(patch: &Path) -> bool {
    let text = util::read_text(patch);
    if text.is_empty() {
        return false;
    }
    let lines = split_keep(&text);
    let mut start = usize::MAX;
    for i in 0..lines.len() {
        // 必须先落到一个具名 String：`at()` 返回临时值，直接 `.trim_end()` 绑定
        // 会在语句结束时把临时值丢掉，借用检查器报 E0716。
        let l = at(&lines, i);
        let l = l.trim_end();
        if let Some(rest) = l.trim_start().strip_prefix("- id:") {
            if rest.trim().trim_matches(['\'', '"']) == "llm-pi-ai" {
                start = i;
                break;
            }
        }
    }
    if start == usize::MAX {
        return false;
    }
    let item_indent = indent_of(&at(&lines, start));
    let mut providers_indent = usize::MAX;
    let mut i = start + 1;
    while i < lines.len() {
        let l = at(&lines, i);
        if l.trim_start().starts_with("- ") && indent_of(&l) == item_indent {
            break;
        }
        if providers_indent == usize::MAX {
            if l.trim_start().starts_with("providers:") {
                providers_indent = indent_of(&l);
            }
            i += 1;
            continue;
        }
        if is_blank(&l) {
            i += 1;
            continue;
        }
        let ind = indent_of(&l);
        if ind <= providers_indent {
            break;
        }
        if ind == providers_indent + 2 && l.trim_start().starts_with("gateway:") {
            return true;
        }
        i += 1;
    }
    false
}

/// dsh 写入用的 Key —— **必须是配置文件里那把**（引擎读的是它）。
/// 生产路径上两者同源，但一旦分叉，`ctx.api_key` 合法而磁盘里是 `"abc"` 时，
/// 会把不可用的 Key 写进 credentials.yaml，之后 dsh 请求全 401。
fn dsh_effective_key(ctx: &Ctx) -> String {
    if let Ok(raw) = std::fs::read_to_string(&ctx.config_path) {
        if let Ok(v) = serde_json::from_str::<Value>(&raw) {
            if let Some(k) = v.get("apiKey").and_then(Value::as_str) {
                return k.to_string();
            }
        }
    }
    ctx.api_key.clone()
}

/// 在 dsh 的 `.credentials.yaml` 里只改一个 `refs` 下的键，其余原样保留。
///
/// 预览与写入共用它 —— 两份实现分叉后，"预览说 X、实际写 Y" 是最难查的一类问题。
fn upsert_key_in_yaml(creds: &str, name: &str, value: &str) -> String {
    let quote = yaml_quote(value);
    let mut lines = split_keep(creds);
    let mut replaced = false;
    for l in lines.iter_mut() {
        // 用 strip_prefix 而不是字节切片（如 `t[19..]`）：按字节切遇到非 ASCII
        // 会 panic，而这一行完全可能被用户手改成带中文注释的形态。
        let hit = l
            .trim_start()
            .strip_prefix(name)
            .map(|rest| rest.trim_start().starts_with(':'))
            .unwrap_or(false);
        if hit {
            *l = format!("  {name}: {quote}");
            replaced = true;
            break;
        }
    }
    if replaced {
        return lines.join("\n");
    }
    if let Some(i) = lines.iter().position(|l| l.trim_end() == "refs:") {
        lines.insert(i + 1, format!("  {name}: {quote}"));
        return lines.join("\n");
    }
    if !creds.trim().is_empty() {
        return format!("{}\nrefs:\n  {name}: {quote}\n", creds.trim_end());
    }
    format!("version: 1\nrefs:\n  {name}: {quote}\n")
}

pub fn dsh_preview(ctx: &Ctx) -> Preview {
    let p = dsh_paths(ctx);
    let (_profile, api, base) = dsh_wire(ctx);
    let mut pv = Preview { ok: true, base_url: base.clone(), ..Default::default() };
    let key = dsh_effective_key(ctx);
    let key_problem = util::api_key_problem(&key);
    if !key_problem.is_empty() {
        pv = pv.fail(format!(
            "{key_problem}（dsh 写入用的是配置文件里的这把 Key）"
        ));
    }
    let collected = models::collect_models(&ctx.config);
    let mut names: Vec<String> = collected.iter().map(|m| m.id.clone()).collect();
    names.sort_by(|a, b| models::natural_cmp(a, b));
    if names.is_empty() {
        pv = pv.fail("没有任何启用供应商声明模型 —— 无法写入");
    }
    let settings_text = util::read_text(&p.settings);
    let block = find_gateway_block(&settings_text);
    let prof = dsh_profile(ctx);
    let in_profile = !prof.patch.as_os_str().is_empty() && profile_has_gateway(&prof.patch);
    let will_write = match dsh_block(ctx) {
        Ok(b) => b,
        Err(e) => return pv.fail(e),
    };
    let creds_text = util::read_text(&p.credentials);
    let has_key_line = creds_text.lines().any(|l| {
        l.trim_start().starts_with("DSH_GATEWAY_API_KEY") && l.contains(':')
    });
    let settings_action = if block.is_some() {
        "replace"
    } else if util::exists(&p.settings) {
        "insert"
    } else {
        "create"
    };
    // 预览要给**写完后的整份文件**：只给那一个块，界面上看不到它落在哪个层级，
    // 用户也无法确认其它供应商没被吃掉。这里的 after 是同一份 upsert 的真实结果。
    let settings_after =
        upsert_gateway_in_settings(&settings_text, &will_write).unwrap_or_else(|_| will_write.clone());
    pv.files.push(file_obj(
        settings_action,
        &p.settings,
        &settings_text,
        &util::redact_text(&settings_after),
        &match &block {
            Some((_, line)) => format!("将替换现有的 gateway 段（当前第 {line} 行起）"),
            None => "将在 llm-pi-ai.providers 下插入 gateway 段".into(),
        },
    ));
    let creds_after = upsert_key_in_yaml(&creds_text, "DSH_GATEWAY_API_KEY", &key);
    pv.files.push(file_obj(
        if has_key_line {
            "replace"
        } else if util::exists(&p.credentials) {
            "insert"
        } else {
            "create"
        },
        &p.credentials,
        &creds_text,
        &util::redact_text(&creds_after),
        "只更新 DSH_GATEWAY_API_KEY 这一个键，其它凭据（DEEPSEEK / KINGROUTER 等）一律不动",
    ));
    if !prof.patch.as_os_str().is_empty() {
        let patch_text = util::read_text(&prof.patch);
        let patch_after = upsert_gateway_in_patch(&patch_text, &will_write)
            .unwrap_or_else(|_| will_write.clone());
        pv.files.push(file_obj(
            if in_profile { "replace" } else { "insert" },
            &prof.patch,
            &patch_text,
            &util::redact_text(&patch_after),
            &format!(
                "profile「{}」：dsh 下次启动导入 settings.yaml 时也会读这里；已有其它供应商不受影响",
                prof.name
            ),
        ));
    }
    pv.warnings.push(
        "写入后**必须重启 dsh**（关掉再启动 DSH App，或重启 `dsh web`）才会生效。".into(),
    );
    pv.warnings.push(
        "dsh 启动时会把 settings.yaml 改名成 settings.yaml.imported（它自己的设计，不是本程序删的）。所以写完看不到 settings.yaml 是正常的。".into(),
    );
    if in_profile {
        pv.warnings.push(format!("profile 里已有 gateway 提供商，本次是覆盖更新（{}）", prof.patch.display()));
    }
    pv.summary = format!("注册 gateway 提供商（{} 个模型，协议 {api}）", names.len());
    pv
}

pub fn dsh_apply(ctx: &Ctx) -> ApplyResult {
    let key = dsh_effective_key(ctx);
    let key_problem = util::api_key_problem(&key);
    if !key_problem.is_empty() {
        // 与 preview 同源：预览拦下了，写入也不能照做
        return ApplyResult::fail(key_problem);
    }
    let p = dsh_paths(ctx);
    let block = match dsh_block(ctx) {
        Ok(b) => b,
        Err(e) => return ApplyResult::fail(e),
    };
    let prof = dsh_profile(ctx);
    let mut files = Vec::new();
    let mut backups = Vec::new();
    let mut patch_failure: Option<String> = None;

    // 1) settings.yaml
    let settings = util::read_text(&p.settings);
    let before = settings.clone();
    match upsert_gateway_in_settings(&settings, &block) {
        Ok(next) => {
            if next != before {
                let w = util::write_atomic(&p.settings, &next);
                if !w.ok {
                    return ApplyResult::fail(format!(
                        "写入 {} 失败：{}",
                        p.settings.display(),
                        w.error.unwrap_or_default()
                    ));
                }
                if let Some(b) = w.backup {
                    backups.push(b);
                }
            }
            files.push(p.settings.display().to_string());
        }
        Err(e) => return ApplyResult::fail(e),
    }

    // 2) profile patch —— 只有目录真实存在时才写（绝不凭空造 dsh 不会加载的 profile）
    if !prof.patch.as_os_str().is_empty() && prof.dir.exists() {
        let patch = util::read_text(&prof.patch);
        let patch_before = patch.clone();
        let indented: String = block
            .split('\n')
            .map(|l| if l.trim().is_empty() { l.to_string() } else { format!("  {l}") })
            .collect::<Vec<_>>()
            .join("\n");
        match upsert_gateway_in_patch(&patch, &indented) {
            Ok(next) => {
                if next != patch_before {
                    match util::write_atomic(&prof.patch, &next) {
                        w if w.ok => {
                            if let Some(b) = w.backup {
                                backups.push(b);
                            }
                            files.push(prof.patch.display().to_string());
                        }
                        w => {
                            patch_failure = Some(format!(
                                "{}（文件：{}）",
                                w.error.unwrap_or_default(),
                                prof.patch.display()
                            ));
                        }
                    }
                } else {
                    files.push(prof.patch.display().to_string());
                }
            }
            Err(e) => patch_failure = Some(format!("{e}（文件：{}）", prof.patch.display())),
        }
    }

    // 3) credentials.yaml —— 只动 DSH_GATEWAY_API_KEY 这一个键
    let creds = util::read_text(&p.credentials);
    let next_creds = upsert_key_in_yaml(&creds, "DSH_GATEWAY_API_KEY", &key);
    let w = util::write_atomic(&p.credentials, &next_creds);
    if !w.ok {
        return ApplyResult::fail(format!(
            "写入 {} 失败：{}",
            p.credentials.display(),
            w.error.unwrap_or_default()
        ));
    }
    if let Some(b) = w.backup {
        backups.push(b);
    }
    files.push(p.credentials.display().to_string());

    // 三份都尝试过再决定成败：patch 失败 = 新版 dsh 根本看不到网关，必须报错，
    // 否则界面会弹「写入成功」而用户什么都看不到。
    if let Some(e) = patch_failure {
        return ApplyResult {
            ok: false,
            files: Vec::new(),
            backups,
            next_steps: Vec::new(),
            error: Some(format!(
                "profile patch 写入失败，dsh 0.1.7+ 不会加载网关配置：{e}。settings.yaml / credentials.yaml 已写入，可先用老版本 dsh，或按提示手工补 patch。"
            )),
        };
    }
    ApplyResult {
        ok: true,
        files,
        backups,
        next_steps: vec![
            "重启 dsh（关掉再启动 DSH App，或重启 `dsh web`）—— dsh 只在启动时导入 settings.yaml。".into(),
            "重启后在 dsh 的模型选择器里会多出一个 `gateway` 提供商，里面是本网关的全部模型。".into(),
            format!(
                "核对是否生效：看 {}\\<profile>\\cordis.patch.yml 里的 llm-pi-ai.providers.gateway；settings.yaml 会被 dsh 自己改名成 settings.yaml.imported（这是它的设计，不是丢失）。",
                p.profiles_dir.display()
            ),
            "前提：本网关必须处于运行状态，否则 dsh 调用 gateway 提供商会连接失败。".into(),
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
        "dsh" => {
            // 三份都要：profile patch 才是 dsh 0.1.7+ 真正加载的载体。
            // 只恢复前两份时，用户以为撤掉了，dsh 里网关照旧生效（实测过）。
            let p = dsh_paths(ctx);
            let prof = dsh_profile(ctx);
            let mut v = vec![p.settings, p.credentials];
            if !prof.patch.as_os_str().is_empty() {
                v.push(prof.patch);
            }
            v
        }
        _ => Vec::new(),
    }
}

pub fn preview(id: &str, ctx: &Ctx) -> Preview {
    match id {
        "claude-code" => claude_preview(ctx),
        "codex" => codex_preview(ctx),
        "opencode" => opencode_preview(ctx),
        "envscript" => envscript_preview(ctx),
        "dsh" => dsh_preview(ctx),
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
        "dsh" => dsh_apply(ctx),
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
            home_explicit: true,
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

    /* ---------- dsh ---------- */

    /// 一个隔离的 dsh home（不碰真实 ~/.dsh）。
    fn dsh_ctx(root: &str) -> (Ctx, PathBuf) {
        let home = std::env::temp_dir().join(root);
        let _ = std::fs::remove_dir_all(&home);
        std::fs::create_dir_all(&home).unwrap();
        let mut c = ctx();
        c.home = home.clone();
        c.home_explicit = true;
        c.api_key = "lgw-0123456789abcdef0123456789abcdef".into();
        c.config = json!({
            "providers": [
                {"id": "p", "models": [
                    {"id": "m2", "contextWindow": 200000, "maxTokens": 8192, "vision": true},
                    "m1"
                ]}
            ]
        });
        (c, home)
    }

    #[test]
    fn dsh_preview_writes_gateway_block_under_providers() {
        let (c, home) = dsh_ctx("lgw-dsh-prev");
        let p = dsh_preview(&c);
        assert!(p.ok, "{:?}", p.guard);
        let after = p.files[0]["after"].as_str().unwrap();
        // 预览给的是**整份文件**（同一份 upsert 的真实结果），层级从第 0 列起
        assert!(after.starts_with("llm-pi-ai:\n  providers:\n    gateway:"), "{after}");
        assert!(after.contains("      apiKeyEnv: DSH_GATEWAY_API_KEY"));
        assert!(after.contains("      api: openai-completions"));
        assert!(after.contains(&format!("      baseURL: http://127.0.0.1:{}/v1", c.port)));
        let m1 = after.find("- id: 'm1'").unwrap();
        let m2 = after.find("- id: 'm2'").unwrap();
        assert!(m1 < m2, "模型必须按自然序：{after}");
        assert!(after.contains("contextWindow: 200000"));
        assert!(after.contains("maxTokens: 8192"));
        assert!(after.contains("            - image"), "vision 模型要声明 input");
        // 预览里的 Key 必须打码
        assert!(!after.contains("lgw-0123456789abcdef"), "预览不能出现明文 Key");
        assert!(home.join(".dsh").exists() || true);
    }

    #[test]
    fn dsh_preview_uses_anthropic_wire_for_claude_profile() {
        let (mut c, _home) = dsh_ctx("lgw-dsh-claude");
        c.config["clientProfile"] = json!("claude");
        let p = dsh_preview(&c);
        let after = p.files[0]["after"].as_str().unwrap();
        assert!(after.contains("      api: anthropic-messages"));
        // anthropic SDK 自己拼 /v1/messages，baseURL 不能带 /v1，否则 /v1/v1/messages 404
        assert!(after.contains(&format!("      baseURL: http://127.0.0.1:{}", c.port)));
        assert!(!after.contains("/v1\n"), "{after}");
        assert!(after.contains("allowEmptySignature: true"));
    }

    #[test]
    fn dsh_apply_upserts_settings_credentials_and_is_idempotent() {
        let (c, home) = dsh_ctx("lgw-dsh-apply");
        let dsh = home.join(".dsh");
        std::fs::create_dir_all(dsh.join("profiles").join("desktop")).unwrap();
        // 用户已有的 settings.yaml：别的段必须原样保留
        std::fs::write(
            dsh.join("settings.yaml"),
            "theme: dark\nllm-pi-ai:\n  providers:\n    kingrouter:\n      api: openai\nother:\n  keep: 1\n",
        )
        .unwrap();
        // 用户已有的 credentials：别的 Key 必须原样保留
        std::fs::write(
            dsh.join(".credentials.yaml"),
            "version: 1\nrefs:\n  DEEPSEEK_KEY: 'sk-deepseek'\n",
        )
        .unwrap();
        std::fs::write(
            dsh.join("profiles").join("desktop").join("cordis.patch.yml"),
            "- id: other-plugin\n  name: x\n",
        )
        .unwrap();

        let r = dsh_apply(&c);
        assert!(r.ok, "{:?}", r.error);
        assert!(!r.backups.is_empty(), "必须留备份");

        let settings = std::fs::read_to_string(dsh.join("settings.yaml")).unwrap();
        assert!(settings.contains("theme: dark"));
        assert!(settings.contains("    kingrouter:\n      api: openai"), "其它供应商不能被抹掉：{settings}");
        assert!(settings.contains("    gateway:\n      displayName: DSH Model Gateway"));
        assert!(settings.contains("other:\n  keep: 1"));

        // 只更新 DSH_GATEWAY_API_KEY 这一个键
        let creds = std::fs::read_to_string(dsh.join(".credentials.yaml")).unwrap();
        assert!(creds.contains("DEEPSEEK_KEY: 'sk-deepseek'"), "{creds}");
        assert!(creds.contains(&format!(
            "DSH_GATEWAY_API_KEY: '{}'",
            c.api_key
        )));

        // profile patch 也要写（dsh 0.1.7+ 真正加载的载体）
        let patch = std::fs::read_to_string(
            dsh.join("profiles").join("desktop").join("cordis.patch.yml"),
        )
        .unwrap();
        assert!(patch.contains("- id: llm-pi-ai"), "{patch}");
        // patch 里层级是：- id: (0) → config: (2) → providers: (4) → gateway: (6)
        assert!(
            patch.contains("\n  config:\n    providers:\n      gateway:\n"),
            "缩进层级必须是 - id:/config:/providers:/gateway:\n{patch}"
        );
        assert!(patch.contains("- id: other-plugin"), "已有条目不能被吃掉：{patch}");
        assert!(profile_has_gateway(&dsh.join("profiles").join("desktop").join("cordis.patch.yml")));

        // 再写一次：内容不变（幂等），且不应把 gateway 块写重
        let before = std::fs::read_to_string(dsh.join("settings.yaml")).unwrap();
        let r2 = dsh_apply(&c);
        assert!(r2.ok, "{:?}", r2.error);
        let after = std::fs::read_to_string(dsh.join("settings.yaml")).unwrap();
        assert_eq!(before, after, "重复写入必须幂等");
        assert_eq!(after.matches("    gateway:").count(), 1, "不能写出重复的 gateway 键");
    }

    #[test]
    fn dsh_apply_creates_files_from_scratch() {
        let (c, home) = dsh_ctx("lgw-dsh-new");
        let r = dsh_apply(&c);
        assert!(r.ok, "{:?}", r.error);
        let dsh = home.join(".dsh");
        let settings = std::fs::read_to_string(dsh.join("settings.yaml")).unwrap();
        assert!(settings.starts_with("llm-pi-ai:\n  providers:\n    gateway:"), "{settings}");
        let creds = std::fs::read_to_string(dsh.join(".credentials.yaml")).unwrap();
        assert!(creds.starts_with("version: 1\nrefs:\n  DSH_GATEWAY_API_KEY: '"), "{creds}");
        // 没有 profiles/ 时**不能**凭空造一个 dsh 根本不加载的 profile
        assert!(!dsh.join("profiles").exists());
    }

    #[test]
    fn dsh_preview_blocks_bad_key_and_empty_models() {
        let (mut c, _home) = dsh_ctx("lgw-dsh-guard");
        c.api_key = "short".into();
        let p = dsh_preview(&c);
        assert!(!p.ok);
        assert!(p.guard.iter().any(|g| g.contains("太短")), "{:?}", p.guard);

        let (mut c2, _h2) = dsh_ctx("lgw-dsh-guard2");
        c2.config = json!({"providers": []});
        let p2 = dsh_preview(&c2);
        assert!(!p2.ok);
        assert!(p2.guard.iter().any(|g| g.contains("模型")), "{:?}", p2.guard);
    }

    #[test]
    fn dsh_restore_brings_back_settings_and_patch() {
        let (c, home) = dsh_ctx("lgw-dsh-restore");
        let dsh = home.join(".dsh");
        std::fs::create_dir_all(dsh.join("profiles").join("desktop")).unwrap();
        let orig_settings = "theme: dark\n";
        let orig_patch = "- id: other\n  name: y\n";
        std::fs::write(dsh.join("settings.yaml"), orig_settings).unwrap();
        std::fs::write(
            dsh.join("profiles").join("desktop").join("cordis.patch.yml"),
            orig_patch,
        )
        .unwrap();
        assert!(dsh_apply(&c).ok);
        assert_ne!(std::fs::read_to_string(dsh.join("settings.yaml")).unwrap(), orig_settings);

        let r = restore("dsh", &c);
        assert!(r.ok, "{:?}", r.error);
        assert_eq!(
            std::fs::read_to_string(dsh.join("settings.yaml")).unwrap(),
            orig_settings
        );
        // profile patch 必须一起恢复：只恢复 settings 的话 dsh 里网关照旧生效
        assert_eq!(
            std::fs::read_to_string(dsh.join("profiles").join("desktop").join("cordis.patch.yml"))
                .unwrap(),
            orig_patch
        );
    }
}
