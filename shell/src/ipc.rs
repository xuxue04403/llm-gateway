// ipc.rs — 24 个 IPC 动作 + 状态/日志推送
//
// 对应 Electron 版 `desktop/src/main.js` 的 `registerIpc()` 与 `preload.js`。
// 渲染层（renderer/js/*.js）一行未改，靠 `renderer/js/tauri-bridge.js` 把
// `window.lgw.*` 映射到这里的 `invoke`。
//
// 三条与 Electron 版必须保持一致的行为（都踩过坑）：
//   1. 出错兜底：`app:state`/`gw:state` 返回 null，其余返回 `{ok:false,error:"内部错误（<动作>）：<原因>"}`
//   2. `gw:health` 成功时补置 `ready`（引擎可能晚于启动探测窗口才响应）
//   3. `gw:usage` 任何异常都返回完整空结构，前端拿到 undefined 会整页白
use crate::gateway::Gateway;
use crate::logger::register_secret;
use crate::paths;
use crate::proc::Quiet;
use crate::probe;
use crate::settings::Settings;
use crate::usage;
use crate::validate;
use crate::writers;
use serde_json::{json, Map, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, Manager};

pub const APP_NAME: &str = "LLM Gateway Rust";
pub const VERSION: &str = "1.1.19-rust";

pub struct AppState {
    pub data_dir: PathBuf,
    pub log: Arc<crate::logger::Logger>,
    pub settings: Arc<Settings>,
    pub gw: Gateway,
    /// 退出时用来通知等待中的线程（`quit` 被置位后自愈逻辑不再拉起引擎）
    pub quit: Mutex<Option<String>>,
    pub last_state_emit: AtomicI64,
}

pub type Shared = Arc<AppState>;

pub fn now_ms() -> i64 {
    use std::time::{SystemTime, UNIX_EPOCH};
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

// ── 工具 ──

impl AppState {
    /// 把最新快照推给渲染层。`gw:state` 的载荷与 Electron 版逐字段一致。
    pub fn broadcast(&self, app: &AppHandle) {
        self.last_state_emit.store(now_ms(), Ordering::Relaxed);
        let snap = self.state_snapshot();
        let _ = app.emit("gw:state", snap);
    }

    pub fn state_snapshot(&self) -> Value {
        let gw = self.gw.get_state();
        let key = self.gw.api_key();
        json!({
            "app": {
                "name": APP_NAME,
                "version": VERSION,
                "electron": Value::Null,
                "node": Value::Null,
                "shell": "tauri",
            },
            "dataDir": self.data_dir.to_string_lossy(),
            "gateway": {
                "running": gw.get("running").cloned().unwrap_or(Value::Bool(false)),
                "ready": gw.get("ready").cloned().unwrap_or(Value::Bool(false)),
                "port": gw.get("port").cloned().unwrap_or(json!(3091)),
                // 端口被占自动让路时非 null：界面据此提示「配置端口 X 被占用，本次用 Y」
                "portFallback": gw.get("portFallback").cloned().unwrap_or(Value::Null),
                "configPath": gw.get("configPath").cloned().unwrap_or(Value::Null),
                "baseUrl": gw.get("baseUrl").cloned().unwrap_or(Value::Null),
                "dataDir": gw.get("dataDir").cloned().unwrap_or(Value::Null),
                "apiKey": key,
                "apiKeyMasked": mask_key(&key),
                "autoStart": self.settings.get_bool("autoStartGateway"),
                "minimizeToTray": self.settings.get_bool("minimizeToTray"),
                "autoStartApp": self.settings.get_bool("autoStartApp"),
                "loginItem": self.login_item_enabled(),
            },
            "settings": Value::Object(self.settings.snapshot()),
            "configOk": self.gw.config_object().is_some(),
        })
    }

    fn login_item_enabled(&self) -> bool {
        // 只读注册表判断，不触碰 autostart 插件（避免无谓地改写启动项）
        #[cfg(windows)]
        {
            if let Ok(out) = std::process::Command::new("reg").quiet()
                .args([
                    "query",
                    r"HKCU\Software\Microsoft\Windows\CurrentVersion\Run",
                    "/v",
                    "LLM Gateway Rust",
                ])
                        .output()
            {
                return out.status.success();
            }
            false
        }
        #[cfg(not(windows))]
        {
            false
        }
    }
}

fn mask_key(k: &str) -> String {
    let t = k.trim();
    if t.is_empty() {
        return String::new();
    }
    let n = t.chars().count();
    if n <= 10 {
        return "••••".to_string();
    }
    let head: String = t.chars().take(6).collect();
    let tail: String = t.chars().skip(n - 4).collect();
    format!("{head}…{tail}")
}

/// 与 Electron 版 `registerGatewaySecret()` 等价：把当前所有 Key 登记进日志脱敏表。
pub fn register_gateway_secret(st: &Shared) {
    let key = st.gw.api_key();
    if !key.is_empty() {
        register_secret(&key);
    }
    let cfg = match st.gw.config_object() {
        Some(c) => c,
        None => return,
    };
    let mut push = |v: &Value| {
        if let Some(s) = v.as_str() {
            register_secret(s);
        }
    };
    if let Some(provs) = cfg.get("providers").and_then(Value::as_array) {
        for p in provs {
            if let Some(v) = p.get("apiKey") {
                push(v);
            }
            if let Some(arr) = p.get("apiKeys").and_then(Value::as_array) {
                for v in arr {
                    push(v);
                }
            }
            if let Some(arr) = p.get("accounts").and_then(Value::as_array) {
                for a in arr {
                    if let Some(v) = a.get("apiKey") {
                        push(v);
                    }
                }
            }
        }
    }
}

fn err(channel: &str, e: impl AsRef<str>) -> Value {
    json!({ "ok": false, "error": format!("内部错误（{channel}）：{}", e.as_ref()) })
}

fn as_obj(v: Value) -> Map<String, Value> {
    match v {
        Value::Object(m) => m,
        _ => Map::new(),
    }
}

// ── 后台泵 ──

/// 把引擎 stdout 的增量推给渲染层（`gw:log`）。800ms 节流在 gateway 侧，这里只负责搬运。
pub fn spawn_log_pump(gw: Gateway, app: AppHandle) {
    std::thread::spawn(move || loop {
        std::thread::sleep(std::time::Duration::from_millis(150));
        let (chunk, from, epoch) = gw.take_pending_log();
        if !chunk.is_empty() {
            // 带上这段增量的绝对起点与日志代数：渲染层用 from 裁掉「与快照重叠」的行，
            // 用 epoch 发现「日志已被清空/重置」并重新拉快照。
            let _ = app.emit("gw:log", json!({ "text": chunk, "from": from, "epoch": epoch }));
        }
    });
}

/// 每秒检查一次引擎状态，变化时广播（Electron 版是事件驱动，这里轮询更省事且够快）。
///
/// 顺带维护托盘图标：Electron 版托盘菜单是事件驱动的，能同时在「启动/停止」时改
/// tooltip；这里只有这一处状态轮询，托盘的提示文字与图标颜色必须跟着它走 ——
/// 只在 `build()` 时设一次 tooltip 会导致明明在跑、悬停却写着「已停止」。
pub fn spawn_state_watch(st: Shared, app: AppHandle) {
    std::thread::spawn(move || {
        let mut last = String::new();
        loop {
            std::thread::sleep(std::time::Duration::from_millis(700));
            let g = st.gw.get_state();
            let sig = format!(
                "{}|{}|{}",
                g.get("running").and_then(Value::as_bool).unwrap_or(false),
                g.get("ready").and_then(Value::as_bool).unwrap_or(false),
                g.get("port").and_then(Value::as_u64).unwrap_or(0)
            );
            if sig != last {
                last = sig.clone();
                st.broadcast(&app);
                sync_tray(&st, &app);
            }
        }
    });
}

pub fn tray_tip(st: &Shared) -> String {
    let g = st.gw.get_state();
    let running = g.get("running").and_then(Value::as_bool).unwrap_or(false);
    let ready = g.get("ready").and_then(Value::as_bool).unwrap_or(false);
    let port = g.get("port").and_then(Value::as_u64).unwrap_or(0);
    if ready {
        format!("{APP_NAME} · 运行中 :{port}")
    } else if running {
        format!("{APP_NAME} · 启动中 :{port}")
    } else {
        format!("{APP_NAME} · 已停止")
    }
}

/// 网关是否"活着"（启动中或已就绪都算）—— 决定托盘图标是原色还是灰色。
fn gateway_alive(st: &Shared) -> bool {
    let g = st.gw.get_state();
    g.get("running").and_then(Value::as_bool).unwrap_or(false)
        || g.get("ready").and_then(Value::as_bool).unwrap_or(false)
}

/// 把图标转成灰度，并整体降一点亮度 —— 表示「已停止」。
///
/// 为什么不另做一套灰色 PNG 资源：图标只有一张，运行中/停止两种状态靠同一份
/// RGBA 现算灰度即可，省得为每个尺寸各维护两个文件、也不会出现两份图标不同步。
fn desaturate(px: &[u8]) -> Vec<u8> {
    let mut out = px.to_vec();
    for c in out.chunks_exact_mut(4) {
        // Rec. 601 亮度。透明像素不动，避免边缘出现一圈灰边
        if c[3] == 0 {
            continue;
        }
        let y = (0.299 * c[0] as f32 + 0.587 * c[1] as f32 + 0.114 * c[2] as f32) as u8;
        // 压到 78%：纯灰度在深色任务栏上太扎眼，"灰掉"应该更暗一档
        let g = (y as f32 * 0.78) as u8;
        c[0] = g;
        c[1] = g;
        c[2] = g;
    }
    out
}

/// 同步托盘提示文字与图标颜色（运行=原色红，停止=灰色）。
pub fn sync_tray(st: &Shared, app: &AppHandle) {
    let Some(tray) = app.tray_by_id("main-tray") else {
        return;
    };
    let tip = tray_tip(st);
    let _ = tray.set_tooltip(Some(&tip));
    let alive = gateway_alive(st);
    // 只在提示文字真的变了时记一行：托盘刷新很频繁（状态轮询 + 手动起停），
    // 每次都写日志会把应用日志刷满，反而看不到别的。
    {
        static LAST: Mutex<Option<String>> = Mutex::new(None);
        let mut last = match LAST.lock() {
            Ok(g) => g,
            Err(p) => p.into_inner(),
        };
        if last.as_deref() != Some(tip.as_str()) {
            *last = Some(tip.clone());
            st.log.info(format!(
                "托盘状态：{tip}（图标{}）",
                if alive { "原色" } else { "灰色" }
            ));
        }
    }
    let Some(base) = app.default_window_icon() else {
        return;
    };
    let icon = if alive {
        base.clone()
    } else {
        tauri::image::Image::new_owned(desaturate(base.rgba()), base.width(), base.height())
    };
    let _ = tray.set_icon(Some(icon));
}

fn st(app: &AppHandle) -> Result<Shared, Value> {
    app.try_state::<Shared>()
        .map(|s| s.inner().clone())
        .ok_or_else(|| json!({"ok": false, "error": "内部状态未初始化"}))
}

// ── 应用级动作 ──

#[tauri::command]
pub fn app_state(app: AppHandle) -> Value {
    match st(&app) {
        Ok(s) => s.state_snapshot(),
        Err(_) => Value::Null,
    }
}

#[tauri::command]
pub fn gw_state(app: AppHandle) -> Value {
    match st(&app) {
        Ok(s) => {
            let mut snap = s.state_snapshot();
            let (text, end, epoch) = s.gw.log_snapshot(200_000);
            if let Value::Object(ref mut m) = snap {
                m.insert("log".into(), Value::String(text));
                // 快照末尾的绝对偏移：渲染层据此判断后续增量从哪接上。
                m.insert("logEnd".into(), json!(end));
                // 日志代数：重启（clear_log）会 +1，渲染层据此丢弃旧偏移量。
                m.insert("logEpoch".into(), json!(epoch));
            }
            snap
        }
        Err(_) => Value::Null,
    }
}

#[tauri::command]
pub fn save_settings(app: AppHandle, patch: Value) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let patch = as_obj(patch);
    let before = s.settings.snapshot();
    let logf = {
        let l = s.log.clone();
        move |m: &str| l.warn(m)
    };
    let (ok, error, next) = s.settings.save(&patch, &logf);
    if !ok {
        s.settings.restore(&before);
        s.log
            .warn(format!("应用设置写入失败，已回滚：{}", error.clone().unwrap_or_default()));
        return json!({ "ok": false, "error": error, "settings": Value::Object(before) });
    }
    // 开机自启：只在值变化时动系统启动项
    let was = before.get("autoStartApp").and_then(Value::as_bool).unwrap_or(false);
    let now = next.get("autoStartApp").and_then(Value::as_bool).unwrap_or(false);
    if was != now {
        sync_login_item(&app, now);
    }
    s.broadcast(&app);
    json!({ "ok": true, "settings": Value::Object(next) })
}

fn sync_login_item(app: &AppHandle, enabled: bool) {
    use tauri_plugin_autostart::ManagerExt;
    let mgr = app.autolaunch();
    let r = if enabled { mgr.enable() } else { mgr.disable() };
    if let Err(e) = r {
        if let Ok(s) = st(app) {
            s.log.warn(format!("开机自启{}失败：{e}", if enabled { "启用" } else { "关闭" }));
        }
    }
}

#[tauri::command]
pub fn copy_text(app: AppHandle, text: Value) -> Value {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let t = match text {
        Value::String(v) => v,
        Value::Null => String::new(),
        other => other.to_string(),
    };
    match app.clipboard().write_text(t) {
        Ok(_) => json!({ "ok": true }),
        Err(e) => json!({ "ok": false, "error": format!("写入剪贴板失败：{e}") }),
    }
    .tap_log(&s, "复制到剪贴板")
}

trait TapLog {
    fn tap_log(self, s: &Shared, what: &str) -> Self;
}
impl TapLog for Value {
    fn tap_log(self, s: &Shared, what: &str) -> Self {
        if self.get("ok").and_then(Value::as_bool) != Some(true) {
            s.log.warn(format!(
                "{what}未成功：{}",
                self.get("error").and_then(Value::as_str).unwrap_or("原因未知")
            ));
        }
        self
    }
}

#[tauri::command]
pub fn open_path(app: AppHandle, path: Value) -> Value {
    use tauri_plugin_opener::OpenerExt;
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let raw = match path {
        Value::String(v) => v,
        _ => String::new(),
    };
    if raw.trim().is_empty() {
        return json!({ "ok": false, "error": "空路径" });
    }
    let target = paths::abs(&raw);
    // 白名单：只允许数据目录与用户主目录之内（渲染层可被注入，不能当可信来源）
    let home = std::env::var("USERPROFILE")
        .ok()
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("C:\\"));
    if !paths::is_inside(&target, &s.data_dir) && !paths::is_inside(&target, &home) {
        s.log.warn(format!(
            "拒绝打开越界路径（只允许数据目录与用户主目录之内）：{}",
            target.display()
        ));
        return json!({ "ok": false, "error": "只允许打开数据目录或用户主目录之内的路径" });
    }
    let go = |p: &Path| -> Result<(), String> {
        app.opener()
            .open_path(p.to_string_lossy().to_string(), None::<&str>)
            .map_err(|e| e.to_string())
    };
    if target.is_dir() {
        return match go(&target) {
            Ok(_) => json!({ "ok": true }),
            Err(e) => json!({ "ok": false, "error": format!("打开目录失败：{e}") }),
        };
    }
    if target.is_file() {
        let parent = target.parent().map(Path::to_path_buf).unwrap_or(target.clone());
        return match go(&parent) {
            Ok(_) => json!({ "ok": true }),
            Err(e) => json!({ "ok": false, "error": format!("打开所在目录失败：{e}") }),
        };
    }
    // 不存在：退而打开父目录（界面上「日志目录」在首次运行前可能还没建）
    let parent = target.parent().map(Path::to_path_buf).unwrap_or(target.clone());
    if parent.exists() {
        let _ = go(&parent);
        return json!({ "ok": true });
    }
    json!({ "ok": false, "error": format!("路径不存在：{}", target.display()) })
}

// ── 网关动作 ──

#[tauri::command]
pub fn gw_action(app: AppHandle, action: String) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let gw = &s.gw;
    let out = match action.as_str() {
        "start" => {
            let r = gw.start();
            let running = gw.is_running();
            let ready = gw.ready();
            // 端口在 start 之后取：配置端口被占时会自动让路，这里要报**让路后**的端口
            let port = gw.active_port();
            let cfg_port = gw.config_port();
            let hop = (port != cfg_port).then(|| format!("（配置端口 {cfg_port} 被占用，已改用 {port}）"));
            if running && ready {
                json!({ "ok": true, "port": port, "notice": hop })
            } else if running {
                json!({ "ok": true, "starting": true, "port": port,
                    "error": format!("网关进程已启动，端口 {port} 尚未就绪 —— 通常是启动慢于预期（引擎一般 1-3 秒就绪）。若持续如此请查看「日志」页。") })
            } else {
                json!({ "ok": false, "error": format!("网关未能启动（端口 {port}）——常见原因：端口被其他程序占用、配置有误、运行时缺失。详见「日志」页。"), "detail": r })
            }
        }
        "stop" => {
            let _ = gw.stop();
            if gw.is_running() {
                json!({ "ok": false, "error": "网关仍在运行，停止未完成" })
            } else {
                json!({ "ok": true })
            }
        }
        "restart" => {
            let _ = gw.restart();
            let running = gw.is_running();
            let ready = gw.ready();
            let port = gw.active_port();
            let cfg_port = gw.config_port();
            let hop = (port != cfg_port).then(|| format!("（配置端口 {cfg_port} 被占用，已改用 {port}）"));
            if running && ready {
                json!({ "ok": true, "port": port, "notice": hop })
            } else if running {
                json!({ "ok": true, "starting": true, "port": port,
                    "error": format!("网关进程已重启，端口 {port} 尚未就绪（正在启动中）。") })
            } else {
                json!({ "ok": false, "error": format!("网关重启后未处于运行状态（端口 {port}）。详见「日志」页。") })
            }
        }
        "get-config" => json!({ "ok": true, "text": gw.config_text() }),
        "load-example" => json!({ "ok": true, "text": gw.example_text() }),
        "clear-log" => {
            gw.clear_log();
            json!({ "ok": true })
        }
        "reset-cooldowns" => {
            if !gw.is_running() {
                json!({ "ok": false, "error": "网关未运行（冷却状态在网关进程内存里，进程没了就是干净的，无需恢复）" })
            } else {
                let r = gw.reset_cooldowns(gw.active_port(), 6000);
                r
            }
        }
        other => json!({ "ok": false, "error": format!("未知动作：{other}") }),
    };
    s.broadcast(&app);
    out
}

#[tauri::command]
pub fn gw_save_config(app: AppHandle, text: String) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let was_running = s.gw.is_running();
    let port = s.gw.active_port();
    let mut r = s.gw.save_config(&text, false);
    if r.get("ok").and_then(Value::as_bool) == Some(true) {
        register_gateway_secret(&s);
        if was_running && !s.gw.is_running() {
            // 追加而不是覆盖：saveConfig 自己可能已经写了重启失败的原因
            let extra = format!("配置已保存，但网关重启后未运行（端口 {port}）——请查看「日志」页。");
            let cur = r.get("warning").and_then(Value::as_str).unwrap_or("").to_string();
            let w = if cur.is_empty() { extra } else { format!("{cur} {extra}") };
            if let Value::Object(ref mut m) = r {
                m.insert("warning".into(), Value::String(w));
            }
        }
    }
    s.broadcast(&app);
    r
}

#[tauri::command]
pub fn gw_validate(text: String) -> Value {
    let v = validate::validate_config_text(&text);
    json!({ "ok": v.ok, "error": v.error })
}

#[tauri::command]
pub fn gw_health(app: AppHandle) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    if !s.gw.is_running() {
        return json!({ "ok": false, "error": "网关未运行" });
    }
    let port = s.gw.active_port();
    let mut h = s.gw.health_snapshot(port, 4000);
    if h.get("ok").and_then(Value::as_bool) == Some(true) {
        // 引擎活着且在服务 —— 补置 ready，否则界面永远停在「启动中…」
        s.gw.mark_ready();
    }
    if let Value::Object(ref mut m) = h {
        m.insert("proxyNote".into(), s.gw.proxy_note());
    }
    h
}

#[tauri::command]
pub fn gw_usage(app: AppHandle, opts: Value) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let o = as_obj(opts);
    let days = o
        .get("days")
        .and_then(Value::as_i64)
        .unwrap_or(30)
        .clamp(1, 365);
    let detail_limit = o
        .get("detailLimit")
        .and_then(Value::as_u64)
        .unwrap_or(500)
        .clamp(1, 5000) as usize;
    let filter = o.get("filter").cloned().unwrap_or(Value::Null);
    let f = as_obj(filter);
    let pick = |k: &str| -> Option<String> {
        f.get(k)
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|x| !x.is_empty())
            .map(str::to_string)
    };
    let opts = usage::Options {
        days,
        detail_limit,
        filter_model: pick("model"),
        filter_provider: pick("provider"),
        filter_endpoint: pick("endpoint"),
        filter_status: pick("status"),
        model_alias: build_alias(&s),
    };
    match std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
        usage::summarize(&s.data_dir.join("logs"), opts)
    })) {
        Ok(v) => v,
        Err(_) => {
            s.log.error("使用记录聚合失败（已返回空结构，界面不会白页）");
            usage::empty(days, "聚合失败")
        }
    }
}

/// 模型归并表：把上游 ID（如 `claude-sonnet-4-5-20250929-free`）折回逻辑名。
fn build_alias(s: &Shared) -> Option<usage::ModelAlias> {
    let cfg = s.gw.config_object()?;
    use std::collections::{HashMap, HashSet};
    let mut by_provider: HashMap<String, HashMap<String, String>> = HashMap::new();
    let mut lower: HashMap<String, String> = HashMap::new();
    let mut logical_set: HashSet<String> = HashSet::new();
    let provs = cfg.get("providers").and_then(Value::as_array)?;
    for p in provs {
        if !p.get("enabled").and_then(Value::as_bool).unwrap_or(true) {
            continue;
        }
        let pid = p.get("id").and_then(Value::as_str).unwrap_or("").to_string();
        let mut per: HashMap<String, String> = HashMap::new();
        if let Some(models) = p.get("models").and_then(Value::as_array) {
            for m in models {
                let (up, als) = match m {
                    Value::String(x) => (x.clone(), strip_free(x)),
                    Value::Object(o) => {
                        let up = o
                            .get("id")
                            .or_else(|| o.get("up"))
                            .or_else(|| o.get("upstream"))
                            .or_else(|| o.get("model"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let declared = o
                            .get("as")
                            .or_else(|| o.get("alias"))
                            .or_else(|| o.get("model"))
                            .or_else(|| o.get("name"))
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let als = if declared.is_empty() { strip_free(&up) } else { declared };
                        (up, als)
                    }
                    _ => continue,
                };
                if up.is_empty() || als.is_empty() {
                    continue;
                }
                per.insert(up.clone(), als.clone());
                logical_set.insert(als.clone());
                lower.entry(als.to_lowercase()).or_insert(als);
            }
        }
        by_provider.insert(pid, per);
    }
    Some(usage::ModelAlias {
        by_provider,
        lower,
        logical_set,
    })
}

/// 去掉结尾的 `-free`（免费通道的后缀不应出现在模型的逻辑名里）
fn strip_free(up: &str) -> String {
    let t = up.trim();
    if t.len() > 5 && t.to_ascii_lowercase().ends_with("-free") {
        t[..t.len() - 5].to_string()
    } else {
        t.to_string()
    }
}

// ── 探测：连通性测试 / 目录 / 模型列表 / 测速 ──
//
// 全部走 `probe.rs`。三个必须守住的语义（都来自原版的误诊复盘）：
//   1. 429/TPM/RPM 是限流，`ok` 必须是 **null** 而不是 false —— 否则整家会被判死；
//   2. 代理连不上是本机网络问题，要单独标 `proxyDown`；
//   3. 整体预算是硬约束，超出部分标 `skipped`，不能假装测过。

/// 单家/整体测试的总预算。原版 90s：再多用户会以为界面卡死。
const TEST_BUDGET_MS: u64 = 90_000;
/// 小于这个剩余时间就不再做"真的生成一次"（生成本身要 10s 量级）。
const GEN_MIN_MS: u64 = 12_000;
const GEN_TIMEOUT_MS: u64 = 45_000;
const TEST_MAX_PROVIDERS: usize = 40;

fn provider_ids_from(ids: &Value) -> Option<Vec<String>> {
    let arr = ids.as_array()?;
    let v: Vec<String> = arr
        .iter()
        .filter_map(|x| x.as_str())
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    (!v.is_empty()).then_some(v)
}

/// 解析一次代理判定并返回 (代理 URL, no_proxy 列表, proxyNote)。
///
/// ⚠ 用户要求（m07290）：**代理没开就走直连测试**，不能因为"没配代理"直接判失败。
/// 这里的 `proxy=None` 正是"直连"，`probe` 会照常发请求。
fn proxy_context(s: &Shared, cfg: &Value) -> (Option<String>, Vec<String>, Value) {
    let proxy = s.gw.resolve_proxy();
    let note = s.gw.proxy_note();
    let no_proxy: Vec<String> = crate::gateway::compute_no_proxy(cfg)
        .split(',')
        .map(|x| x.trim().to_string())
        .filter(|x| !x.is_empty())
        .collect();
    (proxy, no_proxy, note)
}

#[tauri::command]
pub fn gw_test_providers(app: AppHandle, ids: Value) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let cfg = s.gw.config_object().unwrap_or_else(|| json!({}));
    let all = cfg
        .get("providers")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    if all.is_empty() {
        return json!({ "ok": false, "error": "配置里没有供应商，无法测试" });
    }
    let wanted = provider_ids_from(&ids);
    let list: Vec<Value> = all
        .into_iter()
        .filter(|p| match &wanted {
            None => true,
            Some(w) => p
                .get("id")
                .and_then(Value::as_str)
                .map(|id| w.iter().any(|x| x == id))
                .unwrap_or(false),
        })
        .take(TEST_MAX_PROVIDERS)
        .collect();
    if list.is_empty() {
        return json!({ "ok": false, "error": "没有匹配到要测试的供应商（id 可能写错了）" });
    }

    let (proxy, no_proxy, note) = proxy_context(&s, &cfg);
    let started = std::time::Instant::now();
    let mut results: Vec<Value> = Vec::new();

    for p in &list {
        let elapsed = started.elapsed().as_millis() as u64;
        if elapsed >= TEST_BUDGET_MS {
            results.push(json!({
                "id": p.get("id").cloned().unwrap_or(Value::Null),
                "ok": Value::Null,
                "skipped": true,
                "verdict": "未测（整体时间预算已用完，请稍后重试或单独测试）",
            }));
            continue;
        }
        let remaining = TEST_BUDGET_MS - elapsed;
        let do_gen = remaining >= GEN_MIN_MS;
        let gen_timeout = remaining
            .saturating_sub(2_000)
            .clamp(GEN_MIN_MS, GEN_TIMEOUT_MS);
        // 单家测试时优先用配置里声明的第一个模型；没有就交给 probe 选。
        let gen_model = probe::declared_models(p).into_iter().next();
        let ctx = probe::ProbeCtx {
            cfg: &cfg,
            proxy: proxy.clone(),
            no_proxy: no_proxy.clone(),
            deep: do_gen,
            gen_model,
            gen_timeout_ms: gen_timeout,
            proxy_note: note.clone(),
        };
        let mut r = probe::probe_provider(p, &ctx);
        s.log.info(format!(
            "连通性测试 {}：{}（{}ms，{}）",
            r.get("id").and_then(Value::as_str).unwrap_or("?"),
            r.get("verdict").and_then(Value::as_str).unwrap_or(""),
            r.get("ms").and_then(Value::as_u64).unwrap_or(0),
            r.get("via").and_then(Value::as_str).unwrap_or("")
        ));

        // 多 Key：逐把验证生成。整家结论由汇总覆盖（不能因一把 429 就判死）。
        let keys: Vec<String> = p
            .get("apiKeys")
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(|x| x.as_str())
                    .map(|x| x.trim().to_string())
                    .filter(|x| !x.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        if keys.len() > 1 && do_gen {
            let base = probe::upstream_base(
                p.get("baseURL").and_then(Value::as_str).unwrap_or(""),
            );
            let proto = p
                .get("protocol")
                .or_else(|| p.get("wire"))
                .and_then(Value::as_str)
                .unwrap_or("")
                .to_ascii_lowercase();
            let model = p
                .get("models")
                .and_then(Value::as_array)
                .and_then(|a| a.first())
                .map(|m| match m {
                    Value::String(x) => x.clone(),
                    _ => m
                        .get("id")
                        .or_else(|| m.get("up"))
                        .and_then(Value::as_str)
                        .unwrap_or("")
                        .to_string(),
                })
                .unwrap_or_default();
            let mut rows: Vec<Value> = Vec::new();
            for (ki, k) in keys.iter().enumerate() {
                if started.elapsed().as_millis() as u64 > TEST_BUDGET_MS.saturating_sub(3_000) {
                    rows.push(json!({"index": ki + 1, "skipped": true, "ok": Value::Null}));
                    continue;
                }
                let g = probe::probe_one_key_gen(
                    p,
                    &ctx,
                    &base,
                    k,
                    &proto,
                    &model,
                    gen_timeout,
                );
                rows.push(json!({
                    "index": ki + 1,
                    "ok": g.get("ok").cloned().unwrap_or(Value::Null),
                    "kind": g.get("kind").cloned().unwrap_or(Value::Null),
                    "err": g.get("detail").cloned().unwrap_or(Value::Null),
                }));
            }
            let sum = probe::summarize_key_results(
                keys.len(),
                &rows,
                r.get("modelCount").and_then(Value::as_u64).map(|n| n as usize),
            );
            if let Value::Object(o) = &mut r {
                o.insert("keys".into(), json!(rows));
                for k in ["ok", "keySummary", "verdict"] {
                    if let Some(v) = sum.get(k) {
                        o.insert(k.to_string(), v.clone());
                    }
                }
            }
        }
        results.push(r);
    }

    json!({
        "ok": true,
        "proxy": proxy.unwrap_or_default(),
        "proxyNote": note,
        "results": results,
    })
}

#[tauri::command]
pub fn gw_fetch_catalog(app: AppHandle, provider: Value) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let cfg = s.gw.config_object().unwrap_or_else(|| json!({}));
    let (proxy, no_proxy, _note) = proxy_context(&s, &cfg);
    let ep = match probe::Endpoint::resolve(&cfg, &provider, proxy, no_proxy) {
        Ok(e) => e,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    let r = probe::fetch_models_raw(&cfg, &ep, 20_000);
    if r.status == 0 {
        return json!({
            "ok": false,
            "error": format!("{}{}", if r.via.is_empty() { String::new() } else { format!("{}：", r.via) }, r.error),
        });
    }
    if r.status < 200 || r.status >= 300 {
        return json!({ "ok": false, "error": format!("HTTP {}（{}ms）", r.status, r.ms) });
    }
    if r.truncated {
        return json!({ "ok": false, "error": "上游目录超过 4MB 已被截断，无法解析。请手工填写模型列表。" });
    }
    let raw = match probe::models_from_body(&r.body) {
        Ok(m) => m,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    // ⚠ 契约必须与 Electron 原版一致：`gw:fetch-catalog` 的 `models` 是
    // **纯字符串 id 数组**（渲染层 `#edFetchCatalog` 直接把它当 id 塞进
    // `modelRow({up:id})`）。富化对象是 `gw:fetch-models` 的责任。
    // 这两个曾经装反：catalog 返回对象、models 返回字符串，于是
    // 「⚡ 一键获取全部模型」拿到字符串数组、`openModelPicker` 过滤掉非对象行 →
    // 0 行 → 报「上游目录里没有可用的模型条目」，用户看到的是"全部供应商都失败"。
    let models = probe::catalog_ids(&raw);
    s.log.info(format!(
        "拉取目录：{} 个模型，HTTP {}，{}ms",
        models.len(),
        r.status,
        r.ms
    ));
    json!({
        "ok": true,
        "models": models,
        "count": models.len(),
        "via": r.via,
        "ms": r.ms,
    })
}

#[tauri::command]
pub fn gw_fetch_models(app: AppHandle, provider: Value, options: Value) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let cfg = s.gw.config_object().unwrap_or_else(|| json!({}));
    let (proxy, no_proxy, _note) = proxy_context(&s, &cfg);
    let ep = match probe::Endpoint::resolve(&cfg, &provider, proxy, no_proxy) {
        Ok(e) => e,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    let r = probe::fetch_models_raw(&cfg, &ep, 15_000);
    if r.status == 0 {
        return json!({
            "ok": false,
            "error": format!("{}{}", if r.via.is_empty() { String::new() } else { format!("{}：", r.via) }, r.error),
        });
    }
    if r.status < 200 || r.status >= 300 {
        return json!({ "ok": false, "error": format!("HTTP {}（{}ms）", r.status, r.ms) });
    }
    if r.truncated {
        return json!({ "ok": false, "error": "上游目录超过 4MB 已被截断，无法解析。请手工填写模型列表。" });
    }
    let raw = match probe::models_from_body(&r.body) {
        Ok(m) => m,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    // ⚠ 这里必须返回**富化后的对象数组**（`{id, as, contextWindow, maxTokens,
    // vision, _src, _matchedBy}`），不是 id 字符串：`openModelPicker()` 只收
    // `typeof m === 'object'` 的行，拿到字符串会全部过滤掉、报
    // 「上游目录里没有可用的模型条目」。与 `gw_fetch_catalog` 的契约刻意不同。
    let keep_vendor = options
        .get("keepVendor")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let (models, unknown) = probe::catalog_entries(&raw, keep_vendor);
    let upstream_rich = models.iter().any(|m| {
        m.get("contextWindow").is_some() || m.get("maxTokens").is_some() || m.get("vision").is_some()
    });
    s.log.info(format!(
        "拉取模型（富化）：{} 个模型（{} 个参数未知），HTTP {}，{}ms",
        models.len(),
        unknown.len(),
        r.status,
        r.ms
    ));
    json!({
        "ok": true,
        "models": models,
        "unknown": unknown,
        "count": models.len(),
        "via": r.via,
        "ms": r.ms,
        // `_src`/`_matchedBy` 刻意保留：界面要靠它显示"这个数是从哪来的"。
        // 落盘时由渲染层只挑已知字段，不会写进配置。
        "internalFields": ["_src", "_matchedBy", "_keep", "_tmo"],
        "upstreamRich": upstream_rich,
    })
}

#[tauri::command]
pub fn gw_measure_models(app: AppHandle, provider: Value, models: Value) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let cfg = s.gw.config_object().unwrap_or_else(|| json!({}));
    let (proxy, no_proxy, _note) = proxy_context(&s, &cfg);
    let ep = match probe::Endpoint::resolve(&cfg, &provider, proxy, no_proxy) {
        Ok(e) => e,
        Err(e) => return json!({ "ok": false, "error": e }),
    };
    let list = models.as_array().cloned().unwrap_or_default();
    if list.is_empty() {
        return json!({ "ok": false, "error": "没有要测速的模型" });
    }
    let opts = probe::MeasureOpts::default();
    let spacing = opts.spacing_ms;
    let budget = opts.budget_ms;
    let log = s.log.clone();
    let (results, skipped) = probe::measure_models(&cfg, &ep, &list, &opts, &move |m: &str| {
        log.info(m)
    });
    let tested = results.len();
    let total = list.len().min(opts.max_models);
    let note = if skipped > 0 {
        format!(
            "已测 {tested}/{total} 个（每个之间留 {spacing}ms 间隔以免触发上游限流），剩余 {skipped} 个因时间预算未测 —— 可再点一次继续。"
        )
    } else {
        String::new()
    };
    let _ = budget;
    json!({
        "ok": true,
        "results": results,
        "spacingMs": spacing,
        "skipped": skipped,
        "note": note,
    })
}

// ── 一键写入 ──

/// 从渲染层传来的 options 与当前配置组装写入上下文。
fn write_ctx(s: &Shared, options: &Value) -> writers::Ctx {
    let cfg = s.gw.config_object().unwrap_or_else(|| json!({}));
    // `LLM_GATEWAY_WRITE_HOME` 是给测试用的：没有它，验证"写入/恢复"就只能
    // 拿真实用户的 ~/.claude 去冒险。设了就写到那个目录，且与生产代码走
    // 完全相同的分支（不是 mock 出来的假路径）。
    let explicit_home = std::env::var("LLM_GATEWAY_WRITE_HOME")
        .ok()
        .filter(|v| !v.trim().is_empty());
    let home_explicit = explicit_home.is_some();
    let home = explicit_home
        .or_else(|| std::env::var("USERPROFILE").ok())
        .map(PathBuf::from)
        .unwrap_or_else(|| s.data_dir.clone());
    let opt_str = |k: &str| -> Option<String> {
        options
            .get(k)
            .and_then(Value::as_str)
            .map(|v| v.to_string())
            .filter(|v| !v.trim().is_empty())
    };
    writers::Ctx {
        // 端口：运行中用**实际**端口（配置端口被占时会自动让路，这时把 3091 写进
        // 客户端配置等于让用户连到另一个版本的网关上）；没起来时用磁盘配置值，
        // 因为那时还没有真实端口，且脚本要能先生成出来。
        port: s.gw.active_port(),
        api_key: s.gw.api_key(),
        config: cfg,
        config_path: s.gw.config_path().to_path_buf(),
        data_dir: s.data_dir.clone(),
        home,
        model: opt_str("model"),
        wire_api: opt_str("wireApi").unwrap_or_else(|| "responses".into()),
        auth_mode: opt_str("authMode").unwrap_or_else(|| "authJson".into()),
        small_model: opt_str("smallModel"),
        home_explicit,
    }
}

#[tauri::command]
pub fn write_detect(app: AppHandle) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let ctx = write_ctx(&s, &json!({}));
    writers::detect(&ctx)
}

#[tauri::command]
pub fn write_preview(app: AppHandle, id: String, options: Value) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let ctx = write_ctx(&s, &options);
    let p = writers::preview(&id, &ctx);
    s.log.info(format!(
        "一键写入：预览 {id} → {}（{} 个文件，{} 条阻断）",
        if p.ok { "可以写入" } else { "被拦下" },
        p.files.len(),
        p.guard.len()
    ));
    p.to_json()
}

#[tauri::command]
pub fn write_apply(app: AppHandle, id: String, options: Value) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let ctx = write_ctx(&s, &options);
    // ⚠ 强制先预览：预览不过就绝不落盘（fail-closed，与 Electron 版一致）。
    let p = writers::preview(&id, &ctx);
    if !p.ok {
        s.log.warn(format!("一键写入：{id} 预览未通过，已中止（{} 条阻断）", p.guard.len()));
        let mut v = writers::ApplyResult::fail(
            if p.guard.is_empty() {
                "写入前检查未通过，已中止。".to_string()
            } else {
                p.guard.join("；")
            },
        )
        .to_json();
        if let Value::Object(ref mut m) = v {
            m.insert("guard".into(), json!(p.guard));
        }
        return v;
    }
    let r = writers::apply(&id, &ctx);
    if r.ok {
        s.log.info(format!(
            "一键写入：{id} 已写入 {} 个文件（备份 {} 份）",
            r.files.len(),
            r.backups.len()
        ));
    } else {
        s.log.warn(format!(
            "一键写入：{id} 失败：{}",
            r.error.clone().unwrap_or_default()
        ));
    }
    r.to_json()
}

#[tauri::command]
pub fn write_restore(app: AppHandle, id: String) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let ctx = write_ctx(&s, &json!({}));
    let r = writers::restore(&id, &ctx);
    if r.ok {
        s.log.info(format!("一键写入：{id} 已从备份恢复 {} 个文件", r.files.len()));
    } else {
        s.log.warn(format!(
            "一键写入：{id} 恢复失败：{}",
            r.error.clone().unwrap_or_default()
        ));
    }
    r.to_json()
}

// ── 配置导入 / 导出 ──

#[tauri::command]
pub fn cfg_import(app: AppHandle) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let r = crate::datadir::import_gateway_config(&s.data_dir);
    if r.action == "imported" || r.action == "upgraded" {
        s.log.info(format!(
            "网关配置已{}：{}",
            if r.action == "upgraded" { "升级" } else { "导入" },
            r.from.clone().unwrap_or_default()
        ));
        register_gateway_secret(&s);
        s.broadcast(&app);
        json!({ "ok": true, "action": r.action, "from": r.from, "text": s.gw.config_text() })
    } else {
        json!({ "ok": false, "action": r.action, "reason": r.reason })
    }
}

#[tauri::command]
pub fn cfg_import_file(app: AppHandle) -> Value {
    use tauri_plugin_dialog::DialogExt;
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    let picked = app
        .dialog()
        .file()
        .add_filter("JSON", &["json"])
        .set_title("选择要导入的 gateway.config.json")
        .blocking_pick_file();
    let path = match picked {
        Some(p) => p,
        None => return json!({ "ok": false, "canceled": true }),
    };
    let path = match path.into_path() {
        Ok(p) => p,
        Err(e) => return json!({ "ok": false, "error": format!("无法解析所选路径：{e}") }),
    };
    let text = match std::fs::read_to_string(&path) {
        Ok(t) => t,
        Err(e) => return json!({ "ok": false, "error": format!("读取失败：{e}") }),
    };
    let v = validate::validate_config_text(&text);
    if !v.ok {
        return json!({
            "ok": false,
            "error": format!("该文件不是合法的网关配置：{}", v.error.unwrap_or_default())
        });
    }
    // 现有配置先备份（不覆盖已有备份）
    let cfg_path = s.gw.config_path().to_path_buf();
    if cfg_path.exists() {
        let bak = cfg_path.with_extension("json.bak-import");
        if !bak.exists() {
            let _ = std::fs::copy(&cfg_path, &bak);
        }
    }
    // 原子写：临时名 → rename
    let tmp = cfg_path.with_file_name(format!(
        ".tmp-import-{}-{}",
        std::process::id(),
        rand_suffix()
    ));
    if let Err(e) = std::fs::write(&tmp, text.as_bytes()) {
        let _ = std::fs::remove_file(&tmp);
        return json!({ "ok": false, "error": format!("写入临时文件失败：{e}") });
    }
    if let Err(e) = std::fs::rename(&tmp, &cfg_path) {
        let _ = std::fs::remove_file(&tmp);
        return json!({ "ok": false, "error": format!("替换配置失败：{e}") });
    }
    s.log.info(format!("已从文件导入配置：{}", path.display()));
    register_gateway_secret(&s);
    let mut restarted = false;
    if s.gw.is_running() {
        let r = s.gw.restart();
        restarted = r.get("ok").and_then(Value::as_bool).unwrap_or(false);
    }
    s.broadcast(&app);
    json!({ "ok": true, "path": path.to_string_lossy(), "restarted": restarted })
}

#[tauri::command]
pub fn cfg_export(app: AppHandle, suggested: Value) -> Value {
    use tauri_plugin_dialog::DialogExt;
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    if s.gw.config_text().trim().is_empty() {
        return json!({ "ok": false, "error": "当前没有可导出的配置（gateway.config.json 不存在或为空）" });
    }
    let default_name = suggested
        .as_str()
        .filter(|x| !x.trim().is_empty())
        .unwrap_or("gateway.config.json")
        .to_string();
    let dir = if s.data_dir.exists() {
        s.data_dir.clone()
    } else {
        std::env::var("USERPROFILE").map(PathBuf::from).unwrap_or_default()
    };
    let picked = app
        .dialog()
        .file()
        .set_title("导出网关配置")
        .set_file_name(default_name)
        .set_directory(dir)
        .blocking_save_file();
    let path = match picked {
        Some(p) => p,
        None => return json!({ "ok": false, "canceled": true }),
    };
    let path = match path.into_path() {
        Ok(p) => p,
        Err(e) => return json!({ "ok": false, "error": format!("无法解析所选路径：{e}") }),
    };
    if let Err(e) = std::fs::write(&path, s.gw.config_text().as_bytes()) {
        return json!({ "ok": false, "error": format!("写入失败：{e}") });
    }
    s.log.info(format!("配置已导出：{}", path.display()));
    json!({
        "ok": true,
        "path": path.to_string_lossy(),
        "warning": "该文件含**明文密钥**（所有供应商的 Key 都在里面），请勿外传或提交到代码仓库。"
    })
}

#[tauri::command]
pub fn cfg_generate_key() -> Value {
    use rand::RngCore;
    let mut b = [0u8; 24];
    rand::thread_rng().fill_bytes(&mut b);
    let hex: String = b.iter().map(|x| format!("{x:02x}")).collect();
    json!({ "ok": true, "key": format!("lgw-{hex}") })
}

// ── WorkBuddy / CodeBuddy 扫码登录 ──
//
// 为什么拆成「每步一个 IPC」而不是在 Rust 里 while 循环 5 分钟：
// ipc 命令跑在主线程，长阻塞会把整个 WebView 冻住。渲染层用 setInterval 驱动轮询，
// 每条命令只发 1 个请求（≤20 秒超时）。

/// 本机的 `ww_device_nonce`：首次生成后一直复用（和桌面端 `~/.workbuddy/login-device-nonce`
/// 一样的作用 —— 同一台机器多次登录应表现为同一台设备）。
fn wb_device_nonce(app: &AppHandle) -> Option<String> {
    let s = st(app).ok()?;
    let path = s.data_dir.join("wb-device-nonce");
    if let Ok(t) = std::fs::read_to_string(&path) {
        let t = t.trim().to_string();
        if t.len() == 32 && t.chars().all(|c| c.is_ascii_hexdigit()) {
            return Some(t);
        }
    }
    let fresh: String = (0..16).map(|_| format!("{:02x}", rand::random::<u8>())).collect();
    if let Some(dir) = path.parent() {
        let _ = std::fs::create_dir_all(dir);
    }
    if std::fs::write(&path, &fresh).is_err() {
        return Some(fresh);
    }
    Some(fresh)
}

/// 取供应商的 baseURL 与网关解析到的代理，供扫码登录用。
fn login_ctx(app: &AppHandle, provider: &str) -> Result<(String, Option<String>), Value> {
    let s = st(app)?;
    let cfg = s.gw.config_object().unwrap_or_else(|| json!({}));
    let empty = Vec::new();
    let list = cfg.get("providers").and_then(Value::as_array).unwrap_or(&empty);
    let p = list
        .iter()
        .find(|p| p.get("id").and_then(Value::as_str) == Some(provider))
        .ok_or_else(|| json!({ "ok": false, "error": format!("找不到供应商 {provider}") }))?;
    let base = p
        .get("baseURL")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    if base.trim().is_empty() {
        return Err(json!({
            "ok": false,
            "error": "该供应商还没填 Base URL —— 扫码登录要靠它判断是 CodeBuddy（copilot.tencent.com）还是 WorkBuddy（www.workbuddy.ai）"
        }));
    }
    Ok((base, s.gw.resolve_proxy()))
}

/// ① 申请 state + 登录地址（用户随后在浏览器里扫码 / 短信登录）
#[tauri::command]
pub async fn wb_login_start(app: AppHandle, provider: String, product: Option<String>) -> Value {
    let (base, proxy) = match login_ctx(&app, &provider) {
        Ok(v) => v,
        Err(e) => return e,
    };
    let nonce = wb_device_nonce(&app);
    match crate::wblogin::start(proxy, &base, product.as_deref(), nonce).await {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// ② 轮询 token（渲染层每秒一次；未扫码时返回 done=false）
#[tauri::command]
pub async fn wb_login_poll(
    app: AppHandle,
    provider: String,
    state: String,
    product: Option<String>,
) -> Value {
    let (base, proxy) = match login_ctx(&app, &provider) {
        Ok(v) => v,
        Err(e) => return e,
    };
    match crate::wblogin::poll_token(proxy, &base, &state, product.as_deref()).await {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// ③ 用 token 换账号信息（uid / 昵称 / 企业）
#[tauri::command]
pub async fn wb_login_account(
    app: AppHandle,
    provider: String,
    state: String,
    access_token: String,
    domain: Option<String>,
    product: Option<String>,
) -> Value {
    let (base, proxy) = match login_ctx(&app, &provider) {
        Ok(v) => v,
        Err(e) => return e,
    };
    match crate::wblogin::account(
        proxy,
        &base,
        &state,
        &access_token,
        domain.as_deref().unwrap_or(""),
        product.as_deref(),
    )
    .await
    {
        Ok(v) => v,
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// ④ 凭据落盘 → `<data_dir>\workbuddy-auth\<provider>-<acct>.json`（引擎 own_path 认这个位置）
#[tauri::command]
pub fn wb_login_finish(
    app: AppHandle,
    provider: String,
    account_id: String,
    token: Value,
    account: Value,
) -> Value {
    let s = match st(&app) {
        Ok(s) => s,
        Err(e) => return e,
    };
    match crate::wblogin::save_credential(&s.data_dir, &provider, &account_id, &token, &account) {
        Ok(v) => {
            s.log.info(format!(
                "扫码登录成功：{provider}/{account_id} → {}",
                v.get("path").and_then(Value::as_str).unwrap_or("")
            ));
            v
        }
        Err(e) => json!({ "ok": false, "error": e }),
    }
}

/// 用系统浏览器打开登录页（只允许 http(s)，防止渲染层被注入后拿它当命令执行器）
///
/// 为什么不用 `tauri_plugin_opener`：它在 Windows 上走 `cmd /C start`，GUI 程序里每调用一次
/// 就会闪一个控制台窗口。用户实测"点扫码登录不停打开命令窗口并很快关闭"就是这个。
/// 换成 `rundll32 url.dll,FileProtocolHandler` + `CREATE_NO_WINDOW`，全程不产生窗口。
#[tauri::command]
pub fn open_url(url: String) -> Value {
    let u = url.trim();
    if !(u.starts_with("https://") || u.starts_with("http://")) {
        return json!({ "ok": false, "error": "只允许打开 http(s) 地址" });
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        match std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", u])
            .creation_flags(CREATE_NO_WINDOW)
            .spawn()
        {
            Ok(_) => json!({ "ok": true }),
            Err(e) => json!({ "ok": false, "error": format!("打开浏览器失败：{e}") }),
        }
    }
    #[cfg(not(windows))]
    {
        match std::process::Command::new("xdg-open").arg(u).spawn() {
            Ok(_) => json!({ "ok": true }),
            Err(e) => json!({ "ok": false, "error": format!("打开浏览器失败：{e}") }),
        }
    }
}

fn rand_suffix() -> String {
    use rand::RngCore;
    let mut b = [0u8; 4];
    rand::thread_rng().fill_bytes(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 透明像素必须原样保留：托盘图标边缘是抗锯齿的半透明像素，
    /// 一旦被涂成灰色就会在深色任务栏上出现一圈灰边。
    #[test]
    fn desaturate_keeps_alpha_and_skips_transparent() {
        let px = vec![
            220, 40, 30, 255, // 品牌红 → 变成同一个灰度值
            200, 100, 50, 128, // 半透明 → 灰度化但 alpha 不动
            0, 0, 0, 0, // 全透明 → 一个字节都不改
        ];
        let out = desaturate(&px);
        assert_eq!(out.len(), 12);
        assert_eq!(out[3], 255);
        assert_eq!(out[7], 128);
        assert_eq!(&out[8..12], &[0, 0, 0, 0]);
        // 三个通道相等 = 真的灰了
        assert_eq!(out[0], out[1]);
        assert_eq!(out[1], out[2]);
        assert_eq!(out[4], out[5]);
        assert_eq!(out[5], out[6]);
        // 亮红转灰后必须比原红暗（0.78 系数）
        assert!(out[0] < 220);
    }

    /// 同一个图标不能被就地改写 —— 托盘要在原色/灰色间来回切，
    /// `desaturate` 若复用输入缓冲，切回原色时拿到的是已被灰化的数据。
    #[test]
    fn desaturate_does_not_mutate_input() {
        let px = vec![220, 40, 30, 255];
        let _ = desaturate(&px);
        assert_eq!(px, vec![220, 40, 30, 255]);
    }
}
