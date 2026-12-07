# 免安装版（单文件）

本目录只发**一个** exe：`LLM-Gateway-Rust.exe`。

引擎（`llm-gateway-rust.exe`）已经嵌在主程序里，首次启动时自动释放到
`<数据目录>\engine\llm-gateway-rust.exe`，之后每次启动校验 sha256，一致就不重写。
所以运行时仍是两个进程（外壳 + 引擎），但分发只有一个文件。

## 用

1. 把 `LLM-Gateway-Rust.exe` 放到任意可写目录（例如 `D:\Tools\LLM-Gateway-Rust\`）。
2. 双击运行。首次启动会在 exe 旁边建 `data\`，并把引擎释放到 `data\engine\`。
3. 数据目录优先级：`LLM_GATEWAY_DATA_DIR` > exe 旁 `data\`（可写时）> `%APPDATA%\llm-gateway`。
   想换位置就设环境变量，别改 exe 名。

## 注意

- 不要把它和 Electron 版（`LLM Gateway.exe`）配成同一个端口，两边会互相抢。
  默认端口取自 `data\gateway.config.json` 的 `port`（缺省 3091）。
- 主程序需要写入 `data\engine\`。如果装在 `C:\Program Files\` 之类不可写目录，
  引擎会释放到 `%APPDATA%\llm-gateway\engine\`，行为一样。
- 卸载：删掉整个目录即可（本程序不写注册表，除了"开机自启"这一个键，
  可在设置里关掉）。
