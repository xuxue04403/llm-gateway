// engine_pack.rs — 引擎嵌入与首次运行释放
//
// 为什么这么做（方案 B）：
//   · 分发时只有一个 exe，用户不用理解"哪个是壳、哪个是引擎"，也不会漏拷 engine\ 目录；
//   · 运行时仍然是两个进程 —— 引擎是独立子进程，所以"停止网关"能真的杀掉它，
//     外壳更新/崩溃也不会把正在服务的请求一起带走（这是当初选两进程的核心理由）。
//
// 关键取舍：
//   · 只释放一次：靠 <data>/engine/.engine.json 里的 sha256 判断，相同就不重写。
//     每次启动都覆盖写 2MB 会让杀软每次都扫一遍，冷启动也白多几百毫秒。
//   · 先写临时文件再 rename：中途失败不会留下"半个 exe"，那会让下次启动直接起不来。
//   · rename 失败（旧引擎还在跑、文件被占）时，退回"删旧 + 再 rename"；
//     仍失败就保留旧文件继续用 —— 一个旧版本引擎也比完全起不来好。

use std::path::{Path, PathBuf};
use std::sync::OnceLock;

/// 编译期由 build.rs 决定的嵌入内容。
/// debug 构建不嵌入（否则每次 `cargo build` 都要先有 release 引擎，开发循环会被拖慢）。
#[cfg(not(debug_assertions))]
static ENGINE_BYTES: &[u8] = include_bytes!(env!("LLM_GATEWAY_ENGINE_PACK"));
#[cfg(debug_assertions)]
static ENGINE_BYTES: &[u8] = &[];

#[cfg(not(debug_assertions))]
static EXAMPLE_BYTES: &[u8] = include_bytes!(env!("LLM_GATEWAY_EXAMPLE_PACK"));
#[cfg(debug_assertions)]
static EXAMPLE_BYTES: &[u8] = &[];

/// 已释放到磁盘的引擎路径。paths::engine_candidates() 会把它排在最前面。
static RELEASED: OnceLock<PathBuf> = OnceLock::new();

pub fn released_engine() -> Option<&'static Path> {
    RELEASED.get().map(|p| p.as_path())
}

/// 示例配置正文（嵌入的那一份）。debug 构建返回 None，调用方回落到读文件。
pub fn embedded_example() -> Option<&'static str> {
    if EXAMPLE_BYTES.is_empty() {
        return None;
    }
    std::str::from_utf8(EXAMPLE_BYTES).ok()
}

/// 是否具备嵌入的引擎（release 构建且构建时引擎存在）
pub fn has_embedded_engine() -> bool {
    !ENGINE_BYTES.is_empty()
}

fn sha256_hex(data: &[u8]) -> String {
    use sha2::{Digest, Sha256};
    let mut h = Sha256::new();
    h.update(data);
    hex::encode(h.finalize())
}

fn read_marker(path: &Path) -> Option<(String, u64)> {
    let txt = std::fs::read_to_string(path).ok()?;
    let v: serde_json::Value = serde_json::from_str(&txt).ok()?;
    let sha = v.get("sha256")?.as_str()?.to_string();
    let size = v.get("size")?.as_u64()?;
    Some((sha, size))
}

/// 释放引擎到 `<data_dir>/engine/llm-gateway-rust.exe`。
///
/// 返回可用的引擎路径；debug 构建或释放失败且无旧文件时返回 None，
/// 由调用方回落到 `paths::resolve_engine()`（源码树里的 target/release）。
pub fn ensure_engine(data_dir: &Path, log: &dyn Fn(&str)) -> Option<PathBuf> {
    let dir = data_dir.join("engine");
    let exe = dir.join("llm-gateway-rust.exe");

    if ENGINE_BYTES.is_empty() {
        // debug：不嵌入，交给 paths 的候选列表（target/release 或 shell/engine）
        return crate::paths::resolve_engine();
    }

    let sha = sha256_hex(ENGINE_BYTES);
    let size = ENGINE_BYTES.len() as u64;
    let marker_path = dir.join(".engine.json");

    let up_to_date = exe.is_file()
        && std::fs::metadata(&exe).map(|m| m.len() == size).unwrap_or(false)
        && read_marker(&marker_path).map(|(s, n)| s == sha && n == size).unwrap_or(false);

    if up_to_date {
        let _ = RELEASED.set(exe.clone());
        return Some(exe);
    }

    if let Err(e) = std::fs::create_dir_all(&dir) {
        log(&format!(
            "释放引擎失败（建目录 {}）：{e}",
            dir.display()
        ));
        return if exe.is_file() {
            let _ = RELEASED.set(exe.clone());
            Some(exe)
        } else {
            crate::paths::resolve_engine()
        };
    }

    // 示例配置一起落盘：用户想手改配置时得有东西可看/可复制。
    // 它很小（20KB），每次写一遍也无所谓；内容相同就跳过。
    let example_path = dir.join("gateway.config.example.json");
    if !EXAMPLE_BYTES.is_empty()
        && std::fs::read(&example_path)
            .map(|old| old != EXAMPLE_BYTES)
            .unwrap_or(true)
    {
        if let Err(e) = std::fs::write(&example_path, EXAMPLE_BYTES) {
            log(&format!("写入示例配置失败：{e}"));
        }
    }

    let tmp = dir.join(format!(
        ".tmp-engine-{}-{}.exe",
        std::process::id(),
        chrono::Local::now().timestamp_millis()
    ));
    if let Err(e) = std::fs::write(&tmp, ENGINE_BYTES) {
        log(&format!("释放引擎失败（写临时文件）：{e}"));
        let _ = std::fs::remove_file(&tmp);
        return if exe.is_file() {
            let _ = RELEASED.set(exe.clone());
            Some(exe)
        } else {
            crate::paths::resolve_engine()
        };
    }

    // rename 覆盖：Windows 上目标被运行中的进程占用会失败，先删再试一次
    let mut renamed = std::fs::rename(&tmp, &exe).is_ok();
    if !renamed {
        let _ = std::fs::remove_file(&exe);
        renamed = std::fs::rename(&tmp, &exe).is_ok();
    }
    if !renamed {
        let _ = std::fs::remove_file(&tmp);
        log(&format!(
            "释放引擎失败（无法覆盖 {}，多半是旧引擎还在运行）",
            exe.display()
        ));
        return if exe.is_file() {
            let _ = RELEASED.set(exe.clone());
            Some(exe)
        } else {
            crate::paths::resolve_engine()
        };
    }

    let marker = serde_json::json!({
        "sha256": sha,
        "size": size,
        "releasedAt": chrono::Local::now().to_rfc3339(),
    });
    let _ = std::fs::write(&marker_path, marker.to_string());

    log(&format!(
        "引擎已就绪：{}（{:.1} MB，sha256 {}…）",
        exe.display(),
        size as f64 / 1048576.0,
        &sha[..12]
    ));
    let _ = RELEASED.set(exe.clone());
    Some(exe)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_of_known_bytes() {
        // "abc" 的 sha256，用作算法接线的冒烟断言
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }

    #[test]
    fn marker_roundtrip() {
        let dir = std::env::temp_dir().join(format!("lgw-pack-test-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let p = dir.join(".engine.json");
        std::fs::write(&p, r#"{"sha256":"deadbeef","size":42}"#).unwrap();
        assert_eq!(read_marker(&p), Some(("deadbeef".to_string(), 42)));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn missing_marker_is_none() {
        let p = std::env::temp_dir().join("lgw-pack-does-not-exist.json");
        assert_eq!(read_marker(&p), None);
    }
}
