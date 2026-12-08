# LLM Gateway Rust 1.1.6 —— 交付说明

Rust 重写的桌面外壳（Tauri 2）+ Rust 网关引擎。渲染层沿用原有界面（未重写样式），
外壳从 Electron 换成 Tauri + Rust。

## 1.1.6 的变化

### 账号池改成可视化配置（不再手写 JSON）

以前要用账号池，只能在编辑抽屉的「高级字段」里手写一段 JSON：

```json
[ { "id": "acct1", "apiKey": "sk-..." } ]
```

这版把它做成了正常界面：

- **凭据方式**分段开关（编辑抽屉一级）：`API Key` / `账号池`。单 Key 用前者，多账号用后者。
- **账号池是一张表**，一行一个账号：启用开关 · 账号 ID · 凭据来源 · 凭据值 · 状态 · 上移/下移/删除。
- **凭据来源三选一**：`扫码登录`（WorkBuddy / CodeBuddy 账号）、`本地文件`（读本机已登录 App 的凭据文件）、`API Key`（直接粘一串）。
- **扫码登录**：点「扫码登录」→ 弹出二维码和登录链接（WorkBuddy / CodeBuddy 官方登录页，
  支持手机扫码和短信验证，本来就没有用户名密码登录）→ 手机确认后自动把凭据写到
  `data\workbuddy-auth\<供应商>-<账号>.json`（引擎认这个位置），表格里那一行同时填好。
  登录态过期后引擎会自己 refresh，**不会去改桌面 App 自己的凭据文件**。
- **刷新状态**：直接读引擎 `/health`，显示每个账号的真实状态（可用 / 限流 / 额度耗尽 / 登录失效 / 网络 / 鉴权失败），冷却剩余时间也有。
- **自动轮换**：某个账号额度耗尽、登录失效、被限流时自动换下一个；全部冷却时跳过这家供应商，
  不拿失效凭据去撞上游；每个请求最多换 8 次（防止无限重试）。

### 修复：点「测速」会让整个程序退出

1.1.5 及以前，`测速` 里有一句 `Instant::now() - Duration::from_secs(3600)`。
Windows 上 `Instant` 的零点就是开机时刻，**开机不足 1 小时的机器上这个减法直接 panic**，
点一下测速程序就没了。现在改用 `checked_sub(...).unwrap_or(now)`。

### 版本号

`1.1.6-rust`，引擎 `/health`、窗口品牌位、安装包版本、配置备份文件名四处一致。

## 文件

| 文件 | 说明 |
|---|---|
| `LLMGateway-Setup-1.1.6-rust-x64.exe` | NSIS 安装包，2.31 MB（2,421,072 字节）。当前用户安装（不需要管理员） |
| `LLM-Gateway-Rust.exe` | 主程序**单文件**，6.88 MB（7,214,888 字节；免安装直接跑；安装包里也是同一个文件，装好后同名） |

**只有一个 exe。** 网关引擎（`llm-gateway-rust.exe`，2.2 MB）已经嵌进主程序，
首次启动时释放到数据目录的 `engine\` 子目录，之后用 sha256 判断是否已是最新，不再重写。
安装包里没有单独的引擎文件。

主程序（连同嵌进去的引擎字节）与安装包**两个文件都验过 `Get-AuthenticodeSignature` = `Valid`**，
用的是本机自签证书（`CN=LLM Gateway Rust (Local Build)`）。**仅在本机有效** —— 别的机器没有
这张根证书，SmartScreen 仍会提示未知发布者。
安装包是用 `shell\scripts\bundle-signed.ps1` 以**已签名的主程序**重新打的，不是 `tauri build` 的原始产物。

## 验证记录（1.1.6 实测）

| 项 | 结果 |
|---|---|
| 引擎单测 | `cargo test --release` → **105 passed / 0 failed** |
| 外壳单测 | `cargo test` → **92 passed / 0 failed** |
| 8 页 smoke（debug 外壳 + CDP） | 8 个视图全 `active`，`errorCount = 0` |
| 扫码登录协议 | 真机 `POST /v2/plugin/auth/state` → `https://copilot.tencent.com/login?platform=ide&state=…`，二维码正常渲染 |
| 账号池界面 | workbuddy 供应商：账号池 1 行（本地文件）→ 手动添加第 2 行（API Key）、来源下拉切换、上移下移删除均生效 |
| 免安装版启动 | 日志 `LLM Gateway Rust 1.1.6-rust 启动`、`引擎已就绪（2.2 MB，sha256 c7089450f6e4…）`、`网关已就绪：http://127.0.0.1:3091/v1` |
| `/v1/models` | 带真实 key → **26 个模型** |
| `/health` | `version = 1.1.6-rust`，账号池快照 26 条（nvidia:4 / amd:3 / agentrouter:3 / sensenova:2 / llm.pm:2 / ling:2 / workbuddy:1 …） |

## 这个目录的分发约定

`deliver\<版本>\` 只放**该版本**的发布件：安装包 + 免安装主程序。
历史版本目录保留不动，便于回退对比。
