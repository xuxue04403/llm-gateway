// datadir.js — 数据目录解析（便携优先，与 DSH App 同一套策略）
//
// 优先级：
//   1) 环境变量 LLM_GATEWAY_DATA_DIR 显式覆盖（可写性探测通过才用）；
//   2) 便携目录 <base>\data\：
//        · 打包后 base = exe 所在目录（绿目录随程序走，复制即迁移）
//        · 源码直跑 base = 应用根（避免写进 node_modules\electron\dist）
//   3) 回退 %APPDATA%\llm-gateway
//
// 数据内容：settings.json、gateway.config.json、logs\ 全部在这里。
//
// 首次运行还会做一次**网关配置导入**：从 dsh-app / DSH 桌面助手的历史位置找一份真实
// gateway.config.json（用户已经配好的 12 家供应商 + 密钥），复制过来，免得重填。
'use strict';

const fs = require('fs');
const path = require('path');
const { APP_ROOT, exeDir } = require('./paths');

function probeWritable(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, '.write-test-' + process.pid);
    fs.writeFileSync(probe, '1');
    fs.unlinkSync(probe);
    return true;
  } catch (_) {
    return false;
  }
}

/**
 * 收集"应用自身所在目录树"的各级基目录（最多向上 6 层）。
 *
 * ⚠ **刻意不用 `process.cwd()`**。旧实现沿 cwd 向上找 12 层，于是绿色版被放在下载目录、
 * 共享目录，或者用快捷方式把"起始位置"指到某个临时目录时，只要那个目录里摆一份
 * `dsh-app/out/DSH-App/data/gateway.config.json`，首次运行就会被当成"用户的真实配置"导入
 * ——里面的供应商 baseURL/Key 由别人指定，随后还会被一键写进 dsh/Claude Code/Codex 的配置，
 * 把模型流量指向攻击者端点（实测确认过这条链路）。
 * 现在只从"程序自己所在的目录"往上找：这仍然覆盖了"绿目录放在 dsh-app 源码树里"这个真实场景，
 * 但攻击者要利用就得先能往程序的安装位置写文件（那时他已经赢了）。
 */
function appBases() {
  const roots = [];
  for (const start of [APP_ROOT, exeDir()]) {
    let cur = start;
    for (let i = 0; i < 6 && cur; i++) {
      if (!roots.includes(cur)) roots.push(cur);
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  }
  return roots;
}

/**
 * 网关配置的**导入来源**候选（按优先级）。全部指向"别处已经配好的真实配置"。
 * 每一项是惰性求值函数，返回绝对路径。
 */
function importSources() {
  const list = [];
  const push = (fn) => list.push(fn);
  // 显式指定
  push(() => process.env.LLM_GATEWAY_IMPORT_CONFIG || '');
  const home = process.env.USERPROFILE || process.env.HOME || '';
  const appData = process.env.APPDATA || '';
  // 同目录树里的 dsh-app（源码树开发时最常用）
  for (const base of appBases()) {
    push(() => path.join(base, 'dsh-app', 'out', 'DSH-App', 'data', 'gateway.config.json'));
    push(() => path.join(base, 'dsh-app', 'out', 'DSH-App-UAT', 'data', 'gateway.config.json'));
    push(() => path.join(base, 'dsh-app', 'data', 'gateway.config.json'));
    // 同一目录树里已有的 llm-gateway（本产品旧版 / Node 引擎版）的数据目录。
    // Rust 版是"换引擎升级"，理应继承同一产品的既有供应商，优先级高于别的产品的配置。
    push(() => path.join(base, 'llm-gateway', 'out', 'LLM-Gateway', 'data', 'gateway.config.json'));
    push(() => path.join(base, 'llm-gateway', 'data', 'gateway.config.json'));
  }
  // 上次以「回退数据目录」方式运行过的**本产品**（exe 目录不可写时用它存配置）。
  // 必须排在别的产品（DSH App 等）之前：换引擎升级时，同一份配置比另一个程序的配置更该被继承。
  if (appData) push(() => path.join(appData, 'llm-gateway', 'gateway.config.json'));
  // DSH 桌面助手 / dsh-app 的历史数据目录
  for (const base of [home, appData]) {
    if (!base) continue;
    push(() => path.join(base, 'DSH-App', 'gateway.config.json'));
    push(() => path.join(base, 'DSHDesktop', 'gateway.config.json'));
    push(() => path.join(base, 'dsh-desktop', 'data', 'gateway.config.json'));
    push(() => path.join(base, 'dsh-desktop-github', 'data', 'gateway.config.json'));
    push(() => path.join(base, 'DSH App', 'gateway.config.json'));
  }
  return list;
}

/** 单个供应商条目是否"看起来是真的"（用户自己填的），而不是模板里的占位。 */
function looksReal(p) {
  if (!p || typeof p !== 'object') return false;
  const id = String(p.id || '');
  const url = String(p.baseURL || '');
  if (/^provider-[a-z]\d*$/i.test(id)) return false;
  if (/^mock/i.test(id)) return false;
  if (/api\.example\d?\.com/i.test(url)) return false;
  if (/127\.0\.0\.1:319\d/.test(url)) return false;
  // 凭据像真的：够长，且不是示例里的占位串
  const keys = [p.apiKey].concat(Array.isArray(p.apiKeys) ? p.apiKeys : []).filter(Boolean).map(String);
  if (keys.some((k) => k.trim().length >= 16 && !/change[-_]?me|xxxx|yyyy|在此填入|your[_-]?key|placeholder/i.test(k))) return true;
  // ⚠ 凭据由**本机其它程序**提供的鉴权方式：配置里本来就没有 Key，但这是**合法**配置。
  // 漏掉它们 → 该供应商被当成"示例占位"，整个配置被判为占位而**被覆盖**（数据丢失）。
  // 实测（2026-10-09）：这里只有 workbuddy，于是 codex 供应商会被误判。
  // 与 gateway-manager.js 的 KNOWN_AUTH、引擎的 providerHasCredential()、
  // 渲染层的 CREDENTIAL_FREE_AUTH 是同一组值 —— **四处必须同步**。
  const credFreeAuth = String(p.auth || '').trim().toLowerCase();
  if (credFreeAuth === 'workbuddy' || credFreeAuth === 'codex' || credFreeAuth === 'freebuff') return true;
  if (Array.isArray(p.accounts) && p.accounts.length > 0) return true;
  return false;
}

/** 出厂示例里出现过的供应商 id（只有它们同时出现在示例中）。 */
const SAMPLE_PROVIDER_IDS = new Set(['provider-a', 'provider-b', 'provider-c', 'workbuddy', 'cline']);
/** 出厂示例里出现过的 baseURL 形态。 */
const SAMPLE_URL_RE = /^https?:\/\/(api\.example\d?\.com|copilot\.tencent\.com|api\.cline\.bot)(\/|$)/i;
/** 示例专属 id：真实用户不会这么命名（这是判定的**锚点**）。 */
const SAMPLE_ANCHOR_RE = /^provider-[a-z]\d*$/i;

/* 2026-10-15（v1.0.0 回归修复）：上面那套锚点（`provider-a`）只认**旧版**出厂示例。
 *
 * v1.0.0 的示例换成了 9 家**真实供应商**的预置模板（全部停用 + 统一占位 Key），
 * `provider-a` 锚点随之消失 → `isPlaceholderConfig(示例)` 返回 **false**，
 * 也就是把"没动过的出厂示例"误判成"用户的真实配置"。后果（实测）：
 *   · 首次运行/升级时不再自动导入既有配置（main.js 先 import 再 init，全新安装侥幸不受影响）；
 *   · 用户点"导入配置"被静默拒绝 —— 界面只回 `已有真实配置`，而那份配置明明一个字都没改过。
 *
 * 现在补一条**同样正向**的识别：预置 id 全命中 + **全部停用** + **没有任何真实 Key**。
 * 仍然保守到底 —— 用户启用任意一家、或填过任意一个真实 Key，就判为真实配置，绝不覆盖。
 * 漏判的代价只是示例没被替换（用户看得见）；误判的代价是用户数据没了。 */
const PRESET_PROVIDER_IDS = new Set([
  'sensenova', 'agentrouter', 'commandcode', 'amd', 'opencode-go',
  'nvidia', 'cline', 'workbuddy', 'agnes',
]);
/** 占位凭据特征（与 looksReal 里那组同源，改一处必须两处一起改）。 */
const PLACEHOLDER_KEY_RE = /change[-_]?me|xxxx|yyyy|在此填入|your[_-]?key|placeholder/i;

/**
 * 是不是 **v1.0.0 起的出厂示例**（预置 9 家、全部停用、Key 全是占位串）。
 * 每一家都必须同时满足三条；任何一条不满足就判为"用户的真实配置"。
 */
function isShippedPresetExample(ps) {
  return ps.every((p) => {
    if (!p || typeof p !== 'object') return false;
    if (!PRESET_PROVIDER_IDS.has(String(p.id || ''))) return false;   // 出现非预置家 = 用户加的
    if (p.enabled !== false) return false;                           // 启用任意一家 = 用户动过了
    // 没有任何"真实"凭据：顶层 apiKey / apiKeys / accounts[].apiKey 都必须是占位串或缺席。
    // （workbuddy 这类由本机程序提供鉴权的家本来就没有 Key，这里是合法的空集。）
    const keys = [p.apiKey]
      .concat(Array.isArray(p.apiKeys) ? p.apiKeys : [])
      .concat((Array.isArray(p.accounts) ? p.accounts : []).map((a) => (a && (a.apiKey || a.key)) || ''))
      .filter(Boolean).map(String);
    return keys.every((k) => PLACEHOLDER_KEY_RE.test(k));
  });
}

/**
 * 判断一份网关配置是不是"出厂示例"而不是用户的真实配置。
 *
 * ## 为什么改成"正向识别示例"，而不是"启发式判断真假"
 *
 * 旧实现是 `!enabled.some(looksReal)` —— 从"有没有一家看起来是真的"反推。
 * 这条路会**把真实配置误判成示例**，而后果是**启动时静默覆盖用户配置（不可逆数据丢失）**。
 * 实测（2026-10-09 渲染/宿主审计 D1，两条都能复现）：
 *   · 用户**临时停用全部供应商** → `enabled.length===0` → 判为占位 → 下次启动被覆盖
 *   · 用户用**自建中转 / Ollama / 本地代理**，Key 短于 16 字符（如 `localkey123`）
 *     → `looksReal` 为假 → 判为占位 → 被覆盖
 * 两者都只剩一份 `.bak-import`，且该备份只在第一次生成。
 *
 * 判据现在改成**正向匹配出厂示例的特征**，并保守到底：
 *   ① 必须**含示例专属锚点**（`provider-a` 这类 id）—— 真实用户不会这么命名；
 *     这条锚点让"用户只用 cline"这种巧合不会被误判（他们的配置里没有 provider-a）；
 *   ② **每一个**供应商的 id 与 baseURL 都必须落在示例的取值范围内；
 *   ③ 缺任何一条 → 判为"真实配置"，**宁可不去导入，也绝不覆盖**。
 *
 * 取舍是不对称的：误判成"真实"的代价只是示例没被替换掉（用户看得见、随手能删）；
 * 误判成"占位"的代价是**用户数据没了**。
 */
function isPlaceholderConfig(text) {
  if (!text) return true;
  let cfg;
  try {
    cfg = JSON.parse(text);
  } catch (_) {
    // 解析不了 → 仍按占位处理（允许被导入覆盖）。此时文件本来也**用不了**，
    // 且 importGatewayConfig 覆盖前会先备份成 .bak-import，可人工找回。
    return true;
  }
  const ps = Array.isArray(cfg.providers) ? cfg.providers : [];
  if (ps.length === 0) {
    // 一条供应商都没有（字段缺失或空数组）→ **没有任何可丢的数据**，
    // 允许被导入替换（首次运行、或用户把配置清空了想重新导入）。
    // ⚠ 注意与"有供应商但全停用"的区别：那才是有数据、必须保护（见下方 every 判定）。
    return true;
  }
  // ① 旧版示例：以 `provider-a` 这类示例专属 id 为锚点
  if (ps.some((p) => p && SAMPLE_ANCHOR_RE.test(String(p.id || '')))) {
    // 每一项都必须落在示例范围内
    return ps.every((p) => p && typeof p === 'object'
      && SAMPLE_PROVIDER_IDS.has(String(p.id || ''))
      && SAMPLE_URL_RE.test(String(p.baseURL || '')));
  }
  // ② 新版（v1.0.0 起）示例：预置 9 家真实供应商，全部停用、Key 全占位。
  // 没有这条，出厂示例会被误判成"用户的真实配置"（见 PRESET_PROVIDER_IDS 上方的事故说明）。
  return isShippedPresetExample(ps);
}

/**
 * 首次运行导入网关配置。
 *   · 目标不存在 → 从第一个"非占位"来源复制；
 *   · 目标是占位配置且存在真实来源 → 备份后覆盖；
 *   · 目标是真实配置 → 一律不动。
 *
 * @returns {{action:'imported'|'upgraded'|'skipped', from?:string, reason?:string}}
 */
function importGatewayConfig(dataDir, sources) {
  const target = path.join(dataDir, 'gateway.config.json');
  const exists = fs.existsSync(target);
  let targetText = '';
  if (exists) {
    try { targetText = fs.readFileSync(target, 'utf8'); } catch (_) { targetText = ''; }
    if (!isPlaceholderConfig(targetText)) return { action: 'skipped', reason: '已有真实配置' };
  }
  const list = sources || importSources();
  for (const src of list) {
    let from = '';
    try { from = typeof src === 'function' ? src() : String(src || ''); } catch (_) { continue; }
    if (!from || !fs.existsSync(from)) continue;
    if (path.resolve(from) === path.resolve(target)) continue;
    let text = '';
    try { text = fs.readFileSync(from, 'utf8'); } catch (_) { continue; }
    if (isPlaceholderConfig(text)) continue;                 // 来源也是占位 → 找下一个
    if (!probeWritable(dataDir)) return { action: 'skipped', reason: '数据目录不可写' };
    if (exists) {
      const bak = target + '.bak-import';
      // 备份失败就**中止覆盖**：覆盖不可逆，不能赌
      try { if (!fs.existsSync(bak)) fs.copyFileSync(target, bak); }
      catch (e) { return { action: 'skipped', reason: '备份失败已中止：' + (e && e.message ? e.message : e) }; }
    }
    const tmpTarget = target + '.tmp-import-' + process.pid;
    try {
      // 原子落地：直接 copyFileSync 到目标的话，中途失败/断电会留下**半截 JSON**，
      // 网关下次启动拿它当配置解析就会失败（表现为"配置突然不可用了"）。
      // 与 gateway-manager.saveConfig 的 tmp+rename 保持一致。
      fs.copyFileSync(from, tmpTarget);
      fs.renameSync(tmpTarget, target);
    } catch (e) {
      try { fs.unlinkSync(tmpTarget); } catch (_) { /* 忽略 */ }
      return { action: 'skipped', reason: '复制失败：' + (e && e.message ? e.message : e) };
    }
    return { action: exists ? 'upgraded' : 'imported', from };
  }
  return { action: 'skipped', reason: '未找到可导入的真实配置' };
}

function resolveDataDir(opts) {
  const options = opts || {};
  // 1) 显式覆盖
  const override = process.env.LLM_GATEWAY_DATA_DIR;
  if (override && probeWritable(override)) return override;

  // 2) 便携目录
  const packaged = options.packaged !== undefined ? options.packaged : false;
  // electron-builder 的 portable 包运行时先把自己解压到 %TEMP%，
  // 于是 exeDir() 指向临时目录 —— 数据会随进程退出被删掉，配置每次归零。
  // PORTABLE_EXECUTABLE_DIR 是该 exe 的真实所在目录，优先用它。
  const portableHome = process.env.PORTABLE_EXECUTABLE_DIR;
  const base = packaged ? (portableHome || exeDir()) : APP_ROOT;
  const portable = path.join(base, 'data');
  if (probeWritable(portable)) return portable;

  // 3) %APPDATA%\llm-gateway
  const appData = process.env.APPDATA || path.join(process.env.USERPROFILE || '.', 'AppData', 'Roaming');
  const fallback = path.join(appData, 'llm-gateway');
  probeWritable(fallback);
  return fallback;
}

module.exports = { resolveDataDir, importGatewayConfig, importSources, isPlaceholderConfig, probeWritable };
