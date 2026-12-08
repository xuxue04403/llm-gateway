//! 测试专用临时目录。
//!
//! 为什么单独一个模块：单元测试要建目录、写假配置，但如果用 `std::env::temp_dir()`，
//! 跑一次 `cargo test` 就会在 `%TEMP%` 下留一堆 `lgw-*` 目录（2026-12-08 一天就攒了 72 个）。
//! 约定是「临时文件一律只放 `target\` 下」，这里统一落到 `shell\target\tmp\`，
//! 该目录已 gitignore，且清理时只需要删一个父目录。

#![cfg(test)]

use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

static SEQ: AtomicU64 = AtomicU64::new(0);

/// 建一个本次测试专用的空目录：`shell\target\tmp\<name>-<pid>-<seq>`。
///
/// 同名目录若已存在会先删掉，保证测试之间不串。
pub(crate) fn dir(name: &str) -> PathBuf {
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    let p = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("target")
        .join("tmp")
        .join(format!("{name}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&p);
    std::fs::create_dir_all(&p).expect("创建测试临时目录失败");
    p
}
