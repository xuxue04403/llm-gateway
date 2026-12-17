/* providers.js — 供应商列表、拖拽排序、连通性测试、编辑抽屉 */
'use strict';

let dragIndex = -1;
let editingIndex = -1;
// 「＋ 添加供应商」会先插一条空记录再打开抽屉。若用户点「取消」，必须把这条回滚掉 ——
// 否则留下一个没有 baseURL 的空供应商，之后**保存会被校验拦下**
//（"供应商 provider-N 缺少 baseURL"），用户还得自己去找出来删掉。
// 实测：连点 3 次「添加 → 取消」会在配置里留下 3 个空供应商。
let pendingNewIndex = -1;
// 当前「在世」的模型选择器弹窗标记。测速是异步的，回填前必须确认弹窗没被关掉/换成新的 ——
// 否则会把上一轮的结果写进新弹窗的表格里（实测：A 弹窗的 11111/22222 显示在了 B 弹窗里）。
let livePickerToken = null;

// 编辑抽屉里的「凭据模式」与账号池工作副本。
//   credMode = 'key'      → 用上面的 API Key 文本框（可多行 = 多把 Key 轮换）
//   credMode = 'accounts' → 用账号池表格（目前只对 workbuddy 开放）
// 两者互斥：切换模式不销毁另一边的数据，只是保存时按模式二选一写回，
// 这样用户来回切不会丢已经填好的 Key 或账号。
let credMode = 'key';
let editorAccounts = [];
// 账号池状态快照（/health.accounts），按 "provider#account" 索引
let acctStatusMap = {};
// 扫码登录会话（同一时刻只允许一个）
let wbLoginSession = null;
// 正在申请登录地址（一次网络往返），期间禁止重复点击 —— 否则会连开多个浏览器窗口
let wbLoginStarting = false;

/* ==================== 列表 ==================== */

/**
 * 毫秒 → 人话。只用于**展示**（配置与引擎仍按毫秒传）。
 * 整数分钟给「3 分钟」，整秒给「30 秒」，非整秒才退回「25000 ms」。
 */
function fmtTimeout(ms) {
  const v = Number(ms) || 0;
  if (!v) return '';
  if (v % 60000 === 0) return (v / 60000) + ' 分钟';
  if (v >= 10000 && v % 1000 === 0) return (v / 1000) + ' 秒';
  return v + ' ms';
}

function filteredProviders() {
  const q = String(($('#pvSearch') || {}).value || '').trim().toLowerCase();
  const list = (LG.config && LG.config.providers) || [];
  if (!q) return list.map((p, i) => ({ p, i }));
  return list.map((p, i) => ({ p, i })).filter(({ p }) => {
    const hay = [p.id, p.baseURL, p.protocol, p.clientProfile, p.auth]
      .concat(modelEntriesOf(p).map((e) => e.up + ' ' + e.as)).join(' ').toLowerCase();
    return hay.includes(q);
  });
}

LG.renders.providers = function renderProviders() {
  const box = $('#provList');
  if (!LG.config) return;
  const rows = filteredProviders();
  const total = (LG.config.providers || []).length;
  $('#provEmpty').classList.toggle('hidden', total > 0);
  if (total === 0) { box.innerHTML = ''; return; }

  const note = LG.proxyTestNote
    ? `<div class="warnbox" style="margin:0 0 10px">${esc(LG.proxyTestNote)}</div>`
    : '';
  box.innerHTML = note + rows.map(({ p, i }) => {
    const models = modelEntriesOf(p);
    const logical = new Set(models.map((e) => e.as));
    const t = LG.testResults[p.id];
    const dotCls = !t ? '' : (t.busy ? 'busy' : (t.ok === true ? 'ok' : (t.ok === null ? '' : 'bad')));
    const keys = Array.isArray(p.apiKeys) && p.apiKeys.length ? p.apiKeys.length : (p.apiKey ? 1 : 0);
    // 备用接入点数量（只数真正在用的那些：与首选重复的不算，引擎也会去重）
    const primary = String(p.baseURL || '').trim().replace(/\/+$/, '');
    const extraCount = Array.isArray(p.baseURLs)
      ? p.baseURLs.filter((u) => String(u || '').trim().replace(/\/+$/, '') !== primary && u).length
      : 0;
    const tags = [];
    if (p.protocol) tags.push(`<span class="tag sm">${esc(p.protocol)}</span>`);
    if (p.clientProfile) tags.push(`<span class="tag sm purple">仿真 ${esc(p.clientProfile)}</span>`);
    if (p.auth) tags.push(`<span class="tag sm info">${esc(p.auth)}</span>`);
    if (keys > 1) tags.push(`<span class="tag sm info">${keys} 把 Key</span>`);
    // 2026-12-13 评审 P1：别再直接摊毫秒。「超时 180000ms」要用户自己心算 =
    // 3 分钟；改成按量级给人话，非整秒才退回 ms。
    if (p.timeoutMs) tags.push(`<span class="tag sm">超时 ${esc(fmtTimeout(p.timeoutMs))}</span>`);
    if (p.proxy === false || p.noProxy === true) tags.push('<span class="tag sm">直连</span>');
    return `
    <div class="prov ${p.enabled === false ? 'off' : ''}" draggable="true" data-idx="${i}">
      <span class="handle" title="拖拽调整同级顺序">⣿</span>
      <span class="idx" title="列表里的第几位（搜索过滤时仍是全局位次）。点数字输入目标位次、回车生效 —— 把第 20 家挪到第 2 位不必连点 18 次 ▲">#<input class="idx-in" type="number" min="1" max="${total}" step="1"
        value="${i + 1}" data-jump="${i}" draggable="false" inputmode="numeric"
        aria-label="把 ${esc(p.id || '该供应商')} 移到第几位" /></span>
      <label class="switch" title="启用 / 停用"><input type="checkbox" data-act="toggle" data-idx="${i}" ${p.enabled === false ? '' : 'checked'} /><span></span></label>
      <div class="main">
        <div class="name">
          <span class="test-dot ${dotCls}" title="${attr(t ? (t.verdict || '') : '未测试')}"></span>
          <b>${esc(p.id || '(未命名)')}</b>
          <span class="tag sm">优先级 ${esc(p.priority == null ? 1 : p.priority)}</span>
          ${tags.join('')}
        </div>
        <div class="url" title="${attr(p.baseURL || '')}">${esc(p.baseURL || '(缺 baseURL)')} · ${logical.size} 个模型${extraCount ? ` · <span class="tag sm" title="首选失效时自动切换">＋${extraCount} 个备用地址</span>` : ''}</div>
        ${t && t.verdict ? `<div class="url" style="color:${t.ok === true ? '#7ee2a8' : (t.ok === null ? '#ffd479' : '#ff9a9a')}">${esc(t.verdict)}</div>` : ''}
      </div>
      <div class="meta">
        <button class="btn btn-sm" data-act="test" data-idx="${i}">测试</button>
        <button class="btn btn-sm" data-act="edit" data-idx="${i}">编辑</button>
      </div>
      <div class="actions">
        <button class="icon-btn" data-act="up" data-idx="${i}" title="上移">▲</button>
        <button class="icon-btn" data-act="down" data-idx="${i}" title="下移">▼</button>
      </div>
    </div>`;
  }).join('');

  wireProviderRows();
};

function wireProviderRows() {
  const box = $('#provList');

  box.querySelectorAll('[data-act]').forEach((n) => {
    n.addEventListener('click', async (ev) => {
      ev.stopPropagation();
      const i = Number(n.dataset.idx);
      const act = n.dataset.act;
      const list = LG.config.providers;
      if (act === 'edit') return openEditor(i);
      if (act === 'up' && i > 0) { swap(list, i, i - 1); markDirty('供应商顺序'); LG.renders.providers(); return; }
      if (act === 'down' && i < list.length - 1) { swap(list, i, i + 1); markDirty('供应商顺序'); LG.renders.providers(); return; }
      if (act === 'test') return testOne(list[i]);
      return undefined;
    });
  });

  // ---- 直接输入位次跳转（`#N` 那个数字框）----
  //
  // 为什么需要：▲▼ 一次只挪一位，把第 20 家拖到第 2 位要点 18 次。拖拽能一步到位，
  // 但**目标行在屏幕外**时得先滚过去、还要落在正确的缝隙里，长列表里同样难用。
  // 输入序号是第三种手段：知道"要第几位"的人，一次就能说完。
  //
  // 语义与拖拽**完全一致**：只重排 `LG.config.providers` 数组，不碰 priority ——
  // 跨优先级调序仍然要改 priority 数字（表头那句提示不变）。用 moveItem 而不是 swap，
  // 因为「移到第 N 位」是插入语义，中间那些行要整体让位；swap 只会交换两行、其余不动。
  box.querySelectorAll('input[data-jump]').forEach((n) => {
    // ⚠ 这里原本挂了 `dragstart` + `mousedown` 的 stopPropagation，想让"在序号框里拖选数字"
    //    不触发整行拖拽 —— 实测**完全无效**，已删除。原因见下方 `dragstart` 处理里的说明：
    //    浏览器的 dragstart 发在最近的 draggable 祖先（行）上，输入框上的监听器不会参与。
    //    拦阻改在行的 dragstart 里做（判断 e.target 是不是表单控件）。

    // commit 里做全部校验；返回是否已经消费掉这次输入（用于决定要不要"回弹"显示值）
    const commit = () => {
      const list = LG.config.providers || [];
      const from = Number(n.dataset.jump);
      const raw = String(n.value == null ? '' : n.value).trim();
      // 空输入 / 非整数 / 越界：一律还原成当前真实位次，**不做任何移动**。
      // 不能"就近 clamp"——用户输 99 时悄悄挪到最后一格，比什么都不做更让人困惑。
      const to = /^\d+$/.test(raw) ? Number(raw) : NaN;
      if (!Number.isFinite(to) || to < 1 || to > list.length) {
        n.value = String(from + 1);
        toast(`位次要在 1 – ${list.length} 之间`, 'warn', 4000);
        return false;
      }
      const target = to - 1;
      if (target === from) { n.value = String(from + 1); return false; }
      moveItem(list, from, target);
      markDirty('供应商顺序');
      LG.renders.providers();
      toast(`已移到第 ${to} 位`, 'ok', 2500);
      return true;
    };

    // 回车提交。不用 change：`type="number"` 的上下小箭头每点一次都触发 change，
    // 而用户往往要连点几下到目标值，那会中途多次重排 + 多次 toast。change 只用来
    // "别的地方改了值、失焦时同步回来"的兜底（见下）。
    n.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commit(); n.blur(); }
      else if (e.key === 'Escape') { n.value = String(Number(n.dataset.jump) + 1); n.blur(); }
    });
    // 失焦时若值被改过（含浏览器原生上下箭头）也提交 —— 与回车等价，避免"输了数字点别处白输"。
    n.addEventListener('change', () => { commit(); });
  });

  box.querySelectorAll('input[data-act="toggle"]').forEach((n) => {
    n.addEventListener('change', () => {
      const i = Number(n.dataset.idx);
      LG.config.providers[i].enabled = n.checked;
      markDirty('启用状态');
      LG.renders.providers();
      LG.renders.models();
      renderTopbar();
    });
  });

  // ---- 拖拽排序（只改数组顺序，不改 priority）----
  box.querySelectorAll('.prov').forEach((row) => {
    // 双击卡片任意空白处 = 打开编辑抽屉（卡片上已经有「编辑」按钮，但双击是更顺手的习惯动作）。
    // 注意别和拖拽冲突：拖拽不会触发 dblclick，所以两者可以共存。
    // 卡片内部的可交互元素（按钮/复选框/链接）要排除掉，否则双击"启用"开关也会弹抽屉。
    row.addEventListener('dblclick', (e) => {
      // ⚠ 排除清单必须包含 `label.switch`：启用开关是 `<label class="switch"><input data-act="toggle">…</label>`，
      // 用户看到的圆形滑块是 label **里面**的 span —— 只排除 input 的话，
      // 双击滑块（那正是用户会去点的位置）仍会弹出编辑抽屉。实测确认。
      if (e.target.closest('button, input, select, textarea, a, label, [data-act]')) return;
      const sel = window.getSelection && window.getSelection();
      if (sel && String(sel).length) return;      // 用户是在选文字，不是双击打开
      openEditor(Number(row.dataset.idx));
    });
    row.style.cursor = 'pointer';

    // 记住"这次按下是不是落在表单控件里"。
    // ⚠ 不能只在 dragstart 里看 `e.target`：Chromium 把 dragstart 的 target 设成
    //    **可拖拽的那个元素（这一行 .prov）**，而不是鼠标真正按下的深层 input。
    //    第一版就是靠 `e.target.closest('input,…')` 判断的，实测拿到的 target 是
    //    `<div class="prov dragging">`，`closest` 永远返回 null → 判断恒为"不是控件"
    //    → 拦截分支形同虚设（已用 CDP 真鼠标事件复现并确认）。
    //    改成在 mousedown（先于 dragstart 发生）时记标记，dragstart 只读标记。
    let downOnControl = false;
    row.addEventListener('mousedown', (e) => {
      downOnControl = !!(e.target.closest && e.target.closest('input, select, textarea, button, a, label'));
    });

    row.addEventListener('dragstart', (e) => {
      // 从表单控件里发起的拖拽必须取消，否则"在序号框里按住鼠标拖选数字"
      // 会变成"拖走整行"。`draggable="false"` 只表示"本元素不可拖"，
      // 并不会阻止浏览器继续向上找可拖祖先（就是这一行）。
      if (downOnControl) {
        e.preventDefault();
        return;
      }
      dragIndex = Number(row.dataset.idx);
      row.classList.add('dragging');
      e.dataTransfer.effectAllowed = 'move';
      try { e.dataTransfer.setData('text/plain', String(dragIndex)); } catch (_) { /* 忽略 */ }
    });
    row.addEventListener('dragend', () => {
      dragIndex = -1;
      box.querySelectorAll('.prov').forEach((r) => r.classList.remove('dragging', 'drop-target'));
    });
    row.addEventListener('dragover', (e) => {
      e.preventDefault();
      row.classList.add('drop-target');
    });
    row.addEventListener('dragleave', () => row.classList.remove('drop-target'));
    row.addEventListener('drop', (e) => {
      e.preventDefault();
      row.classList.remove('drop-target');
      const from = dragIndex;
      const to = Number(row.dataset.idx);
      if (from < 0 || from === to) return;
      moveItem(LG.config.providers, from, to);
      markDirty('供应商顺序');
      LG.renders.providers();
    });
  });
}

function swap(arr, a, b) { const t = arr[a]; arr[a] = arr[b]; arr[b] = t; }

function moveItem(arr, from, to) {
  const [it] = arr.splice(from, 1);
  arr.splice(to, 0, it);
}

/* ==================== 连通性测试 ==================== */

/**
 * 记录"本次测试是怎么走网络的"。
 *
 * 主进程的 resolveProxy() 在「配置的代理连不上」时会静默降级直连 —— 这本身是对的，
 * 但探测结果会把**需要代理才能到达**的家全报成"连不上"，用户看到一片红就以为渠道全挂。
 * 实测（2026-11-03）：本机代理没启动时 agentrouter/x666/windhub/nvidia 齐刷刷报连不上，
 * 而它们的真实调用成功率是 137/140、37/37、9/9 —— 全是假失败。
 * 所以降级这件事必须写在列表上方，而不是只躺在 /health 里。
 */
function noteProxy(r) {
  const n = r && r.proxyNote;
  if (!n || !n.warn) { LG.proxyTestNote = ''; return; }
  const configured = n.configured ? `「${n.configured}」` : '配置的代理';
  LG.proxyTestNote = `本次测试时本机代理 ${configured} 连不上（没启动 / 端口或地址写错），`
    + (n.used ? `已自动改用 ${n.used}` : '已降级为直连')
    + '。标着「连不上」的家很可能只是需要代理，不代表渠道坏了 —— 把代理开起来再测一次即可确认。';
}

async function testOne(p) {
  if (!p || !p.id) return;
  LG.testResults[p.id] = { busy: true };
  LG.renders.providers();
  // 同 testAll：无论成败都必须把 busy 清掉，否则卡片上的圆点永久转圈
  let r = null;
  try {
    r = await window.lgw.gwTestProviders([p.id]);
  } catch (e) {
    LG.testResults[p.id] = { ok: false, verdict: '测试失败：' + ((e && e.message) || e) };
    LG.renders.providers();
    toast(`${p.id}：测试失败`, 'err', 6000);
    return;
  }
  const one = (r && r.results && r.results[0]) || { ok: false, verdict: (r && r.error) || '探测失败' };
  noteProxy(r);
  LG.testResults[p.id] = one;
  LG.renders.providers();
  toast(`${p.id}：${one.verdict || ''}`, one.ok === true ? 'ok' : (one.ok === null ? 'warn' : 'err'), 6000);
}

async function testAll() {
  const list = LG.config.providers || [];
  if (list.length === 0) return;
  list.forEach((p) => { LG.testResults[p.id] = { busy: true }; });
  LG.renders.providers();
  toast(`正在测试 ${list.length} 家供应商的连通性…`, '', 3000);

  // ⚠ r 可能是 null（裸快照通道 / IPC 异常）或 {ok:false}。
  // 旧实现只给第 171 行加了 `r &&`，173/174/177 直接读 `r.results` ——
  //   · r=null  → TypeError（async 监听器无 try/catch → unhandled rejection），
  //              而且 LG.testResults 里的 busy 永不清除 → 卡片上的圆点**永久转圈**
  //   · r={ok:false} → 谎报"0 家正常 / 0 家异常 / 其余未知"，用户以为测过了
  // 这里统一取一次、判 ok、并且无论成败都要把 busy 清干净。
  let r = null;
  try {
    r = await window.lgw.gwTestProviders(list.map((p) => p.id));
  } catch (e) {
    list.forEach((p) => { delete LG.testResults[p.id]; });
    LG.renders.providers();
    toast('连通性测试失败：' + ((e && e.message) || e), 'err', 8000);
    return;
  }
  const results = (r && Array.isArray(r.results)) ? r.results : [];
  if (!results.length) {
    // 一家都没测到 —— 必须如实说，不能报成"0 家正常"让人以为测过了
    list.forEach((p) => { delete LG.testResults[p.id]; });
    LG.renders.providers();
    toast('连通性测试没有返回任何结果：' + ((r && r.error) || '未知原因'), 'err', 8000);
    return;
  }
  results.forEach((x) => { if (x && x.id) LG.testResults[x.id] = x; });
  noteProxy(r);
  // 主进程没回的那些（被整体预算截断之外的极端情况）也要把 busy 清掉，否则圆点一直转
  list.forEach((p) => {
    const cur = LG.testResults[p.id];
    if (cur && cur.busy) delete LG.testResults[p.id];
  });
  LG.renders.providers();
  const okN = results.filter((x) => x.ok === true).length;
  const badN = results.filter((x) => x.ok === false).length;
  // 「判不出来」不能混进"异常"里：限流、模型级限制、本机代理不通都会落在这里，
  // 它们都不是"这家坏了"。分开报，用户才知道下一步该做什么。
  const unkN = results.filter((x) => x.ok === null && !x.skipped).length;
  // 整体时间预算用完时主进程会返回 skipped 条目 —— 如实告诉用户"还有几家没测"，
  // 而不是把它们混进"其余未知"里让人以为都测过了。
  const skipN = results.filter((x) => x.skipped).length;
  toast(`连通性测试完成：${okN} 家正常 / ${badN} 家异常`
    + (unkN ? ` / ${unkN} 家判不出来（限流 / 连接 / 模型限制）` : '')
    + (skipN ? ` / ${skipN} 家未测（时间预算用完，请单独测试）` : ''),
  (badN || unkN) ? 'warn' : 'ok', 6000);
}

/* ==================== 编辑抽屉 ==================== */

const QT_KNOWN = ['force-stream', 'stringify-tool-choice', 'prepend-system', 'drop-thinking'];
const HEADER_PLACEHOLDER = 'User-Agent: Cline/3.0.47\nX-CLIENT-TYPE: cline-sdk';

function openEditor(i) {
  editingIndex = i;
  const p = LG.config.providers[i] || {};
  $('#editorTitle').textContent = '供应商配置：' + (p.id || '(新建)');
  $('#btnEditorDelete').style.visibility = i >= 0 ? 'visible' : 'hidden';

  const keys = Array.isArray(p.apiKeys) && p.apiKeys.length ? p.apiKeys.join('\n') : (p.apiKey || '');
  const models = modelEntriesOf(p);
  const accountsText = Array.isArray(p.accounts) ? JSON.stringify(p.accounts, null, 2) : '';
  const extraUrls = Array.isArray(p.baseURLs) ? p.baseURLs.join('\n') : '';
  const headersText = (p.headers && typeof p.headers === 'object')
    ? Object.keys(p.headers).map((k) => k + ': ' + p.headers[k]).join('\n')
    : '';

  $('#editorBody').innerHTML = `
    <div class="form-grid" style="grid-template-columns:110px 1fr;">
      <label>ID</label>
      <div class="field"><input class="input" id="edId" value="${attr(p.id || '')}" placeholder="唯一标识，如 my-relay" /></div>

      <label>Base URL</label>
      <div class="field"><input class="input" id="edUrl" value="${attr(p.baseURL || '')}" placeholder="https://api.example.com/v1" /></div>

      <label>备用接入点</label>
      <div class="field" style="align-items:flex-start;">
        <textarea class="code" id="edUrls" rows="2" placeholder="每行一个完整地址，可留空。首选连不上或限流时自动换下一个（同一家、同一把 Key）">${esc(extraUrls)}</textarea>
        <span class="hint">同一家供应商的其它地址（镜像站/另一区域）。失败会自动切换，连续失败 2 次或遇到 429 会冷却 1–2 分钟后再回到首选。</span>
      </div>

      <label>鉴权方式</label>
      <div class="field" style="align-items:flex-start;">
        <select class="input" id="edAuth">
          <option value="">普通 API Key</option>
          <option value="workbuddy">workbuddy（WorkBuddy / CodeBuddy 账号，可扫码登录）</option>
          <option value="codex">codex（用 Codex 桌面版/CLI 的订阅凭据，自动刷新）</option>
          <option value="freebuff">freebuff（用 Codebuff CLI 的免费登录态，自动开会话）</option>
        </select>
        <span class="hint">选 <b>workbuddy</b> 后可以切到「账号池」扫码登录多个账号；
          选 <b>codex</b> / <b>freebuff</b> 时凭据从本机已登录的程序里自动读取，Key 栏留空即可。</span>
      </div>

      <label>凭据方式</label>
      <div class="field" style="align-items:flex-start;">
        <div class="seg" id="edCredMode">
          <button type="button" data-mode="key">API Key</button>
          <button type="button" data-mode="accounts">账号池</button>
        </div>
        <span class="hint" id="edCredModeHint"></span>
      </div>

      <label id="edKeyLabel">API Key</label>
      <div class="field" id="edKeyRow" style="align-items:flex-start;">
        <textarea class="code" id="edKeys" rows="3" placeholder="每行一把；第 1 行为主 Key，填 ≥2 把自动轮换（额度耗尽/失效/限流换下一把）">${esc(keys)}</textarea>
      </div>

      <label>优先级</label>
      <div class="field">
        <input class="input short" type="number" id="edPriority" min="1" value="${attr(p.priority == null ? 1 : p.priority)}" />
        <span class="hint">数字小者先试；同级内按列表顺序</span>
      </div>

      <label>启用</label>
      <div class="field"><label class="switch"><input type="checkbox" id="edEnabled" ${p.enabled === false ? '' : 'checked'} /><span></span></label></div>
    </div>

    <div id="edAcctSection" class="hidden">
      <h4 class="section-title"><span style="white-space:nowrap">账号池</span>
        <span class="hint">多个账号自动轮换；额度耗尽 / 失效 / 限流换下一个，全部冷却时跳过这家</span>
      </h4>
      <div class="row-inline" style="margin-bottom:8px;">
        <button class="btn btn-sm btn-primary" id="edAcctScan">🔑 扫码登录</button>
        <select class="input" id="edAcctPlatform" title="登录哪个平台。自动 = 按 Base URL 域名判断（含 workbuddy.cn 走国内版 WorkBuddy，含 workbuddy.ai 走国际版，其它走国内版 CodeBuddy）" style="width:190px;">
          <option value="auto">自动（按 Base URL）</option>
          <option value="workbuddy-cn">国内版 WorkBuddy</option>
          <option value="workbuddy">国际版 WorkBuddy</option>
          <option value="codebuddy">国内版 CodeBuddy</option>
        </select>
        <button class="btn btn-sm" id="edAcctAdd">＋ 手动添加</button>
        <button class="btn btn-sm btn-ghost" id="edAcctRefresh">🔄 刷新状态</button>
        <span class="hint" id="edAcctCount"></span>
      </div>
      <div id="edAcctLoginBox" class="hidden" style="margin-bottom:8px;padding:8px 10px;border:1px solid var(--line);border-radius:8px;background:var(--bg-2);">
        <span class="hint" id="edAcctLoginHint"></span>
      </div>
      <div class="acct-list" id="edAcctList"></div>
      <p class="hint" style="margin-top:6px;">扫码登录会把凭据存到
        <code>data\\workbuddy-auth\\&lt;供应商&gt;-&lt;账号&gt;.json</code>，与桌面 App 自己的登录态互不影响。</p>
    </div>

    <h4 class="section-title">模型映射
      <span class="hint">上游真实 ID ↔ 网关路由名（客户端用的名字）</span>
      <span class="spacer"></span>
      <button class="btn btn-sm btn-primary" id="edFetchAll" title="拉取该上游的全部模型，自动填好上下文长度/图片能力/超时，并自动把 deepseek-ai/deepseek-v4.1-flash 这类名字映射成 deepseek-v4.1-flash">⚡ 一键获取全部模型</button>
      <button class="btn btn-sm btn-ghost" id="edFetchCatalog">仅拉取 ID 列表</button>
    </h4>
    <div class="table-wrap" style="max-height:340px;">
      <table class="tbl" id="edModelTable">
        <thead><tr><th style="width:30%">上游模型 ID</th><th style="width:24%">映射为（留空=同名）</th><th style="width:88px" title="该模型的上游协议（逐模型）。留空 = 跟随供应商级 protocol，再不行跟随客户端。按模型区分协议的上游（如 opencode-go）留空会直接 400。">协议</th><th title="逐模型覆盖：图片开关 / 上下文 / 最大输出 / 超时。都留空 = 用供应商级或上游默认值。">参数覆盖</th><th style="width:34px"></th></tr></thead>
        <tbody></tbody>
      </table>
    </div>
    <div class="row-inline" style="margin-top:8px;">
      <button class="btn btn-sm" id="edAddModel">＋ 添加一行</button>
      <button class="btn btn-sm btn-ghost" id="edPasteToggle">批量粘贴…</button>
      <span class="hint" id="edModelCount"></span>
    </div>
    <div class="hidden" id="edPasteBox" style="margin-top:8px;">
      <textarea class="code" id="edPaste" rows="4" placeholder="deepseek-ai/deepseek-v4-flash => deepseek-v4-flash&#10;glm-5.3"></textarea>
      <div class="row-inline" style="margin-top:6px;">
        <button class="btn btn-sm" id="edPasteImport">导入（追加到上表）</button>
        <span class="hint">分隔符支持 =&gt; / -&gt; / =；空行与 # 开头忽略</span>
      </div>
    </div>

    <details class="adv" style="margin-top:16px;">
      <summary>高级字段（协议 / 兼容开关 / 请求头 / 超时 / 账户池）</summary>
      <div class="form-grid" style="grid-template-columns:130px 1fr;margin-top:10px;">
        <label>上游线协议</label>
        <div class="field">
          <select class="input" id="edProtocol">
            <option value="">（跟随客户端请求路径）</option>
            <option value="openai-chat">openai-chat（该家只会 OpenAI chat）</option>
            <option value="anthropic-messages">anthropic-messages（该家只会 Anthropic）</option>
            <option value="openai-responses">openai-responses（该家只会 Responses API，如 Codex 订阅）</option>
          </select>
        </div>

        <label>客户端仿真</label>
        <div class="field">
          <select class="input" id="edProfile">
            <option value="">（自动：按主机名推断，再回落全局）</option>
            <option value="cline">cline</option>
            <option value="claude">claude</option>
            <option value="codex">codex</option>
            <option value="opencode">opencode（OpenCode 端点必需：补 x-opencode-session 等头）</option>
          </select>
        </div>

        <label>兼容开关</label>
        <div class="field">
          <input class="input" id="edQuirks" value="${attr(Array.isArray(p.quirks) ? p.quirks.join(', ') : (p.quirks || ''))}" placeholder="force-stream, stringify-tool-choice" />
        </div>

        <label>超时 ms</label>
        <div class="field">
          <input class="input short" type="number" id="edTimeout" value="${attr(p.timeoutMs || '')}" placeholder="60000" />
          <span class="hint">到响应头的超时；留空 = 60 秒。声明后熔断半开探测也按它执行</span>
        </div>

        <label>该家直连</label>
        <div class="field">
          <label class="switch"><input type="checkbox" id="edDirect" ${(p.proxy === false || p.noProxy === true) ? 'checked' : ''} /><span></span></label>
          <span class="hint">勾选后该供应商绕过全局代理（等价于配置里的 "proxy": false）</span>
        </div>

        <label>自定义请求头</label>
        <div class="field" style="align-items:flex-start;">
          <textarea class="code" id="edHeaders" rows="3" placeholder="${attr(HEADER_PLACEHOLDER)}">${esc(headersText)}</textarea>
        </div>
      </div>
      <p class="hint">可用兼容开关：${QT_KNOWN.map((q) => `<code>${q}</code>`).join(' ')}</p>
    </details>

    <div id="edError" class="guard hidden" style="margin-top:14px;"></div>
  `;

  // 协议 / 仿真的当前值（用 JS 设，避免 option 里再拼 HTML）
  // ⚠ 协议下拉必须能**无损往返**，否则"打开抽屉 → 点保存"就把协议抹掉了。
  //
  // 这里与逐模型 `api` 下拉是**同一个坑**（那次我只修了逐模型的，漏了供应商级的）：
  // `<select>` 只列规范值时，`select.value = 'openai-responses'` 会**静默失败**
  // （不匹配任何 option → 值变成 ''），保存时 protocol 就丢了。
  // 实测（2026-10-09）：Codex 预设存下来的条目**没有 protocol** ——
  // 于是它退回"跟随客户端协议"，对 Anthropic 客户端会去请求 Codex 后端的
  // `/messages`（该后端只有 `/responses`）→ 必然失败。
  //
  // 两步保证无损：
  //   ① 别名归一（引擎认 9 种拼法，下拉只列 3 个规范值）—— 归一在引擎里无损；
  //   ② 归一不了的原样保留（临时补一个 option），宁可留着一个不认识的字符串，
  //      也不要静默删掉用户写的东西。
  setSelectValueLossless($('#edProtocol'), p.protocol, canonicalApiValue);
  // ⚠ edProfile / edAuth **必须**走 setSelectValueLossless（旧版直接 `sel.value = ...`）。
  // HTML 规范：select.value 赋一个不存在的 option 值时，会**静默变成空串** ——
  // 而配置里 `"auth": "WorkBuddy"`（大小写不规范，但 gateway-manager 的校验用
  // trim().toLowerCase() 比白名单，**能通过保存**）正好命中：抽屉里显示空白，
  // 用户点「应用」→ 下一行 `delete next.auth` → 凭据来源从"桌面客户端自动发现"变成"无鉴权方式"
  // → 下次请求直接 401，而且界面上看不出任何异常。
  // 归一函数按小写比对规范值，认不出来就由 helper 补一个"未识别，原样保留"的 option。
  setSelectValueLossless($('#edProfile'), p.clientProfile, (v) => {
    const s = String(v || '').trim().toLowerCase();
    return s || '';
  });
  setSelectValueLossless($('#edAuth'), p.auth, (v) => {
    const s = String(v || '').trim().toLowerCase();
    return s || '';
  });
  // ⚠ 用了"凭据不在配置里"的鉴权方式时，**自动展开**高级字段。
  //
  // 「鉴权方式」已经挪到主表单（不再是折叠区），这里保留展开逻辑只是为了让
  // 协议/超时这类字段也一起露出来 —— 选了这些鉴权方式的人一般都要顺手调它们。
  if (p.auth === 'codex' || p.auth === 'workbuddy' || p.auth === 'freebuff') {
    const adv = $('#editorDrawer').querySelector('details.adv');
    if (adv) adv.open = true;
  }

  // ── 凭据模式与账号池 ──
  // 已有 accounts[] → 账号池模式；否则 Key 模式。用户显式保存过的模式就是配置里的样子，
  // 不额外存一个"模式"字段（引擎侧也不认这种字段）。
  editorAccounts = Array.isArray(p.accounts) ? JSON.parse(JSON.stringify(p.accounts)) : [];
  credMode = editorAccounts.length ? 'accounts' : 'key';
  syncCredModeUi();

  renderEditorModels(models);
  wireEditor();
  wireCredMode();
  renderAccountRows();
  $('#editorMask').classList.remove('hidden');
  $('#editorDrawer').classList.remove('hidden');
}

/* ==================== 凭据模式 / 账号池 ==================== */

// 账号池对**所有**供应商可用：引擎的 credentials_of 对 accounts[] 是通用的，
// 每家都能配多个账号轮换。只有「扫码登录」是 workbuddy 专属（它的凭据来自
// 桌面客户端的登录态，其它家没有这种协议）。
function accountsAllowed() {
  return true;
}

// 扫码登录只认 workbuddy：codex / freebuff 的凭据来自本机已登录的程序，
// 没有扫码接口；普通供应商只有 API Key。
function scanAllowed() {
  return ($('#edAuth') || {}).value === 'workbuddy';
}

function syncCredModeUi() {
  const seg = $('#edCredMode');
  if (!seg) return;
  seg.querySelectorAll('button[data-mode]').forEach((b) => {
    b.classList.toggle('on', b.dataset.mode === credMode);
    b.disabled = false;
  });
  const hint = $('#edCredModeHint');
  if (hint) {
    hint.textContent = scanAllowed()
      ? '按账号数量选：单账号用 Key 模式；多账号（尤其要扫码登录）用账号池模式'
      : '按账号数量选：单账号用 Key 模式；多账号用账号池模式（手动添加，扫码登录只支持 workbuddy）';
  }
  // 账号池模式 → 隐藏 Key 行；Key 模式 → 隐藏账号池区块
  const isAcct = credMode === 'accounts';
  ['#edKeyLabel', '#edKeyRow'].forEach((sel) => {
    const el = $(sel);
    if (el) el.classList.toggle('hidden', isAcct);
  });
  const sec = $('#edAcctSection');
  if (sec) sec.classList.toggle('hidden', !isAcct);
  const scan = $('#edAcctScan');
  if (scan) scan.classList.toggle('hidden', !scanAllowed());
}

function wireCredMode() {
  const seg = $('#edCredMode');
  if (!seg) return;
  seg.querySelectorAll('button[data-mode]').forEach((b) => {
    b.addEventListener('click', () => {
      if (b.disabled) return;
      const from = credMode;
      credMode = b.dataset.mode;
      // 切到账号池时把 Key 行里现有的 Key 转成账号种子。
      // 不转的话，两种模式是互斥写入的：「应用」会删掉 apiKey/apiKeys，
      // 用户只是点一下模式、再点应用，这家就没有凭据了，而且全程没有任何提示
      // （12 月界面评审列出的数据丢失陷阱）。
      if (credMode === 'accounts' && from !== 'accounts' && !editorAccounts.length) {
        const raw = ($('#edKeys') || {}).value || '';
        const keys = raw.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
        if (keys.length) {
          keys.forEach((k) => editorAccounts.push({ id: nextAcctId(), source: 'apiKey', apiKey: k, enabled: true }));
          renderAccountRows();
          toast('已把 ' + keys.length + ' 把 Key 转成账号；应用后 Key 字段会清空，改由账号池调度', 'ok', 5200);
        }
      }
      syncCredModeUi();
    });
  });
  // 切换鉴权方式时重新评估账号池可用性
  const auth = $('#edAuth');
  if (auth) auth.addEventListener('change', () => syncCredModeUi());
  const add = $('#edAcctAdd');
  if (add) add.addEventListener('click', () => {
    editorAccounts.push({ id: nextAcctId(), source: scanAllowed() ? 'scan' : 'apiKey', enabled: true });
    renderAccountRows();
  });
  const scan = $('#edAcctScan');
  if (scan) scan.addEventListener('click', () => startScanLogin());
  const refresh = $('#edAcctRefresh');
  if (refresh) refresh.addEventListener('click', () => refreshAcctStatus(true));
  refreshAcctStatus(false);
}

function nextAcctId() {
  const used = new Set(editorAccounts.map((a) => String(a.id || '')));
  let i = editorAccounts.length + 1;
  while (used.has('acct' + i)) i++;
  return 'acct' + i;
}

// 一条 accounts[] 条目 → {source, value}。source 决定卡片里「凭据」那一行显示什么。
function acctSourceOf(a) {
  if (a.source === 'apiKey' || a.source === 'authFile' || a.source === 'scan') return a.source;
  if (a.apiKey) return 'apiKey';
  if (a.authFile && String(a.authFile).indexOf('workbuddy-auth') >= 0) return 'scan';
  if (a.authFile) return 'authFile';
  return scanAllowed() ? 'scan' : 'apiKey'; // 空条目：workbuddy 当"待扫码"，其它当"待填 Key"
}

function cooldownTextOf(row) {
  if (!row) return '';
  if (row.state === 'ok' || !row.state) return '';
  const kind = {
    credit: '额度耗尽', auth: '鉴权失败', rate: '限流', network: '网络异常', restricted: '账号受限',
  }[row.state] || row.state;
  const ms = Number(row.remainMs || 0);
  if (ms <= 0) return kind;
  const min = Math.ceil(ms / 60000);
  return kind + ' · 剩 ' + (min >= 60 ? Math.round(min / 60) + ' 小时' : min + ' 分钟');
}

function renderAccountRows() {
  const box = $('#edAcctList');
  if (!box) return;
  if (!editorAccounts.length) {
    box.innerHTML = '<div class="hint" style="padding:16px 10px;text-align:center;border:1px dashed var(--border);border-radius:8px;">'
      + (scanAllowed()
        ? '还没有账号。点「🔑 扫码登录」用手机扫码 / 短信添加第一个账号。'
        : '还没有账号。点「＋ 手动添加」把每把 Key 配成一个账号。')
      + '</div>';
  } else {
    box.innerHTML = editorAccounts.map((a, i) => {
      const src = acctSourceOf(a);
      const pid = ($('#edId') || {}).value || '';
      const st = acctStatusMap[pid + '#' + String(a.id || '')] || null;
      const cool = cooldownTextOf(st);
      const tag = a.enabled === false
        ? '<span class="tag">已停用</span>'
        : (cool ? '<span class="tag warn">冷却</span> <span class="hint">' + esc(cool) + '</span>'
          : '<span class="tag ok">可用</span>');
      // 账号池是**卡片**不是表格：抽屉最窄只有 560px，六列表格会把凭据值挤成看不清的一条
      //（实测截图里 authFile 路径只剩 "C:/Users/xuexu/Appl"）。
      let line2;
      if (src === 'scan') {
        const when = a.expiresAt ? new Date(Number(a.expiresAt)).toLocaleString() : '';
        line2 = '<div class="acct-val-ro">'
          + (a.nickname ? '已登录 · ' + esc(a.nickname) : '已登录')
          + (when ? ' · 到期 ' + esc(when) : '')
          + '<span class="acct-path">' + esc(a.authFile || '') + '</span></div>';
      } else {
        line2 = '<input class="input acct-val" data-i="' + i + '" value="' + attr(a.apiKey || a.authFile || '') + '" '
          + 'placeholder="' + (src === 'apiKey' ? 'sk-…（多把 Key 也可以在 Key 模式里每行一把批量填）' : 'C:\\…\\workbuddy-desktop.info') + '" />';
      }
      return '<div class="acct-card' + (a.enabled === false ? ' off' : '') + '" data-i="' + i + '">'
        + '<div class="acct-line1">'
        + '<label class="switch" title="取消勾选后该账号不参与调度，但配置保留"><input type="checkbox" data-act="en" data-i="' + i + '" '
        + (a.enabled === false ? '' : 'checked') + ' /><span></span></label>'
        + '<input class="input acct-id" data-act="id" data-i="' + i + '" value="' + attr(a.id || '') + '" title="账号 ID（同一家供应商内唯一）" />'
        + '<select class="input acct-src" data-act="src" data-i="' + i + '">'
        + (scanAllowed() ? '<option value="scan"' + (src === 'scan' ? ' selected' : '') + '>扫码登录</option>' : '')
        + '<option value="authFile"' + (src === 'authFile' ? ' selected' : '') + '>本地文件</option>'
        + '<option value="apiKey"' + (src === 'apiKey' ? ' selected' : '') + '>API Key</option>'
        + '</select>'
        + '<span class="acct-st">' + tag + '</span>'
        + '<span class="spacer"></span>'
        + (src === 'scan' ? '<button class="btn btn-sm btn-ghost" data-act="scan" data-i="' + i + '" title="重新扫码登录">🔑</button>' : '')
        + '<button class="btn btn-sm btn-ghost" data-act="up" data-i="' + i + '" title="上移（越靠前越先被调度）">▲</button>'
        + '<button class="btn btn-sm btn-ghost" data-act="down" data-i="' + i + '" title="下移">▼</button>'
        + '<button class="btn btn-sm btn-ghost" data-act="del" data-i="' + i + '" title="删除">✕</button>'
        + '</div>'
        + '<div class="acct-line2">' + line2 + '</div>'
        + '</div>';
    }).join('');
  }
  const cnt = $('#edAcctCount');
  if (cnt) cnt.textContent = editorAccounts.length ? '共 ' + editorAccounts.length + ' 个账号' : '';
  wireAccountRows();
}

function wireAccountRows() {
  const body = $('#edAcctList');
  if (!body) return;
  body.querySelectorAll('input[data-act="id"]').forEach((el) => {
    el.addEventListener('input', () => {
      const i = Number(el.dataset.i);
      if (!editorAccounts[i]) return;
      editorAccounts[i].id = el.value.trim();
      // ID 改了要重算状态标签（冷却状态是按 ID 缓存的）—— 轻量处理，失焦时再刷
    });
  });
  body.querySelectorAll('input.acct-val').forEach((el) => {
    el.addEventListener('input', () => {
      const i = Number(el.dataset.i);
      if (!editorAccounts[i]) return;
      const a = editorAccounts[i];
      if (acctSourceOf(a) === 'apiKey') a.apiKey = el.value.trim();
      else a.authFile = el.value.trim();
    });
  });
  body.querySelectorAll('input[data-act="en"]').forEach((el) => {
    el.addEventListener('change', () => {
      const i = Number(el.dataset.i);
      if (!editorAccounts[i]) return;
      editorAccounts[i].enabled = el.checked;
      renderAccountRows();
    });
  });
  body.querySelectorAll('select[data-act="src"]').forEach((el) => {
    el.addEventListener('change', () => {
      const i = Number(el.dataset.i);
      const a = editorAccounts[i];
      if (!a) return;
      const src = el.value;
      a.source = src;
      // 换来源时清掉另一边的值，避免"看着是 API Key、其实还带着 authFile"
      if (src === 'apiKey') { delete a.authFile; if (!a.apiKey) a.apiKey = ''; }
      else if (src === 'authFile') { delete a.apiKey; if (!a.authFile) a.authFile = ''; }
      else { delete a.apiKey; }
      renderAccountRows();
    });
  });
  body.querySelectorAll('button[data-act]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const i = Number(btn.dataset.i);
      const act = btn.dataset.act;
      if (!editorAccounts[i]) return;
      if (act === 'del') editorAccounts.splice(i, 1);
      else if (act === 'up' && i > 0) {
        const t = editorAccounts[i - 1];
        editorAccounts[i - 1] = editorAccounts[i];
        editorAccounts[i] = t;
      } else if (act === 'down' && i < editorAccounts.length - 1) {
        const t = editorAccounts[i + 1];
        editorAccounts[i + 1] = editorAccounts[i];
        editorAccounts[i] = t;
      } else if (act === 'scan') {
        startScanLogin(i);
        return;
      }
      renderAccountRows();
    });
  });
}

// 拉一次 /health 把账号冷却状态填进表格。silent=true 时失败不弹提示。
async function refreshAcctStatus(silent) {
  let rows = [];
  try {
    const h = await window.lgw.gwHealth();
    if (h && h.ok && Array.isArray(h.accounts)) rows = h.accounts;
  } catch (_) { /* 引擎没起来就没有状态，表格显示"可用"即可 */ }
  acctStatusMap = {};
  for (const r of rows) {
    if (r && r.provider && r.id) acctStatusMap[r.provider + '#' + r.id] = r;
  }
  if ($('#edAcctList')) renderAccountRows();
  if (!silent && !rows.length) return;
}

/* ==================== 扫码登录 ==================== */

const WB_LOGIN_STAGES = { login: '等待扫码 / 短信验证', account: '正在获取账号信息' };

function stopWbLogin() {
  if (wbLoginSession && wbLoginSession.timer) clearInterval(wbLoginSession.timer);
  wbLoginSession = null;
}

function setWbLoginHint(text, kind) {
  const el = $('#edAcctLoginHint');
  if (!el) return;
  el.textContent = text || '';
  el.className = 'hint' + (kind === 'err' ? ' guard' : '');
  if (kind === 'err') el.style.color = '#ff9a9a';
  else el.style.color = '';
}

async function startScanLogin(editIndex) {
  const provider = ($('#edId') || {}).value || '';
  if (!provider) {
    toast('先填供应商 ID 再扫码登录', 'warn', 4000);
    return;
  }
  if (($('#edAuth') || {}).value !== 'workbuddy') {
    toast('扫码登录只对 workbuddy 鉴权有效，请先在「鉴权方式」里选 workbuddy', 'warn', 5000);
    return;
  }
  // 连点保护：申请地址要一次网络往返，期间再点会开一堆浏览器窗口（用户实测"不停打开"）
  if (wbLoginStarting) return;
  wbLoginStarting = true;
  const btn = $('#edAcctScan');
  if (btn) { btn.disabled = true; btn.textContent = '正在申请登录地址…'; }
  try {
    stopWbLogin();
    const box = $('#edAcctLoginBox');
    if (box) box.classList.remove('hidden');
    setWbLoginHint('正在申请登录地址…');
    const platform = ($('#edAcctPlatform') || {}).value || 'auto';
    const r = await window.lgw.wbLoginStart(provider, platform === 'auto' ? null : platform);
    if (!r || !r.ok) {
      setWbLoginHint((r && r.error) || '申请登录地址失败', 'err');
      toast((r && r.error) || '申请登录地址失败', 'err', 6000);
      return;
    }
    // 打开官方登录页：页面上自带二维码和短信验证（本工具不伪造登录接口）
    const opened = await window.lgw.openUrl(r.authUrl);
    if (!opened || !opened.ok) {
      setWbLoginHint('打开浏览器失败，请手动复制这个地址：' + r.authUrl, 'err');
      return;
    }
    const pname = r.product === 'workbuddy' ? 'WorkBuddy 国际版' : 'CodeBuddy 国内版';
    setWbLoginHint('已打开「' + pname + '」登录页，请扫码或短信验证…（最多等 5 分钟）');
    const deadline = Date.now() + Number(r.timeoutMs || 300000);
    wbLoginSession = {
      provider: provider,
      product: r.product,
      state: r.state,
      stage: 'login',
      token: null,
      editIndex: Number.isInteger(editIndex) ? editIndex : -1,
      startedAt: Date.now(),
      deadline: deadline,
    };
    wbLoginSession.timer = setInterval(wbLoginTick, 1000);
  } finally {
    wbLoginStarting = false;
    if (btn) { btn.disabled = false; btn.textContent = '🔑 扫码登录'; }
  }
}

async function wbLoginTick() {
  const s = wbLoginSession;
  if (!s) return;
  if (Date.now() > s.deadline) {
    stopWbLogin();
    setWbLoginHint('登录超时（5 分钟）。可以点「🔑 扫码登录」重试。', 'err');
    return;
  }
  try {
    if (s.stage === 'login') {
      const r = await window.lgw.wbLoginPoll(s.provider, s.state, s.product);
      if (!r || !r.ok) {
        stopWbLogin();
        setWbLoginHint((r && r.error) || '轮询失败', 'err');
        return;
      }
      if (!r.done) return;
      s.token = r.token;
      s.stage = 'account';
      setWbLoginHint(WB_LOGIN_STAGES.account);
      return;
    }
    // stage === 'account'
    const r = await window.lgw.wbLoginAccount(s.provider, s.state, s.token.accessToken, s.token.domain || '', s.product);
    if (!r || !r.ok) {
      stopWbLogin();
      setWbLoginHint((r && r.error) || '获取账号信息失败', 'err');
      return;
    }
    if (!r.done) return;
    await finishWbLogin(s, r.account);
  } catch (e) {
    stopWbLogin();
    setWbLoginHint('登录过程出错：' + ((e && e.message) || e), 'err');
  }
}

async function finishWbLogin(s, account) {
  stopWbLogin();
  const nickname = (account && account.nickname) || '';
  // 账号 ID：优先用昵称（可读），重名加序号
  let id = String(nickname || (account && account.uid) || '').trim() || nextAcctId();
  const used = new Set(editorAccounts.map((a) => String(a.id || '')));
  if (used.has(id)) {
    let n = 2;
    while (used.has(id + n)) n++;
    id = id + n;
  }
  const r = await window.lgw.wbLoginFinish(s.provider, id, s.token, account || {});
  if (!r || !r.ok) {
    setWbLoginHint((r && r.error) || '保存凭据失败', 'err');
    return;
  }
  const entry = {
    id: id,
    source: 'scan',
    authFile: r.path,
    enabled: true,
    nickname: nickname || '',
    uid: (account && account.uid) || '',
    expiresAt: (r.account && r.account.expiresAt) || s.token.expiresAt || 0,
  };
  if (s.editIndex >= 0 && editorAccounts[s.editIndex]) {
    editorAccounts[s.editIndex] = Object.assign({}, editorAccounts[s.editIndex], entry);
  } else {
    editorAccounts.push(entry);
  }
  renderAccountRows();
  setWbLoginHint('已添加账号「' + id + '」' + (nickname ? '（' + nickname + '）' : '') + '，记得点「应用」保存供应商配置');
  toast('扫码登录成功：' + id, 'ok', 4000);
}


function closeEditor() {
  // 「取消」时把"刚添加、还没应用过"的那条回滚掉（见 pendingNewIndex 的说明）。
  // applyEditor 成功、deleteEditingProvider、以及"用户点了遮罩/✕"都会走到这里 ——
  // 前两者会先把 pendingNewIndex 清成 -1，所以只有真正的"取消"才会触发回滚。
  if (pendingNewIndex >= 0 && pendingNewIndex < (LG.config.providers || []).length) {
    LG.config.providers.splice(pendingNewIndex, 1);
    pendingNewIndex = -1;
    // 这条从没被 markDirty 过，所以撤销它也不需要清脏 —— 但列表要重绘一次
    LG.renders.providers();
    LG.renders.models();
    renderTopbar();
  }
  pendingNewIndex = -1;
  editingIndex = -1;
  $('#editorMask').classList.add('hidden');
  $('#editorDrawer').classList.add('hidden');
}

/* --- 编辑抽屉里的模型映射表 --- */

function renderEditorModels(list) {
  const tb = $('#edModelTable tbody');
  tb.innerHTML = '';
  (list.length ? list : [{ up: '', as: '' }]).forEach((e) => tb.appendChild(modelRow(e)));
  updateEditorModelCount();
}

/**
 * 逐模型协议的**别名归一**（与引擎 `wireOfName()` 认的拼法一致，见 `model-gateway.mjs`）。
 *
 * ⚠ 为什么必须有这个函数：引擎接受多种拼法（`openai` / `openai-completions` /
 * `responses`…），而下拉框只列得出 3 个规范值。没有归一的话，"打开抽屉 → 点应用"
 * 会把 `api: 'openai'` 读成空值、再写回时**丢掉整个字段**，界面上还显示成「跟随」——
 * 与今天刚修的"一键获取抹掉 api"是同一类静默数据丢失（审计 2026-10-09 D4）。
 *
 * 归一本身是**无损**的：这些拼法在引擎里解析成同一个 wire。
 * 归一不了的（例如用户手写的 `gemini`）返回 null，由调用方原样保留——宁可留着一个
 * 不认识的字符串，也不要静默删掉用户写的东西。
 */
function canonicalApiValue(v) {
  const s = String(v == null ? '' : v).trim().toLowerCase();
  if (!s) return '';
  if (s === 'openai-chat' || s === 'openai-completions' || s === 'openai' || s === 'chat') return 'openai-chat';
  if (s === 'anthropic' || s === 'anthropic-messages' || s === 'messages') return 'anthropic-messages';
  if (s === 'openai-responses' || s === 'responses') return 'openai-responses';
  return null;   // 认不出来 → 保留原值
}

/**
 * 把一个值安全地塞进 `<select>`，保证**读回来还是同一个值**。
 *
 * ⚠ 为什么需要它：`select.value = x` 在 x 不匹配任何 `<option>` 时**静默失败**
 * —— 值变成空串，用户点一次「保存」就把它抹掉了（"打开抽屉再保存"是最常见的
 * 数据丢失路径）。两种情形都要兜住：
 *   · `norm` 能把别名归一到规范值（引擎对同一 wire 的多种拼法）→ 用规范值；
 *   · 归一不了（用户手写的未知值）→ **临时补一个 option** 让原值能显示、能往返。
 *
 * @param {HTMLSelectElement} sel 目标下拉
 * @param {*} raw 配置里的原始值
 * @param {(v:*) => string|null} norm 归一函数；返回 null 表示"认不出来"
 */
function setSelectValueLossless(sel, raw, norm) {
  if (!sel) return;
  const original = String(raw == null ? '' : raw).trim();
  const canonical = norm ? norm(original) : original;
  if (canonical !== null && canonical !== undefined) {
    sel.value = canonical;
    // 归一后仍不匹配（下拉里没有这个规范值）→ 落到下面的兜底
    if (sel.value === canonical || !canonical) return;
  }
  if (!original) { sel.value = ''; return; }
  // 兜底：补一个临时 option，让原值能显示且往返不丢
  const opt = document.createElement('option');
  opt.value = original;
  opt.textContent = original + '（未识别，原样保留）';
  sel.appendChild(opt);
  sel.value = original;
}

function modelRow(e) {
  const tr = el('tr');
  // ⚠ `api` 这一列必须存在，哪怕它平时是「跟随」。
  //
  // 它决定**该模型用哪种上游协议**（一个供应商可以同时挂着三种协议的模型）。
  // 旧实现的模型表只有 图片/上下文/最大输出/超时 四列，于是每次「应用」或
  // 「⚡一键获取全部模型」重建列表时，`api` 都被**静默丢掉** —— 模型退回"跟随客户端协议"，
  // 而 opencode-go 这类**按模型区分协议**的上游会直接回
  // `ModelProtocolUnsupported`（实测：一键获取之后该家 11 个模型全部 400）。
  //
  // 显示为「跟随」是准确的语义：留空 = 用供应商级 protocol，再不行跟随客户端请求。
  const rawApi = String(e.api || '');
  const canon = canonicalApiValue(rawApi);
  const known = [['', '跟随'], ['openai-chat', 'chat'], ['anthropic-messages', 'anth.'], ['openai-responses', 'resp.']];
  // 认不出来的值 → 额外补一个选项把它**原样带下去**（不静默删用户的写法）
  const extra = (rawApi && canon === null) ? [[rawApi, rawApi.length > 10 ? rawApi.slice(0, 9) + '…' : rawApi]] : [];
  const sel = canon === null ? rawApi : canon;
  const opts = known.concat(extra)
    .map(([v, label]) => `<option value="${attr(v)}"${sel === v ? ' selected' : ''}>${esc(label)}</option>`).join('');
  tr.innerHTML = `
    <td><input class="input" data-f="up" value="${attr(e.up || '')}" placeholder="上游真实模型 ID" style="width:100%" /></td>
    <td><input class="input" data-f="as" value="${attr(e.as && e.as !== e.up ? e.as : '')}" placeholder="留空 = 同名" style="width:100%" /></td>
    <td><select class="input" data-f="api" title="该模型的上游协议。留空/跟随 = 用供应商级 protocol，再不行跟随客户端请求。同一家可以混用三种协议，所以这是**逐模型**的 —— 留空会在按模型区分协议的上游上直接 400。">${opts}</select></td>
    <td class="mparams">
      <label class="mparam chk" title="勾选后才能向该模型发图"><span class="mp-label">图片</span><input type="checkbox" data-f="vision" ${e.vision ? 'checked' : ''} /></label>
      <span class="mparam"><span class="mp-label">上下文</span><input class="input" data-f="contextWindow" type="number" value="${attr(e.contextWindow || '')}" placeholder="—" title="这个模型能吃多长的上下文。留空 = 客户端按自己的默认值发请求。" /></span>
      <span class="mparam"><span class="mp-label">输出</span><input class="input" data-f="maxTokens" type="number" value="${attr(e.maxTokens || '')}" placeholder="—" title="单次回复的上限。留空 = 交给上游默认值。" /></span>
      <span class="mparam"><span class="mp-label">超时 ms</span><input class="input" data-f="timeoutMs" type="number" value="${attr(e.timeoutMs || '')}" placeholder="供应商级" title="逐模型超时（毫秒）。留空则用供应商级的值。同一家里慢模型与快模型的速度能差一个数量级，分开设才不会互相拖累。" /></span>
    </td>
    <td><button class="icon-btn" data-del="1" title="删除该行">✕</button></td>`;
  tr.querySelector('[data-del]').addEventListener('click', () => {
    tr.remove();
    if (!tb2rows()) renderEditorModels([]);
    updateEditorModelCount();
  });
  tr.querySelectorAll('input, select').forEach((n) => n.addEventListener('input', updateEditorModelCount));
  return tr;
}

/**
 * 「一键获取全部模型」的选择器：把拉回来的模型连同参数摆出来，让用户勾选删减后再应用。
 *
 * 三条刻意的设计：
 *  ① **默认全选**，用户只做减法（拉回来通常就是想全要，逐个勾太累）。
 *  ② **参数标出来源**（上游 / 已知表 / 未提供）—— 让用户知道哪些数字可信、哪些得自己填。
 *     上游没给、已知表也没有的，宁可留空也不编一个（虚报上下文会让客户端真的按那个数字发包）。
 *  ③ **短名冲突要当面说**：自动去前缀可能让两个不同的上游 ID 撞成同一个短名，
 *     那会让客户端以为是同一个模型 —— 必须让用户看见并决定。
 */
function openModelPicker(fetched, probeProvider) {
  // ⚠ 入参守卫。这个函数的调用点目前会先判 ok/models，但它是"点了没反应"这类事故的高发处
  //（上游返回畸形、preload 版本不匹配都可能把形状变掉），所以自己再挡一道。
  const models = (fetched && Array.isArray(fetched.models)) ? fetched.models : [];
  const unknownList = (fetched && Array.isArray(fetched.unknown)) ? fetched.unknown : [];
  const rows = models
    .filter((m) => m && typeof m === 'object' && (m.id !== undefined || m.as !== undefined))
    .map((m) => Object.assign({ _keep: true, _tmo: Number(m.timeoutMs) > 0 ? Number(m.timeoutMs) : 0 }, m));
  if (!rows.length) { toast('上游目录里没有可用的模型条目', 'warn', 6000); return; }
  const srcOf = (m, k) => (m._src && m._src[k]) || '';

  // 数字列一律先收敛再渲染：`contextWindow` 现在由 model-meta 保证是数字，但那是**另一个模块**
  // 的保证。这里若直接 `${m.contextWindow.toLocaleString()}`，一旦上游透出字符串
  //（`String.prototype.toLocaleString` 返回自身）就会把任意 HTML 插进 innerHTML。
  // 实测：喂 `contextWindow: '<img src=x onerror=…>'` 会真的生成 img 元素。
  // 所以三道都要有：Number 收敛 → 非有限值当空 → 插值前还过 esc（防御性）。
  const fmtNum = (v) => {
    const n = Number(v);
    return (Number.isFinite(n) && n > 0) ? esc(n.toLocaleString()) : '';
  };

  // 短名冲突检测（同一批里 as 撞车）
  const nameCount = new Map();
  rows.forEach((m) => {
    const k = String(m.as || m.id).toLowerCase();
    nameCount.set(k, (nameCount.get(k) || 0) + 1);
  });
  const dups = [...nameCount.entries()].filter(([, n]) => n > 1).map(([k]) => k);

  // 自动映射会剥掉 `:free`/`-free`、日期快照（`-1017`、`-1214`）与 `[1m]` 这类尾巴，
  // 于是同一家的「官方版 / 各日期版本 / 免费通道」常常落到同一个短名上。
  // 同一供应商里两条映射成同一逻辑名时，引擎 `upstream_id_for` 只会用**排在前面**的那条（另一条永远走不到）。
  // 所以同名组默认只勾选一条：免费通道（id 带 `:free`/`-free`）优先 —— 本机既有配置里
  // orcarouter/unorouter 选的都是免费变体；同档里 id 本身就是短名的官方版优先，其次 id 越短（装饰越少）越优先。
  // 其余默认取消勾选。想换别的变体：先取消勾选首选，再勾它，别同时勾两条同名的。
  const isFreeId = (m) => /(:free|-free)(\[[^\]]*\])?$/i.test(String(m.id || ''));
  dups.forEach((k) => {
    const grp = rows.filter((m) => String(m.as || m.id).toLowerCase() === k);
    grp.sort((a, b) => {
      const rank = (m) => [
        isFreeId(m) ? 0 : 1,
        String(m.id || '').toLowerCase() === k ? 0 : 1,
        String(m.id || '').length,
      ];
      const ra = rank(a);
      const rb = rank(b);
      return ra[0] - rb[0] || ra[1] - rb[1] || ra[2] - rb[2];
    });
    grp.forEach((m) => { m._keep = false; });
    grp[0]._keep = true;
    grp[0]._pref = true;
  });

  const cells = rows.map((m, i) => {
    const key = String(m.as || m.id).toLowerCase();
    const dup = nameCount.get(key) > 1;
    return `<tr data-i="${i}">
      <td style="text-align:center"><input type="checkbox" data-keep ${m._keep ? 'checked' : ''} /></td>
      <td class="mono" style="word-break:break-all">${esc(m.id)}</td>
      <td class="mono" style="word-break:break-all${dup ? ';color:#ffcf70' : ''}" title="${dup ? '与同批另一条映射成同一个逻辑名：同一供应商下网关只会用排在前面的那条，另一条永远走不到' : ''}">${esc(m.as || m.id)}${dup ? ' ⚠' : ''}</td>
      <td style="text-align:center">${m.vision ? '✔' : '<span class="hint">—</span>'}</td>
      <td style="text-align:right" title="${attr(srcOf(m, 'contextWindow'))}">${fmtNum(m.contextWindow) || '<span class="hint">—</span>'}</td>
      <td style="text-align:right">${fmtNum(m.maxTokens) || '<span class="hint">—</span>'}</td>
      <td style="text-align:right" data-tmo>${fmtNum(m._tmo) || '<span class="hint" data-notmo>—</span>'}</td>
    </tr>`;
  }).join('');

  const body = `
    <p>从上游目录拿到 <b>${rows.length}</b> 个模型，已按规则自动映射短名
      （去厂商前缀，并剥掉 <code>:free</code>/<code>-free</code>、日期快照与 <code>[1m]</code> 这类上下文标签，
      例 <code>deepseek/deepseek-v4.1-flash-1214-free</code> → <code>deepseek-v4.1-flash</code>）。
      <b>取消勾选即不写入</b>。</p>
    ${dups.length ? `<p class="warn-box">⚠ 自动映射后有 ${dups.length} 个短名对应多个上游模型（表中标 ⚠）：同一供应商里两条映射成同一逻辑名时，
      引擎只会用<b>排在前面</b>的那条（另一条永远走不到）。所以这些同名组<b>默认只勾选一条</b>（优先免费通道 <code>:free</code>/<code>-free</code>，同档里优先 id 就是短名的官方版、其次装饰最少的）。
      想换成付费/其它变体：先取消勾选默认那条，再勾选你要的；<b>不要同时勾选两条同名的</b>。</p>` : ''}
    ${unknownList.length ? `<p class="hint">上游没提供参数、已知表里也没有的有 ${unknownList.length} 个（上下文/输出显示为 —）：
      <span class="mono">${esc(unknownList.slice(0, 6).join('、'))}${unknownList.length > 6 ? ' 等' : ''}</span>
      —— 这些留空由你决定，本程序不会替你编一个数字。</p>` : ''}
    <div class="row-inline" style="margin:10px 0;gap:8px;flex-wrap:wrap">
      <input type="search" class="input search" id="mpSearch" placeholder="搜索模型名…" style="width:200px"
        title="按「上游模型 ID」或「映射为」的名字过滤，不区分大小写" />
      <button class="btn btn-sm" data-sel="all">全选</button>
      <button class="btn btn-sm" data-sel="none">全不选</button>
      <button class="btn btn-sm" data-sel="known">只留有参数的</button>
      <span class="spacer" style="flex:1"></span>
      <span class="hint" data-count></span>
    </div>
    <div class="hint" data-filterhint hidden style="margin:-4px 0 8px">
      筛选生效中：上面的「全选 / 全不选 / 只留有参数的」只作用于<b>匹配的行</b>，不影响其它已勾选的行。
    </div>
    <div class="hint" data-empty hidden style="padding:14px 0">没有匹配的模型 —— 换个关键字，或清空搜索框。</div>
    <div class="table-wrap" style="max-height:320px">
      <table class="tbl">
        <thead><tr>
          <th style="width:34px"></th><th>上游模型 ID</th><th>映射为</th>
          <th style="width:44px" title="是否支持图片输入">图片</th>
          <th style="width:88px">上下文</th><th style="width:88px">最大输出</th>
          <th style="width:78px" title="逐模型超时；— 表示用供应商级">超时(ms)</th>
        </tr></thead>
        <tbody>${cells}</tbody>
      </table>
    </div>
    <div class="row-inline" style="margin-top:10px;flex-wrap:wrap;gap:12px">
      <label class="chk"><input type="checkbox" id="mpMeasure" /> 顺便实测超时
        <span class="hint">（对每个勾选的模型发一次最小请求，会消耗极少量额度；实测值 ×4 取整，夹在 10s–120s。
          <b>每个之间会留 3.5 秒间隔</b>以免触发上游限流 —— 所以勾选的模型越多等得越久，中途可取消。）</span></label>
      <label class="chk"><input type="checkbox" id="mpReplace" checked /> 替换现有模型列表
        <span class="hint">（不勾 = 追加到现有列表后面）</span></label>
    </div>
    <div class="hint" id="mpStatus" style="margin-top:8px"></div>
  `;

  Modal.open({
    title: '一键获取全部模型',
    body,
    buttons: [
      { label: '取消', cls: 'btn-ghost' },
      {
        label: '应用到模型表',
        cls: 'btn-primary',
        // ⚠ `close: false` —— 让 applyModelPicker 自己决定关不关。
        // 默认行为是无条件 Modal.close()，于是"一个都没选"时用户看到一句提示，
        // 但**整个勾选界面已经没了** —— 一次 4MB 的目录拉取（cline 有 464 个模型）
        // 加人工勾选全部作废，只能重新拉。实测复现过。
        close: false,
        onClick: (btn) => applyModelPicker(rows, btn),
      },
    ],
    onOpen: () => {
      // 每次弹窗一个身份标记：测速是异步的，用户可能在等待期间关掉这个弹窗、又开一个新的。
      // 回填前必须确认"这个弹窗还在世"，否则会把上一轮的结果写进新弹窗的表格里
      //（实测：A 弹窗的 11111/22222 会显示在 B 弹窗里，而 B 应用后一个超时都没写进去）。
      const token = {};
      livePickerToken = token;
      const isLive = () => livePickerToken === token;

      // ── 行句柄与检索（2026-10-13 加）──────────────────────────────────
      // 行只取一次：目录可达数百条（cline 实测 464），筛选**只切 `hidden`、不重建 innerHTML** ——
      // 勾选状态与 change 监听都挂在现有 DOM 上，重建会让它们全部丢失。
      const allTr = $$('#modalBody tbody tr');
      const rowOf = (tr) => rows[Number(tr.dataset.i)];
      const searchEl = $('#modalBody #mpSearch');
      let shownCount = allTr.length;
      const filterActive = () => !!(searchEl && String(searchEl.value || '').trim());
      // 筛选时"全选/全不选/只留有参数的"只作用于**可见行** ——
      // 用户搜到 5 条然后点"全选"，期望的是"把这 5 条选上"，而不是把另外 454 条也选上。
      const targets = () => (filterActive() ? allTr.filter((tr) => !tr.hidden) : allTr);

      const sync = () => {
        if (!isLive()) return;
        const n = allTr.filter((tr) => tr.querySelector('[data-keep]').checked).length;
        const cnt = $('#modalBody [data-count]');
        // 筛选中要把"匹配了多少条"一并报出来，否则显示"已选 12 / 459"却只看见 3 行，
        // 会让人以为程序算错了。
        // 同名组同时勾了 >1 条时立刻提示：应用会被拦下（同一供应商里引擎只会用排在前面的那条）。
        const checkedNames = new Map();
        allTr.forEach((tr) => {
          if (!tr.querySelector('[data-keep]').checked) return;
          const m = rowOf(tr);
          const k = m ? String(m.as || m.id).toLowerCase() : '';
          if (k) checkedNames.set(k, (checkedNames.get(k) || 0) + 1);
        });
        const clashN = [...checkedNames.values()].filter((c) => c > 1).length;
        if (cnt) {
          cnt.textContent = (filterActive()
            ? `已选 ${n} / ${rows.length}（筛选出 ${shownCount} 个）`
            : `已选 ${n} / ${rows.length}`)
            + (clashN ? `　⚠ 有 ${clashN} 组同名同时勾选（网关只会用排在前面的那条，请每组只留一条）` : '');
        }
      };

      const applyFilter = () => {
        const q = String((searchEl && searchEl.value) || '').trim().toLowerCase();
        shownCount = 0;
        allTr.forEach((tr) => {
          const m = rowOf(tr);
          const hit = !q || !!(m && (
            String(m.id || '').toLowerCase().includes(q)
            || String(m.as || '').toLowerCase().includes(q)
          ));
          tr.hidden = !hit;
          if (hit) shownCount++;
        });
        const active = !!q;
        const fh = $('#modalBody [data-filterhint]');
        if (fh) fh.hidden = !active;
        // 一条都没匹配时给明确反馈：表格空白否则会被当成"界面坏了"
        const em = $('#modalBody [data-empty]');
        if (em) em.hidden = shownCount > 0;
        sync();
      };

      allTr.forEach((tr) => {
        tr.querySelector('[data-keep]').addEventListener('change', sync);
      });
      $('#modalBody [data-sel="all"]').addEventListener('click', () => { setAll(true); sync(); });
      $('#modalBody [data-sel="none"]').addEventListener('click', () => { setAll(false); sync(); });
      $('#modalBody [data-sel="known"]').addEventListener('click', () => {
        targets().forEach((tr) => {
          const m = rowOf(tr);
          if (!m) return;                       // dataset.i 越界时不要炸
          tr.querySelector('[data-keep]').checked = !!(m.contextWindow || m.maxTokens || m.vision);
        });
        pruneCheckedDuplicates();
        sync();
      });
      // 把当前勾选里同名的多条压成一条（优先默认首选 _pref，其次原顺序靠前的）。
      // 「全选」和「只留有参数的」都会用到：否则官方版 + 各日期版本 + 免费通道全写进同一逻辑名，后面的永远走不到。
      function pruneCheckedDuplicates() {
        const groups = new Map();
        allTr.forEach((tr) => {
          if (!tr.querySelector('[data-keep]').checked) return;
          const m = rowOf(tr);
          const k = m ? String(m.as || m.id).toLowerCase() : '';
          if (!k) return;
          if (!groups.has(k)) groups.set(k, []);
          groups.get(k).push(tr);
        });
        groups.forEach((list) => {
          if (list.length < 2) return;
          list.sort((a, b) => {
            const ra = rows[Number(a.dataset.i)] || {};
            const rb = rows[Number(b.dataset.i)] || {};
            return (ra._pref ? 0 : 1) - (rb._pref ? 0 : 1) || Number(a.dataset.i) - Number(b.dataset.i);
          });
          list.slice(1).forEach((tr) => { tr.querySelector('[data-keep]').checked = false; });
        });
      }
      function setAll(v) {
        if (!v) {
          targets().forEach((tr) => { tr.querySelector('[data-keep]').checked = false; });
          return;
        }
        targets().forEach((tr) => { tr.querySelector('[data-keep]').checked = true; });
        pruneCheckedDuplicates();
      }
      // 输入即筛。行数最多几百，直接切 hidden 的开销可忽略，不需要防抖。
      if (searchEl) searchEl.addEventListener('input', applyFilter);
      sync();

      // 实测超时：只对勾选的模型做，结果直接回填到表格
      $('#mpMeasure').addEventListener('change', async (e) => {
        if (!e.target.checked) return;
        const picked = rows.filter((m, i) => {
          const n = $(`#modalBody tbody tr[data-i="${i}"] [data-keep]`);
          return n && n.checked;
        });
        if (!picked.length) { e.target.checked = false; toast('没有勾选任何模型', 'warn'); return; }
        const st = $('#mpStatus');
        st.textContent = `正在实测 ${picked.length} 个模型…（串行，每个最多 40 秒）`;
        // ⚠ catch 必须有：IPC 抛错时状态栏会**永久停在"正在实测…"**，用户以为还在跑。
        let r = null;
        try {
          r = await window.lgw.gwMeasureModels(probeProvider, picked.map((m) => ({ id: m.id })));
        } catch (err) {
          if (isLive() && st) st.textContent = '测速失败：' + ((err && err.message) || err);
          return;
        }
        // 弹窗可能已经被关掉/换成新的了 —— 这时**什么都不要碰**：
        // `$('#modalBody …')` 现在指向的是新弹窗的节点，写进去就是串台。
        if (!isLive()) return;
        if (!r || !r.ok) { st.textContent = '测速失败：' + ((r && r.error) || '未知错误'); return; }
        const results = Array.isArray(r.results) ? r.results : [];
        let got = 0;
        results.forEach((x) => {
          // x 可能是 null / 缺 id —— 直接读 x.id 会在 null 上抛，把状态栏永远留在"正在实测…"
          if (!x || typeof x !== 'object') return;
          const i = rows.findIndex((m) => m.id === x.id);
          if (i < 0) return;
          const tmo = Number(x.suggestedTimeoutMs);
          if (Number.isFinite(tmo) && tmo > 0) {
            rows[i]._tmo = tmo;
            got++;
            const td = $(`#modalBody tbody tr[data-i="${i}"] [data-tmo]`);
            if (td) td.textContent = String(tmo);
          }
        });
        st.textContent = `实测完成：${got}/${picked.length} 个拿到建议超时`
          + (got < picked.length ? '；其余失败或超时，未给建议（不会用"超时"当"很慢"）' : '')
          // ⚠ 如实说出"为什么没测完"。为防封给每个模型之间加了间隔，
          // 模型多时会撞上整体时间预算而提前收尾 —— 不说清楚的话，
          // 用户会以为"全都测过了"，而实际上后面几十个还是空的。
          + (r.note ? '　' + r.note : '')
          + (r.skipped ? '（再点一次「顺便实测超时」可继续测剩下的）' : '');
        toast(`已按实测填写 ${got} 个建议超时`, got ? 'ok' : 'warn');
      });
    },
  });

  /** 把选择器里的结果写进编辑抽屉的模型表。 */
  function applyModelPicker(allRows, btn) {
    const keep = [];
    $$('#modalBody tbody tr').forEach((tr) => {
      const m = allRows[Number(tr.dataset.i)];
      // ⚠ 越界必须跳过。旧实现直接 `m.id`，一旦 DOM 行数与 rows 对不上就是 TypeError；
      // 而 keep 是"先收集后落表"，异常发生在任何写入之前 —— 于是**整次「应用」什么都没做、
      // 也没有任何提示**（与"点了没反应"同形）。
      if (!m) return;
      if (!tr.querySelector('[data-keep]').checked) return;
      const e = { up: m.id, as: m.as && m.as !== m.id ? m.as : '' };
      if (m.vision) e.vision = true;
      // 数字字段一律收敛：上游给字符串时不能原样落进配置（会让 `Number.isFinite` 判假、静默失效）
      const ctx = Number(m.contextWindow);
      const mt = Number(m.maxTokens);
      // ⚠ 超时字段的键名要**两种都认**。
      //
      // `gw:fetch-models` 返回的是 `timeoutMs`（model-meta.enrichModel 的字段名），
      // 而 `openModelPicker` 会额外挂一个 `_tmo` 供弹窗内排序/表单使用。
      // 旧实现只读 `_tmo` —— 它恰好因为 openModelPicker 挂了那个字段而"能用"，
      // 但这是**依赖调用顺序的巧合**：任何直接喂 fetched.models 的路径
      //（比如把 picker 的数据源换成别的）都会静默丢掉超时。
      // 两个都读，谁有值用谁。
      const tmo = Number(m._tmo || m.timeoutMs);
      if (Number.isFinite(ctx) && ctx > 0) e.contextWindow = ctx;
      if (Number.isFinite(mt) && mt > 0) e.maxTokens = mt;
      if (Number.isFinite(tmo) && tmo > 0) e.timeoutMs = tmo;
      // ⚠ 不把 _src / _matchedBy / _keep / _tmo 这些"界面内部字段"带进配置。
      // 上面只挑已知字段构造 `e`，所以它们天然进不去 —— 这里写一句是为了
      // 防止以后有人图省事改成 `Object.assign({}, m, …)`。
      keep.push(e);
    });
    if (!keep.length) {
      // 不关弹窗：一次 4MB 的目录拉取 + 人工勾选不该因为这一下就全丢
      toast('至少选一个模型（弹窗保留着，勾选后重试）', 'warn', 6000);
      return;
    }

    // 同名冲突兜底：用户可能手动勾了同组两条（例如点了「全选」后又改勾选）。
    // 同一供应商下引擎只认排在前面的那条，写进去另一条就是永远不会被命中的废条目 ——
    // 宁可不写入并说清楚是哪几个名字，也不把一份会静默失效的配置写进模型表。
    const seenLogical = new Map();
    const clashes = [];
    keep.forEach((e) => {
      const k = String(e.as || e.up || '').toLowerCase();
      if (seenLogical.has(k)) clashes.push(e.as || e.up);
      else seenLogical.set(k, 1);
    });
    if (clashes.length) {
      const uniq = [...new Set(clashes)];
      toast(`同一供应商下有多个模型映射成同一个逻辑名：${uniq.slice(0, 3).join('、')}${uniq.length > 3 ? ' 等' : ''}`
        + '（网关只会用排在前面的那条，另一条永远走不到）—— 请取消勾选同名的其中一条，再点「应用到模型表」', 'warn', 9000);
      return;
    }

    const replace = $('#mpReplace').checked;
    const tb = $('#edModelTable tbody');
    // ⚠ **先**把旧表读出来再清空 —— 「⚡一键获取」只负责"有哪些模型"，
    // 它**不知道**每个模型该用哪种上游协议（`api` 是配置里的事实，不在上游目录里）。
    // 旧实现直接按拉回来的结果重建，于是 `api` 被静默抹掉：
    // 用户点一次「一键获取」，opencode-go 的 11 个模型全部退回"跟随客户端协议"，
    // 下一次请求全部 400 `ModelProtocolUnsupported`。
    // 实测（2026-10-08）：整家供应商就是这样废掉的，且界面上看不出任何异常。
    const prevApi = new Map();
    readEditorModels().forEach((x) => {
      if (x && typeof x === 'object' && x.api) prevApi.set(x.id, x.api);
    });
    if (replace) {
      tb.innerHTML = '';
    } else if (tb.children.length === 1) {
      const only = tb.children[0];
      if (!String(only.querySelector('[data-f="up"]').value || '').trim()) only.remove();
    }
    const existing = new Set(readEditorModels().map((x) => (typeof x === 'string' ? x : x.id)));
    let added = 0;
    let carried = 0;
    keep.forEach((e) => {
      if (!replace && existing.has(e.up)) return;
      existing.add(e.up);
      // 名字没变就沿用原来的协议声明；用户仍可在表里逐行改。
      if (!e.api && prevApi.has(e.up)) { e.api = prevApi.get(e.up); carried++; }
      tb.appendChild(modelRow(e));
      added++;
    });
    updateEditorModelCount();
    Modal.close();
    toast(`已写入 ${added} 个模型`
      + (replace ? '（替换了原列表）' : `（追加；跳过 ${keep.length - added} 个已存在的）`)
      + (carried ? `，沿用原有协议声明 ${carried} 条` : '')
      + '，别忘了点「应用」', 'ok', 6000);
    btn.blur();
  }
}

function tb2rows() { return $('#edModelTable tbody').children.length; }

function readEditorModels() {
  const out = [];
  $$('#edModelTable tbody tr').forEach((tr) => {
    const up = String((tr.querySelector('[data-f="up"]') || {}).value || '').trim();
    if (!up) return;
    const as = String((tr.querySelector('[data-f="as"]') || {}).value || '').trim();
    // ⚠ 逐模型协议必须一起读回来。漏了它 = 每次「应用」都把协议声明抹掉，
    // 而按模型区分协议的上游（opencode-go）会因此整体 400（ModelProtocolUnsupported）。
    const api = String((tr.querySelector('[data-f="api"]') || {}).value || '').trim();
    const vision = !!(tr.querySelector('[data-f="vision"]') || {}).checked;
    const ctx = Number((tr.querySelector('[data-f="contextWindow"]') || {}).value || 0);
    const mt = Number((tr.querySelector('[data-f="maxTokens"]') || {}).value || 0);
    const tmo = Number((tr.querySelector('[data-f="timeoutMs"]') || {}).value || 0);
    const obj = { id: up };
    if (as && as !== up) obj.as = as;
    if (api) obj.api = api;
    if (vision) obj.vision = true;
    if (ctx > 0) obj.contextWindow = ctx;
    if (mt > 0) obj.maxTokens = mt;
    if (tmo > 0) obj.timeoutMs = Math.round(tmo);
    out.push(Object.keys(obj).length === 1 ? up : obj);
  });
  return out;
}

function updateEditorModelCount() {
  const rows = readEditorModels();
  const names = rows.map((r) => String((typeof r === 'string' ? r : (r.as || r.id)) || '').toLowerCase());
  const logical = new Set(names);
  const dupN = [...logical].filter((k) => names.filter((x) => x === k).length > 1).length;
  const el = $('#edModelCount');
  el.textContent = `上游 ${rows.length} 条 → 逻辑模型 ${logical.size} 个`
    + (dupN ? `（⚠ 有 ${dupN} 个逻辑名被多条上游共用：同一供应商下网关只会用排在前面的那条，另一条永远走不到）` : '');
  el.style.color = dupN ? '#ffcf70' : '';
}

function parsePaste(text) {
  const out = [];
  String(text || '').split(/\r?\n/).forEach((line) => {
    const raw = line.trim();
    if (!raw || raw.startsWith('#')) return;
    const m = raw.split(/\s*(?:=>|->|=)\s*/);
    const up = String(m[0] || '').trim();
    const as = String(m[1] || '').trim();
    if (!up) return;
    out.push(as && as !== up ? { id: up, as } : up);
  });
  return out;
}

function wireEditor() {
  $('#edAddModel').addEventListener('click', () => {
    $('#edModelTable tbody').appendChild(modelRow({ up: '', as: '' }));
    updateEditorModelCount();
  });
  $('#edPasteToggle').addEventListener('click', () => $('#edPasteBox').classList.toggle('hidden'));
  $('#edPasteImport').addEventListener('click', () => {
    const items = parsePaste($('#edPaste').value);
    if (!items.length) { toast('没有解析到任何模型', 'warn'); return; }
    const tb = $('#edModelTable tbody');
    // 清掉唯一的空占位行
    if (tb.children.length === 1) {
      const only = tb.children[0];
      if (!String(only.querySelector('[data-f="up"]').value || '').trim()) only.remove();
    }
    const existing = new Set(readEditorModels().map((r) => (typeof r === 'string' ? r : r.id)));
    let added = 0;
    items.forEach((it) => {
      const id = typeof it === 'string' ? it : it.id;
      if (existing.has(id)) return;
      existing.add(id);
      tb.appendChild(modelRow(typeof it === 'string' ? { up: it, as: '' } : { up: it.id, as: it.as || '' }));
      added++;
    });
    $('#edPaste').value = '';
    $('#edPasteBox').classList.add('hidden');
    updateEditorModelCount();
    toast(`已导入 ${added} 条模型映射`, 'ok');
  });

  // 拉取上游模型目录：直接用当前表单里的 baseURL + Key（还没保存也能拉）
  $('#edFetchCatalog').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const old = btn.textContent;
    const url = $('#edUrl').value.trim();
    if (!url) { toast('请先填 Base URL', 'warn'); return; }
    btn.disabled = true;
    btn.textContent = '拉取中…';
    // 借道"探测"：临时把表单内容拼成一个虚拟供应商，交给主进程按同一套代理规则请求
    const tmp = {
      id: $('#edId').value.trim() || '__probe__',
      baseURL: url,
      apiKey: String($('#edKeys').value || '').split(/\r?\n/)[0].trim(),
    };
    // ⚠ 「该家直连」必须随探测一起传下去（2026-10-13 修，Bug B）：
    // 旧实现只抄了 id/baseURL/apiKey —— 勾选框的值要到**保存时**才写进配置，
    // 于是探测时主进程按**全局代理**走。实测后果：无代理的机器上「一键获取全部模型」
    // 永远失败，必须先保存一次再拉，用户会误以为是代理设置的问题。
    // 与保存处同一语义：勾了 → proxy:false；不勾 → 不动（沿用全局）。
    if ($('#edDirect').checked) tmp.proxy = false;
    // ⚠ catch 与 finally **都不能少**：
    //   · 没 catch → IPC 抛错时静默无反应（用户只看到按钮闪一下）
    //   · 没 finally → 抛错后按钮永久停在"拉取中…"且 disabled，点不动，只能关掉抽屉重开
    // 旧实现两者都没有，实测就是这样卡死的。
    let r;
    try {
      r = await window.lgw.gwFetchCatalog(tmp);
    } catch (e) {
      toast('拉取失败：' + ((e && e.message) || e), 'err', 8000);
      return;
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
    if (!r || !r.ok) {
      toast('拉取失败：' + ((r && r.error) || '未知错误'), 'err', 7000);
      return;
    }
    if (!Array.isArray(r.models)) { toast('上游返回的目录格式不对', 'err', 7000); return; }
    const tb = $('#edModelTable tbody');
    if (tb.children.length === 1) {
      const only = tb.children[0];
      if (!String(only.querySelector('[data-f="up"]').value || '').trim()) only.remove();
    }
    const existing = new Set(readEditorModels().map((x) => (typeof x === 'string' ? x : x.id)));
    let added = 0;
    r.models.forEach((id) => {
      if (existing.has(id)) return;
      existing.add(id);
      tb.appendChild(modelRow({ up: id, as: '' }));
      added++;
    });
    updateEditorModelCount();
    toast(`从上游目录拉取到 ${r.models.length} 个模型，新增 ${added} 条`, 'ok', 5000);
  });

  // ⚡ 一键获取全部模型：拉目录 + 自动补参数 + 自动映射短名 + 可勾选删减 + 可选实测超时
  $('#edFetchAll').addEventListener('click', async (ev) => {
    const btn = ev.currentTarget;
    const url = $('#edUrl').value.trim();
    if (!url) { toast('请先填 Base URL', 'warn'); return; }
    const tmp = {
      id: $('#edId').value.trim() || '__probe__',
      baseURL: url,
      apiKey: String($('#edKeys').value || '').split(/\r?\n/)[0].trim(),
    };
    btn.disabled = true;
    const old = btn.textContent;
    btn.textContent = '拉取中…';
    let r;
    try {
      r = await window.lgw.gwFetchModels(tmp, {});
    } catch (e) {
      // 只有 finally 没有 catch 的话，IPC 抛错会变成 unhandled rejection ——
      // 用户看到按钮闪一下、什么都没发生。这与上一轮 `dup is not defined` 是同一种失败形态。
      toast('拉取失败：' + ((e && e.message) || e), 'err', 8000);
      return;
    } finally {
      btn.disabled = false;
      btn.textContent = old;
    }
    if (!r || !r.ok) { toast('拉取失败：' + ((r && r.error) || '未知错误'), 'err', 8000); return; }
    if (!Array.isArray(r.models)) { toast('上游返回的目录格式不对', 'err', 8000); return; }
    if (!r.models.length) { toast('上游目录是空的', 'warn'); return; }
    openModelPicker(r, tmp);
  });

  // ⚠ 以下这些都是 index.html 里的**静态**节点，接线必须放在只执行一次的 initProviders 里。
  // 旧实现在这里（wireEditor）挂监听，而 wireEditor 每次 openEditor 都会调用 ——
  // 于是每开一次抽屉就多叠一层：打开 3 次后点一次「应用」会执行 3 遍，
  // 第 1 遍正常写回，第 2、3 遍撞上唯一性校验 → 用户看到 1 条"已应用" + N 条红色"ID 已存在"。
  // 长会话里实测累积到 26 层 → 25 条错误提示。
  // 抽屉内部用 innerHTML 重建的 #ed* 节点不受影响，那些仍然在 wireEditor 里挂。
}

function applyEditor() {
  const errBox = $('#edError');
  const fail = (msg) => {
    errBox.classList.remove('hidden');
    errBox.textContent = msg;
    toast(msg, 'err', 7000);
  };
  errBox.classList.add('hidden');

  const id = $('#edId').value.trim();
  if (!id) return fail('ID 不能为空');
  if (id !== (LG.config.providers[editingIndex] || {}).id
    && LG.config.providers.some((p, i) => i !== editingIndex && p.id === id)) {
    return fail('ID 已存在：' + id + '（运行期熔断/目录/亲和状态都按 id 共享，必须唯一）');
  }
  const url = $('#edUrl').value.trim();
  if (!url) return fail('Base URL 不能为空');
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return fail('Base URL 必须是 http(s) 绝对地址');
  } catch (_) {
    return fail('Base URL 不是合法的绝对地址（要以 https:// 或 http:// 开头）');
  }

  const keys = String($('#edKeys').value || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const auth = $('#edAuth').value;
  // ⚠ 这些鉴权方式的凭据**不在配置里**（由本机其它程序提供），所以不能要求填 Key：
  //   · workbuddy —— 用桌面客户端凭据（authFile / 自动发现）
  //   · codex     —— 用 Codex 桌面版/CLI 已登录的 auth.json（含自动刷新）
  //   · freebuff  —— 用 Codebuff CLI 已登录的 credentials.json（含设备密钥与会话）
  // 旧实现硬编码成 `auth !== 'workbuddy'`，于是选了 codex 仍被要求填 Key，
  // 而 Codex 订阅**根本没有 Key 可填** → 预设加进来的条目**永远保存不了**
  //（实测 2026-10-09：面板报「请至少填一把 API Key」）。
  // 判据必须是个集合：加新鉴权方式时同步加进来。
  const CREDENTIAL_FREE_AUTH = ['workbuddy', 'codex', 'freebuff'];
  // 账号池模式下凭据在 accounts[] 里，不在 Key 框里 —— 不能再按 keys.length 拦。
  if (keys.length === 0 && !CREDENTIAL_FREE_AUTH.includes(auth) && credMode !== 'accounts') {
    return fail('请至少填一把 API Key（或选择 workbuddy / codex / freebuff 鉴权，或切到账号池模式）');
  }

  // 高级字段解析
  const quirksRaw = $('#edQuirks').value.trim();
  const quirks = quirksRaw ? quirksRaw.split(/[,，]/).map((s) => s.trim()).filter(Boolean) : [];
  for (const q of quirks) {
    if (!QT_KNOWN.includes(q)) return fail(`未知的兼容开关「${q}」，可用：${QT_KNOWN.join(' / ')}`);
  }

  let headers;
  const headersText = $('#edHeaders').value.trim();
  if (headersText) {
    headers = {};
    for (const line of headersText.split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      const i = t.indexOf(':');
      if (i <= 0) return fail('自定义请求头格式错误（应为 `Header-Name: value`）：' + t);
      headers[t.slice(0, i).trim()] = t.slice(i + 1).trim();
    }
  }

  // 凭据模式：账号池模式**只用**账号池；Key 模式只用 Key。两者互斥写入，
  // 免得配置里同时留着一把 key 和一堆账号、谁生效说不清。
  // 账号池对所有供应商都可用（引擎的 accounts[] 是通用机制）；只有扫码登录限 workbuddy。
  const isAcctMode = credMode === 'accounts';
  let accounts;
  if (isAcctMode) {
    accounts = [];
    const seen = new Set();
    for (let i = 0; i < editorAccounts.length; i++) {
      const a = editorAccounts[i];
      const aid = String(a.id || '').trim();
      if (!aid) return fail('账号池第 ' + (i + 1) + ' 行没有填账号 ID');
      if (seen.has(aid)) return fail('账号池里账号 ID 重复：' + aid);
      seen.add(aid);
      const src = acctSourceOf(a);
      const out = { id: aid };
      if (src === 'apiKey') {
        const v = String(a.apiKey || '').trim();
        if (!v) return fail('账号「' + aid + '」的凭据来源是 API Key，但值是空的');
        out.apiKey = v;
      } else {
        // authFile / scan 都落到 authFile：引擎侧 workbuddy 只认文件路径
        const v = String(a.authFile || '').trim();
        if (!v) return fail('账号「' + aid + '」还没有凭据 —— 点「🔑 扫码登录」，或把来源改成「本地文件」填路径');
        out.authFile = v;
      }
      if (a.enabled === false) out.enabled = false;
      // 扫码带回的可读信息：引擎不认这几个字段，但留着方便用户在配置里认出是哪个账号
      if (src === 'scan') {
        if (a.nickname) out.nickname = a.nickname;
        if (a.uid) out.uid = a.uid;
        if (a.expiresAt) out.expiresAt = a.expiresAt;
      }
      accounts.push(out);
    }
    if (!accounts.length) return fail('账号池模式下至少要有一个账号');
  }

  const timeoutRaw = $('#edTimeout').value.trim();
  const timeoutMs = timeoutRaw ? Number(timeoutRaw) : 0;
  if (timeoutRaw && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) return fail('超时必须是正数（毫秒）');

  // 组装新条目：**保留未知字段**（用户可能在 JSON 里写了本界面没暴露的键）
  const prev = LG.config.providers[editingIndex] || {};
  const next = Object.assign({}, prev);
  next.id = id;
  next.baseURL = url;
  // 备用接入点：每行一个；与首选重复的丢掉（引擎侧也会去重，这里先清掉免得配置里
  // 出现两条一模一样的地址让用户以为配错了）。
  const extraUrlsRaw = String($('#edUrls') ? $('#edUrls').value : '')
    .split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    .filter((s, i, arr) => s !== url && arr.indexOf(s) === i);
  for (const u of extraUrlsRaw) {
    try {
      const parsed = new URL(u);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return fail('备用接入点必须是 http(s) 绝对地址：' + u);
      }
    } catch (_) {
      return fail('备用接入点不是合法的绝对地址（要以 https:// 或 http:// 开头）：' + u);
    }
  }
  if (extraUrlsRaw.length) next.baseURLs = extraUrlsRaw; else delete next.baseURLs;
  next.priority = Number($('#edPriority').value) || 1;
  next.enabled = $('#edEnabled').checked;

  // Key：1 把写 apiKey（兼容旧路径），≥2 把写 apiKeys（账户池轮换）
  if (isAcctMode) {
    // 账号池模式下 Key 不参与调度（引擎侧 accounts 非空就只用 accounts）。
    // 留着只会让人以为还在用 Key —— 清掉，配置更诚实。
    delete next.apiKey;
    delete next.apiKeys;
  } else if (keys.length === 1) {
    next.apiKey = keys[0];
    delete next.apiKeys;
  } else if (keys.length > 1) {
    next.apiKey = keys[0];
    next.apiKeys = keys;
  } else if (CREDENTIAL_FREE_AUTH.includes(auth) && prev.apiKey) {
    // 凭据免填的鉴权方式且清空了 Key：不动原来的 apiKey（可能是占位）
    // （见上面 CREDENTIAL_FREE_AUTH 的说明：旧实现只认 workbuddy）
    next.apiKey = prev.apiKey;
    delete next.apiKeys;
  } else {
    delete next.apiKey;
    delete next.apiKeys;
  }

  next.models = readEditorModels();
  if (quirks.length) next.quirks = quirks; else delete next.quirks;
  if (headers) next.headers = headers; else delete next.headers;
  if (isAcctMode) next.accounts = accounts; else delete next.accounts;
  if (timeoutRaw) next.timeoutMs = timeoutMs; else delete next.timeoutMs;
  const proto = $('#edProtocol').value;
  if (proto) next.protocol = proto; else delete next.protocol;
  const prof = $('#edProfile').value;
  if (prof) next.clientProfile = prof; else delete next.clientProfile;
  if (auth) next.auth = auth; else delete next.auth;
  if ($('#edDirect').checked) next.proxy = false; else {
    delete next.proxy;
    delete next.noProxy;
  }

  LG.config.providers[editingIndex] = next;
  // 用户确认了这条（若是「＋添加」建的那条，此刻才真正成为一条配置）→ 清掉待回滚标记。
  // 必须在 closeEditor() **之前**清：closeEditor 看到 -1 才不会把它删掉。
  pendingNewIndex = -1;
  markDirty('供应商 ' + id);
  closeEditor();
  LG.renders.providers();
  LG.renders.models();
  renderTopbar();
  toast('已应用到工作副本，记得点「保存并生效」', 'warn', 4200);
  // 互斥写入的副作用要说出来：账号池模式会删掉这家原来的 Key。
  // 上面切模式时已经把它们转成账号了；这里兜的是「手动删掉账号、改用池」的路径。
  const droppedKeys = isAcctMode && (Array.isArray(prev.apiKeys) && prev.apiKeys.length ? prev.apiKeys.length : (prev.apiKey ? 1 : 0));
  if (droppedKeys) {
    toast('账号池模式：这家的 ' + droppedKeys + ' 把 Key 已从配置里移除，调度改由账号池负责', 'warn', 6000);
  }
}

/* ==================== 新增供应商 ==================== */

function addProvider() {
  const n = (LG.config.providers || []).length + 1;
  let id = 'provider-' + n;
  let i = n;
  while (LG.config.providers.some((p) => p.id === id)) { i++; id = 'provider-' + i; }
  LG.config.providers.push({
    id,
    baseURL: '',
    apiKey: '',
    models: [],
    priority: 1,
    enabled: true,
  });
  // ⚠ **不在这里 markDirty**：这条还没被用户确认过。取消时要能干净地回滚，
  // 若此时已标脏，回滚后脏标记就与内容不符了（用户会看到一个"未保存"提示却无从保存）。
  // 标脏交给 applyEditor 成功时做 —— 那时它才真正成为一条配置。
  pendingNewIndex = LG.config.providers.length - 1;
  LG.renders.providers();
  renderTopbar();
  openEditor(pendingNewIndex);
}

/* ==================== 渠道预设（免费通道 / 订阅通道）====================
 * 来源：社区插件 dsh-our-free-model（它把每条都对着活网关直接请求核对过）。
 * 共同点：**不花你自己的钱，但也不是你的额度** —— 用的是上游给自家用户的免费池。
 *
 * 因此三条规矩：
 *   ① 默认不添加，必须用户手动选、看完说明才加；
 *   ② 界面上如实写明来源、条款归属、隐私代价与**当前实测状态**；
 *   ③ 上游随时会改规则 —— 状态字段就是干这个的，别把它写成"配好就一劳永逸"。
 *
 * `status` 取值（本机 2026-10-08 实测）：
 *   verified   本机实测可用
 *   broken     本机实测已不可用（附证据）
 *   unreachable 本机网络到不了，无法判定
 */
 // Go 端点实测走 chat/completions 的 29 个模型（2026-10-08 逐个探测得出）
// 改这里之前请先重跑一次探测 —— 上游的模型清单和各自协议都会变。
const OPENCODE_GO_CHAT_MODELS = [
  'deepseek-v4-flash', 'deepseek-v4-flash-vision-exp', 'deepseek-flash', 'deepseek-v4.1-flash',
  'deepseek-v4-pro', 'glm-5.1', 'glm-5.2', 'glm-5.3',
  'glm-5.3-flash', 'omen-alpha', 'hy3', 'hy4-preview',
  'kimi-k2.6', 'kimi-k2.7-code', 'kimi-k3', 'mimo-v2.5',
  'mimo-v2.6-flash', 'mimo-v2.5-pro', 'mimo-v2.6-pro', 'minimax-m2.5',
  'minimax-m3', 'space-bunny', 'longcat-2.0', 'longcat-2.5-preview-free',
  'qwen3.6-plus', 'qwen3.7-max', 'qwen3.8-max', 'qwen3.8-flash',
  'qwen3.7-plus',
];
const OPENCODE_GO_ANTHROPIC_MODELS = ['claude-haiku-5-5', 'minimax-m2.7'];

/**
 * Codex 订阅后端的有效模型名。
 *
 * 来源：`$CODEX_HOME/models_cache.json`（官方客户端自己拉的清单，2026-10-09 实测快照）。
 * ⚠ **`gpt-5-codex` 不在这里** —— 它是 API Key 路径的模型名，用 ChatGPT 订阅调它会 400：
 *   {"detail":"The 'gpt-5-codex' model is not supported when using Codex with a ChatGPT account."}
 * 用户 `~/.codex/config.toml` 里默认写的正是它，所以这里必须把清单摆出来。
 */
const CODEX_SUB_MODELS = [
  'gpt-6.1-sol', 'gpt-6-astra', 'gpt-6-sol', 'gpt-6-luna', 'gpt-reserve',
  'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-5.6-luna', 'gpt-5.5', 'codex-auto-review',
];

const FREE_CHANNEL_PRESETS = [
  // ⚠ 说明字段（what / statusNote）是**渲染层硬编码常量**，不是用户或上游输入，
  // 且内容里有意写了 <b>/<code> 排版 —— 所以渲染时**不能** esc()，否则标签会原样显示成文字。
  // （旧实现只对 what 转了义、对 statusNote 没转，于是预设说明里全是 `&lt;b&gt;` 字面量。）
  // 同理，risks 数组项也是常量，直接拼进 <li>。
  {
    key: 'codex-sub',
    name: 'Codex 订阅（ChatGPT Plus/Pro）',
    baseURL: 'https://chatgpt.com/backend-api/codex',
    apiKey: '',                       // 凭据从磁盘读，不需要 key
    status: 'verified',
    statusNote: '本机实测（2026-10-09，真实 Codex Plus 订阅）：<code>/v1/models</code> 列出 <b>10 个模型</b>；'
      + 'Anthropic 协议**非流式与流式都返回 200**，内容正确；日志零凭据泄漏。',
    what: '用你的 <b>ChatGPT 订阅</b>（Codex）当上游 —— 不消耗 OpenAI Platform 的 API Key 额度。'
      + '凭据复用官方 Codex 桌面版/CLI 已登录的 <code>auth.json</code>，'
      + '网关自动读取并在过期前 5 分钟刷新（刷新后原子写回，与官方客户端共用一份，不会互相作废）。',
    risks: [
      '<b>别填 <code>gpt-5-codex</code></b> —— 实测 400「not supported when using Codex with a ChatGPT account」。'
      + '用本预设带的这 10 个。',
      '这是<b>订阅额度</b>，计费与限流遵循你的 ChatGPT 计划，与 OpenAI Platform API Key 是两套。',
      '需要本机已登录 Codex 桌面版或 CLI（<code>$CODEX_HOME/auth.json</code> 或 <code>~/.codex/auth.json</code>）。'
      + '没登录时网关会明确报错，不会静默失败。',
      '上游 Content-Type 会<b>谎报</b> <code>application/json</code>（正文其实是 SSE）、'
      + '要求请求体带 <code>store:false</code>、且路径不能有 <code>/v1</code> —— 这三点网关都已按 codex 自动兜底。',
      '可用模型由上游随时增删 —— 上面那份清单是实测快照，不是承诺。',
    ],
    apply: (p) => {
      p.auth = 'codex';                 // ← 走官方客户端凭据（含自动刷新）
      p.protocol = 'openai-responses';  // ← Codex 后端是 Responses API
      p.models = CODEX_SUB_MODELS.slice();
    },
  },
  {
    key: 'freebuff',
    name: 'Freebuff 免费车道（Codebuff CLI 登录态）',
    baseURL: 'https://www.codebuff.com',
    apiKey: '',                       // 凭据从 CLI 登录态读，不需要 key
    status: 'verified',
    statusNote: '端点与协议取自 <code>dsh-freebuff-provider</code> 0.3.4 与 <code>Biaogo94/Freebuff2API</code>；'
      + '模型清单由上游目录 <code>/api/v1/freebuff/models</code> 动态拉取，<b>不写死</b>。',
    what: '用 <b>Codebuff / Freebuff</b> 免费额度当上游。网关复用官方 CLI 已登录的凭据'
      + '（<code>~/.config/manicode/credentials.json</code> + 设备密钥），自动完成'
      + '「拉目录 → 申请会话 → START run → 注入 codebuff_metadata → 设备签名」这一整套，'
      + '把它呈现成普通的 OpenAI 兼容上游。',
    risks: [
      '需要本机已登录 <b>Codebuff / Freebuff CLI</b>（生成 <code>~/.config/manicode/credentials.json</code>）。'
        + '没登录时网关会明确报错；也可以用 <code>FREEBUFF_TOKEN</code> 环境变量或直接在该家填 apiKey 覆盖。',
      '<b>一个账号同时只能有一个会话</b>：和桌面版、网页版或另一个 Freebuff 网关同时用会互相踢'
        + '（上游 409 session_superseded）。网关内部已按供应商串行化，但跨程序管不了。',
      '免费额度按 <b>freebucks</b> 计：标价 0 的模型不限额度，标价 &gt;0 的会从每日额度里扣，'
        + '扣到不足时上游直接 402。上游按 <code>x-fb-timezone</code> 决定"每日"在哪个午夜重置。',
      '上游会校验<b>客户端指纹</b>（头集合 + <code>codebuff_metadata</code>）。本预设已按官方 CLI 对齐；'
        + '若上游升级校验规则，可能整条通道变 403 <code>free_mode_cli_required</code> —— 这是上游随时可改的东西。',
      '这是<b>第三方服务</b>，不是本项目的资源。要不要用、合不合规，由你判断。',
    ],
    apply: (p) => {
      p.auth = 'freebuff';              // ← 走 CLI 登录态 + 设备签名 + 会话链
      p.protocol = 'openai-chat';       // ← 上游是 OpenAI chat 线格式
      // models 刻意留空：由 /api/v1/freebuff/models 动态发现（上游随时增删，
      // 写死会立刻过期；handle 也只能从目录拿到）。
    },
  },
  {
    key: 'workbuddy-cn',
    name: 'WorkBuddy 国内版（桌面客户端凭据）',
    baseURL: 'https://copilot.tencent.com/v2',
    apiKey: '',                       // 凭据从桌面客户端读，不需要 key
    status: 'verified',
    statusNote: '端点取自本机**实测可用**的配置（`copilot.tencent.com/v2`）。'
      + '凭据是桌面 App 的 OAuth token，会过期 —— 网关自动刷新。',
    what: '腾讯 <b>CodeBuddy / WorkBuddy 国内版</b>桌面客户端的私有接口。'
      + '不用 API Key：网关直接读桌面 App 已登录的凭据文件，'
      + '并按需带上身份头（X-User-Id / X-Enterprise-Id / X-Product: SaaS）与桌面形态 UA。',
    risks: [
      '需要本机已安装并登录 <b>WorkBuddy 国内版</b>桌面客户端'
      + '（凭据文件 <code>workbuddy-desktop.info</code>）。没装/没登录时网关会明确报错。',
      '这是<b>客户端私有接口</b>，不是公开 API —— 上游随时可能改。',
      '该端点强制 <code>stream:true</code>，且要求 <code>tool_choice</code> 是字符串 —— '
      + '本预设已自动开好这两个兼容开关（<code>force-stream</code> / <code>stringify-tool-choice</code>）。',
      '国内端点走<b>直连</b>（网关已内置直连清单），挂代理反而容易失败。',
      '凭据来自你登录的账号，<b>请勿分享</b>该提供商配置给别人使用。',
    ],
    apply: (p) => {
      p.auth = 'workbuddy';             // ← 走桌面客户端凭据（含自动刷新）
      p.protocol = 'openai-chat';       // ← 该接口是 OpenAI chat 线格式
      p.quirks = ['force-stream', 'stringify-tool-choice'];
      p.headers = { 'X-Product': 'SaaS' };
    },
  },
  {
    key: 'workbuddy-global',
    name: 'WorkBuddy 国际版（WorkBuddy AI）',
    baseURL: 'https://www.workbuddy.ai/v2',
    apiKey: '',
    status: 'verified',
    statusNote: '端点取自本机**实测可用**的配置（`www.workbuddy.ai/v2`）。'
      + '与国内版是**两套独立账号**，凭据文件也不同（`workbuddy-desktop-ai.info`）。',
    what: '腾讯 <b>WorkBuddy AI 国际版</b>桌面客户端的私有接口。'
      + '与国内版同一套适配，只是区域不同 —— 网关按凭据/主机名自动判定区域，'
      + '并据此选对身份头里的 <code>Origin</code> / <code>Referer</code>。',
    risks: [
      '需要本机已安装并登录 <b>WorkBuddy 国际版</b>桌面客户端'
      + '（凭据文件 <code>workbuddy-desktop-ai.info</code>）。',
      '<b>与国内版不是同一个账号体系</b> —— 只登录了国内版的话，这条会报"读不到凭据"。',
      '这是<b>客户端私有接口</b>，不是公开 API。',
      '该端点强制 <code>stream:true</code>，且要求 <code>tool_choice</code> 是字符串 —— '
      + '本预设已自动开好这两个兼容开关。',
      '凭据来自你登录的账号，<b>请勿分享</b>该提供商配置给别人使用。',
    ],
    apply: (p) => {
      p.auth = 'workbuddy';
      p.protocol = 'openai-chat';
      p.quirks = ['force-stream', 'stringify-tool-choice'];
      p.headers = { 'X-Product': 'SaaS' };
    },
  },
  {
    key: 'opencode-go',
    name: 'OpenCode Go 套餐（自带 key）',
    baseURL: 'https://opencode.ai/zen/go',
    apiKey: '',
    status: 'verified',
    statusNote: '本机实测（2026-10-08，用真实 key oc_sk_…）：Go 端点带 key 返回 <b>37 个模型</b>，'
      + '逐个定协议后 <b>31 个可用</b>（29 个走 chat、2 个走 Anthropic），4 个（grok/gpt）需要 Responses 协议，'
      + '2 个（muse-spark）上游要求"训练数据同意"。',
    what: 'opencode 的 Go **订阅套餐**端点（不是充值制）。它比 Zen 端点多一个硬性要求：'
      + '<b>必须带 x-opencode-session</b>，少了直接 400 MissingSessionID —— '
      + '选本预设会自动开启 OpenCode 客户端仿真，网关按对话内容派生稳定的会话 id。',
    risks: [
      '这是<b>订阅额度</b>：能不能用取决于你的套餐状态，用完了上游会直接拒。',
      '上游按<b>会话</b>计费：网关已保证同一对话用同一会话 id（少了会被 400，抖动会被当成新会话）。',
      '<b>grok / gpt 这 4 个模型需要 Responses 协议</b>，本网关暂不支持这条协议，因此它们不在模型列表里 —— '
      + '强行加上会在选中后报 400 "Model does not support this protocol"。',
      '可用模型由上游随时增删 —— 上面那份清单是实测快照，不是承诺。',
    ],
    apply: (p) => {
      p.protocol = 'openai-chat';
      p.clientProfile = 'opencode';
      p.models = OPENCODE_GO_CHAT_MODELS.slice();
    },
  },
  {
    key: 'opencode-go-claude',
    name: 'OpenCode Go · Anthropic 类模型',
    baseURL: 'https://opencode.ai/zen/go',
    apiKey: '',
    status: 'verified',
    statusNote: '本机实测（2026-10-08）：claude-haiku-5-5 与 minimax-m2.7 走 Anthropic 协议，'
      + '该路径<b>要 x-api-key</b>（用 authorization: Bearer 会 401）—— 网关会自动按协议选对认证头。',
    what: '和上一条是同一个端点，但这两个模型只认 /messages。因此这里**不设 protocol**，'
      + '让客户端的 Anthropic 请求原样透传（网关在 Anthropic 路径上自动改用 x-api-key）。',
    risks: [
      '必须和「OpenCode Go 套餐」一起装（同一个 key）—— 单独装只会得到 401。',
      'Claude 模型在该端点上可能触发 Anthropic 的提示词缓存计费，用量请自行留意。',
    ],
    apply: (p) => {
      p.clientProfile = 'opencode';
      p.models = OPENCODE_GO_ANTHROPIC_MODELS.slice();
    },
  },
  {
    key: 'opencode-zen',
    name: 'OpenCode Zen（自带 key）',
    baseURL: 'https://opencode.ai/zen',
    apiKey: '',
    status: 'verified',
    statusNote: '本机实测（2026-10-08）：Zen 端点带 key 只可见 25 个模型，其中 8 个免费档报 '
      + '403「free tier can only be used from within OpenCode」、16 个付费档报 402「Insufficient account funds」，'
      + '<b>只有 space-bunny-free 实测可用</b>。',
    what: 'opencode 的 Zen 端点。带 key 后<b>不需要仿真头</b>，就是个普通 OpenAI 兼容供应商。',
    risks: [
      '免费档<b>大多用不了</b>：上游回 403「free tier can only be used from within OpenCode」'
        + '—— 它要求请求确实来自官方客户端，不是靠加几个头就能过的。',
      '付费档需要账户<b>有余额</b>，否则 402。',
      '认证方式必须是 <code>Authorization: Bearer &lt;key&gt;</code>；用 <code>x-api-key</code> 会 401。',
    ],
    // 实测可用的那个模型直接填好，用户拿到就是能跑的配置
    apply: (p) => { p.protocol = 'openai-chat'; p.models = ['space-bunny-free']; },
  },
  {
    key: 'kilo',
    name: 'Kilo AI 公共网关（免密免费池）',
    baseURL: 'https://api.kilo.ai/api/gateway',
    apiKey: '',
    status: 'unreachable',
    statusNote: '本机实测：直连与经代理（127.0.0.1:7890）都是连接失败（curl HTTP=000），无法判定可用性。'
      + '另外它的接口路径<b>不带 /v1</b>，而本网关会把 baseURL 规范化成带 /v1 —— '
      + '真要用需要先在「供应商」里手改地址试出正确路径。',
    what: '理论上无需任何账号或 Key，取上游 listing 里 isFree: true 的那一截。',
    risks: [
      '<b>上游在模型卡里明确声明</b>：免费池的 prompt 可能被记录并用于改进其服务 —— '
        + '不要用它跑敏感内容或正式工作。',
      '可用模型由上游随时增删，本网关不做任何保证。',
    ],
    apply: (p) => { p.protocol = 'openai-chat'; },
  },
];

const PRESET_STATUS_LABEL = {
  verified: ['✓ 本机实测可用', 'ok'],
  broken: ['✗ 本机实测已不可用', 'bad'],
  unreachable: ['? 本机无法连通，未判定', 'warn'],
};

/** 免费通道选择器。选完先看风险说明，确认后才真正插进配置。 */
function openFreeChannelPicker() {
  const rows = FREE_CHANNEL_PRESETS.map((c) => {
    const [label, cls] = PRESET_STATUS_LABEL[c.status] || PRESET_STATUS_LABEL.unreachable;
    return `<div class="preset-row">
      <div class="preset-head">
        <b>${esc(c.name)}</b>
        <span class="preset-badge ${cls}">${esc(label)}</span>
      </div>
      <div class="hint">${esc(c.baseURL)}${c.apiKey ? ' · apiKey=' + esc(c.apiKey) : ' · 无需凭据'}</div>
      <div class="hint">${c.what}</div>
      <div class="hint preset-status">${c.statusNote}</div>
      <button class="btn" data-preset="${esc(c.key)}">了解风险并添加</button>
    </div>`;
  }).join('');
  Modal.open({
    title: '渠道预设（免费通道 / 订阅通道）',
    body: `<p class="hint">这些是<b>第三方公共额度</b>，不是本项目的资源，也不是你的额度。
      添加前请读完说明 —— 要不要用、合不合规，由你判断。</p>${rows}`,
    buttons: [{ label: '关闭', cls: 'btn-ghost' }],
    // ⚠ Modal.open 的 onOpen() **不传参数**，内容填在 #modalBody 里（见 core.js）。
    // 写成 (root) => root.querySelectorAll(...) 会直接 TypeError。
    onOpen: () => {
      document.querySelectorAll('#modalBody [data-preset]').forEach((b) => {
        b.addEventListener('click', () => {
          const c = FREE_CHANNEL_PRESETS.find((x) => x.key === b.dataset.preset);
          if (c) confirmAddPreset(c);
        });
      });
    },
  });
}

/** 加之前的最后一道确认：把该通道的风险逐条摆出来，不做默认勾选。 */
function confirmAddPreset(c) {
  const [label] = PRESET_STATUS_LABEL[c.status] || PRESET_STATUS_LABEL.unreachable;
  const items = c.risks.map((r) => `<li>${r}</li>`).join('');
  Modal.open({
    title: '添加前请确认：' + c.name,
    body: `<p><b>${esc(label)}</b></p>
      <p class="hint">${c.statusNote}</p>
      <p>这条通道的性质：</p><ul class="preset-risks">${items}</ul>
      <p class="hint">添加后它只是一条普通供应商配置，可以随时改地址、换 key 或删掉。
      建议添加后立刻用「测试全部连通性」亲自验一遍。</p>`,
    buttons: [
      { label: '取消', cls: 'btn-ghost' },
      {
        label: '我已了解，添加',
        cls: 'btn-primary',
        onClick: () => {
          const n = (LG.config.providers || []).length + 1;
          let i = n;
          let id = c.key;
          while (LG.config.providers.some((p) => p.id === id)) { i++; id = c.key + '-' + i; }
          const p = {
            id,
            baseURL: c.baseURL,
            apiKey: c.apiKey,
            models: [],
            priority: 1,
            enabled: true,
          };
          if (typeof c.apply === 'function') c.apply(p);
          LG.config.providers.push(p);
          markDirty('添加渠道 ' + c.name);
          LG.renders.providers();
          renderTopbar();
          openEditor(LG.config.providers.length - 1);
        },
      },
    ],
  });
}

/* ==================== 初始化 ==================== */

/** 删除当前编辑中的供应商（含确认框）。被 initProviders 里的一次性监听器调用。 */
function deleteEditingProvider() {
  const p = LG.config.providers[editingIndex];
  Modal.open({
    title: '删除供应商',
    body: `<p>确定删除供应商 <b>${esc(p && p.id)}</b>？</p><p class="hint">这只是删除工作副本里的一项，点「保存并生效」之后才真正生效。</p>`,
    buttons: [
      { label: '取消', cls: 'btn-ghost' },
      {
        label: '删除',
        cls: 'btn-danger',
        onClick: () => {
          LG.config.providers.splice(editingIndex, 1);
          pendingNewIndex = -1;      // 已经删掉了，别再让 closeEditor 回滚一次
          markDirty('删除供应商');
          closeEditor();
          LG.renders.providers();
          LG.renders.models();
          renderTopbar();
        },
      },
    ],
  });
}

LG.initProviders = function initProviders() {
  $('#pvSearch').addEventListener('input', () => LG.renders.providers());
  $('#btnAddProvider').addEventListener('click', addProvider);
  $('#btnFreeChannel').addEventListener('click', openFreeChannelPicker);
  $('#btnTestAll').addEventListener('click', testAll);

  // 编辑抽屉的**静态**外壳按钮：只在这里挂一次（见 wireEditor 末尾的说明）。
  $('#btnEditorApply').addEventListener('click', applyEditor);
  $('#btnEditorCancel').addEventListener('click', closeEditor);
  $('#btnEditorClose').addEventListener('click', closeEditor);
  $('#editorMask').addEventListener('click', closeEditor);
  $('#btnEditorDelete').addEventListener('click', deleteEditingProvider);
};
