# 外壳 Rust 化评估（LLM Gateway Rust 1.1.1）

> 评估时间：2026-12-06　基线：引擎已 Rust 化（2.15 MB / 76 测试），桌面外壳仍是 Electron 45。
> 结论先行：**推荐 Tauri 2 复用现有渲染层**，但建议分两步走 —— 先把纯逻辑沉到 Rust（可独立验证），
> 再替换窗口层。**不建议**为一个 24 个动作的管理面板推倒重写原生 GUI，除非愿意接受 UI 重新设计。

---

## 1. 现状测量（都是实测，不是估算）

### 1.1 代码规模

| 层 | 文件 | 行数 |
| --- | --- | --- |
| 主进程逻辑（不含 Node 引擎 `model-gateway.mjs` 17,241 行） | `src/*.js` 26 个 | **11,845** |
| ├ `main.js`（窗口/托盘/菜单/IPC/设置/崩溃） | 1 | 1,551 |
| ├ `gateway-manager.js`（子进程生命周期/健康探测/日志尾巴） | 1 | 1,469 |
| ├ `writers/*`（一键写入 DSH/Codex/ClaudeCode/opencode/envscript） | 9 | 2,935 |
| ├ `probe.js`（供应商/模型连通性实测） | 1 | 827 |
| ├ `usage.js` / `model-meta.js` / `datadir.js` / `settings.js` 等 | 10 | 1,693 |
| └ `preload.js`（contextBridge 白名单） | 1 | 49 |
| 渲染层（HTML + CSS + 原生 JS，**无框架**） | `renderer/` | **4,459** |
| 其中 9 个 `<script>` 文件 | `renderer/js/*.js` | 3,482 |
| 构建脚本（不入运行时） | `scripts/*.mjs` | 2,060 |

### 1.2 与 Electron 绑定的面

- `main.js` 里 Electron API 调用 **96 处**，但**窗口只有一个**、托盘一个：
  `new BrowserWindow` ×1、`new Tray` ×1、`dialog.show*` ×3、`shell.open*` ×6、
  `clipboard.write` ×2、`powerMonitor` ×9、`webContents.send` ×2。
- 需要迁移的平台能力清单（就这些）：
  窗口、托盘菜单、单实例、开机自启、剪贴板、打开路径、文件对话框、电源事件（睡眠/唤醒后重启引擎）、
  原生图标（`nativeImage` 运行时生成）。
- **没有用**：多窗口、`protocol` 自定义协议、`autoUpdater`、全局快捷键、原生菜单栏、`session` 自定义、
  `webview` 标签、`-webkit-app-region`（仅 2 处拖拽区）。
- 渲染层：纯原生 JS，`window.lgw.*` 共 **36 处调用**，桥只暴露 **24 个具名动作**；
  CSS 里只有 2 处 `-webkit-app-region`，没有 `backdrop-filter`、没有 `-webkit-box-reflect`。

**含义**：渲染层几乎可以原样搬走，替换成本是一个 ~50 行的 `invoke` 垫片 + 拖拽区改一行属性。

### 1.3 体积与内存（当前真实安装）

| 指标 | 数值 |
| --- | --- |
| 安装包（Setup / Portable） | 110.4 MB / 110.2 MB |
| 免安装 zip | 156.1 MB |
| 安装后目录 | 363.0 MB |
| 其中引擎 `llm-gateway-rust.exe` | 2.15 MB（0.6%） |
| 外壳内存（4 进程，工作集） | **424 MB** |
| 外壳内存（私有提交） | **220 MB** |
| 引擎内存 | 13.2 MB 工作集 / 3.2 MB 私有 |

结论：**体积和内存 99% 由 Electron 决定**，引擎已经优化到可以忽略。

---

## 2. 四个方案

| | A. Tauri 2（复用渲染层） | B. 原生 GUI（egui/iced/slint） | C. 保持 Electron，逻辑下沉 | D. wry/tao 自组装 |
| --- | --- | --- | --- | --- |
| 安装包 | ~15–25 MB | ~8–12 MB | 不变 110 MB | ~12–20 MB |
| 安装后目录 | ~30–45 MB | ~15–25 MB | 363 MB | ~25–40 MB |
| 外壳内存（工作集） | ~120–200 MB | ~40–80 MB | 424 MB | ~120–200 MB |
| 冷启动 | ~0.4–0.9 s | ~0.15–0.3 s | 不变 | 同 A |
| 渲染层复用 | **~95%**（垫片 + 拖拽） | 0%（4,459 行重写） | 100% | ~95% |
| 新增 Rust 代码 | 6,000–7,500 行 | 10,000–13,000 行 | 2,500–3,500 行 | 7,000–9,000 行 |
| 工期（单人，含回归） | 5–6 周 | 9–12 周 | 2–3 周 | 7–9 周 |
| 主要风险 | WebView2 依赖、渲染差异 | UI 走样、控件要自己造 | 收益有限 | 插件生态全要自己写 |

### 为什么不是 B（一次性全 Rust 原生 GUI）
界面是 5 个页面（概览/供应商/模型/使用记录/设置·日志）＋大量表格、表单、模态框、进度条、日志流。
egui 这类即时模式框架要自己实现表格排序/筛选、虚拟滚动、剪贴板、右键菜单、输入法（中文）细节，
4,459 行渲染层会被放大成 6,000 行以上的 UI 代码，且**视觉必然重做**。
除非同时接受"界面重新设计、功能简化"，否则投入产出比明显低于 A。

### 为什么不是 D
Tauri 的价值恰恰是它那套插件（tray / single-instance / autostart / dialog / clipboard / opener）
和构建链（NSIS、签名、图标）。自组装 wry 等于把这些重写一遍，工期最多持平 A，风险更高。

---

## 3. 推荐路线：分两步，每步可独立验收

### 第一步（2–3 周）：把纯逻辑沉进引擎，Electron 外壳变薄

目标：`writers`、`probe`、`usage 聚合`、`model-meta` 从 Node 搬进 Rust 引擎，通过**仅监听 127.0.0.1
并复用现有 `apiKey` 鉴权**的本地管理端点暴露；Electron 主进程只做转发。

- 新增 Rust 2,500–3,500 行，全部可单测（现有 76 个测试的框架直接复用）。
- 这一步**不改打包形态**，出问题可整体回滚，用户无感。
- 完成后的收益：Node 侧只剩"窗口/托盘/IPC 转发/日志"，约 1,500 行 —— 也正是 Tauri 外壳需要重写的全部。
- 隐藏收益：这些逻辑（尤其 `writers` 的备份/还原）在 Rust 里可以做 parity 测试，
  比在 Node 里靠人工点更可靠。

### 第二步（3–4 周）：Tauri 2 替换窗口层

- 新 crate `desktop-shell`（tauri 2 + tauri-plugin-{single-instance, autostart, dialog, clipboard-manager, opener}）。
- 渲染层原样复用：`window.lgw.*` → 一层垫片（`__TAURI__.core.invoke`），24 个动作一一映射；
  2 处拖拽区换 `data-tauri-drag-region`；`nativeImage` 生成的图标改由 Rust 生成 PNG/ICO（`src/icon.js` 223 行已可移植）。
- 逐页截图比对（5 个页面 × 亮/暗两态）作为验收门槛。
- 数据目录路径**保持不变**（`%APPDATA%\llm-gateway`、安装目录 `data\`），可平滑升级。

### 验收标准
1. 五个页面视觉一致（截图 diff 无结构差异）；
2. 24 个桥动作全部可用，`/health`、日志流、使用记录、一键写入（含备份/还原）走通；
3. 单实例、托盘、开机自启、睡眠唤醒后引擎重启 4 项行为与现状一致；
4. 安装包 < 30 MB，外壳工作集 < 200 MB，冷启动 < 1 s；
5. Windows 10 1803+ / 11 上均可启动（缺 WebView2 时给出安装引导）。

---

## 4. 风险清单

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| **WebView2 运行时依赖** | Win10 <1803、LTSC、精简版可能没有 | 启动检测 + Evergreen Bootstrapper 引导；**不**打包固定版（否则 +150 MB，体积优势全没） |
| 渲染差异（滚动条、字体、拖拽） | 观感不一致 | spike 阶段先做逐页截图比对，再决定是否进入第二步 |
| 大 payload（日志尾巴、usage 聚合） | 事件序列化卡顿 | 用 Tauri channel 分片 + 上限截断（现有 `gatewayLogLines` 设置已有上限） |
| `writers` 备份/还原语义 | **写坏用户配置**（最高危） | 第一步就把它搬进 Rust 并写 parity 测试，双跑对比 Node 输出 |
| `powerMonitor` 无直接等价 | 睡眠唤醒后引擎僵死 | `windows` crate 监听 `WM_POWERBROADCAST`；退化为定时健康检查 |
| 托盘/单实例/自启行为差异 | 便携版双击无反应等 | 用官方插件，不自己写；便携版单独回归 |
| 签名与 SmartScreen | 无变化 | 沿用现有自签脚本（指纹 9AAEEC2D…） |
| 用户数据路径变化 | 升级丢配置 | 路径硬编码不变，升级安装覆盖 exe/resources 即可 |

---

## 5. 值不值得做

- **如果目标是"整机纯 Rust、体积最小"**：值得，但必须走 B，且要接受 UI 重做 —— 9–12 周。
- **如果目标是"去掉 Electron 的 300 MB 和 400 MB 内存"**：A 能拿到 **-85% 磁盘、-40% 内存、-50% 启动**，
  5–6 周，渲染层几乎零改动 —— 这是性价比最高的一档。
- **如果只是想"再瘦一点"**：先做第一步（逻辑下沉）即可，2–3 周，风险最低，且是 A 的必经之路。

我的建议：**先做第一步**。它单独就有价值（逻辑进 Rust、可测、可回滚），
做完之后再决定要不要花 3–4 周把窗口层换成 Tauri —— 那时决策成本会低得多。

---

## 附：当前 Electron 资源占用明细（2026-12-06 实测）

```
LLM Gateway Rust  PID 5248   WS 105.4 MB  Private  36.1 MB   （GPU）
LLM Gateway Rust  PID 14292  WS  91.8 MB  Private  39.8 MB   （渲染）
LLM Gateway Rust  PID 17576  WS 179.8 MB  Private 133.1 MB   （主进程）
LLM Gateway Rust  PID 21964  WS  47.5 MB  Private  11.0 MB   （实用）
llm-gateway-rust  PID 8896   WS  13.2 MB  Private   3.2 MB   （引擎）
合计 WS 437.6 MB / Private 223.2 MB
```
