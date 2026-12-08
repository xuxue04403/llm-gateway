// settings.rs — 应用自身设置（与网关配置 gateway.config.json 分开存）
//
// 分离理由：gateway.config.json 是引擎输入（含上游密钥，会被导出/导入）；settings.json
// 只是窗口/托盘/自启这些宿主偏好。混在一起会让"导出网关配置"变成"连窗口位置一起泄露"。
//
// 类型校验：读和写都用同一套规则（Electron 版曾经读不校验、写校验，导致
// `"minimizeToTray": "false"` 被当成真值，程序关不掉）。
use serde_json::{Map, Value};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub const UNSAFE_KEYS: [&str; 3] = ["__proto__", "constructor", "prototype"];

/// 默认设置（与 Electron 版 DEFAULTS 逐键一致）
pub fn defaults() -> Map<String, Value> {
    let mut m = Map::new();
    m.insert("version".into(), Value::from(1));
    m.insert("autoStartGateway".into(), Value::from(true));
    m.insert("minimizeToTray".into(), Value::from(true));
    m.insert("openDevTools".into(), Value::from(false));
    m.insert("autoStartApp".into(), Value::from(false));
    m.insert("lastTarget".into(), Value::from(""));
    m.insert("gatewayLogLines".into(), Value::from(400));
    m
}

fn same_type(def: &Value, val: &Value) -> bool {
    match def {
        Value::Bool(_) => val.is_boolean(),
        Value::Number(_) => val.is_number(),
        Value::String(_) => val.is_string(),
        Value::Null => val.is_null(),
        _ => std::mem::discriminant(def) == std::mem::discriminant(val),
    }
}

pub struct Settings {
    path: PathBuf,
    data: Mutex<Map<String, Value>>,
    /// 每路径写锁（借鉴 dsh-xdpool withStoreLock）：保证"读快照 → 写 tmp → rename"
    /// 整个落盘序列串行，两个并发 save 不会交错出半旧半新的文件。
    /// （Mutex 本身只保护内存 Map，persist 的文件操作在锁外，会交错。）
    persist_lock: Mutex<()>,
}

impl Settings {
    pub fn new(data_dir: &Path, log: &dyn Fn(&str)) -> Self {
        let path = data_dir.join("settings.json");
        let mut data = defaults();
        let mut unknown: Vec<(String, Value)> = Vec::new();
        if path.is_file() {
            match std::fs::read_to_string(&path).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()) {
                Some(Value::Object(raw)) => {
                    for (k, def) in defaults() {
                        if let Some(v) = raw.get(&k) {
                            if !same_type(&def, v) {
                                log(&format!(
                                    "settings.json 的 {k} 类型不对（期望 {}，实际 {}），已沿用默认值 {}。",
                                    type_name(&def),
                                    type_name(v),
                                    def
                                ));
                                continue;
                            }
                            data.insert(k, v.clone());
                        }
                    }
                    // 不认识的键：保留（save 只接受白名单，所以不会反向污染）
                    for (k, v) in raw {
                        if UNSAFE_KEYS.contains(&k.as_str()) {
                            continue;
                        }
                        if !defaults().contains_key(&k) {
                            unknown.push((k, v));
                        }
                    }
                }
                Some(_) => log("settings.json 不是对象，已改用默认设置。"),
                None => {
                    log("settings.json 解析失败，已改用默认设置。");
                    let bak = PathBuf::from(format!("{}.bak-broken", path.display()));
                    let _ = std::fs::copy(&path, bak);
                }
            }
        }
        for (k, v) in unknown {
            data.insert(k, v);
        }
        Settings { path, data: Mutex::new(data), persist_lock: Mutex::new(()) }
    }

    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn snapshot(&self) -> Map<String, Value> {
        self.data.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn get(&self, key: &str) -> Value {
        self.snapshot().get(key).cloned().unwrap_or(Value::Null)
    }

    pub fn get_bool(&self, key: &str) -> bool {
        self.get(key).as_bool().unwrap_or(false)
    }

    pub fn get_u64(&self, key: &str) -> u64 {
        self.get(key).as_u64().unwrap_or(0)
    }

    pub fn get_str(&self, key: &str) -> String {
        self.get(key).as_str().unwrap_or("").to_string()
    }

    /// 合并补丁并落盘。只接受已知键 + 类型必须与默认值一致。
    /// 返回 (是否落盘成功, 错误信息, 当前快照)
    pub fn save(&self, patch: &Map<String, Value>, log: &dyn Fn(&str)) -> (bool, Option<String>, Map<String, Value>) {
        let defs = defaults();
        if let Ok(mut g) = self.data.lock() {
            for (k, v) in patch {
                if UNSAFE_KEYS.contains(&k.as_str()) {
                    continue;
                }
                let Some(def) = defs.get(k) else { continue };
                if v.is_null() || !same_type(def, v) {
                    continue;
                }
                g.insert(k.clone(), v.clone());
            }
        }
        let snap = self.snapshot();
        match self.persist() {
            Ok(()) => (true, None, snap),
            Err(e) => {
                log(&format!("settings.json 写入失败：{e}"));
                (false, Some(e), snap)
            }
        }
    }

    /// 落盘（原子写：先 tmp 再 rename，半截 JSON 会让下次启动丢全部设置）。
    /// 整个"读快照→写→rename"序列持有每路径写锁，并发 save 串行化。
    pub fn persist(&self) -> Result<(), String> {
        let _guard = self.persist_lock.lock().map_err(|_| "persist lock poisoned".to_string())?;
        if let Some(dir) = self.path.parent() {
            std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
        }
        let tmp = PathBuf::from(format!("{}.tmp-{}", self.path.display(), std::process::id()));
        let text = serde_json::to_string_pretty(&Value::Object(self.snapshot())).map_err(|e| e.to_string())?;
        let res = std::fs::write(&tmp, format!("{text}\n")).and_then(|_| std::fs::rename(&tmp, &self.path));
        if res.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        res.map_err(|e| e.to_string())
    }

    /// 落盘失败时回滚内存（不落盘）
    pub fn restore(&self, snap: &Map<String, Value>) {
        if let Ok(mut g) = self.data.lock() {
            *g = snap.clone();
        }
    }
}

fn type_name(v: &Value) -> &'static str {
    match v {
        Value::Null => "null",
        Value::Bool(_) => "boolean",
        Value::Number(_) => "number",
        Value::String(_) => "string",
        Value::Array(_) => "array",
        Value::Object(_) => "object",
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tmp_dir() -> PathBuf {
        crate::testtmp::dir("settings")
    }

    #[test]
    fn save_rejects_wrong_types_and_unknown_keys() {
        let d = tmp_dir();
        let s = Settings::new(&d, &|_| {});
        let mut patch = Map::new();
        patch.insert("minimizeToTray".into(), Value::from("false")); // 字符串，应被拒
        patch.insert("pwned".into(), Value::from("yes")); // 未知键，应被拒
        patch.insert("gatewayLogLines".into(), Value::from(800)); // 合法
        let (ok, err, snap) = s.save(&patch, &|_| {});
        assert!(ok, "{err:?}");
        assert_eq!(snap.get("minimizeToTray").and_then(Value::as_bool), Some(true));
        assert_eq!(snap.get("gatewayLogLines").and_then(Value::as_u64), Some(800));
        assert!(snap.get("pwned").is_none());
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn load_keeps_default_on_bad_type() {
        let d = tmp_dir();
        std::fs::write(d.join("settings.json"), r#"{"minimizeToTray":"false","gatewayLogLines":1200}"#).unwrap();
        let s = Settings::new(&d, &|_| {});
        assert_eq!(s.get("minimizeToTray").as_bool(), Some(true));
        assert_eq!(s.get("gatewayLogLines").as_u64(), Some(1200));
        std::fs::remove_dir_all(&d).ok();
    }

    #[test]
    fn persist_is_atomic_and_reloadable() {
        let d = tmp_dir();
        let s = Settings::new(&d, &|_| {});
        let mut patch = Map::new();
        patch.insert("openDevTools".into(), Value::from(true));
        assert!(s.save(&patch, &|_| {}).0);
        let s2 = Settings::new(&d, &|_| {});
        assert_eq!(s2.get("openDevTools").as_bool(), Some(true));
        std::fs::remove_dir_all(&d).ok();
    }
}
