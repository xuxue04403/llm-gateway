// writers — 「一键写入」：把本机客户端指向本网关
//
// 对应 `desktop/src/writers/`（Electron 版 9 个文件、约 1500 行 JS）。
// 拆成三块：util（原子写/备份/TOML 定点改）、models（模型清单与别名归并）、
// targets（5 个客户端目标）。

pub mod models;
pub mod targets;
pub mod util;

pub use targets::{apply, detect, dsh_paths, dsh_preview, preview, restore, ApplyResult, Ctx, Preview, RestoreOut};
