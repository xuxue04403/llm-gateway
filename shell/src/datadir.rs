// datadir.rs — 数据目录解析 + 首次运行配置导入
//
// 优先级（与 Electron 版一致）：
//   1) LLM_GATEWAY_DATA_DIR 显式覆盖（可写探测通过才用）
//   2) <base>\data\：打包后 base = exe 目录；源码直跑 base = 应用根
//   3) %APPDATA%\llm-gateway
use crate::paths;
use serde_json::Value;
use std::path::{Path, PathBuf};

pub fn probe_writable(dir: &Path) -> bool {
    let probe = dir.join(format!(".write-test-{}", std::process::id()));
    let ok = std::fs::create_dir_all(dir).is_ok()
        && std::fs::write(&probe, b"1").is_ok()
        && std::fs::remove_file(&probe).is_ok();
    ok
}

/// "应用自身所在目录树"的各级基目录（最多向上 6 层）。
/// 刻意不用 cwd：旧实现沿 cwd 向上找，绿色版放在下载目录时会被注入的配置冒充真实配置。
fn app_bases() -> Vec<PathBuf> {
    let mut roots: Vec<PathBuf> = Vec::new();
    for start in [paths::app_root(), paths::exe_dir()] {
        let mut cur = Some(start);
        for _ in 0..6 {
            let Some(c) = cur else { break };
            if !roots.contains(&c) {
                roots.push(c.clone());
            }
            cur = c.parent().map(|p| p.to_path_buf());
            if cur.as_deref() == Some(c.as_path()) {
                break;
            }
        }
    }
    roots
}

fn env(key: &str) -> String {
    std::env::var(key).unwrap_or_default()
}

/// 网关配置导入来源（按优先级）
pub fn import_sources() -> Vec<PathBuf> {
    let mut list: Vec<PathBuf> = Vec::new();
    let explicit = env("LLM_GATEWAY_IMPORT_CONFIG");
    if !explicit.is_empty() {
        list.push(PathBuf::from(explicit));
    }
    let home = {
        let h = env("USERPROFILE");
        if h.is_empty() { env("HOME") } else { h }
    };
    let app_data = env("APPDATA");
    for base in app_bases() {
        list.push(base.join("dsh-app").join("out").join("DSH-App").join("data").join("gateway.config.json"));
        list.push(base.join("dsh-app").join("out").join("DSH-App-UAT").join("data").join("gateway.config.json"));
        list.push(base.join("dsh-app").join("data").join("gateway.config.json"));
        list.push(base.join("llm-gateway").join("out").join("LLM-Gateway").join("data").join("gateway.config.json"));
        list.push(base.join("llm-gateway").join("data").join("gateway.config.json"));
    }
    if !app_data.is_empty() {
        list.push(PathBuf::from(&app_data).join("llm-gateway").join("gateway.config.json"));
    }
    for base in [home, app_data] {
        if base.is_empty() {
            continue;
        }
        let b = PathBuf::from(base);
        list.push(b.join("DSH-App").join("gateway.config.json"));
        list.push(b.join("DSHDesktop").join("gateway.config.json"));
        list.push(b.join("dsh-desktop").join("data").join("gateway.config.json"));
        list.push(b.join("dsh-desktop-github").join("data").join("gateway.config.json"));
        list.push(b.join("DSH App").join("gateway.config.json"));
    }
    list
}

fn sample_provider(id: &str) -> bool {
    matches!(id, "provider-a" | "provider-b" | "provider-c" | "workbuddy" | "cline")
}

fn sample_url(url: &str) -> bool {
    let low = url.to_ascii_lowercase();
    low.starts_with("http://api.example")
        || low.starts_with("https://api.example")
        || low.starts_with("https://copilot.tencent.com")
        || low.starts_with("http://copilot.tencent.com")
        || low.starts_with("https://api.cline.bot")
        || low.starts_with("http://api.cline.bot")
}

fn sample_anchor(id: &str) -> bool {
    // /^provider-[a-z]\d*$/i
    let low = id.to_ascii_lowercase();
    let Some(rest) = low.strip_prefix("provider-") else { return false };
    let mut ch = rest.chars();
    let Some(first) = ch.next() else { return false };
    first.is_ascii_alphabetic() && ch.all(|c| c.is_ascii_digit())
}

fn preset_provider(id: &str) -> bool {
    matches!(
        id,
        "sensenova" | "agentrouter" | "commandcode" | "amd" | "opencode-go" | "nvidia" | "cline"
            | "workbuddy" | "agnes"
    )
}

/// 占位凭据特征：change-me / xxxx / yyyy / 在此填入 / your-key / placeholder
fn placeholder_key(k: &str) -> bool {
    let low = k.to_ascii_lowercase();
    low.contains("change-me")
        || low.contains("change_me")
        || low.contains("xxxx")
        || low.contains("yyyy")
        || low.contains("在此填入")
        || low.contains("your-key")
        || low.contains("your_key")
        || low.contains("placeholder")
}

/// 出厂示例里的供应商一定是"没填过凭据"的。
///
/// ⚠ 判据是"**有**凭据且全是占位串"，而不是"没有凭据也算占位"：
/// 用户完全可能把 `amd` 这类内置预设临时停用，那份配置里既没 Key 也没模型，
/// 但它仍然是用户手写的配置。把"没有 Key"当成占位，就会在导入时把它覆盖掉。
fn all_credentials_placeholder(p: &Value) -> bool {
    let mut keys: Vec<String> = Vec::new();
    if let Some(k) = p.get("apiKey").and_then(Value::as_str) {
        if !k.is_empty() {
            keys.push(k.to_string());
        }
    }
    if let Some(arr) = p.get("apiKeys").and_then(Value::as_array) {
        keys.extend(arr.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string));
    }
    if let Some(arr) = p.get("accounts").and_then(Value::as_array) {
        for a in arr {
            let k = a.get("apiKey").or_else(|| a.get("key")).and_then(Value::as_str).unwrap_or("");
            if !k.is_empty() {
                keys.push(k.to_string());
            }
        }
    }
    !keys.is_empty() && keys.iter().all(|k| placeholder_key(k))
}

fn is_shipped_preset_example(ps: &[Value]) -> bool {
    ps.iter().all(|p| {
        if !p.is_object() {
            return false;
        }
        let id = p.get("id").and_then(Value::as_str).unwrap_or("");
        if !preset_provider(id) {
            return false;
        }
        if p.get("enabled").and_then(Value::as_bool) != Some(false) {
            return false;
        }
        // 出厂预设不会带自定义模型清单；带了的说明用户改过
        if p.get("models").and_then(Value::as_array).map(|a| !a.is_empty()).unwrap_or(false) {
            return false;
        }
        all_credentials_placeholder(p)
    })
}

/// 一份配置是不是"出厂示例"。
/// 正向识别：宁可判成真实配置（不导入），也绝不误判成占位而覆盖用户数据。
pub fn is_placeholder_config(text: &str) -> bool {
    if text.trim().is_empty() {
        return true;
    }
    let Ok(cfg) = serde_json::from_str::<Value>(text) else {
        // 解析不了的文件**不能**当占位处理：占位的语义是"可以放心覆盖"，
        // 而一份坏掉的 JSON 很可能是用户手改到一半的真实配置 —— 覆盖它等于丢数据。
        return false;
    };
    let ps: Vec<Value> = cfg
        .get("providers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if ps.is_empty() {
        return true;
    }
    if ps.iter().any(|p| sample_anchor(p.get("id").and_then(Value::as_str).unwrap_or(""))) {
        return ps.iter().all(|p| {
            p.is_object()
                && sample_provider(p.get("id").and_then(Value::as_str).unwrap_or(""))
                && sample_url(p.get("baseURL").and_then(Value::as_str).unwrap_or(""))
        });
    }
    is_shipped_preset_example(&ps)
}

#[derive(serde::Serialize, serde::Deserialize, Debug, Clone)]
pub struct ImportResult {
    pub action: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

fn skipped(reason: impl Into<String>) -> ImportResult {
    ImportResult { action: "skipped".into(), from: None, reason: Some(reason.into()) }
}

/// 首次运行导入网关配置：
///   目标不存在 → 从第一个非占位来源复制；
///   目标是占位配置且存在真实来源 → 备份 .bak-import 后覆盖；
///   目标是真实配置 → 不动。
pub fn import_gateway_config(data_dir: &Path) -> ImportResult {
    let target = data_dir.join("gateway.config.json");
    let exists = target.exists();
    if exists {
        let text = std::fs::read_to_string(&target).unwrap_or_default();
        if !is_placeholder_config(&text) {
            return skipped("已有真实配置");
        }
    }
    for from in import_sources() {
        if !from.is_file() {
            continue;
        }
        if from == target {
            continue;
        }
        let Ok(text) = std::fs::read_to_string(&from) else { continue };
        if is_placeholder_config(&text) {
            continue;
        }
        if !probe_writable(data_dir) {
            return skipped("数据目录不可写");
        }
        if exists {
            let bak = PathBuf::from(format!("{}.bak-import", target.display()));
            if !bak.exists() {
                // 备份失败就中止覆盖：覆盖不可逆，不能赌
                if let Err(e) = std::fs::copy(&target, &bak) {
                    return skipped(format!("备份失败已中止：{e}"));
                }
            }
        }
        // 原子落地：先写 tmp 再 rename，避免断电留下半截 JSON
        let tmp = PathBuf::from(format!("{}.tmp-import-{}", target.display(), std::process::id()));
        if let Err(e) = std::fs::copy(&from, &tmp).and_then(|_| std::fs::rename(&tmp, &target)) {
            let _ = std::fs::remove_file(&tmp);
            return skipped(format!("复制失败：{e}"));
        }
        return ImportResult {
            action: if exists { "upgraded".into() } else { "imported".into() },
            from: Some(from.display().to_string()),
            reason: None,
        };
    }
    skipped("未找到可导入的真实配置")
}

/// 解析数据目录
pub fn resolve_data_dir(packaged: bool) -> PathBuf {
    if let Ok(override_dir) = std::env::var("LLM_GATEWAY_DATA_DIR") {
        if !override_dir.is_empty() && probe_writable(Path::new(&override_dir)) {
            return PathBuf::from(override_dir);
        }
    }
    let base = if packaged {
        // 便携包会把自己解压到 %TEMP%；PORTABLE_EXECUTABLE_DIR 才是真实所在目录
        match std::env::var("PORTABLE_EXECUTABLE_DIR") {
            Ok(d) if !d.is_empty() => PathBuf::from(d),
            _ => paths::exe_dir(),
        }
    } else {
        paths::app_root()
    };
    let portable = base.join("data");
    if probe_writable(&portable) {
        return portable;
    }
    let app_data = std::env::var("APPDATA").unwrap_or_else(|_| {
        let home = std::env::var("USERPROFILE").unwrap_or_else(|_| ".".into());
        format!("{home}\\AppData\\Roaming")
    });
    let fallback = PathBuf::from(app_data).join("llm-gateway");
    let _ = probe_writable(&fallback);
    fallback
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn placeholder_detection_is_conservative() {
        assert!(is_placeholder_config(""));
        assert!(!is_placeholder_config("not json {{"));
        // 空 providers → 占位（没有可丢的数据）
        assert!(is_placeholder_config(r#"{"providers":[]}"#));
        // 真实配置：哪怕只有一家停用的自制供应商，也必须判为真实
        assert!(!is_placeholder_config(
            r#"{"providers":[{"id":"my-relay","baseURL":"http://192.168.1.2:8000/v1","enabled":false}]}"#
        ));
        // 出厂示例（旧版锚点）
        assert!(is_placeholder_config(
            r#"{"providers":[{"id":"provider-a","baseURL":"https://api.example.com/v1"},{"id":"cline","baseURL":"https://api.cline.bot/api/v1"}]}"#
        ));
        // 用户临时停用全部供应商不能被误判
        assert!(!is_placeholder_config(
            r#"{"providers":[{"id":"amd","baseURL":"https://developer.amd.com.cn/radeon/api/v1","enabled":false}]}"#
        ));
    }

    #[test]
    fn import_sources_are_absolute_and_dedup_ok() {
        // 只验证形状：不 panic、路径都是绝对路径
        for p in import_sources() {
            assert!(p.is_absolute(), "导入来源必须是绝对路径：{}", p.display());
        }
    }
}
