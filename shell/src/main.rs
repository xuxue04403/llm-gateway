// main.rs — Tauri 外壳入口
//
// 对应 Electron 版的 desktop/src/main.js（1667 行）：本文件只做"组装"，
// 具体逻辑分散在同目录的模块里：
//   paths.rs    应用根 / exe 目录 / 引擎与渲染资源定位
//   logger.rs   app.log + 密钥脱敏
//   datadir.rs  数据目录解析 + 首次运行配置导入
//   settings.rs 应用设置（白名单 + 原子写 + 回滚）
//   gateway.rs  引擎子进程生命周期（spawn / 健康探测 / 自愈 / 停止）
//   validate.rs 网关配置校验器（与引擎启动前提一致）
//   usage.rs    使用记录聚合（读 <data>/logs/usage/*.jsonl）
//   ipc.rs      24 个 IPC 动作
//
// 与原 Electron 版的差异（刻意为之）：
//   · 没有 Node 子进程运行时：引擎永远是 Rust 版
//   · 没有 asar：渲染层是真实的 renderer/ 目录
//   · 托盘 / 单实例 / 自启由 Tauri 插件提供，语义等价
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod datadir;
mod engine_pack;
mod gateway;
mod ipc;
mod logger;
mod model_meta;
mod paths;
mod proc;
mod probe;
mod settings;
#[cfg(test)]
mod testtmp;
mod usage;
mod validate;
mod wblogin;
mod writers;

use ipc::{AppState, Shared, APP_NAME, VERSION};
use serde_json::Value;
use std::sync::atomic::AtomicI64;
use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

/// 把主窗口拉到前台（托盘左键、菜单「显示主界面」、第二次启动都走这里）
fn show_main(app: &tauri::AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

fn main() {
    let builder = tauri::Builder::default();
    // 仅 debug 且显式设了 DSH_GATEWAY_SMOKE_CDP 时开 WebView2 远程调试端口：
    // 逐页截图回归（scripts/smoke.mjs）靠它。正式构建里这段根本不存在。
    //
    // 注意：WebView2 只认 WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS 这个环境变量，
    // 没有对应的 Tauri API。所以只能在建窗口之前往当前进程的环境变量里塞。
    #[cfg(debug_assertions)]
    {
        if let Ok(p) = std::env::var("DSH_GATEWAY_SMOKE_CDP") {
            let p: u16 = p.parse().unwrap_or(9333);
            std::env::set_var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS",
                format!("--remote-debugging-port={p}"));
        }
    }
    builder
        // 单实例：第二次启动只是把已有窗口拉到前台（Electron 用 requestSingleInstanceLock）
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            show_main(app);
        }))
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_autostart::init(
            tauri_plugin_autostart::MacosLauncher::LaunchAgent,
            None,
        ))
        .setup(|app| {
            let handle = app.handle().clone();
            let packaged = !cfg!(debug_assertions);

            // ── 数据目录 ──
            let data_dir = datadir::resolve_data_dir(packaged);
            let logs_dir = data_dir.join("logs");
            let _ = std::fs::create_dir_all(&logs_dir);

            // ── 日志 ──
            let log = Arc::new(logger::Logger::new(&logs_dir.join("app.log")));
            log.info(format!(
                "==== {APP_NAME} {VERSION} 启动（Tauri 2 / Rust {}）====",
                env!("CARGO_PKG_VERSION")
            ));
            log.info(format!("数据目录：{}", data_dir.display()));

            // ── 引擎释放 ──
            // 放在 create_dir_all 之后、Gateway::new 之前：paths::engine_candidates() 会把
            // 释放出来的路径排到候选首位，而 Gateway 构造时就会用到它。
            // debug 构建没有嵌入引擎，这里只是走一遍 resolve_engine()（源码树的 target/release）。
            let engine_path = engine_pack::ensure_engine(&data_dir, &|m: &str| log.info(m));

            // ── 设置 ──
            let lw = log.clone();
            let settings = Arc::new(settings::Settings::new(&data_dir, &move |m: &str| lw.warn(m)));

            // ── 网关管理器 ──
            let lf = log.clone();
            let log_fn: gateway::LogFn = Arc::new(move |s: &str| lf.info(s));
            let gw = gateway::Gateway::new(data_dir.clone(), log_fn);

            // ── 首次运行：导入既有配置（与 Electron 版同源逻辑）──
            // 升级保护（借鉴 dsh-xdpool）：新版本第一次启动前，把用户现有 gateway.config.json
            // 备份到 config-backups/（带版本戳），升级覆盖配置出问题时能一键回滚。
            // 只在配置真实存在时备份（首次安装没有可备份的东西）。
            {
                let cfg_path = data_dir.join("gateway.config.json");
                if cfg_path.is_file() {
                    let stamp_ver = format!("v{}", env!("CARGO_PKG_VERSION"));
                    let lf2 = log.clone();
                    let backup_log = move |m: &str| lf2.info(m);
                    gateway::Gateway::backup_config_at(
                        &data_dir,
                        &cfg_path,
                        &stamp_ver,
                        &backup_log,
                    );
                }
            }
            let imp = datadir::import_gateway_config(&data_dir);
            if imp.action == "imported" || imp.action == "upgraded" {
                log.info(format!(
                    "网关配置已{}：{}",
                    if imp.action == "upgraded" { "升级" } else { "导入" },
                    imp.from.clone().unwrap_or_default()
                ));
            }
            gw.ensure_config();
            if engine_path.is_none() {
                log.warn(
                    "没有可用引擎：既没有嵌入的引擎，也没在源码树里找到 target/release/llm-gateway-rust.exe。\
                     启动网关会失败。",
                );
            }

            let state: Shared = Arc::new(AppState {
                data_dir: data_dir.clone(),
                log: log.clone(),
                settings: settings.clone(),
                gw: gw.clone(),
                quit: Mutex::new(None),
                last_state_emit: AtomicI64::new(0),
            });
            ipc::register_gateway_secret(&state);
            app.manage(state.clone());

            // ── 主窗口 ──
            // 尺寸 / 最小尺寸与 Electron 版一致。show:false + 建好就显示：
            // 背景色由渲染层自己的 CSS 决定（styles.css 的 #0f1319），不额外设窗口色。
            // disable_drag_drop_handler() 是必须的：Tauri 2 默认会注册 wry 的
            // drag-drop handler（WebView2 里调 RegisterDragDrop），把 HTML5 拖拽事件
            // 在到达 DOM 之前全部截走 —— 供应商列表的 dragstart/dragover/drop
            // 因此永远收不到，拖拽排序成了摆设。
            // 本应用没有任何「从资源管理器拖文件进来」的交互，关掉没有任何损失。
            // （注意：不是 tauri.conf.json 的 dragDropEnabled —— 那个配置只对
            //   conf 里声明的窗口生效，本窗口是纯代码创建，只能在这里关。）
            let win = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
                .title(APP_NAME)
                .inner_size(1180.0, 780.0)
                .min_inner_size(940.0, 620.0)
                .visible(false)
                .center()
                .disable_drag_drop_handler()
                .build()?;
            let _ = win.show();
            let _ = win.set_focus();

            // 关窗：按设置决定「隐藏到托盘」还是退出
            let st_close = state.clone();
            let app_close = handle.clone();
            win.on_window_event(move |e| {
                if let tauri::WindowEvent::CloseRequested { api, .. } = e {
                    if st_close.settings.get_bool("minimizeToTray") {
                        api.prevent_close();
                        if let Some(w) = app_close.get_webview_window("main") {
                            let _ = w.hide();
                        }
                        st_close
                            .log
                            .info("窗口已隐藏到托盘（设置里可关闭该行为）");
                    }
                }
            });

            // ── 托盘 ──
            let show_item = MenuItem::with_id(app, "show", "显示主界面", true, None::<&str>)?;
            let start_item = MenuItem::with_id(app, "gw-start", "启动网关", true, None::<&str>)?;
            let stop_item = MenuItem::with_id(app, "gw-stop", "停止网关", true, None::<&str>)?;
            let quit_item = MenuItem::with_id(app, "quit", "退出", true, None::<&str>)?;
            let menu = Menu::with_items(app, &[&show_item, &start_item, &stop_item, &quit_item])?;
            let mut tray = TrayIconBuilder::with_id("main-tray")
                .tooltip(ipc::tray_tip(&state))
                .menu(&menu)
                .show_menu_on_left_click(false)
                .on_menu_event(|app, ev| match ev.id().as_ref() {
                    "show" => show_main(app),
                    "gw-start" => {
                        if let Some(s) = app.try_state::<Shared>() {
                            let _ = s.gw.start();
                            s.broadcast(app);
                            ipc::sync_tray(&s, app);
                        }
                    }
                    "gw-stop" => {
                        if let Some(s) = app.try_state::<Shared>() {
                            let _ = s.gw.stop();
                            s.broadcast(app);
                            ipc::sync_tray(&s, app);
                        }
                    }
                    "quit" => {
                        if let Some(s) = app.try_state::<Shared>() {
                            s.log.info("用户从托盘退出");
                            let _ = s.gw.stop();
                            s.log.flush();
                        }
                        app.exit(0);
                    }
                    _ => {}
                })
                .on_tray_icon_event(|tray, ev| {
                    if let TrayIconEvent::Click {
                        button: MouseButton::Left,
                        button_state: MouseButtonState::Up,
                        ..
                    } = ev
                    {
                        show_main(tray.app_handle());
                    }
                });
            if let Some(icon) = app.default_window_icon().cloned() {
                tray = tray.icon(icon);
            }
            tray.build(app)?;
            // 建完立刻按真实状态刷一次：此时 autoStart 还没跑，图标应是灰的
            ipc::sync_tray(&state, &handle);

            // ── 日志泵 / 状态泵 ──
            ipc::spawn_log_pump(gw.clone(), handle.clone());
            ipc::spawn_state_watch(state.clone(), handle.clone());

            // ── 自动启动网关 ──
            if settings.get_bool("autoStartGateway") {
                let gw2 = gw.clone();
                let st2 = state.clone();
                let h2 = handle.clone();
                std::thread::spawn(move || {
                    let r = gw2.start();
                    if r.get("ok").and_then(Value::as_bool).unwrap_or(false) {
                        st2.log.info("网关已按设置自动启动");
                    } else {
                        st2.log.warn(format!(
                            "网关自动启动未成功：{}",
                            r.get("error").and_then(Value::as_str).unwrap_or("原因未知")
                        ));
                    }
                    st2.broadcast(&h2);
                });
            }

            log.info(format!("{APP_NAME} 就绪"));
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            ipc::app_state,
            ipc::gw_state,
            ipc::save_settings,
            ipc::copy_text,
            ipc::open_path,
            ipc::gw_action,
            ipc::gw_save_config,
            ipc::gw_validate,
            ipc::gw_health,
            ipc::gw_usage,
            ipc::gw_test_providers,
            ipc::gw_fetch_catalog,
            ipc::gw_fetch_models,
            ipc::gw_measure_models,
            ipc::write_detect,
            ipc::write_preview,
            ipc::write_apply,
            ipc::write_restore,
            ipc::cfg_import,
            ipc::cfg_import_file,
            ipc::cfg_export,
            ipc::cfg_generate_key,
            ipc::open_url,
            ipc::wb_login_start,
            ipc::wb_login_poll,
            ipc::wb_login_account,
            ipc::wb_login_finish,
        ])
        .run(tauri::generate_context!())
        .expect("Tauri 应用启动失败");
}
