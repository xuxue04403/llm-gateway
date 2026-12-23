# LLM Gateway Rust

本机多协议 LLM 网关：把多家上游模型服务聚合成**一个本地端点 + 一把 Key**，兼容 OpenAI Chat Completions、OpenAI Responses 与 Anthropic Messages。

- **当前版本**：`v1.1.19-rust`
- **平台**：Windows x64（Tauri 2 桌面外壳 + Rust 网关引擎，引擎已内嵌进主程序，单 exe 即可运行）
- **许可**：[LLM Gateway Rust License（含 Anthropic 使用限制）](LICENSE) —— 非 MIT、非开源许可，使用前请阅读

## 下载

到 **[Releases](https://github.com/xuxue04403/llm-gateway/releases/latest)** 页面下载（当前最新为 `v1.1.19-rust`）：

| 文件 | 说明 |
|---|---|
| `LLM-Gateway-Rust.exe` | 免安装版：单个 exe 双击运行，数据在 exe 同级 `data\` 目录 |
| `LLMGateway-Setup-1.1.19-rust-x64.exe` | NSIS 安装包：当前用户安装，无需管理员权限 |

> 安装包与主程序为本地自签名证书签名（`CN=LLM Gateway Rust (Local Build)`），并非受公共信任的代码签名证书；SmartScreen 可能提示未知发布者。请以 Release 说明里的 SHA256 核对文件完整性。

首次启动会在 exe 同级创建 `data\`，配置文件为 `data\gateway.config.json`；也可通过界面「设置 → 配置文件」导入已有配置。

## 功能

- **统一端点**：`POST /v1/chat/completions`、`POST /v1/responses`、`POST /v1/messages`、`GET /v1/models`、`GET /health`
- **多供应商路由**：按 `priority` 路由，同优先级可配负载均衡；自动故障切换、分级熔断（401/403/额度错误长冷却，网络/5xx 短冷却 + 指数退避 + 半开探测）、账户池轮换
- **SSE 透传**：Anthropic 与 OpenAI 两种 usage 口径互转，缓存读/写字段正确回传给客户端
- **缓存亲和路由**：每个会话记住原主供应商，热缓存主通道豁免慢降级；临时兜底成功不覆盖主绑定，原主恢复后自动回切
- **慢降级开关**：配置顶层可选 `slowDemote`（缺省开启；`false` 关闭），设置页「慢供应商降级」对应此开关
- **客户端仿真、提示词改写、密钥打码、工具死循环防护、上下文窗口过滤** 等工程能力

## 从源码构建

需要 Rust 工具链（cargo）、Node.js（用于 Tauri CLI）与 MSVC 构建环境；依赖静态资源在首次构建时联网拉取。

```powershell
$env:PATH = "$env:USERPROFILE\.cargo\bin;$env:PATH"

# 1) 引擎（release 产物会被外壳内嵌）
cargo build --release

# 2) 外壳 + 安装包（Tauri CLI）
npx --yes @tauri-apps/cli@2 build

# 3) 给主程序/安装包补签名（本地自签证书，需先生成一次）
pwsh -File shell\scripts\bundle-signed.ps1
```

产物位于 `shell\target\release\LLM-Gateway-Rust.exe` 与 `shell\target\release\bundle\nsis\`。

版本校验：`pwsh -File scripts\check-version.ps1`（四处版本号需一致）。

## 测试

```powershell
cargo test --release          # 引擎单测
cd shell; cargo test --release  # 外壳单测
```

## 目录

| 路径 | 说明 |
|---|---|
| `src\` | Rust 网关引擎（路由、协议翻译、账户池、SSE、用量、状态） |
| `shell\` | Tauri 2 桌面外壳、设置页与打包脚本 |
| `shell\renderer\` | 前端界面（原生 JS/HTML） |
| `shell\src\` | 外壳 Rust 源码（窗口、IPC、引擎生命周期） |
| `scripts\` | 版本校验等辅助脚本 |

## 日志与排查

- 网关日志：程序目录 `data\logs\gateway.log`；按请求看 `[req.done]`，按路由看 `[route]`，按上游调用看 `[call]`；慢样本/降级搜 `[slow]` / `慢降级`
- 外壳日志：`data\logs\app.log`

## 许可

本仓库采用自定义的 [LLM Gateway Rust License](LICENSE)（含 Anthropic 使用限制），**不是** MIT 许可：

- 允许使用、复制、修改、合并、发布、分发、再许可、销售及商业使用，须保留版权声明与本协议，衍生作品须继续按本协议提供。
- 未经版权持有人事先书面许可，**禁止 Anthropic 实体**（Anthropic PBC 及其母公司、子公司、关联公司、雇员、承包商及代表其行事的任何个人或实体）旗下**任何产品与服务**（包括 Claude、Claude Code、Claude API 等）直接或间接访问、读取、检索、搜索、索引、抓取、缓存、嵌入或导入本软件；也**禁止**将本软件用于训练、微调、蒸馏、对齐、评测或以其他方式开发任何 Anthropic 旗下模型。
- 完整条款以 [LICENSE](LICENSE) 为准。

> 历史 `main` 分支上的旧版 Node 实现适用其原有的 MIT 许可；Rust 重写分支按本协议发布。
