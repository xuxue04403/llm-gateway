/* logs.js — 日志页（过滤、级别着色、自动滚动） */
'use strict';

const LOG_MAX_LINES = 4000;

/**
 * 按内容猜日志级别。
 *
 * ⚠ 中文关键词**不能**用 `\b` 包。
 * JS 的 `\b` 是 **ASCII** 词边界（`\w` = `[A-Za-z0-9_]`），中日韩字符一律被当作非单词字符，
 * 于是 `\b失败\b` 永远不可能匹配 —— 而引擎日志里"失败"有 100+ 处、"熔断"80+ 处、
 * "冷却"60+ 处。旧实现在这些行上全部返回无色，用户看到一片灰以为一切正常。
 * 另外 `\bError\b` 在 `ReferenceError` 里也匹配不上（前面是字母）—— 那才是我们最想标红的行。
 * 所以：英文词用不带边界的子串匹配（`errors`、`ReferenceError` 都能命中），中文直接子串匹配。
 * 判定顺序仍是 错误 > 警告 > 正常 > 高亮。
 */
function logLineClass(line) {
  const s = String(line == null ? '' : line);

  // ① 先摘掉"看着像错误、其实是正常自愈"的行。
  //    `upstream p1 网络错误（ECONNRESET，1200ms）→ 原地重试一次` 含"错误"，
  //    按下面的 err 规则会把整行标红 —— 可它描述的恰恰是"抖动已自动恢复"。
  //    这类行多了会让用户以为网关不稳，去改配置/换供应商。
  if (/原地重试一次|重试成功|已降敏重试/.test(s)) return 'warn';
  //    同类：`upstream amd 不支持 extended thinking（配置已声明 drop-thinking）→ 已剥掉…（预期行为）`。
  //    上游只是不认这个**可选**参数，剥掉后照常成功 —— 这是配置声明的能力差异，不是故障。
  //    （旧文案 `（不支持 thinking）→ 去掉顶层 thinking 参数后发送` 会被下面
  //     `不支持 thinking` 那条 warn 规则判成警告色，已被这条接走。）
  if (/不支持 extended thinking/.test(s)) return 'ok';

  // ② 判定顺序：错误 > 高亮 > 警告 > 正常。
  // 「一键写入」要排在"成功"前面，否则 `一键写入[claude-code]：成功` 会被当成普通成功行。
  if (/error|failed|failure|exception|unhandled|不合法|非法|失败|错误|异常|拒绝|熔断|不可用|泄漏|未通过/i.test(s)) return 'err';

  // ③ 带状态码的行按**状态码**定级 —— 比"有没有中文错误词"可靠得多。
  //    · `status=NNN` 出现在 `[call]` 收尾行上，是**客户端最终拿到的**状态：
  //      `[call] responses POST … status=502` 整行没有任何中文错误词，
  //      旧实现把它归进 `[call]` → 绿色"成功"。一次彻底失败的请求被标成绿的，是最坏的一种误判。
  //    · `HTTP NNN` 出现在上游交互行上，是**上游返回的**状态：至少算警告。
  //      不直接判 err —— 这类行后面常常跟着"→ 继续 failover"，请求最终可能成功；
  //      真失败的行会带"失败/错误/熔断"等词，已经被上面接走了。
  //    注意顺序：`status=` 必须放在 `[call]` 的 ok 规则**之前**。
  {
    const mStat = /\bstatus=(\d{3})\b/i.exec(s);
    if (mStat) {
      const c = Number(mStat[1]);
      return (c >= 200 && c < 300) ? 'ok' : 'err';
    }
  }

  if (/\[write-dsh\]|一键写入|\[req\]/.test(s)) return 'hl';
  // ③ 警告。
  //    后半段是**failover 的决策行**：它们既不含"错误"也不含"失败"，旧实现一律无色，
  //    用户扫日志时直接跳过 —— 而这正是"为什么这次请求走了那家/为什么被拒"的答案。
  if (/warn|deprecat|retry|timeout|超时|重试|冷却|跳过|降级|回退|占位|忽略|限流|rate.?limit|\b429\b|余额|额度|缺少|breaker open|skip/i.test(s)) return 'warn';
  if (/failover stopped|终止 failover|继续 failover|无候选|归属无法判定|不支持 thinking|不支持该模型/i.test(s)) return 'warn';
  // 上游返回了 4xx/5xx（哪怕这一行没写"失败"两个字）
  if (/\bHTTP\s+[45]\d\d\b/i.test(s)) return 'warn';
  // ④ 正常。
  //    ⚠ `[route]` 不能无条件算正常：`[route] model-x: 无候选 provider（没有一家声明该模型）`
  //    是最该被立刻看见的路由失败（模型名拼错 / 供应商被停用），旧实现给它贴的是
  //    绿色"路由成功"色。那类行已被上面的 warn 分支接走，到这里的才是正常路由。
  if (/\[route\]|\[call\]|listening|已就绪|ready|已启动|已写入|成功/.test(s)) return 'ok';
  return '';
}

/** 把一行日志拆成 [时间] [来源] 正文，分别上色。
 *
 *  为什么要在前端拆：引擎写的是纯文本（`[2026-12-07 19:07:16.860] [usage] r000001 …`），
 *  一整行同色时，时间戳和 `[req]`/`[call]`/`[usage]` 这些标签会把真正要看的内容挤到
 *  60 个字符之后；一行里同时有 3 个 `[..]` 时几乎没法扫。分开上色后，眼睛可以直接
 *  跳到「来源」列，再顺着 `r000123` 追一次请求。
 */
function logLineHtml(line, cls) {
  const s = String(line == null ? '' : line);
  // 可选的时间戳 + 可选的来源标签；两者都没有就整行当正文
  const m = /^(\[[0-9]{4}-[0-9]{2}-[0-9]{2}[^\]]*\])?\s*(\[[a-z][a-z0-9-]*\])?\s*(.*)$/i.exec(s);
  if (!m) return `<span class="ln ${cls}">${esc(s)}</span>`;
  const [, ts, tag, rest] = m;
  const tagCls = tag ? 'tag t-' + tag.slice(1, -1).replace(/[^a-z0-9-]/gi, '') : '';
  return (
    `<span class="ln ${cls}">` +
    (ts ? `<span class="ts">${esc(ts)} </span>` : '') +
    (tag ? `<span class="${tagCls}">${esc(tag)} </span>` : '') +
    esc(rest) +
    '</span>'
  );
}

function renderLogs() {
  const box = $('#logBox');
  if (!box) return;
  const q = String(($('#logFilter') || {}).value || '').trim().toLowerCase();
  let lines = String(LG.logText || '').split(/\r?\n/);
  if (lines.length > LOG_MAX_LINES) lines = lines.slice(-LOG_MAX_LINES);
  if (q) lines = lines.filter((l) => l.toLowerCase().includes(q));

  const near = box.scrollHeight - box.scrollTop - box.clientHeight < 40;
  box.innerHTML = lines.map((l) => logLineHtml(l, logLineClass(l))).join('');

  const auto = $('#logAutoScroll');
  if (auto && auto.checked && (near || !box.dataset.inited)) {
    box.scrollTop = box.scrollHeight;
  }
  box.dataset.inited = '1';
}

/** 用完整快照重置日志（首屏从 gwState().log 载入、重启后清空）。
 *  `end` 是快照末尾的绝对字符偏移，`epoch` 是日志代数（clear_log 会 +1）。 */
function setLogSnapshot(text, end, epoch) {
  LG.logText = String(text == null ? '' : text);
  LG.logEnd = Number.isFinite(Number(end)) ? Number(end) : LG.logText.length;
  LG.logEpoch = Number.isFinite(Number(epoch)) ? Number(epoch) : LG.logEpoch;
  // 只在日志页可见时重绘（避免后台每 800ms 一次无谓的 DOM 重建）
  if (LG.activeView === 'logs') renderLogs();
}

/**
 * 追加一段增量日志（`gw:log` 推来的是**引擎 stdout 的增量**，不是完整快照）。
 *
 * ⚠ 这里曾经调 `setLogText`（替换）—— 于是每来一段只有最后一行留下，
 * 日志页永远只显示"最新的一条"，看起来像日志根本不累计。
 * `gw:log` 的语义是 delta，必须 append；只有 `gwState().log` / 清屏才是 replace。
 *
 * ⚠ 还要按绝对偏移裁掉与快照重叠的开头：启动瞬间「快照已含 A 段」而
 * `gw:log` 又把 A 段推了一遍，不去重就会整段重复（实测首屏 4 行 → 8 行）。
 */
function appendLogDelta(text, from, epoch) {
  const add = String(text == null ? '' : text);
  if (!add) return;
  // 代数变了 = 主进程清空过日志（重启 / 清屏），偏移量已归零：
  // 用旧的 logEnd 去裁新代数 from=0 的增量会把每一段都当重复丢掉。
  // 这里不做局部修补，直接重拉一份快照。
  if (Number.isFinite(Number(epoch)) && Number(epoch) !== LG.logEpoch) {
    resyncLogFromGateway();
    return;
  }
  // 正在从主进程拉完整快照：先缓存，等快照落地后再补上，避免这一小段被覆盖掉
  if (LG.logSyncing) {
    LG.logSyncBuf.push({ text: add, from: Number(from) || 0, epoch: Number(epoch) || 0 });
    return;
  }
  let chunk = add;
  const f = Number(from);
  if (Number.isFinite(f)) {
    const overlap = LG.logEnd - f;
    if (overlap >= chunk.length) {
      // 整段都已经显示过
      LG.logEnd = Math.max(LG.logEnd, f + chunk.length);
      return;
    }
    if (overlap > 0) chunk = chunk.slice(overlap);
    LG.logEnd = f + add.length;
  } else {
    LG.logEnd += add.length;
  }
  LG.logText += chunk;
  // 内存缓冲也要有上界：跑几天不关，几千行 × 长行会把渲染拖死
  const lines = LG.logText.split(/\r?\n/);
  if (lines.length > LOG_MAX_LINES * 1.5) {
    LG.logText = lines.slice(-LOG_MAX_LINES).join('\n');
  }
  if (LG.activeView === 'logs') renderLogs();
}

LG.renders.logs = renderLogs;

/**
 * 从主进程重新灌一份完整日志（网关刚启动时调用）。
 * 期间到达的增量先进 logSyncBuf，快照落地后再按偏移补，避免"先置空再 append"吃掉几行。
 */
async function resyncLogFromGateway() {
  if (LG.logSyncing) return;
  LG.logSyncing = true;
  LG.logSyncBuf = [];
  try {
    const full = await window.lgw.gwState();
    const snap = (full && typeof full.log === 'string') ? full.log : '';
    const end = (full && Number.isFinite(Number(full.logEnd))) ? Number(full.logEnd) : 0;
    const ep = (full && Number.isFinite(Number(full.logEpoch))) ? Number(full.logEpoch) : LG.logEpoch;
    setLogSnapshot(snap, end, ep);
  } catch (_) {
    setLogSnapshot('', 0, LG.logEpoch);
  } finally {
    LG.logSyncing = false;
    const buf = LG.logSyncBuf;
    LG.logSyncBuf = [];
    for (const d of buf) appendLogDelta(d.text, d.from, d.epoch);
  }
}

LG.initLogs = function initLogs() {
  $('#logFilter').addEventListener('input', () => renderLogs());
  $('#btnLogClear').addEventListener('click', async () => {
    await window.lgw.gwAction('clear-log');
    // 主进程把偏移量归零、代数 +1 了；直接重拉一份快照，
    // 免得界面自己猜新代数（猜错下一条增量就会被整段丢掉）。
    await resyncLogFromGateway();
    toast('已清屏（界面缓冲与 logs\\gateway.log 都已清空）', 'ok', 2600);
  });
  $('#btnLogFile').addEventListener('click', () => {
    if (LG.state) window.lgw.openPath(LG.state.dataDir + '\\logs\\gateway.log');
  });
  renderLogs();
};
