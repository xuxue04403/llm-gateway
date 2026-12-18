//! 入口：加载配置 → 起 HTTP 服务。
//!
//! 用法：
//!   llm-gateway-rust [--config <path>] [--log <path>] [--usage <path>] [--port <n>]
//!
//! 配置路径优先级：--config > DSH_GATEWAY_CONFIG > %APPDATA%\DSHDesktop\gateway.config.json

mod accounts;
mod affinity;
mod config;
mod freebuff;
mod freebuff_client;
mod guards;
mod headers;
mod log;
mod models;
mod quirks;
mod router;
mod server;
mod sse;
mod state;
mod translate;
mod usage;
mod wincred;
mod workbuddy;

use config::Config;
use std::path::PathBuf;

fn arg_value(args: &[String], flag: &str) -> Option<String> {
    let mut it = args.iter();
    while let Some(a) = it.next() {
        if a == flag {
            return it.next().cloned();
        }
        if let Some(rest) = a.strip_prefix(&format!("{flag}=")) {
            return Some(rest.to_string());
        }
    }
    None
}

fn default_config_path() -> PathBuf {
    if let Ok(p) = std::env::var("DSH_GATEWAY_CONFIG") {
        let p = p.trim();
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        return PathBuf::from(appdata)
            .join("DSHDesktop")
            .join("gateway.config.json");
    }
    PathBuf::from("gateway.config.json")
}

fn sidecar_path(config_path: &PathBuf, name: &str) -> PathBuf {
    config_path
        .parent()
        .map(|d| d.join(name))
        .unwrap_or_else(|| PathBuf::from(name))
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    let config_path = arg_value(&args, "--config")
        .map(PathBuf::from)
        .unwrap_or_else(default_config_path);

    let log_path = arg_value(&args, "--log")
        .map(PathBuf::from)
        .unwrap_or_else(|| sidecar_path(&config_path, "gateway-rust.log"));
    // 用量目录必须与 Node 版一致：`<日志所在目录>/usage`，否则 GUI「使用记录」页读不到。
    // 优先级：--usage > DSH_GATEWAY_USAGE_DIR > <--log 的父目录>/usage
    let usage_path = arg_value(&args, "--usage")
        .map(PathBuf::from)
        .or_else(|| {
            std::env::var("DSH_GATEWAY_USAGE_DIR")
                .ok()
                .filter(|s| !s.trim().is_empty())
                .map(PathBuf::from)
        })
        .unwrap_or_else(|| sidecar_path(&log_path, "usage"));

    log::init(log_path.clone());

    let raw = match std::fs::read_to_string(&config_path) {
        Ok(s) => s,
        Err(e) => {
            eprintln!(
                "无法读取配置 {}：{e}\n提示：用 --config <path> 指定，或设 DSH_GATEWAY_CONFIG",
                config_path.display()
            );
            std::process::exit(2);
        }
    };
    let mut cfg: Config = match serde_json::from_str(&raw) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("配置文件不是合法 JSON（{}）：{e}", config_path.display());
            std::process::exit(2);
        }
    };
    if let Some(p) = arg_value(&args, "--port").and_then(|s| s.parse::<u16>().ok()) {
        cfg.port = Some(p);
    }

    let port = cfg.effective_port();
    let host = std::env::var("DSH_GATEWAY_HOST").unwrap_or_else(|_| "127.0.0.1".to_string());

    // P2-3：把显式「prompt 长度感知成本权重」装进进程级全局（慢降级判定时读取）。
    crate::state::set_prompt_cost_weight(cfg.prompt_cost_weight());

    usage::init(usage_path.clone());
    crate::log::log(&format!(
        "启动 llm-gateway-rust v{}｜配置 {}｜端口 {}｜供应商 {} 个",
        env!("CARGO_PKG_VERSION"),
        config_path.display(),
        port,
        cfg.providers_for_model().len()
    ));
    crate::log::log(&format!(
        "P2：落账汇合点输出 [req.done]（ttfbMs/lastChunkMs/genMs/tps/costW）；promptCostWeight {:.2}/100k tok（首字慢阈值 = 25s × 权重）",
        cfg.prompt_cost_weight()
    ));
    if cfg.api_key.as_deref().unwrap_or("").trim().len() < 16 {
        crate::log::log("⚠ 统一 Key 未配置或过短（<16 字符）→ 所有 /v1 请求都会 401");
    }
    if cfg
        .api_key
        .as_deref()
        .map(|k| k.eq_ignore_ascii_case("dsh-gateway-change-me"))
        .unwrap_or(false)
    {
        crate::log::log("⚠ 统一 Key 仍是模板占位值 → 一律判伪（fail-closed），请改成自己的 Key");
    }

    let rt = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .worker_threads(std::thread::available_parallelism().map(|n| n.get().min(4)).unwrap_or(2))
        .build()
        .unwrap_or_else(|e| {
            eprintln!("无法创建 tokio runtime：{e}");
            std::process::exit(3);
        });

    // 统一 Key 是否已真实配置（≥16 字符且非模板占位）——健康信号用。
    let key_raw = cfg.api_key.as_deref().unwrap_or("").trim().to_string();
    let cfg_has_real_key = key_raw.len() >= 16 && key_raw != "dsh-gateway-change-me";

    let provider_count = cfg.providers_for_model().len();
    let shared = server::build(cfg);
    let app = server::router(shared);

    rt.block_on(async move {
        let addr = format!("{host}:{port}");
        let listener = match tokio::net::TcpListener::bind(&addr).await {
            Ok(l) => l,
            Err(e) => {
                crate::log::log(&format!("端口 {addr} 绑定失败：{e}"));
                eprintln!("端口 {addr} 绑定失败：{e}（换 --port，或先停掉占用者）");
                std::process::exit(4);
            }
        };
        crate::log::log(&format!(
            "监听 http://{addr} ｜GET /health ｜POST /v1/chat/completions ｜POST /v1/messages ｜{provider_count} 个供应商"
        ));
        // 启动健康信号：一行结构化 JSON，GUI / 故障排查据此判断引擎是否就绪。
        // ready=true 表示端口已绑定、可以接请求；之后 /health 是持续健康检查。
        let key_configured = cfg_has_real_key;
        let healthy_signal = serde_json::json!({
            "event": "startup_health",
            "ready": true,
            "pid": std::process::id(),
            "addr": addr,
            "providers": provider_count,
            "apiKeyConfigured": key_configured,
            "version": env!("CARGO_PKG_VERSION"),
        });
        crate::log::log(&format!("HEALTH {healthy_signal}"));
        if let Err(e) = axum::serve(listener, app).await {
            crate::log::log(&format!("服务异常退出：{e}"));
            eprintln!("服务异常退出：{e}");
        }
    });
}

