// paths.rs — 应用根 / exe 目录 / 资源定位
//
// 与 Electron 版 paths.js 对应：
//   · 源码直跑时 APP_ROOT = 项目根（desktop/ 的上一级）
//   · 打包后 exe 目录 = 安装目录，资源在 <exe>/resources/ 或 Tauri 的 resource_dir()
use std::path::{Path, PathBuf};

/// exe 所在目录（打包后即安装目录）
pub fn exe_dir() -> PathBuf {
    std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(|d| d.to_path_buf()))
        .unwrap_or_else(|| PathBuf::from("."))
}

/// 应用根：优先用编译期写死的 CARGO_MANIFEST_DIR 的上一级（开发期），
/// 打包后回落到 exe 目录。
pub fn app_root() -> PathBuf {
    if let Ok(p) = std::env::var("LLM_GATEWAY_APP_ROOT") {
        if !p.is_empty() {
            return PathBuf::from(p);
        }
    }
    let exe = exe_dir();
    // 安装形态：<install>\LLM Gateway Rust.exe，旁边就是 resources/
    if exe.join("resources").is_dir() {
        return exe;
    }
    // 开发形态：<root>/shell/target/debug/xxx.exe 或 <root>/target/release/xxx.exe
    // 判据是「根 Cargo.toml + shell/Cargo.toml 同时存在」：旧 Electron 目录 desktop/ 已于
    // 2026-12-08 删除（只保留 1.1.3 的 Tauri 形态），不能再用它当项目根的标志。
    let mut cur = exe.clone();
    for _ in 0..6 {
        if cur.join("Cargo.toml").is_file() && cur.join("shell").join("Cargo.toml").is_file() {
            return cur;
        }
        match cur.parent() {
            Some(p) => cur = p.to_path_buf(),
            None => break,
        }
    }
    exe
}

/// 引擎可执行文件候选（顺序 = 优先级）
pub fn engine_candidates() -> Vec<PathBuf> {
    let mut out = Vec::new();
    if let Ok(p) = std::env::var("DSH_GATEWAY_ENGINE") {
        if !p.is_empty() {
            out.push(PathBuf::from(p));
        }
    }
    // 本次运行已释放（或上次运行释放过）的引擎：单文件分发时唯一的存在形态，
    // 必须排在资源目录之前 —— 否则用户升级后旧 resources/engine 里那份会先被选中。
    if let Some(p) = crate::engine_pack::released_engine() {
        out.push(p.to_path_buf());
    }
    let exe = exe_dir();
    // Tauri 打包：<install>\resources\engine\llm-gateway-rust.exe
    out.push(exe.join("resources").join("engine").join("llm-gateway-rust.exe"));
    // 安装形态的兄弟目录
    out.push(exe.join("engine").join("llm-gateway-rust.exe"));
    // 开发形态：项目根/target/release 或 debug
    let root = app_root();
    out.push(root.join("target").join("release").join("llm-gateway-rust.exe"));
    out.push(root.join("target").join("debug").join("llm-gateway-rust.exe"));
    // 源码树里的 engine 目录（stage-engine 的产物）
    out.push(root.join("shell").join("engine").join("llm-gateway-rust.exe"));
    out
}

/// 找到第一个存在的引擎
pub fn resolve_engine() -> Option<PathBuf> {
    engine_candidates().into_iter().find(|p| p.is_file())
}

/// 渲染层目录（index.html 所在的目录）
pub fn renderer_dir() -> PathBuf {
    let root = app_root();
    let d = root.join("shell").join("renderer");
    if d.is_dir() {
        return d;
    }
    // 打包后资源目录
    let exe = exe_dir();
    let p = exe.join("renderer");
    if p.is_dir() {
        return p;
    }
    d
}

/// 把路径规范成可显示的绝对路径
pub fn abs(p: &str) -> PathBuf {
    let pb = PathBuf::from(p);
    if pb.is_absolute() {
        pb
    } else {
        std::env::current_dir().unwrap_or_else(|_| PathBuf::from(".")).join(pb)
    }
}

/// child 是否在 parent 之内（用于 app:open-path 的白名单）
pub fn is_inside(child: &Path, parent: &Path) -> bool {
    let c = std::fs::canonicalize(child).unwrap_or_else(|_| child.to_path_buf());
    let p = std::fs::canonicalize(parent).unwrap_or_else(|_| parent.to_path_buf());
    c.starts_with(&p)
}
