/* core.js — 共享状态、配置工作副本、通用 UI 原语
 *
 * 设计要点
 *  · 配置以**对象工作副本**（LG.config）形式在内存里编辑，只有点「保存并生效」才落盘。
 *    好处：可以整体校验、可以「放弃更改」、可以在保存前把校验错误一次列全。
 *  · 每个区块（providers / models / clients / settings / logs）各自注册一个 render 函数，
 *    状态变化时统一重绘——避免旧实现里"某个面板忘了刷新"的半同步状态。
 *  · 渲染一律走 esc() 转义：模型名、供应商 id、上游返回的目录名都是**外来字符串**，
 *    直接拼 HTML 就会被注入。
 */
'use strict';

const LG = {
  state: null,          // 主进程状态快照
  config: null,         // 网关配置工作副本（对象）
  configLoaded: false,
  dirty: false,
  logText: '',
  // 已显示的日志末尾的绝对字符偏移（与主进程 logEnd / 增量的 from 同一坐标系，
  // 用来裁掉「快照与增量重叠」的那几行；见 logs.js appendLogDelta）
  logEnd: 0,
  // 日志代数（主进程 clear_log 会 +1）。代数变化说明偏移量已归零，必须重拉快照。
  logEpoch: 0,
  logSyncing: false,    // 正在拉完整日志快照（期间的增量先缓存，见 logs.js appendLogDelta）
  logSyncBuf: [],       // [{text, from}]
  health: null,
  testResults: {},      // providerId -> 探测结果
  clientDetect: [],     // 一键写入目标的检测结果
  clientDetectError: '', // 检测失败的原因（非空即"失败"，与"检测到 0 个"区分开）
  renders: {},          // view -> render 函数
  activeView: 'dashboard',
};

/* ---------------- DOM 原语 ---------------- */

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

/** 把值安全地塞进 HTML 属性（用于 data-* ）。 */
function attr(s) { return esc(s); }

function el(tag, cls, html) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (html !== undefined) n.innerHTML = html;
  return n;
}

/* ---------------- Toast ---------------- */

function toast(msg, kind, ms) {
  const box = $('#toasts');
  const n = el('div', 'toast ' + (kind || ''), esc(msg));
  // 抽屉开着时右下角正好是「取消 / 应用」，toast 一弹就把主按钮盖住
  // （12 月评审复现：扫码提示压住「应用」）。按抽屉可见性上让一截。
  if (box) {
    const drawer = $('#editorDrawer');
    box.classList.toggle('with-drawer', !!(drawer && !drawer.classList.contains('hidden')));
  }
  box.appendChild(n);
  setTimeout(() => {
    n.style.transition = 'opacity .2s, transform .2s';
    n.style.opacity = '0';
    n.style.transform = 'translateY(6px)';
    setTimeout(() => n.remove(), 220);
  }, ms || (kind === 'err' ? 7000 : 3400));
}

/* ---------------- 剪贴板 ---------------- */

async function copy(text) {
  const r = await window.lgw.copyText(String(text == null ? '' : text));
  if (r && r.ok) toast('已复制到剪贴板', 'ok', 1600);
  else toast('复制失败：' + ((r && r.error) || '未知错误'), 'err');
  return r;
}

/* ---------------- 弹窗 ---------------- */

const Modal = {
  open(opts) {
    $('#modalTitle').textContent = opts.title || '';
    $('#modalBody').innerHTML = opts.body || '';
    const foot = $('#modalFoot');
    foot.innerHTML = '';
    (opts.buttons || []).forEach((b) => {
      const btn = el('button', 'btn ' + (b.cls || ''), esc(b.label));
      btn.addEventListener('click', () => {
        if (b.onClick) b.onClick(btn);
        if (b.close !== false) Modal.close();
      });
      foot.appendChild(btn);
    });
    $('#modalMask').classList.remove('hidden');
    if (opts.onOpen) opts.onOpen();
  },
  close() { $('#modalMask').classList.add('hidden'); },
  isOpen() { return !$('#modalMask').classList.contains('hidden'); },
};

/* ---------------- 配置工作副本 ---------------- */

function setConfigFromText(text) {
  try {
    LG.config = JSON.parse(String(text || '{}'));
  } catch (_) {
    LG.config = { port: 3091, apiKey: '', providers: [] };
  }
  if (!Array.isArray(LG.config.providers)) LG.config.providers = [];
  // ⚠ 过滤掉非对象条目。手改 JSON、别的工具写出、或删除条目时留下 `null` 都会出现这种配置，
  // 而**下游全都假设 providers[i] 是对象**：dashboard 读 `p.enabled`、providers 读 `p.id` …
  // 一旦抛错，renderAll 的 try/catch 会**逐视图吞掉**，表现为"概览页统计卡停在 0/0、
  // 接入信息整块不渲染"，界面上没有任何提示（用户只会觉得"这软件坏了"）。
  // 在这里一次性收口，比在十几处渲染代码里各加一个判空可靠。
  LG.config.providers = LG.config.providers.filter((p) => p && typeof p === 'object' && !Array.isArray(p));
  LG.configLoaded = true;
  LG.dirty = false;
  updateDirtyBar();
}

function configText() {
  return JSON.stringify(LG.config, null, 2) + '\n';
}

function markDirty(what) {
  if (!LG.dirty) {
    LG.dirty = true;
    updateDirtyBar(what);
  } else if (what) {
    updateDirtyBar(what);
  }
}

function updateDirtyBar(what) {
  const bar = $('#dirtyBar');
  if (LG.dirty) {
    bar.classList.remove('hidden');
    $('#dirtyText').textContent = what ? ('有未保存的更改：' + what) : '配置有未保存的更改';
  } else {
    bar.classList.add('hidden');
  }
}

async function saveConfig() {
  const text = configText();
  const v = await window.lgw.gwValidate(text);
  if (!v.ok) {
    toast('配置未通过校验：' + v.error, 'err', 9000);
    Modal.open({
      title: '配置校验失败',
      body: `<div class="guard">${esc(v.error)}</div>
        <p class="hint">配置<b>没有</b>写入。修好后可再点「保存并生效」。</p>`,
      buttons: [{ label: '知道了', cls: 'btn-primary' }],
    });
    return false;
  }
  // 空表保护（借鉴 dsh-xdpool #122）：providers 保存为空集时弹确认，
  // 避免一次误操作清掉整个供应商/模型清单。
  try {
    const parsed = JSON.parse(text);
    const provs = parsed && Array.isArray(parsed.providers) ? parsed.providers : null;
    if (provs && provs.length === 0) {
      const goOn = await new Promise((resolve) => {
        Modal.open({
          title: '确认清空供应商清单？',
          body: `<div class="guard">保存的配置里 <b>providers 为空数组</b>——生效后所有模型都将不可用，
            且供应商页会显示为空清单。</div>
            <p class="hint">如果是误操作，请取消并检查配置内容。</p>`,
          buttons: [
            { label: '取消', cls: '', onClick: () => resolve(false) },
            { label: '仍要保存（清空）', cls: 'btn-danger', onClick: () => resolve(true) },
          ],
        });
      });
      if (!goOn) return false;
    }
  } catch (_) { /* JSON 解析失败走 gwValidate 的报错路径，这里不拦 */ }
  const r = await window.lgw.gwSaveConfig(text);
  if (!r.ok) { toast('保存失败：' + r.error, 'err', 9000); return false; }
  LG.dirty = false;
  updateDirtyBar();
  if (r.warning) toast(r.warning, 'warn', 12000);
  else toast('配置已保存并生效', 'ok');
  return true;
}

async function reloadConfig() {
  const r = await window.lgw.gwAction('get-config');
  if (r && r.ok) setConfigFromText(r.text);
}

function discardConfig() {
  reloadConfig().then(() => {
    renderAll();
    toast('已放弃未保存的更改', 'warn', 2200);
  });
}

/* ---------------- 派生数据 ---------------- */

function enabledProviders() {
  return (LG.config && LG.config.providers || []).filter((p) => p && p.enabled !== false);
}

/**
 * 模型条目（与 writers/models.js 的 modelEntries **同规则**）。
 *
 * ⚠ 这里必须把 `contextWindow` / `maxTokens` 一并带出来，否则会**静默丢数据**：
 * 编辑抽屉是"读 modelEntriesOf → 填进输入框 → readEditorModels 写回"的往返，
 * 这两个字段一旦不在这里出现，输入框就是空的，用户点「应用」时它们就被抹掉了
 * （实测：`{id:'m2', as:'m2-alias', contextWindow:200000, maxTokens:8000, vision:true}`
 *  → 应用后变成 `{id:'m2', as:'m2-alias', vision:true}`）。
 * 连带影响：模型总览页的"上下文/最大输出"两列恒为 —，dsh 写入也拿不到真值、
 * 退回默认的 1024000（等于向上游虚报上下文窗口）。
 */
function modelEntriesOf(p) {
  const out = [];
  for (const m of (p && Array.isArray(p.models) ? p.models : [])) {
    if (typeof m === 'string') { const s = m.trim(); if (s) out.push({ up: s, as: s }); continue; }
    if (m && typeof m === 'object' && !Array.isArray(m)) {
      const up = String(m.id ?? m.up ?? m.upstream ?? m.model ?? '').trim();
      if (!up) continue;
      const as = String(m.as ?? m.alias ?? m.model ?? m.name ?? up).trim() || up;
      const vision = m.vision === true || (Array.isArray(m.input) && m.input.map((x) => String(x).toLowerCase()).includes('image'));
      const e = { up, as };
      if (vision) e.vision = true;
      const ctxWin = Number(m.contextWindow ?? m.context ?? m.ctx);
      const maxTok = Number(m.maxTokens ?? m.maxOutputTokens ?? m.max_output_tokens);
      if (Number.isFinite(ctxWin) && ctxWin > 0) e.contextWindow = ctxWin;
      if (Number.isFinite(maxTok) && maxTok > 0) e.maxTokens = maxTok;
      // 逐模型超时：同样必须原样带出。这个函数的往返（读→填表→写回）正是
      // contextWindow/maxTokens 曾经被静默抹掉的地方，新字段不能再踩同一个坑。
      const tmo = Number(m.timeoutMs);
      if (Number.isFinite(tmo) && tmo > 0) e.timeoutMs = tmo;
      // 逐模型协议（`api`）：**同一类坑的第三个受害者**。
      // 上面那句注释写的就是它 —— 但它当时没被一起修，于是「读配置 → 填表 → 写回」
      // 这一圈把 `api` 抹掉了：模型退回"跟随客户端协议"，而按模型区分协议的上游
      // （opencode-go）会直接回 `ModelProtocolUnsupported`，整家 11 个模型全部 400，
      // 且界面上完全看不出异常（实测 2026-10-08）。
      const api = String(m.api ?? m.wire ?? m.upstreamApi ?? '').trim();
      if (api) e.api = api;
      out.push(e);
    }
  }
  return out;
}

function collectModels() {
  const map = new Map();
  const provs = enabledProviders();
  // 提供方在"模型总览"里的排列顺序 = **网关实际的路由顺序**（优先级升序；同级按配置顺序）。
  //
  // 旧实现直接按配置数组顺序 push，于是 `deepseek-v4-flash` 显示成
  // `sensenova, agentrouter, cline, amd, workbuddy`，而网关真实的尝试顺序是
  // `sensenova(1) → amd(2) → workbuddy(2) → agentrouter(5) → cline(6)`。
  // 这一列是用户判断"这家挂了还有没有救"的唯一依据，顺序错了会直接误导他
  //（比如以为 cline 排在 amd 前面、挂了会先切 cline）。
  //
  // 与引擎的 providerPriority() 同一条规矩：缺省/非数字/≤0 一律按 1。
  const prio = new Map();
  const seq = new Map();
  provs.forEach((p, i) => {
    const n = Number(p.priority);
    prio.set(p.id, Number.isFinite(n) && n > 0 ? n : 1);
    seq.set(p.id, i);
  });
  for (const p of provs) {
    for (const e of modelEntriesOf(p)) {
      let r = map.get(e.as);
      if (!r) { r = { id: e.as, vision: false, contextWindow: null, maxTokens: null, providers: [] }; map.set(e.as, r); }
      if (!r.providers.includes(p.id)) r.providers.push(p.id);
      if (e.vision) r.vision = true;
      const ctx = Number((e.contextWindow || 0));
      const mt = Number((e.maxTokens || 0));
      if (ctx) r.contextWindow = r.contextWindow ? Math.min(r.contextWindow, ctx) : ctx;
      if (mt) r.maxTokens = r.maxTokens ? Math.min(r.maxTokens, mt) : mt;
    }
  }
  const out = [...map.values()].sort((a, b) => String(a.id).localeCompare(String(b.id), 'en', { numeric: true, sensitivity: 'base' }));
  // 按路由顺序排每个模型的提供方，并把优先级一并带出去（界面用它做 tooltip）
  for (const r of out) {
    r.providers.sort((x, y) => (prio.get(x) - prio.get(y)) || (seq.get(x) - seq.get(y)));
    r.providerPriority = r.providers.map((id) => prio.get(id));
  }
  return out;
}

function modelNames() { return collectModels().map((m) => m.id); }

function fmtNum(n) {
  const v = Number(n || 0);
  if (!v) return '—';
  // 2026-12-13 评审 P1：原来只在「恰好是 1024² 的整数倍」时才给 M，于是
  // 1048576 显示 1M、1024000 却显示 1024K、1048000 显示 1048K —— 同一个量级的
  // 数字在表里混着三种写法。改成按 1e6 / 1e3 两档统一四舍五入。
  if (v >= 1e6) return (v / 1e6).toFixed(v % 1e6 === 0 ? 0 : 1) + 'M';
  if (v >= 1000) return Math.round(v / 1000) + 'K';
  return String(v);
}

function baseUrlOf(port, withV1) {
  return 'http://127.0.0.1:' + port + (withV1 === false ? '' : '/v1');
}

/* ---------------- 渲染调度 ---------------- */

function renderAll() {
  for (const k of Object.keys(LG.renders)) {
    try { LG.renders[k](); } catch (e) { console.error('render ' + k + ' 失败', e); }
  }
  renderTopbar();
}

function renderTopbar() {
  const st = LG.state;
  if (!st) return;
  const running = st.gateway.running;
  // `ready` = 端口真的在监听。只有 running 时界面说"运行中"会在"子进程活着但没 listen"
  // 的那段时间骗人（每个客户端请求都会失败）。三态：运行中 / 启动中 / 已停止。
  const ready = running && !!st.gateway.ready;
  // 端口让路：配置端口被别的程序（最常见是常驻的 Electron 版）占着时，外壳会换端口
  // 启动。此时界面必须显示**实际端口**，否则用户照着这里把客户端指向配置端口，
  // 连上的是另一个版本的网关 —— 症状是"客户端能用，但改配置怎么都不生效"。
  const hop = st.gateway.portFallback;
  const pill = $('#statusPill');
  pill.querySelector('.dot').className = 'dot ' + (ready ? 'on' : (running ? 'warn' : 'off'));
  $('#statusText').textContent = ready
    ? ('运行中 · 端口 ' + st.gateway.port + (hop ? '（' + hop.from + ' 被占用）' : ''))
    : (running ? '启动中…（端口尚未就绪）' : '已停止');
  $('#endpointText').textContent = running
    ? ('OpenAI ' + baseUrlOf(st.gateway.port, true) + '   ·   Anthropic ' + baseUrlOf(st.gateway.port, false))
    : (st.gateway.configPath || '');
  if (hop) {
    $('#endpointText').title = '配置端口 ' + hop.from + ' 被占用，本次实际使用 ' + hop.to + '；配置本身没有被改动。';
    pill.title = hop.reason || ('配置端口 ' + hop.from + ' 被占用');
  } else {
    $('#endpointText').title = '';
    pill.title = '';
  }
  $('#btnStart').disabled = ready;   // 启动中仍允许再点（幂等），但已就绪就不必了
  $('#btnStop').disabled = !running;
  $('#btnRestart').disabled = !running;
  $('#brandVer').textContent = 'v' + st.app.version;
  // 使用帮助页底部的"关于"也带版本号（2026-11-04）；元素不存在时静默跳过
  const helpVer = $('#helpVer');
  if (helpVer) helpVer.textContent = 'v' + st.app.version;
  $('#navCountProviders').textContent = String(enabledProviders().length);
  $('#navCountModels').textContent = String(modelNames().length);
}

function switchView(name) {
  // 抽屉是「供应商配置」的编辑态，跨页面不成立：切到概览/设置后它还浮在上面，
  // 用户会以为在别的页面也能继续编辑这家供应商（12 月评审截图复现）。
  // 离开 providers 时按「取消」语义收起 —— 和点 ✕ / 遮罩一致，未应用的修改会丢弃。
  const drawer = $('#editorDrawer');
  if (drawer && !drawer.classList.contains('hidden') && name !== 'providers' && typeof closeEditor === 'function') {
    closeEditor();
  }
  LG.activeView = name;
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.view === name));
  $$('.view').forEach((v) => v.classList.toggle('active', v.id === 'view-' + name));
  if (LG.renders[name]) {
    try { LG.renders[name](); } catch (e) { console.error(e); }
  }
}
// 暴露给其它渲染模块（首屏引导里的"去供应商页"按钮要用）。
// 命名跟随现有的 `LG.renders` 约定，不另造一套。
LG.go = switchView;

/* ---------------- 通用：账号池展示 ---------------- */

const COOL_KIND = {
  credit: { text: '额度耗尽', cls: 'bad' },
  session: { text: '登录失效', cls: 'bad' },
  rate: { text: '限流', cls: 'warn' },
  network: { text: '网络错误', cls: 'warn' },
  auth: { text: '鉴权失败', cls: 'bad' },
  // 账号被上游封禁/限制：**不是**登录失效 —— 凭据本身是好的，重新登录白折腾，
  // 只能去申诉。混进 session 会误导用户（见引擎 ACCOUNT_RESTRICTED_RE 的注释）。
  restricted: { text: '账号受限', cls: 'bad' },
  // 单 Key 供应商的"不可用"记在供应商级熔断上（它没有账户级记录）→ 单独一个语义，
  // 避免把"渠道熔断"误显示成"额度耗尽/登录失效"这类账户问题（见 accountPoolSnapshot 注释）
  breaker: { text: '渠道熔断', cls: 'bad' },
};

function fmtRemain(untilMs) {
  const ms = Number(untilMs || 0) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return '已过期';
  const s = Math.round(ms / 1000);
  if (s < 60) return s + ' 秒';
  const m = Math.round(s / 60);
  if (m < 60) return m + ' 分钟';
  return (m / 60).toFixed(1) + ' 小时';
}

// 这些是**经典脚本的顶层声明**，后续 <script> 直接可见（无需再挂到 window 上）。
// 只把状态对象显式挂出去，方便在开发者工具里查看。
window.LG = LG;
