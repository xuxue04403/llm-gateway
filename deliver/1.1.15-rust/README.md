# LLM Gateway Rust 1.1.15 —— 交付说明

Rust 重写的桌面外壳（Tauri 2）+ Rust 网关引擎。

上一版 `deliver\1.1.14-rust\`。本版修「一键获取模型」的自动映射与勾选，让 orcarouter、unorouter 这类带免费/日期后缀的模型能映射到与其它供应商一致的逻辑名，并保证同一供应商里不会写进多条同名的死条目。**配置字段、账号池格式、协议均未改**，升级不需要修改配置。

---

## 问题与根因

- `shell/src/model_meta.rs` 的 `auto_map_name()` 旧规则只剥厂商前缀，**保留** `:free`/`-free` 等后缀（旧注释认为这是语义后缀）。
  实测 orcarouter / unorouter 的目录里同一模型有多个变体：
  - orcarouter：`deepseek/deepseek-v4.1-flash-1214-free`、`deepseek/deepseek-v4.1-flash-1017` 等；`z-ai/glm-5.3-flash-free`、`z-ai/glm-5.3-flash`
  - unorouter：`deepseek-v4.1-flash-1017:free`、`deepseek-v4.1-flash-1017`、`deepseek-v4.1-flash-1214` 等；`claude-haiku-5-5:free[1m]` 等
  旧规则下它们分别成为逻辑名 `deepseek-v4.1-flash-1214-free`、`deepseek-v4.1-flash-1017:free` 等，
  与用户其它供应商配的 `deepseek-v4.1-flash` / `glm-5.3-flash` 对不上 →
  路由时永远进不了同名候选组，多供应商失败转移对它们不生效（只有用户手工把「映射为」改成短名后才能参与）。
- 就算改了自动映射，同一供应商里多个变体会落到同一个逻辑名；引擎 `src/models.rs` 的
  `upstream_id_for()` 只取第一条匹配：非图片请求命中配置里排在前面的第一条，图片请求优先命中声明了 `vision` 的第一条。
  旧选择器默认全选，后面那些同名记录永远走不到。
- `[1m]` 这类尾巴还会被引擎 `src/server.rs` 的 `clean_model_name()` 在请求时剥掉，带 `[1m]` 的逻辑名客户端根本请求不到。

## 修法

- `shell/src/model_meta.rs`：
  - 新增 `strip_identity_decoration()`：循环剥掉尾部 `[...]` 上下文标签（`[1m]` 等，与引擎 `clean_model_name` 同判定）、
    `:free`/`-free`（大小写不敏感）、日期快照（`-YYYY-MM-DD`、`-YYYYMMDD` 与实测的 4 位 `-MMDD`，月 1–12、日 1–31）；
    不会剥 `-preview`/`-fast` 这类改变身份的修饰词；剥不出空名。
  - `auto_map_name()` 改为「去厂商前缀 + 剥装饰 + 畸形 ID 退回原文」。
  - 新增 `short_date_tail_matches()`、`short_name_base()` 辅助函数。
  - 单测：`auto_map_strips_vendor_free_date_and_context_decorations`、`auto_map_rejects_junk`。
- `shell/renderer/js/providers.js`「⚡一键获取全部模型」选择器：
  - 同名组默认只勾一条，优先免费通道（`:free`/`-free`），同档里优先 id 就是短名的官方版、其次 id 更短（装饰最少）。
  - 表头说明与映射列 tooltip 同步解释「同供应商同名只认排前面的那条」。
  - 「全选」「只留有参数的」也会自动去重（`pruneCheckedDuplicates()`，保留默认首选）。
  - 手工同时勾选同名多条：计数栏立刻 ⚠ 提示；点「应用到模型表」时拦截并 toast 指出冲突名，不写入、弹窗不关。
  - 编辑抽屉底部「上游 N 条 → 逻辑模型 M 个」在有同名共用时增加 ⚠ 提示（橙色）。
- 版本号：`Cargo.toml`/`Cargo.lock` `1.1.15-rust`、`shell/Cargo.toml` `1.1.15`、`shell/tauri.conf.json` `1.1.15`、`shell/src/ipc.rs` `1.1.15-rust`。
- **未改**用户现有 `gateway.config.json`。其中 unorouter 有一条 `deepseek-v4.1-flash:free`（as `deepseek-v4.1-flash`），而上游当前 `/v1/models` 已无此 ID（有 `deepseek-v4.1-flash-1017:free`）：
  它在配置里排在 `deepseek-v4.1-flash-1017:free` 之后，引擎本来就只会命中前一条，所以不影响路由；下次在界面重新「一键获取」后按新默认应用即可清掉。

## 验证

| 项 | 结果 |
|---|---|
| 引擎单测 | `cargo test --release` → **125 passed / 0 failed** |
| 外壳单测 | `cd shell && cargo test --release` → **97 passed / 0 failed** |
| 真实 WebView2 页面（CDP）冒烟 | 10 条 mock 目录：默认选 6/10（免费优先、同名只留一条）；「全选」仍 6/10 且逻辑名互不重复；「只留有参数的」只留免费首选；手工勾两条同名 → 计数栏出现 ⚠ 且「应用到模型表」被拦截（弹窗保持打开，toast 指出冲突名），配置文件 mtime 未变 |
| 重启后 release 实测 | `/health` → `version=1.1.15-rust engine=rust providers=19`；新引擎由外壳自动解出（2,351,104 B，sha256 `091375724727AC7E4C61F0DE9A76CD003E219C6D21C140D4D54B40B40CFF5E0E` 与 `target\release` 一致） |
| 真实上游请求 | `/v1/messages` `deepseek-v4.1-flash` 返回「收到」（in=35 / out=2，经 orcarouter key1） |
| 签名 | 主程序 7,234,856 B `Valid`（SHA256 `DDD0F42F4F64301CBA576BA432DC5ED4EA271AE801909B95DF19DC453781C416`）；安装包 2,432,496 B `Valid`（SHA256 `BB22E6CDB3E247DCE1069CF592CB75DAE83900DA869A1BCBBA9232F7E52F93FE`） |

## 升级方法

- 已装旧版：直接运行新的 `LLMGateway-Setup-1.1.15-rust-x64.exe` 覆盖安装（当前用户安装，不需要管理员）。
- 免安装：关闭旧的 LLM-Gateway 后，把 `LLM-Gateway-Rust.exe` 覆盖到原目录再启动，`data\` 不受影响。
- **配置无需改动**；`data\engine\` 下的引擎会在新外壳启动时按内嵌 hash 自动更新。
