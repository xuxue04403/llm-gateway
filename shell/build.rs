// build.rs —— 除了 Tauri 的常规生成，还把引擎二进制与示例配置"路径"注入编译期。
//
// 为什么用构建脚本注入路径而不是直接写相对路径：
//   include_bytes! 需要绝对路径或相对于当前 crate 的相对路径，而构建脚本能顺手校验
//   "引擎到底编出来了没有"，缺了就给出能直接照做的报错，而不是让用户看到 include_bytes
//   找不到文件的原始错误。
//
// 为什么用 cfg!(debug_assertions) 判分支：
//   build.rs 自身就用目标 profile 编译，所以它的 debug_assertions 与主 crate 一致；
//   engine_pack.rs 里 include_bytes! 那段用的是同一个条件，两边不会错位。
fn main() {
    let manifest = std::path::PathBuf::from(std::env::var("CARGO_MANIFEST_DIR").unwrap());
    let root = manifest.parent().unwrap().to_path_buf();

    // 示例配置：两个 profile 都用得上（release 嵌进 exe，debug 从磁盘读）
    let example = manifest.join("engine").join("gateway.config.example.json");
    if example.is_file() {
        println!("cargo:rerun-if-changed={}", example.display());
    }
    println!("cargo:rustc-env=LLM_GATEWAY_EXAMPLE_PACK={}", example.display());

    // 引擎：只有 release 构建才嵌入
    if !cfg!(debug_assertions) {
        let engine = root.join("target").join("release").join("llm-gateway-rust.exe");
        println!("cargo:rerun-if-changed={}", engine.display());
        if !engine.is_file() {
            panic!(
                "找不到引擎二进制：{}\n\
                 本构建会把引擎嵌入主程序，所以必须先编引擎：\n\
                 \n    cd \"{}\" && cargo build --release\n\n\
                 再打包外壳。",
                engine.display(),
                root.display()
            );
        }
        println!("cargo:rustc-env=LLM_GATEWAY_ENGINE_PACK={}", engine.display());
    }

    println!("cargo:rerun-if-env-changed=LLM_GATEWAY_APP_ROOT");
    tauri_build::build()
}
