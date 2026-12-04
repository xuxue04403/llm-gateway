// tests/unit.js — 单元回归（纯函数与文件读写，不启 Electron、不联网）
// 运行：node tests/unit.js
'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { t, run } = require('./_harness');

const util = require('../src/writers/util');
const models = require('../src/writers/models');
const datadir = require('../src/datadir');
const probe = require('../src/probe');
const { validateConfigText, GatewayManager } = require('../src/gateway-manager');
const modelMeta = require('../src/model-meta');
const { Settings } = require('../src/settings');
const logger = require('../src/logger');
const crashReport = require('../src/crash-report');
const winutil = require('../src/winutil');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lgw-unit-'));

/* ==================== util：文件读写 ==================== */

t('util.writeAtomic：首次写入留下 .bak-llmgateway 备份', () => {
  const f = path.join(tmp, 'atomic1.json');
  fs.writeFileSync(f, 'old', 'utf8');
  const r = util.writeAtomic(f, 'new');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'new');
  assert.strictEqual(fs.readFileSync(f + util.BACKUP_SUFFIX, 'utf8'), 'old', '应保留最原始的那份');
});

t('util.writeAtomic：再次写入时 .bak 变成"上一次写入前"，原内容退到 .bak.prev（审计 M12）', () => {
  const f = path.join(tmp, 'atomic2.json');
  fs.writeFileSync(f, 'v1', 'utf8');
  util.writeAtomic(f, 'v2');   // 首次：文件 v1 → 备份 v1，写入 v2
  util.writeAtomic(f, 'v3');   // 再次：备份 v1 退到 .prev，备份改成 v2，写入 v3
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'v3');
  assert.strictEqual(fs.readFileSync(f + util.BACKUP_SUFFIX, 'utf8'), 'v2',
    '.bak 必须等于"上一次写入前"的内容 —— 否则「恢复」按钮退回的是最初版本，而不是上一步');
  assert.strictEqual(fs.readFileSync(f + util.BACKUP_SUFFIX + '.prev', 'utf8'), 'v1',
    '再退一步的内容必须还在 .prev 里，不能丢');
});

t('util.restore：恢复备份，并把当前内容另存为 before-restore', () => {
  const f = path.join(tmp, 'atomic3.json');
  fs.writeFileSync(f, '原始', 'utf8');
  util.writeAtomic(f, '改过');
  const r = util.restore(f);
  assert.strictEqual(r.ok, true);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), '原始');
  assert.strictEqual(fs.readFileSync(f + '.bak-llmgateway-before-restore', 'utf8'), '改过');
});

t('util.restore：连点两次恢复不得覆盖掉第一份 before-restore（审计 R9-L4）', () => {
  // 现场：固定名 `.bak-llmgateway-before-restore` 会让第二次恢复把第一次那份内容盖掉。
  // 而"连点两次恢复"恰恰是用户最需要多层历史的时刻（第一次恢复错了备份，想找回原样）。
  const f = path.join(tmp, 'atomic-restore-twice.json');
  fs.writeFileSync(f, 'v0', 'utf8');
  util.writeAtomic(f, 'v1');            // 备份 = v0
  const r1 = util.restore(f);           // 文件回到 v0，before-restore = v1
  assert.strictEqual(r1.ok, true);
  assert.strictEqual(fs.readFileSync(f, 'utf8'), 'v0');

  // 再改一次、再恢复一次
  util.writeAtomic(f, 'v2');
  const r2 = util.restore(f);
  assert.strictEqual(r2.ok, true);
  // 两份 before-restore 必须都在，且内容各自不同 —— 旧实现这里只剩一份（被 v0 覆盖）
  assert.notStrictEqual(r1.before, r2.before,
    '两次恢复必须落在不同的 before-restore 文件上（旧实现固定名会覆盖）：' + r1.before + ' / ' + r2.before);
  assert.strictEqual(fs.readFileSync(r1.before, 'utf8'), 'v1', '第一份必须是第一次恢复前的内容');
  // 第二份 = 第二次恢复前的当前内容。
  // ⚠ 注意这里是 'v2' 而不是 'v0'：`writeAtomic` 的备份是"首次备份"语义
  //（`if (!exists(bak))` 才建），所以 restore 之后 .bak 里仍是最初那份 v0，
  // 第二次恢复恢复的依然是 v0，而 before-restore 记的是"恢复前的现场" v2。
  assert.strictEqual(fs.readFileSync(r2.before, 'utf8'), 'v2', '第二份必须是第二次恢复前的现场内容');
});

t('util.writeAtomic：父目录不存在时自动创建（新机器上 ~/.codex 可能还没有）', () => {
  const f = path.join(tmp, 'deep', 'a', 'b', 'x.json');
  const r = util.writeAtomic(f, '{}');
  assert.strictEqual(r.ok, true);
  assert.ok(fs.existsSync(f));
});

t('util.readJson：文件不存在返回 {}；坏 JSON 返回 __parseError 而不是抛', () => {
  assert.deepStrictEqual(util.readJson(path.join(tmp, 'nope.json')), {});
  const bad = path.join(tmp, 'bad.json');
  fs.writeFileSync(bad, '{oops', 'utf8');
  const r = util.readJson(bad);
  assert.ok(r.__parseError, '应带 __parseError');
});

/* ==================== util：TOML 定点编辑 ==================== */

t('tomlUpsertTable：表不存在则追加；存在则整段替换（不动其它表）', () => {
  const before = [
    'model = "gpt-5-codex"',
    'model_provider = "anyrouter"',
    '',
    '[model_providers.anyrouter]',
    'name = "Any Router"',
    'base_url = "https://x/v1"',
    '',
    '[mcp_servers.context7]',
    'command = "npx.cmd"',
    '',
  ].join('\n');
  const after = util.tomlUpsertTable(before, 'model_providers.llmgateway', ['name = "LLM Gateway"', 'base_url = "http://127.0.0.1:3091/v1"']);
  assert.ok(after.includes('[model_providers.llmgateway]'), '应有新表');
  assert.ok(after.includes('[model_providers.anyrouter]'), 'anyrouter 表必须保留');
  assert.ok(after.includes('[mcp_servers.context7]'), 'mcp_servers 表必须保留');

  const again = util.tomlUpsertTable(after, 'model_providers.llmgateway', ['name = "LLM Gateway 2"']);
  assert.ok(again.includes('LLM Gateway 2'));
  assert.strictEqual((again.match(/\[model_providers\.llmgateway\]/g) || []).length, 1, '不得出现重复表头');
});

t('tomlUpsertTopKey：就地替换；不存在则插到第一个表头之前（TOML 要求顶层键在前）', () => {
  const before = 'model = "a"\nmodel_provider = "old"\n\n[section]\nk = "v"\n';
  const r = util.tomlUpsertTopKey(before, 'model_provider', '"new"');
  assert.ok(r.includes('model_provider = "new"'));
  assert.ok(!r.includes('model_provider = "old"'));

  const r2 = util.tomlUpsertTopKey(before, 'cli_auth_credentials_store', '"file"');
  const lines = r2.split('\n');
  const idxKey = lines.findIndex((l) => l.startsWith('cli_auth_credentials_store'));
  const idxSection = lines.findIndex((l) => l.startsWith('[section]'));
  assert.ok(idxKey >= 0 && idxKey < idxSection, '顶层键必须在表头之前，实际 idx=' + idxKey + ' section=' + idxSection);
});

t('tomlString：双引号与反斜杠被转义，换行被压掉（单行基本字符串）', () => {
  assert.strictEqual(util.tomlString('a"b\\c'), '"a\\"b\\\\c"');
  assert.strictEqual(util.tomlString('a\nb'), '"a b"');
});

t('tomlReadTable / tomlUnquote：能读回表内值与去引号', () => {
  const text = '[model_providers.x]\nname = "N"\nbase_url = "http://a/v1"\n';
  const tb = util.tomlReadTable(text, 'model_providers.x');
  assert.strictEqual(util.tomlUnquote(tb.base_url), 'http://a/v1');
});

/* ==================== util：脱敏 ==================== */

t('util.redact：键名像密钥的整值打码；长串像密钥的打码；URL 不动', () => {
  const r = util.redact({
    OPENAI_API_KEY: 'sk-abcdefghijklmnopqrstuvwxyz0123456789',
    baseURL: 'https://api.example.com/v1',
    nested: { token: 'zzz', plain: 'hello' },
  });
  assert.strictEqual(r.OPENAI_API_KEY, '<masked>');
  assert.strictEqual(r.baseURL, 'https://api.example.com/v1', 'URL 不该被打码');
  assert.strictEqual(r.nested.token, '<masked>');
  assert.strictEqual(r.nested.plain, 'hello');
});

/* ==================== models：必须与引擎规则一致 ==================== */

const SAMPLE_CFG = {
  port: 3091,
  apiKey: 'dsh-gateway-test-0123456789abcdef',
  providers: [
    {
      id: 'p1',
      baseURL: 'https://a/v1',
      apiKey: 'k',
      models: ['glm-5.2', { id: 'up/deepseek', as: 'deepseek-v4-flash', vision: true, contextWindow: 262144, maxTokens: 8192 }],
      priority: 1,
      enabled: true,
    },
    {
      id: 'p2',
      baseURL: 'https://b/v1',
      apiKey: 'k',
      models: [{ id: 'x', as: 'glm-5.2', contextWindow: 1048576 }, 'disabled-model'],
      priority: 2,
      enabled: false,          // 停用 → 它的模型不该出现
    },
  ],
};

t('models.collectModelNames：只统计启用的供应商，去重并排序', () => {
  const names = models.collectModelNames(SAMPLE_CFG);
  assert.deepStrictEqual(names, ['deepseek-v4-flash', 'glm-5.2']);
});

t('models.collectModels：上下文取所有家里的最小值（保守），vision 任一家声明即成立', () => {
  const cfg = JSON.parse(JSON.stringify(SAMPLE_CFG));
  cfg.providers[1].enabled = true;      // 启用 p2，glm-5.2 有两家
  const list = models.collectModels(cfg);
  const glm = list.find((m) => m.id === 'glm-5.2');
  assert.strictEqual(glm.contextWindow, 1048576);
  assert.deepStrictEqual(glm.providers.sort(), ['p1', 'p2']);
  const ds = list.find((m) => m.id === 'deepseek-v4-flash');
  assert.strictEqual(ds.vision, true);
  assert.strictEqual(ds.contextWindow, 262144);
});

t('models.modelEntries：别名 id/up/upstream/model 与 input:["text","image"] 都认', () => {
  const e = models.modelEntries({ models: [{ up: 'u1', alias: 'a1' }, { model: 'u2' }, { id: 'u3', input: ['text', 'image'] }] });
  assert.deepStrictEqual(e.map((x) => x.as), ['a1', 'u2', 'u3']);
  assert.ok(e[2].vision, 'input 含 image 应判定为 vision');
});

t('models.modelEntries：上游 ID 结尾的 -free 自动归一（免写 as）', () => {
  // 用户要求（2026-10-19）：`deepseek-v4.1-flash-free` 应自动映射为 `deepseek-v4.1-flash`，
  // 不必在配置里逐条手写 `as`。漏写会让同一个模型在 /v1/models 与用量统计里出现两个名字。
  const e = models.modelEntries({
    models: [
      'deepseek-v4.1-flash-free',                                        // 字符串简写也要归一
      { id: 'glm-5.3-flash-free' },                                      // 对象形态、无 as
      { id: 'mimo-v2.6-flash-free', as: 'claude-haiku-5-5' },            // ★ 显式 as 必须优先
      { id: 'space-bunny' },                                             // 无后缀 → 原样
      { id: 'free-tier-model' },                                         // 中间出现 free → 不动
      { id: 'notfree' },                                                 // 不以 -free 结尾 → 不动
    ],
  });
  assert.deepStrictEqual(e.map((x) => x.up), [
    'deepseek-v4.1-flash-free', 'glm-5.3-flash-free', 'mimo-v2.6-flash-free',
    'space-bunny', 'free-tier-model', 'notfree',
  ], '上游 ID 必须原样保留（它才是发给上游的那个名字）');
  assert.deepStrictEqual(e.map((x) => x.as), [
    'deepseek-v4.1-flash',      // ← 自动去后缀
    'glm-5.3-flash',            // ← 自动去后缀
    'claude-haiku-5-5',         // ← 显式 as 优先，不被后缀规则覆盖
    'space-bunny',
    'free-tier-model',          // 中间出现 free 不受影响
    'notfree',                  // 不带 `-free` 后缀（连字符是判据的一部分）
  ]);
});

t('models.modelEntries：-free 归一后同族模型归入同一逻辑名（避免模型列表出现两个名字）', () => {
  const e = models.modelEntries({
    models: [{ id: 'deepseek-v4.1-flash' }, { id: 'deepseek-v4.1-flash-free' }],
  });
  assert.deepStrictEqual(e.map((x) => x.up), ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-free'],
    '两条上游 ID 不同');
  assert.deepStrictEqual(e.map((x) => x.as), ['deepseek-v4.1-flash', 'deepseek-v4.1-flash'],
    '但归一到同一个逻辑名 —— 这样 /v1/models 只出现一个 deepseek-v4.1-flash');
});

/* ==================== datadir：占位配置判定 ==================== */

const EXAMPLE_PATH = path.join(__dirname, '..', 'src', 'gateway', 'gateway.config.example.json');

t('datadir.isPlaceholderConfig：示例文件判为占位（含 workbuddy/cline 示范条目也不影响）', () => {
  const text = fs.readFileSync(EXAMPLE_PATH, 'utf8');
  assert.strictEqual(datadir.isPlaceholderConfig(text), true);
});

t('datadir.isPlaceholderConfig：只有"出厂示例"才算占位；用户状态一律判真实（防数据丢失）', () => {
  // ⚠ 这条测试在 2026-10-09 被**反转**过，理由值得写下来。
  //
  // 旧断言把「全停用 → 占位」锁成了目标行为。但那个判定的端到端后果是：
  // `importGatewayConfig` 看到"目标是占位"就**备份后覆盖**它 —— 也就是说
  // **用户临时把供应商全部停用，下次启动配置就被别的来源覆盖了**（不可逆数据丢失，
  // 只剩一份 .bak-import）。同理，用自建中转 / Ollama 的用户 Key 短于 16 字符时
  // 也会被判成占位。两条都实测复现过（渲染/宿主审计 D1）。
  //
  // 现在的判据是**正向识别示例**（必须含 `provider-a` 这类示例专属锚点，
  // 且每一项的 id 与 baseURL 都落在示例取值范围内），保守到底：
  // 误判成"真实"的代价只是示例没被替换（用户看得见、随手能删）；
  // 误判成"占位"的代价是用户数据没了。
  assert.strictEqual(datadir.isPlaceholderConfig('{}'), true, '没有 providers 字段 → 空配置，没有可丢的数据');
  assert.strictEqual(datadir.isPlaceholderConfig('{oops'), true, '坏 JSON → 仍是占位（文件本来也用不了，覆盖前有备份）');
  assert.strictEqual(datadir.isPlaceholderConfig(JSON.stringify({ providers: [] })), true,
    '空数组 → 同样没有可丢的数据，允许被导入替换');
  assert.strictEqual(datadir.isPlaceholderConfig(JSON.stringify({
    providers: [{ id: 'real', baseURL: 'https://real.example.org/v1', apiKey: 'sk-' + 'a'.repeat(40), enabled: false }],
  })), false, '★ 全停用是用户的选择 → 绝不覆盖');
  assert.strictEqual(datadir.isPlaceholderConfig(JSON.stringify({
    providers: [{ id: 'myrelay', baseURL: 'http://192.168.1.9:8080/v1', apiKey: 'localkey123', enabled: true }],
  })), false, '★ 自建中转的短 Key 不是占位特征 → 绝不覆盖');
});

t('datadir.isPlaceholderConfig：真实配置判为非占位', () => {
  const real = JSON.stringify({
    apiKey: 'dsh-gateway-' + 'a'.repeat(30),
    providers: [
      { id: 'provider-a', baseURL: 'https://api.example.com/v1', apiKey: 'sk-xxxxxxxx', enabled: true },
      { id: 'real-one', baseURL: 'https://relay.example.org/v1', apiKey: 'sk-' + 'b'.repeat(40), enabled: true },
    ],
  });
  assert.strictEqual(datadir.isPlaceholderConfig(real), false);
});

t('datadir.isPlaceholderConfig：**v1.0.0 预置示例**也必须判为占位（锚点从 provider-a 换成了 9 家预置）', () => {
  // 2026-10-15 回归：v1.0.0 的示例换成了 9 家真实供应商的预置模板，`provider-a` 锚点消失，
  // 于是 `isPlaceholderConfig(示例)` 返回 false —— "没动过的出厂示例"被误判成"用户的真实配置"。
  // 后果：用户点"导入配置"被静默拒绝（只回 `已有真实配置`）。
  const ex = fs.readFileSync(EXAMPLE_PATH, 'utf8');
  assert.strictEqual(datadir.isPlaceholderConfig(ex), true, '出厂示例必须仍被判为占位');

  // 边界①：预置家 + 停用 + 占位 Key → 占位
  assert.strictEqual(datadir.isPlaceholderConfig(JSON.stringify({ providers: [
    { id: 'sensenova', baseURL: 'https://token.sensenova.cn/v1', apiKey: 'sk-llm-gatway-xxxxxxxx', enabled: false },
    { id: 'opencode-go', baseURL: 'https://opencode.ai/zen/go', apiKey: 'sk-llm-gatway-xxxxxxxx', enabled: false },
  ] })), true, '预置家 + 全停用 + 占位 Key = 没动过的模板');

  // 边界②：**启用**了任意一家 → 用户动过了 → 真实配置（绝不覆盖）
  assert.strictEqual(datadir.isPlaceholderConfig(JSON.stringify({ providers: [
    { id: 'sensenova', baseURL: 'https://token.sensenova.cn/v1', apiKey: 'sk-llm-gatway-xxxxxxxx', enabled: true },
  ] })), false, '★ 启用任意一家 = 用户的选择 → 绝不覆盖');

  // 边界③：填了**真实 Key**（哪怕仍停用）→ 真实配置
  assert.strictEqual(datadir.isPlaceholderConfig(JSON.stringify({ providers: [
    { id: 'sensenova', baseURL: 'https://token.sensenova.cn/v1', apiKey: 'sk-' + 'c'.repeat(40), enabled: false },
  ] })), false, '★ 填过真实 Key → 绝不覆盖');

  // 边界④：accounts 里填了真实 Key 同样算真实（workbuddy 那类走 accounts 的家）
  assert.strictEqual(datadir.isPlaceholderConfig(JSON.stringify({ providers: [
    { id: 'workbuddy', baseURL: 'https://copilot.tencent.com/v2', auth: 'workbuddy', enabled: false,
      accounts: [{ id: 'acct1', apiKey: 'sk-' + 'd'.repeat(40) }] },
  ] })), false, '★ accounts 里的真实 Key 同样算真实配置');

  // 边界⑤：出现**非预置**家（用户自己加的中转）→ 真实配置
  assert.strictEqual(datadir.isPlaceholderConfig(JSON.stringify({ providers: [
    { id: 'my-relay', baseURL: 'https://relay.example.org/v1', apiKey: 'sk-llm-gatway-xxxxxxxx', enabled: false },
  ] })), false, '★ 用户自建家 → 绝不覆盖');

  // 边界⑥：codex 供应商（机器提供鉴权、无 Key）不得被误判成占位
  assert.strictEqual(datadir.isPlaceholderConfig(JSON.stringify({ providers: [
    { id: 'codex-sub', baseURL: 'https://x/v1', auth: 'codex', enabled: true },
  ] })), false, 'codex 供应商是合法真实配置');
});

t('datadir.importGatewayConfig：目标已是真实配置时不动（返回 skipped）', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'dd-'));
  const real = JSON.stringify({
    apiKey: 'dsh-gateway-' + 'a'.repeat(30),
    providers: [{ id: 'real-one', baseURL: 'https://relay.example.org/v1', apiKey: 'sk-' + 'b'.repeat(40), enabled: true }],
  });
  fs.writeFileSync(path.join(dir, 'gateway.config.json'), real, 'utf8');
  const r = datadir.importGatewayConfig(dir, [() => path.join(EXAMPLE_PATH)]);
  assert.strictEqual(r.action, 'skipped');
});

t('datadir.importGatewayConfig：目标是占位、来源真实 → 备份后导入', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'dd2-'));
  const target = path.join(dir, 'gateway.config.json');
  fs.writeFileSync(target, fs.readFileSync(EXAMPLE_PATH, 'utf8'), 'utf8');
  const srcDir = fs.mkdtempSync(path.join(tmp, 'dd2src-'));
  const src = path.join(srcDir, 'gateway.config.json');
  const real = JSON.stringify({
    apiKey: 'dsh-gateway-' + 'a'.repeat(30),
    providers: [{ id: 'real-one', baseURL: 'https://relay.example.org/v1', apiKey: 'sk-' + 'b'.repeat(40), enabled: true }],
  });
  fs.writeFileSync(src, real, 'utf8');
  const r = datadir.importGatewayConfig(dir, [() => src, () => EXAMPLE_PATH]);
  assert.strictEqual(r.action, 'upgraded');
  assert.strictEqual(fs.readFileSync(target, 'utf8'), real);
  assert.ok(fs.existsSync(target + '.bak-import'), '覆盖前必须留备份');
});

/* ==================== probe：baseURL 归一 ==================== */

t('probe.upstreamBase：与引擎 upstreamBase 规则一致（补 /v1 / 收敛到 /vN）', () => {
  assert.strictEqual(probe.upstreamBase('https://a.com'), 'https://a.com/v1');
  assert.strictEqual(probe.upstreamBase('https://a.com/'), 'https://a.com/v1');
  assert.strictEqual(probe.upstreamBase('https://a.com/v1'), 'https://a.com/v1');
  assert.strictEqual(probe.upstreamBase('https://a.com/v1/chat/completions'), 'https://a.com/v1');
  assert.strictEqual(probe.upstreamBase('https://a.com/v2'), 'https://a.com/v2');
  assert.strictEqual(probe.upstreamBase(''), '');
});



t('probe.getJson：超时报错必须只说量到的事实，不许断言没验证过的原因', () => {
  // ⚠ 真实缺陷（2026-10-27 全量复核发现）：墙钟兜底的文案原来是
  //     `超时（整体墙钟 Nms：对端持续有数据流入但始终读不完）`
  // 而 `bytes` 当时声明在响应回调**内部**、墙钟在外部，它根本读不到 ——
  // 于是无论有没有收到数据，一律这么报。
  //
  // 实测被骗：打 nvidia / h-e.top / windhub 的超时用例全是 `bytes=0`
  //（一个字节都没来），报错却说"持续有数据流入"。照这个文案去找"上游在流式吐垃圾"，
  // 方向完全跑偏（本次复核最初就是这么被带偏的）。
  //
  // 光是"改文案"不够 —— 必须钉住"三种情形报三种话"，否则下次有人图省事又合并回一句。
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'probe.js'), 'utf8');
  // 检查前先剥掉注释 —— 注释里**引用**旧文案来说明问题是对的，不该被当成"没删"。
  // （第一版守卫没剥，直接误报在注释上：它说"必须删掉"，而注释正是解释为什么删的地方。）
  const code = src.replace(/^\s*\/\/.*$/gm, '').replace(/\/\*[\s\S]*?\*\//g, '');

  // 旧文案不许再出现在**代码**里（它断言了一个没被测量的原因）
  assert.ok(!/对端持续有数据流入但始终读不完/.test(code),
    '旧的"对端持续有数据流入"文案必须删掉 —— 它在 bytes=0 时也会出现，属于凭空断言');

  // 必须真的把状态记到外层可读的变量里
  assert.ok(/let gotHeaders = false;/.test(src), '必须有外层 gotHeaders 记录"响应头到没到"');
  assert.ok(/let gotBytes = 0;/.test(src), '必须有外层 gotBytes 记录"收了多少字节"');
  assert.ok(/gotHeaders = true;/.test(src), '收到响应头时必须置 gotHeaders');
  assert.ok(/gotBytes = bytes;/.test(src), '读到数据时必须同步 gotBytes');

  // 三种情形必须给三种不同的结论（缺一不可）
  assert.ok(/连响应头都没收到/.test(src), '必须有为"连响应头都没来"准备的文案');
  assert.ok(/一个字节的响应体都没来/.test(src), '必须有为"头来了但 0 字节"准备的文案');
  assert.ok(/已收到 \$\{gotBytes\} 字节但始终读不完/.test(src), '必须有为"有数据但读不完"准备的文案');

  // ⚠ 反面：不许把 gotHeaders/gotBytes 再声明回响应回调里面
  const reqCb = src.match(/mod\.request\(reqOpts, \(res\) => \{([\s\S]*?)\n      \}\);/);
  assert.ok(reqCb, '应能找到响应回调');
  assert.ok(!/let gotBytes = 0;/.test(reqCb[1]),
    'gotBytes 不能再声明在响应回调内 —— 墙钟兜底读不到它（这正是旧 bug 的成因）');
});

t('probe.getJson：三种超时情形必须真的报三种话（行为级，不只看源码）', async () => {
  // 上面那条是源码守卫（防回退）；这条真起一个本地服务，验证不同实际情形确实分得开。
  // 三种服务端：① 立刻接受连接但永不回响应头 ② 回响应头后永不发 body ③ 发了 body 但不结束
  const net = require('node:net');
  const cases = [
    { name: 'no-headers', handler: () => { /* 什么都不做，连接挂着 */ } },
    { name: 'no-body', handler: (sock) => sock.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n') },
    { name: 'endless', handler: (sock) => { sock.write('HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n'); const iv = setInterval(() => { try { sock.write(' '); } catch (_) { clearInterval(iv); } }, 50); sock.on('close', () => clearInterval(iv)); } },
  ];
  for (const c of cases) {
    const srv = net.createServer((sock) => { sock.on('error', () => {}); c.handler(sock); });
    // eslint-disable-next-line no-await-in-loop
    await new Promise((r) => srv.listen(0, '127.0.0.1', r));
    const port = srv.address().port;
    // eslint-disable-next-line no-await-in-loop
    const res = await probe.getJson('http://127.0.0.1:' + port + '/x', { timeoutMs: 600, proxy: null, noProxy: [] });
    srv.close();
    assert.strictEqual(res.ok, false, c.name + ' 应该判失败');
    assert.ok(/超时/.test(String(res.error)), c.name + ' 应报超时，实际：' + res.error);
    if (c.name === 'no-headers') {
      assert.ok(/连响应头都没收到/.test(res.error),
        'no-headers 情形必须报"连响应头都没收到"，实际：' + res.error);
    } else if (c.name === 'no-body') {
      assert.ok(/一个字节的响应体都没来/.test(res.error),
        'no-body 情形必须报"0 字节"，实际：' + res.error);
    } else {
      assert.ok(/已收到 \d+ 字节但始终读不完/.test(res.error),
        'endless 情形必须报"收到 N 字节但读不完"，实际：' + res.error);
    }
    // 三种情形的前提：都不许出现"没测量就断言"的旧说法
    assert.ok(!/对端持续有数据流入/.test(res.error), '不许出现旧文案，实际：' + res.error);
  }
});

t('providerProtocol 必须委托 wireOfName（不许再内联协议别名表 —— 本轮第 6 处同类漂移）', () => {
  // ⚠ 背景：引擎里"认哪些 protocol 拼法"曾经有**两份实现**：
  //   · wireOfName()       —— 认 9 种（含简写 chat / messages）
  //   · providerProtocol() —— 只认 7 种，**缺 chat / messages**
  // 而 providerProtocol 在路由里**优先级更高**（模型 api → provider.protocol → 跟随客户端）。
  // 后果很隐蔽：用户写 protocol:"chat" 时校验器放行、wireOfName 也认，
  // 但 providerProtocol 返回 null → 被当成"跟随客户端协议" → 可能走错协议且**不报错**。
  //
  // 修法是让 providerProtocol 直接委托 wireOfName（"认哪些拼法"只留一处定义）。
  // 这条测试防止有人再把它内联回去。
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'gateway', 'model-gateway.mjs'), 'utf8');

  const m = src.match(/function providerProtocol\(provider\) \{([\s\S]*?)\n\}/);
  assert.ok(m, '应能找到 providerProtocol 函数体');
  assert.ok(/wireOfName\(/.test(m[1]),
    'providerProtocol 必须调用 wireOfName（否则又是一份独立的别名表）');

  // 别名表只该在 wireOfName 里出现一次。
  // ⚠ 只数**比较形态**（`=== 'openai-completions'`）——
  // 引擎里还有一处是**写入 DSH 配置的值**（write-dsh 的 `wireApi = 'openai-completions'`），
  // 那是合法用法，不该被算成"又内联了一份别名表"（第一版断言就是这么误报的）。
  const cmpHits = (src.match(/=== 'openai-completions'/g) || []).length;
  assert.strictEqual(cmpHits, 1,
    "协议别名的**比较**在引擎里应只出现 1 次（在 wireOfName 里），实际 " + cmpHits + ' 次 —— 说明又有人内联了一份别名表');
});

t('upstreamBase：引擎与 probe 两份实现必须一致（"函数副本"是本轮反复出问题的模式）', () => {
  // ⚠ 这条盯的是**同一份逻辑存在两处实现**。
  //
  // probe.js（主进程用）与 model-gateway.mjs（引擎子进程用）各有一份 upstreamBase。
  // 实测（2026-10-09）：给 Codex 加"不补 /v1"的规则时只改了引擎那份，
  // 于是「测试」按钮把 URL 拼成 /backend-api/codex/v1/responses → 404，
  // 把一家**能用**的供应商报成失败。
  //
  // 这已经是本轮第四次同类漂移（协议白名单 / 凭据免填判断 / auth 白名单 / 本函数）。
  // 引擎那份没导出，无法直接对拍 —— 所以：
  //   ① 功能上钉住 probe 的行为；
  //   ② 源码级断言引擎那份**也**含同一条 codex 规则（防止被单独删掉）。
  const cases = [
    ['https://chatgpt.com/backend-api/codex', 'https://chatgpt.com/backend-api/codex'],   // ★ Codex 不补 /v1
    ['https://a.com', 'https://a.com/v1'],
    ['https://a.com/', 'https://a.com/v1'],
    ['https://a.com/v1', 'https://a.com/v1'],
    ['https://a.com/v2', 'https://a.com/v2'],
    ['https://a.com/v1/chat/completions', 'https://a.com/v1'],
    ['', ''],
  ];
  for (const [input, want] of cases) {
    assert.strictEqual(probe.upstreamBase(input), want,
      'upstreamBase(' + JSON.stringify(input) + ') 应为 ' + JSON.stringify(want));
  }

  // 源码级：两份都必须含 codex 规则
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'gateway', 'model-gateway.mjs'), 'utf8');
  const pSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'probe.js'), 'utf8');
  const GUARD = /\/\\\/codex\$\/i\.test\(b\)/;
  assert.ok(GUARD.test(src), '引擎的 upstreamBase 应含 codex 规则（/\\/codex$/i.test(b)）');
  assert.ok(GUARD.test(pSrc), 'probe 的 upstreamBase 应含 codex 规则');
});
t('probe.hostInList：裸后缀与点前缀都算命中，不误伤同后缀不同域名', () => {
  assert.strictEqual(probe.hostInList('api.cline.bot', ['cline.bot']), true);
  assert.strictEqual(probe.hostInList('api.cline.bot', ['.cline.bot']), true);
  assert.strictEqual(probe.hostInList('notcline.bot', ['cline.bot']), false);
  assert.strictEqual(probe.hostInList('cline.bot.evil.com', ['cline.bot']), false);
});

t('probe.genPathFor：按声明的协议选生成端点（缺省按 OpenAI chat）', () => {
  // 试生成必须打**正确的**端点，否则会把能用的家报成失败。
  assert.strictEqual(probe.genPathFor({ protocol: 'openai-chat' }), '/chat/completions');
  assert.strictEqual(probe.genPathFor({ protocol: 'anthropic-messages' }), '/messages');
  assert.strictEqual(probe.genPathFor({ protocol: 'anthropic' }), '/messages');
  assert.strictEqual(probe.genPathFor({ protocol: 'openai-responses' }), '/responses');
  assert.strictEqual(probe.genPathFor({ protocol: 'responses' }), '/responses');
  assert.strictEqual(probe.genPathFor({}), '/chat/completions');
  assert.strictEqual(probe.genPathFor(null), '/chat/completions');
});

t('probe.extractUpstreamError：把上游错误体抠成一句人话', () => {
  // 这是"凭据为什么被拒"的唯一线索。旧实现只报 HTTP 状态码，
  // 用户看到 403 却不知道是"Key 无效"还是"模型无权"还是"额度用完"。
  assert.strictEqual(
    probe.extractUpstreamError('{"status":403,"title":"Forbidden","detail":"Authorization failed"}'),
    'Forbidden — Authorization failed');
  assert.strictEqual(probe.extractUpstreamError('{"error":{"message":"Invalid API key"}}'), 'Invalid API key');
  assert.strictEqual(probe.extractUpstreamError('{"message":"quota exceeded"}'), 'quota exceeded');
  assert.strictEqual(probe.extractUpstreamError('plain text error'), 'plain text error');
  assert.strictEqual(probe.extractUpstreamError(''), '(上游未给原因)');
  assert.strictEqual(probe.extractUpstreamError(null), '(上游未给原因)');
  // 不要把 title 和 detail 重复输出两遍
  assert.strictEqual(probe.extractUpstreamError('{"title":"A","detail":"A"}'), 'A');
});

t('probe.probeProvider：试生成的模型必须由调用方指定，不能拿目录第一个', () => {
  // ⚠ 这条盯的是一个**已经踩过的坑**：第一版实现拿 `sample[0]`（目录里第一个模型）去试生成，
  // 实测两处假失败 ——
  //   · nvidia：第一个是 `01-ai/yi-large` → 404 `Function … Not found for account`（模型级限制）
  //   · opencode-zen：第一个是 `big-pickle` → 403 `free tier can only be used from within OpenCode`
  //     （而这家的 `space-bunny-free` 实测 200）
  // 那会把"目录能读、凭据没问题"的家报成不可用，**比不测更误导**。
  // 现在：没给 genModel 就**不做**试生成（宁可不测，也不给假结论）。
  return probe.probeProvider(
    { id: 'x', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'sk-a' },
    { proxy: null, noProxy: [], timeoutMs: 300, deepProbe: true },   // 没给 genModel
  ).then((r) => {
    // 连不上时会在目录那一步就提前返回（r.gen 为 undefined）；
    // 连得上但没给 genModel 时 r.gen 为 null。两种都表示"没发起试生成"。
    assert.ok(r.gen === null || r.gen === undefined,
      '没指定 genModel 时不应发起试生成，实际 ' + JSON.stringify(r.gen));
  });
});

t('probe.probeProvider：连不上时如实报错，不编结论', () => {
  // 端口 1 必然连不上。这里只验证"不会抛异常、且错误可读"。
  return probe.probeProvider(
    { id: 'dead', baseURL: 'http://127.0.0.1:1/v1', apiKey: 'sk-a' },
    { proxy: null, noProxy: [], timeoutMs: 800 },
  ).then((r) => {
    assert.strictEqual(r.ok, false, '连不上不该报 ok，实际 ' + r.ok);
    assert.ok(/连不上/.test(r.verdict), '结论应说明连不上，实际：' + r.verdict);
  });
});

/* ==================== gateway-manager：配置校验 ==================== */

const OK_CFG = {
  port: 3091,
  apiKey: 'dsh-gateway-test-0123456789abcdef',
  providers: [{ id: 'a', baseURL: 'https://a.com/v1', apiKey: 'k', models: ['m'] }],
};


t('用量聚合：范围过滤 / 各维度统计 / 缓存命中率 / 明细倒序 / 筛选', () => {
  // ⚠ 这条盯的是「使用记录」页的数据正确性。最容易错的三个点：
  //   ① 两种协议的 input 语义不同（引擎已归一化，聚合**不能**再判协议）；
  //   ② 缓存命中率的分母是「总输入 = 非缓存 + 缓存读 + 缓存写」；
  //   ③ 筛选项要用**未过滤**的全量算，否则选了一个就看不到别的了。
  const fs2 = require('node:fs');
  const os2 = require('node:os');
  const path2 = require('node:path');
  const u = require('../src/usage');
  const tmp = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'usaget-'));
  const dir = path2.join(tmp, 'usage');
  fs2.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const day = (n) => now - n * 86400_000;
  const rows = [
    { ts: day(0), model: 'A', provider: 'p1', endpoint: '/messages', status: 'ok', stream: 1, durMs: 1000, ttfbMs: 500, inTok: 100, outTok: 50, cacheRead: 900, cacheWrite: 0 },
    { ts: day(0) + 1000, model: 'A', provider: 'p1', endpoint: '/messages', status: 'ok', stream: 0, durMs: 2000, ttfbMs: 800, inTok: 200, outTok: 60, cacheRead: 800, cacheWrite: 100 },
    { ts: day(0) + 2000, model: 'B', provider: 'p2', endpoint: '/chat/completions', status: 'fail:400', stream: 0, durMs: 50, ttfbMs: 0, inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0 },
    { ts: day(1), model: 'B', provider: 'p2', endpoint: '/chat/completions', status: 'ok', stream: 1, durMs: 3000, ttfbMs: 1000, inTok: 300, outTok: 70, cacheRead: 0, cacheWrite: 0 },
    { ts: day(1) + 1000, model: 'A', provider: 'p2', endpoint: '/messages', status: 'ok', stream: 0, durMs: 4000, ttfbMs: 0, inTok: 400, outTok: 80, cacheRead: 400, cacheWrite: 0 },
    { ts: day(40), model: 'OLD', provider: 'p9', endpoint: '/messages', status: 'ok', stream: 0, durMs: 1, ttfbMs: 1, inTok: 9999, outTok: 9999, cacheRead: 0, cacheWrite: 0 },
  ];
  const byFile = new Map();
  for (const r of rows) {
    const k = u.dayKey(r.ts);
    if (!byFile.has(k)) byFile.set(k, []);
    byFile.get(k).push(r);
  }
  for (const [k, list] of byFile) {
    fs2.writeFileSync(path2.join(dir, k + '.jsonl'), list.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  }
  // 半截行（引擎正在写）—— 必须被安全跳过，不能让整页算不出来
  fs2.appendFileSync(path2.join(dir, u.dayKey(now) + '.jsonl'), '{"ts":123,"model":"HALF"', 'utf8');

  const r = u.summarize(tmp, { days: 30, detailLimit: 10 });
  assert.strictEqual(r.totalRows, 5, '40 天前的应被排除、半截行应被跳过');
  assert.strictEqual(r.byDay.length, 2, '应分 2 天');
  assert.strictEqual(r.totals.requests, 5);
  assert.strictEqual(r.totals.ok, 4);
  assert.strictEqual(r.totals.fail, 1);
  assert.strictEqual(r.totals.inTok, 1000, '非缓存输入');
  assert.strictEqual(r.totals.outTok, 260);
  assert.strictEqual(r.totals.cacheRead, 2100);
  assert.strictEqual(r.totals.cacheWrite, 100);
  assert.strictEqual(r.totals.totalIn, 3200, '总输入 = 非缓存 + 缓存读 + 缓存写');
  assert.strictEqual(r.totals.totalTok, 3460);
  assert.strictEqual(r.totals.avgDurMs, 2010);
  assert.strictEqual(r.totals.avgTtfbMs, 767, '平均 ttfb 只算有值的（0 不计入）');
  assert.ok(Math.abs(r.totals.cacheHitRate - 2100 / 3200) < 1e-9, '缓存命中率 = 缓存读 / 总输入');
  assert.strictEqual(r.detail.length, 5);
  assert.strictEqual(r.detail[0].model, 'B', '明细应倒序（最近在前）');
  assert.strictEqual(r.byProvider.length, 2, '按供应商维度（本功能额外要求）');
  assert.strictEqual(r.byProvider.find((x) => x.provider === 'p2').fail, 1);

  const r2 = u.summarize(tmp, { days: 30, filter: { provider: 'p2' } });
  assert.strictEqual(r2.totals.requests, 3, '过滤后只算 p2');
  assert.ok(r2.options.providers.includes('p1'), '筛选项要用未过滤全量算（否则选一个就看不到别的）');

  fs2.rmSync(tmp, { recursive: true, force: true });
});

t('usage：模型名归并 —— 历史记录里的**上游 ID** 必须折回逻辑名（同一模型不再被拆成多行）', () => {
  // 现场（2026-10-16 用户报）：使用记录「模型分布」里红框标出多行，其实是同一个模型：
  //   deepseek-v4.1-flash(528) / deepseek/deepseek-v4.1-flash(802) / DeepSeek-V4.1-Flash(113)
  // 三家上游的 `up` 各不相同，但 `as` 都是 deepseek-v4.1-flash。
  // 引擎侧已改为"落盘即归一"，但**已落盘的历史记录改不了** —— 本测试锁住兜底归并。
  // ⚠ fs2 / path2 / u 是上一个测试块里的**局部**变量，这里必须自己 require。
  const fs2 = require('node:fs');
  const os2 = require('node:os');
  const path2 = require('node:path');
  const u = require('../src/usage');
  const tmp = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'usealias-'));
  const dir = path2.join(tmp, 'usage');
  fs2.mkdirSync(dir, { recursive: true });
  const now = Date.now();
  const rows = [
    // 历史形态：记的是上游 ID（provider 字段带得动映射）
    { ts: now - 3000, model: 'deepseek/deepseek-v4.1-flash', provider: 'cc', endpoint: '/messages', status: 'ok', stream: 1, durMs: 10, ttfbMs: 0, inTok: 1, outTok: 1, cacheRead: 0, cacheWrite: 0 },
    { ts: now - 2000, model: 'DeepSeek-V4.1-Flash', provider: 'amd', endpoint: '/messages', status: 'ok', stream: 1, durMs: 10, ttfbMs: 0, inTok: 1, outTok: 1, cacheRead: 0, cacheWrite: 0 },
    { ts: now - 1000, model: 'deepseek-v4.1-flash', provider: 'x666', endpoint: '/messages', status: 'ok', stream: 1, durMs: 10, ttfbMs: 0, inTok: 1, outTok: 1, cacheRead: 0, cacheWrite: 0 },
    // 大小写不同但逻辑名相同（实测 glm-5.3-flash / GLM-5.3-Flash 同时存在）
    { ts: now - 900, model: 'GLM-5.3-Flash', provider: 'h-e.top', endpoint: '/messages', status: 'ok', stream: 1, durMs: 10, ttfbMs: 0, inTok: 1, outTok: 1, cacheRead: 0, cacheWrite: 0 },
    // 已经不在配置里声明过的模型（用户删过供应商）—— **必须原样保留，不许猜**
    { ts: now - 800, model: 'inclusionai/ling-3.1-flash', provider: 'cc', endpoint: '/messages', status: 'ok', stream: 1, durMs: 10, ttfbMs: 0, inTok: 1, outTok: 1, cacheRead: 0, cacheWrite: 0 },
  ];
  fs2.writeFileSync(path2.join(dir, u.dayKey(now) + '.jsonl'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');

  const cfg = {
    providers: [
      { id: 'cc', enabled: true, models: [{ id: 'deepseek/deepseek-v4.1-flash', as: 'deepseek-v4.1-flash' }, 'inclusionai/other'] },
      { id: 'amd', enabled: true, models: [{ id: 'DeepSeek-V4.1-Flash', as: 'deepseek-v4.1-flash' }] },
      { id: 'x666', enabled: true, models: [{ id: 'deepseek-v4.1-flash', as: 'deepseek-v4.1-flash' }] },
      { id: 'h-e.top', enabled: true, models: [{ id: 'GLM-5.3-Flash', as: 'glm-5.3-flash' }] },
    ],
  };
  const modelsMod = require('../src/writers/models');
  const alias = {
    byProvider: modelsMod.buildUpstreamAliasMap(cfg),
    lower: modelsMod.buildLowerIndex(modelsMod.collectModelNames(cfg)),
  };
  const r = u.summarize(tmp, { days: 30, detailLimit: 10, modelAlias: alias });

  const models = r.byModel.map((m) => m.model);
  assert.ok(models.includes('deepseek-v4.1-flash'), '三家上游 ID 必须合成 deepseek-v4.1-flash：' + JSON.stringify(models));
  assert.strictEqual(models.filter((m) => /deepseek/i.test(m)).length, 1,
    '不许再出现第二行 deepseek*：' + JSON.stringify(models));
  assert.strictEqual(r.byModel.find((m) => m.model === 'deepseek-v4.1-flash').requests, 3, '三行合一后请求数应累加');
  assert.ok(models.includes('glm-5.3-flash') && !models.includes('GLM-5.3-Flash'),
    '大小写不同的上游名也要归并：' + JSON.stringify(models));
  assert.ok(models.includes('inclusionai/ling-3.1-flash'),
    '★ 配置里查不到的模型必须原样保留 —— 归并宁可不动也不能猜：' + JSON.stringify(models));

  // 明细同样显示逻辑名，且**上游 ID 与逻辑名不同时**不丢原名。
  // ⚠ 要挑真正有差异的那条：x666 的上游 ID 恰好就等于逻辑名（`deepseek-v4.1-flash`），
  //   对它断言 upstream 存在是错的（本来就没有"原名"可保留）—— 我第一次就这么写错了。
  const dcc = r.detail.find((x) => x.provider === 'cc' && /deepseek/.test(x.model));
  assert.strictEqual(dcc.model, 'deepseek-v4.1-flash', '明细也要显示逻辑名');
  assert.strictEqual(dcc.upstream, 'deepseek/deepseek-v4.1-flash', '上游原名不能丢（放进 upstream 字段）');
  const dx666 = r.detail.find((x) => x.provider === 'x666');
  assert.strictEqual(dx666.upstream, undefined, '上游名与逻辑名相同时不写多余的 upstream 字段');

  // 筛选项也要是归并后的名字（否则下拉框选不到、选了又筛不出）
  assert.ok(r.options.models.includes('deepseek-v4.1-flash'), '筛选项用归并后的名字');
  assert.ok(!r.options.models.includes('DeepSeek-V4.1-Flash'), '筛选项里不该再出现上游 ID');

  // 不带 modelAlias 时必须保持原行为（老调用方不受影响）
  const raw = u.summarize(tmp, { days: 30, detailLimit: 10 });
  assert.strictEqual(raw.byModel.filter((m) => /deepseek/i.test(m.model)).length, 3,
    '不传归并表时保持原样（不该悄悄改变老调用方的结果）');

  fs2.rmSync(tmp, { recursive: true, force: true });
});

t('usage：归并表的构建必须**按供应商**分表（全局表在冲突时结果不确定）', () => {
  const modelsMod = require('../src/writers/models');
  // 同一个上游 ID 在两家映射成不同的逻辑名 —— 全局表只能留一个，结果取决于遍历顺序。
  // 记录里带着 provider 字段，所以按 (provider, up) 查是确定的。
  const cfg = {
    providers: [
      { id: 'p1', models: [{ id: 'X', as: 'A' }] },
      { id: 'p2', models: [{ id: 'X', as: 'B' }] },
    ],
  };
  const byProv = modelsMod.buildUpstreamAliasMap(cfg);
  assert.strictEqual(byProv.get('p1').get('X'), 'A');
  assert.strictEqual(byProv.get('p2').get('X'), 'B', '同一个上游 ID 在不同家必须是不同结果');
});

t('usage：归并必须是**幂等**的（新旧记录混存时不能越归越偏）', () => {
  // 为什么必须单独测这个：引擎改成"落盘即归一"之后，同一个 jsonl 目录里会**同时**存在
  //   旧记录（上游 ID）与新记录（逻辑名）。归并逻辑要能安全地对两者各跑一遍 ——
  //   对已经是逻辑名的那种，再跑一次必须原样返回。
  // 最容易踩的反例：某家同时声明了 `{id:'A', as:'B'}` 与 `{id:'B', as:'C'}` 两条。
  //   若先查别名表而不先判"是否已是逻辑名"，逻辑名 `B` 会被再映射成 `C` ——
  //   同一条记录每跑一次就偏一点。
  const fs2 = require('node:fs');
  const os2 = require('node:os');
  const path2 = require('node:path');
  const u = require('../src/usage');
  const modelsMod = require('../src/writers/models');
  const cfg = {
    providers: [
      { id: 'p1', enabled: true, models: [{ id: 'A', as: 'B' }, { id: 'B', as: 'C' }] },
    ],
  };
  const names = modelsMod.collectModelNames(cfg);
  const alias = {
    byProvider: modelsMod.buildUpstreamAliasMap(cfg),
    lower: modelsMod.buildLowerIndex(names),
    logicalSet: new Set(names),
  };
  const mapOne = (name) => {
    const agg = u.makeAggregator({ days: 30, modelAlias: alias });
    agg.add({ ts: Date.now(), model: name, provider: 'p1', status: 'ok', durMs: 1, inTok: 0, outTok: 0, cacheRead: 0, cacheWrite: 0 });
    return agg.result().byModel[0].model;
  };
  assert.strictEqual(mapOne('A'), 'B', '上游 ID A 应归并到逻辑名 B');
  assert.strictEqual(mapOne('B'), 'B', '★ B 已是逻辑名，再映射一次必须还是 B（不能变成 C）');
  assert.strictEqual(mapOne('C'), 'C', 'C 已是逻辑名，原样返回');
  // 连跑两轮（模拟同一目录被反复聚合）结果不得变化
  let cur = 'A';
  for (let i = 0; i < 5; i++) cur = mapOne(cur);
  assert.strictEqual(cur, 'B', '反复归并必须收敛到 B，实际 ' + cur);
});

t('validateConfigText：合法配置通过', () => {
  const r = validateConfigText(JSON.stringify(OK_CFG));
  assert.strictEqual(r.ok, true, r.error);
});

t('validateConfigText：protocol 白名单必须与引擎的 wireOfName() 逐字对齐', () => {
  // ⚠ 这条盯的是"两个地方各写一份规则"的漂移。
  //
  // 实测（2026-10-09）：Codex 订阅预设填 `openai-responses` 时保存失败，报
  // 「protocol 非法（可选：openai-chat / anthropic-messages）」——
  // 而引擎的 `wireOfName()` **本来就认**这个拼法（还有 `responses` / `chat` / `messages`）。
  // 也就是说：用户写出引擎完全支持的协议，却被校验器挡在门外。
  //
  // 这里把引擎认的**全部 9 个拼法**钉住 —— 任何一处漏掉都会让对应的配置无法保存。
  const withProto = (proto) => {
    const c = JSON.parse(JSON.stringify(OK_CFG));
    c.providers[0].protocol = proto;
    return validateConfigText(JSON.stringify(c));
  };
  for (const p of ['openai-chat', 'openai-completions', 'openai', 'chat',
    'anthropic', 'anthropic-messages', 'messages', 'openai-responses', 'responses']) {
    assert.strictEqual(withProto(p).ok, true, '引擎认的拼法 ' + p + ' 不该被校验器拒绝：' + withProto(p).error);
  }
  // 大小写/空白要归一（引擎用 toLowerCase().trim()）
  assert.strictEqual(withProto('  OpenAI-Responses  ').ok, true, '大小写与空白应归一');
  // 真不认识的仍要拒绝 —— 否则拼错协议会静默退回透传，客户端拿到形状不对的响应
  for (const p of ['gemini', 'garbage', 'openai-response']) {
    assert.strictEqual(withProto(p).ok, false, '不认识的协议 ' + p + ' 应被拒绝');
  }
});


t('auth 白名单：凭据免填的鉴权方式必须在**四处**同步（同类漂移已发生 3 次）', () => {
  // ⚠ 这条盯的是一组"必须到处同步"的值，它们分散在四个模块里：
  //   ① src/gateway-manager.js  KNOWN_AUTH           —— 配置校验
  //   ② src/datadir.js          凭据判定             —— 决定配置算不算"示例"（漏了会被覆盖 = 数据丢失）
  //   ③ src/gateway/model-gateway.mjs  providerHasCredential() —— 引擎放行
  //   ④ renderer/js/providers.js CREDENTIAL_FREE_AUTH —— 面板不强制填 Key
  //
  // 实测（2026-10-09）：加 codex 时**漏了三处**，用户依次撞上：
  //   「protocol 非法」→「请至少填一把 API Key」→「auth 非法（当前支持：workbuddy）」
  // 每撞一次才改一处 —— 这条测试把"漏改"变成一次红灯，而不是三轮用户反馈。
  const { validateConfigText } = require('../src/gateway-manager');
  const datadir = require('../src/datadir');

  // ① 配置校验：两个值都必须通过
  for (const auth of ['workbuddy', 'codex']) {
    const c = JSON.parse(JSON.stringify(OK_CFG));
    c.providers[0].auth = auth;
    delete c.providers[0].apiKey;          // 凭据免填 → 不该要 Key
    delete c.providers[0].apiKeys;
    const r = validateConfigText(JSON.stringify(c));
    assert.strictEqual(r.ok, true, 'auth=' + auth + ' 应通过校验：' + r.error);
  }
  // 不认识的仍要拒绝
  {
    const c = JSON.parse(JSON.stringify(OK_CFG));
    c.providers[0].auth = 'garbage';
    assert.strictEqual(validateConfigText(JSON.stringify(c)).ok, false, '不认识的 auth 应被拒绝');
  }

  // ② datadir：这两个值都要被判为"有凭据"（否则配置会被当成示例占位而**被覆盖**）
  //    isPlaceholderConfig 是内部函数，用它的导出入口间接验证：一个只含 codex 供应商的
  //    配置**不该**被判为占位。
  // ⚠ 传**字符串**（该函数的入参是 JSON 文本，不是对象 —— 传对象会被 JSON.parse 抛错、
  // 走 catch 分支返回 true，看起来"判为占位"而其实是调用方式错了）。
  const codexCfgText = JSON.stringify({
    providers: [{
      id: 'codex-sub', baseURL: 'https://chatgpt.com/backend-api/codex',
      auth: 'codex', protocol: 'openai-responses', models: ['gpt-5.6-luna'],
    }],
  });
  if (typeof datadir.isPlaceholderConfig === 'function') {
    assert.strictEqual(datadir.isPlaceholderConfig(codexCfgText), false,
      'codex 供应商是合法配置，不该被判为示例占位（判为占位会导致配置被覆盖）');
  }
});
t('validateConfigText：apiKey 占位值/过短被拦（否则运行时全 401）', () => {
  const a = JSON.parse(JSON.stringify(OK_CFG)); a.apiKey = 'dsh-gateway-change-me';
  assert.strictEqual(validateConfigText(JSON.stringify(a)).ok, false);
  const b = JSON.parse(JSON.stringify(OK_CFG)); b.apiKey = 'short';
  assert.strictEqual(validateConfigText(JSON.stringify(b)).ok, false);
});

t('validateConfigText：供应商 id 重复被拦（熔断/目录状态会串味）', () => {
  const c = JSON.parse(JSON.stringify(OK_CFG));
  c.providers.push({ id: 'a', baseURL: 'https://b.com/v1', apiKey: 'k' });
  assert.strictEqual(validateConfigText(JSON.stringify(c)).ok, false);
});

t('validateConfigText：baseURL 缺 scheme 被拦（否则恒 503 且难与 key 错区分）', () => {
  const c = JSON.parse(JSON.stringify(OK_CFG));
  c.providers[0].baseURL = 'api.example.com/v1';
  assert.strictEqual(validateConfigText(JSON.stringify(c)).ok, false);
});

t('validateConfigText：enabled 是字符串 "false" 被拦（运行期会当成启用）', () => {
  const c = JSON.parse(JSON.stringify(OK_CFG));
  c.providers[0].enabled = 'false';
  assert.strictEqual(validateConfigText(JSON.stringify(c)).ok, false);
});

t('validateConfigText：本程序新增——routing / clientProfile / proxy 也要校验', () => {
  const a = JSON.parse(JSON.stringify(OK_CFG)); a.routing = 'roundrobin';
  assert.strictEqual(validateConfigText(JSON.stringify(a)).ok, false, 'routing 拼错应拦');
  const b = JSON.parse(JSON.stringify(OK_CFG)); b.clientProfile = 'claud';   // 少个 e
  assert.strictEqual(validateConfigText(JSON.stringify(b)).ok, false, 'clientProfile 拼错应拦');
  const c = JSON.parse(JSON.stringify(OK_CFG)); c.proxy = { enabled: true, url: '127.0.0.1:7890' };
  assert.strictEqual(validateConfigText(JSON.stringify(c)).ok, false, '代理地址缺 scheme 应拦');
  const d = JSON.parse(JSON.stringify(OK_CFG)); d.proxy = { enabled: true, url: 'http://127.0.0.1:7890' };
  assert.strictEqual(validateConfigText(JSON.stringify(d)).ok, true, validateConfigText(JSON.stringify(d)).error);
});

t('validateConfigText：正常取值一律放行（别把合法配置误拒）', () => {
  const c = JSON.parse(JSON.stringify(OK_CFG));
  c.routing = 'round-robin';
  c.clientProfile = 'cline';
  c.providers[0].quirks = ['force-stream', 'drop-thinking'];
  c.providers[0].protocol = 'openai-chat';
  c.providers[0].clientProfile = 'claude';
  c.providers[0].timeoutMs = 20000;
  c.providers[0].models = [{ id: 'u', as: 'l', vision: true, contextWindow: 1000, maxTokens: 100 }];
  const r = validateConfigText(JSON.stringify(c));
  assert.strictEqual(r.ok, true, r.error);
});

/* ==================== settings ==================== */

t('Settings：类型不符的补丁被忽略（字符串 "false" 不会反转布尔语义）', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'st-'));
  const s = new Settings(dir, () => {});
  s.save({ minimizeToTray: 'false' });
  assert.strictEqual(s.get('minimizeToTray'), true, '类型不符应被忽略，保持原值');
  s.save({ minimizeToTray: false });
  assert.strictEqual(s.get('minimizeToTray'), false);
});

t('Settings：坏 JSON 不阻断启动，改用默认值并留 .bak-broken', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'st2-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), '{broken', 'utf8');
  const s = new Settings(dir, () => {});
  assert.strictEqual(s.get('autoStartGateway'), true, '应回落默认值');
  assert.ok(fs.existsSync(path.join(dir, 'settings.json.bak-broken')));
});

/* ==================== logger / crash-report / winutil ==================== */

t('logger.maskSecrets：常见密钥前缀与裸 Bearer 都被打码', () => {
  const s = logger.maskSecrets('k=sk-abcdefghijklmnop t=nvapi-abcdefghijkl b=Bearer abcdefghijklmnop');
  assert.ok(!s.includes('sk-abcdefghijklmnop'));
  assert.ok(!s.includes('nvapi-abcdefghijkl'));
  assert.ok(!/Bearer abcdefghijklmnop/.test(s));
});

t('logger：写入与读取（含时区戳）', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'log-'));
  const lg = new logger.Logger(dir);
  process.env.LLM_GATEWAY_QUIET = '1';
  lg.info('hello');
  const tail = lg.tail();
  assert.ok(tail.includes('hello'));
  assert.ok(/UTC[+-]\d{2}:\d{2}/.test(tail), '日志必须带时区偏移');
  delete process.env.LLM_GATEWAY_QUIET;
});

t('crash-report：密钥字段被打码', () => {
  const cr = new crashReport.CrashReport(fs.mkdtempSync(path.join(tmp, 'cr-')), () => {});
  const p = cr.record('gateway', null, {
    phase: 'test',
    context: { exitCode: 1 },
    config: { apiKey: 'dsh-gateway-' + 'z'.repeat(30), providers: [{ id: 'a', apiKey: 'sk-' + 'y'.repeat(40) }] },
  });
  assert.ok(p && fs.existsSync(p));
  const saved = fs.readFileSync(p, 'utf8');
  assert.ok(!saved.includes('z'.repeat(30)), '统一 Key 不得落盘');
  assert.ok(!saved.includes('y'.repeat(40)), '供应商 Key 不得落盘');
  assert.ok(saved.includes('exitCode'), '非敏感上下文要保留');
});

/* ==================== 模型元数据与自动映射（一键获取模型） ==================== */

t('自动映射：去掉厂商前缀、保留 :free 这类有语义的后缀', () => {
  // 用户明确举的例子
  assert.strictEqual(modelMeta.autoMapName('deepseek-ai/deepseek-v4.1-flash'), 'deepseek-v4.1-flash');
  assert.strictEqual(modelMeta.autoMapName('z-ai/glm-5.3-flash'), 'glm-5.3-flash');
  // `:free` 决定走免费池还是付费池，**不能**去掉
  assert.strictEqual(modelMeta.autoMapName('google/gemma-4-26b-a4b-it:free'), 'gemma-4-26b-a4b-it:free');
  assert.strictEqual(modelMeta.autoMapName('nex-agi/nex-n2.5-pro:free'), 'nex-n2.5-pro:free');
  // 没有前缀 → 原样
  assert.strictEqual(modelMeta.autoMapName('Qwen3.8-Flash-Next'), 'Qwen3.8-Flash-Next');
  // 边界
  assert.strictEqual(modelMeta.autoMapName('/leading'), '/leading');
  assert.strictEqual(modelMeta.autoMapName('trailing/'), 'trailing/');
  assert.strictEqual(modelMeta.autoMapName(''), '');
  assert.strictEqual(modelMeta.autoMapName(null), '');
});

t('一键获取：上游只给 id 时靠已知表补参数；补不到就**留空**，绝不编一个数', () => {
  const r = modelMeta.enrichAll([
    { id: 'deepseek-ai/deepseek-v4.1-flash' },
    { id: 'brand-new-model-2099' },
  ]);
  const a = r.models.find((m) => m.id === 'deepseek-ai/deepseek-v4.1-flash');
  assert.strictEqual(a.as, 'deepseek-v4.1-flash');
  assert.strictEqual(a.contextWindow, 1048576, '已知表里有的应填上');
  assert.strictEqual(a.vision, true);

  const b = r.models.find((m) => m.id === 'brand-new-model-2099');
  assert.strictEqual(b.contextWindow, undefined, '不知道就必须留空 —— 虚报上下文会让客户端真的按那个数字发包');
  assert.strictEqual(b.maxTokens, undefined);
  assert.strictEqual(b.timeoutMs, undefined, '超时只能实测，不能猜');
  assert.deepStrictEqual(r.unknown, ['brand-new-model-2099'], '拿到不到参数的要在 unknown 里列出，界面据此提示用户');
});

t('一键获取：上游给了参数时**以上游为准**（即使与已知表不同）', () => {
  const r = modelMeta.enrichAll([{
    id: 'x/y',
    context_length: 32000,
    architecture: { input_modalities: ['text', 'image'] },
    top_provider: { max_completion_tokens: 4096 },
  }]);
  const m = r.models[0];
  assert.strictEqual(m.contextWindow, 32000);
  assert.strictEqual(m.maxTokens, 4096);
  assert.strictEqual(m.vision, true);
  // 已知表里 deepseek 是 1048576，上游说 65536 时要听上游的
  const r2 = modelMeta.enrichAll([{ id: 'deepseek-ai/deepseek-v4.1-flash', context_length: 65536 }]);
  assert.strictEqual(r2.models[0].contextWindow, 65536, '上游明说的值优先于内置表');
});

t('一键获取：各种中转的 /models 形态都要能解析', () => {
  // new-api/one-api：只有 id，什么都挖不到（也不该编）
  const bare = modelMeta.parseUpstreamMeta({ id: 'a', object: 'model', created: 1, owned_by: 'x' });
  assert.deepStrictEqual(bare, {}, '挖不到就该返回空对象，而不是填默认值');
  // 直接给 context_length / vision
  assert.strictEqual(modelMeta.parseUpstreamMeta({ id: 'a', context_length: 1000 }).contextWindow, 1000);
  assert.strictEqual(modelMeta.parseUpstreamMeta({ id: 'a', vision: true }).vision, true);
  // 塞在 metadata / limits 里
  assert.strictEqual(modelMeta.parseUpstreamMeta({ id: 'a', metadata: { context_window: 2000 } }).contextWindow, 2000);
  assert.strictEqual(modelMeta.parseUpstreamMeta({ id: 'a', limits: { max_output_tokens: 300 } }).maxTokens, 300);
  // 非法值不能当数字用
  assert.strictEqual(modelMeta.parseUpstreamMeta({ id: 'a', context_length: 0 }).contextWindow, undefined);
  assert.strictEqual(modelMeta.parseUpstreamMeta({ id: 'a', context_length: 'abc' }).contextWindow, undefined);
  assert.strictEqual(modelMeta.parseUpstreamMeta({ id: 'a', context_length: -5 }).contextWindow, undefined);
  assert.deepStrictEqual(modelMeta.parseUpstreamMeta(null), {});
  // 名字归一化：日期后缀 / :latest 都应被抹掉后再查表
  assert.strictEqual(modelMeta.normalizeModelName('vendor/gpt-4o-20240806'), 'gpt-4o');
  assert.strictEqual(modelMeta.normalizeModelName('vendor/GPT-4O:latest'), 'gpt-4o');
});

t('一键获取：同批里短名撞车必须能被检出（否则客户端会把两个模型当成同一个）', () => {
  const r = modelMeta.enrichAll([{ id: 'vendor-a/foo' }, { id: 'vendor-b/foo' }]);
  const names = r.models.map((m) => m.as || m.id);
  assert.deepStrictEqual(names, ['foo', 'foo'], '两个不同上游确实会映射成同一个短名');
  // 界面据此提示用户；这里只断言"确实会撞"，防止有人误以为去前缀总是安全的
  const dup = new Set(names).size !== names.length;
  assert.strictEqual(dup, true);
});

t('一键获取：重复的上游 ID 要去重', () => {
  const r = modelMeta.enrichAll([{ id: 'a/b' }, { id: 'a/b' }, { id: 'c/d' }]);
  assert.strictEqual(r.models.length, 2);
});

t('配置校验：逐模型 timeoutMs 必须是正数且有下限', () => {
  const base = { port: 3091, apiKey: 'lgw-' + 'a'.repeat(40), providers: [{ id: 'p1', baseURL: 'https://a.com/v1', apiKey: 'k' }] };
  const withTmo = (v) => validateConfigText(JSON.stringify(Object.assign({}, base, {
    providers: [{ id: 'p1', baseURL: 'https://a.com/v1', apiKey: 'k', models: [{ id: 'm1', timeoutMs: v }] }],
  })));
  assert.strictEqual(withTmo(20000).ok, true, '正数应放行');
  assert.strictEqual(withTmo(0).ok, false, '0 会被运行期判假、静默回落到供应商级 —— 必须拦下');
  assert.strictEqual(withTmo(-1).ok, false);
  assert.strictEqual(withTmo('abc').ok, false);
  assert.strictEqual(withTmo(500).ok, false, '小于 1 秒的超时没有意义，应拦下并说明');
  assert.strictEqual(validateConfigText(JSON.stringify(Object.assign({}, base, {
    providers: [{ id: 'p1', baseURL: 'https://a.com/v1', apiKey: 'k', models: ['m1'] }],
  }))).ok, true, '字符串形态的模型条目不该被这条校验误伤');
});

t('模型条目：逐模型 timeoutMs 必须被 writers 原样透出（否则一键写入会丢）', () => {
  const cfg = { providers: [{ id: 'p', models: [{ id: 'a/b', as: 'b', timeoutMs: 20000, vision: true }] }] };
  const e = models.modelEntries(cfg.providers[0]);
  assert.strictEqual(e.length, 1);
  assert.strictEqual(e[0].timeoutMs, 20000, 'timeoutMs 必须与 contextWindow/maxTokens 一样被带出');
  assert.strictEqual(e[0].vision, true);
});

/* ==================== IPC 兜底（结构性保障） ==================== */

t('主进程：所有 IPC handler 都必须走兜底包装（不许有裸的 ipcMain.handle）', () => {
  // 为什么钉这条：21 个 handler 里曾有 12 个没有 try/catch，任何一个抛出都会让
  // `ipcRenderer.invoke` 的 promise reject，渲染层那句 await 直接抛 ——
  // 用户看到的是"点了没反应"，没有任何提示。这是结构性修复，必须防止有人再加裸 handler。
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const raw = src.match(/ipcMain\.handle\(/g) || [];
  assert.strictEqual(raw.length, 1,
    'main.js 里应当**只有**兜底包装内部那一处 ipcMain.handle，实际有 ' + raw.length + ' 处');
  const regs = src.match(/^\s+handle\('([^']+)'/gm) || [];
  assert.ok(regs.length >= 20, '应注册 20+ 个通道，实际 ' + regs.length);
});

t('主进程：兜底包装在 handler 抛出时返回 {ok:false,error}；对快照类通道返回 null', () => {
  // 把 main.js 里的 handle 定义抠出来，用一个假 ipcMain 跑一遍。
  // （main.js 本身需要 Electron，不能直接 require；但这段逻辑是纯函数。）
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const start = src.indexOf('const PLAIN_CHANNELS = new Set([');
  assert.ok(start > 0, '应能找到 PLAIN_CHANNELS');
  const end = src.indexOf('\n  handle(\'app:state\'', start);
  assert.ok(end > start, '应能找到兜底包装定义的结尾');
  const helperSrc = src.slice(start, end);

  const registered = new Map();
  const fakeIpc = { handle: (ch, fn) => registered.set(ch, fn) };
  const logs = [];
  const fakeLogger = { error: (m) => logs.push(m) };
  // eslint-disable-next-line no-new-func
  const build = new Function('ipcMain', 'logger', helperSrc + '\nreturn handle;');
  const handle = build(fakeIpc, fakeLogger);

  handle('gw:thing', () => { throw new Error('上游数据畸形'); });
  handle('app:state', () => { throw new Error('快照炸了'); });
  handle('gw:ok', () => ({ ok: true, value: 1 }));

  return Promise.all([
    registered.get('gw:thing')({}).then((r) => {
      assert.deepStrictEqual(r, { ok: false, error: '内部错误（gw:thing）：上游数据畸形' },
        '普通通道抛出时应回 {ok:false,error}，而不是让 IPC reject');
    }),
    registered.get('app:state')({}).then((r) => {
      assert.strictEqual(r, null, '快照类通道抛出时应回 null（渲染层已能容忍）');
    }),
    registered.get('gw:ok')({}).then((r) => {
      assert.deepStrictEqual(r, { ok: true, value: 1 }, '正常返回值不得被包装改变');
    }),
  ]).then(() => {
    assert.ok(logs.length === 2, '每次抛出都要记日志（app.log 里必须留线索）：' + JSON.stringify(logs));
    assert.ok(/gw:thing/.test(logs[0]) && /上游数据畸形/.test(logs[0]), '日志要带通道名与原因');
  });
});

t('winutil.prependPath：就地更新既有键，绝不新建大小写不同的重复键', () => {
  const env = { Path: 'C:\\Windows\\system32' };
  const key = winutil.prependPath(env, ['D:\\app']);
  assert.strictEqual(key, 'Path', '应命中既有的 Path 键');
  assert.strictEqual(Object.keys(env).filter((k) => k.toLowerCase() === 'path').length, 1, '只能有一个 path 键');
  assert.ok(env.Path.startsWith('D:\\app'));
  assert.ok(env.Path.includes('system32'), '原值必须保留');

  const env2 = {};
  assert.strictEqual(winutil.prependPath(env2, ['X']), 'PATH');
  assert.strictEqual(env2.PATH, 'X');
});

/* ==================== 代理字符串解析（实测踩过的三种误解析） ==================== */

const { normalizeProxyUrl, pickProxyFromRegistry } = require('../src/gateway-manager');

t('代理解析：注册表串必须按协议键取值（旧实现会把 https/socks/ftp 条目当 http 用）', () => {
  // 旧实现 `split(';')[0].split('=').pop()` 会拿第一段，于是：
  assert.strictEqual(pickProxyFromRegistry('https=127.0.0.1:7891;http=127.0.0.1:7890'), '127.0.0.1:7890',
    '有 http= 时必须优先取它，而不是第一个条目');
  assert.strictEqual(pickProxyFromRegistry('ftp=10.0.0.1:21;http=10.0.0.2:8080'), '10.0.0.2:8080',
    '不得把 FTP 代理当 HTTP 代理');
  assert.strictEqual(pickProxyFromRegistry('socks=127.0.0.1:1080'), '', '只认 http/https 键');
  assert.strictEqual(pickProxyFromRegistry('127.0.0.1:7890'), '127.0.0.1:7890', '裸 host:port 原样返回');
  // 密码里含 `=` 时不得在第一个 = 处截断
  assert.strictEqual(pickProxyFromRegistry('http=http://user:pa=ss@proxy.corp:8080'), 'http://user:pa=ss@proxy.corp:8080');
  assert.strictEqual(pickProxyFromRegistry(''), '');
});

t('代理解析：normalizeProxyUrl 补 scheme，已有 scheme 不动', () => {
  assert.strictEqual(normalizeProxyUrl('127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.strictEqual(normalizeProxyUrl('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.strictEqual(normalizeProxyUrl('  https://p:8443  '), 'https://p:8443');
  assert.strictEqual(normalizeProxyUrl(''), '');
  assert.strictEqual(normalizeProxyUrl(null), '');
});

t('校验：https:// 代理必须被拒（本程序的代理通道是明文 CONNECT，填了永远不可用）', () => {
  const base = { port: 3091, apiKey: 'dsh-gateway-test-0123456789abcdef', providers: [{ id: 'a', baseURL: 'https://a.com/v1', apiKey: 'k' }] };
  const r = validateConfigText(JSON.stringify(Object.assign({}, base, { proxy: { enabled: true, url: 'https://proxy.corp:8443' } })));
  assert.strictEqual(r.ok, false);
  assert.ok(/https/.test(r.error), '错误信息要说明原因：' + r.error);
  const ok = validateConfigText(JSON.stringify(Object.assign({}, base, { proxy: { enabled: true, url: 'http://127.0.0.1:7890' } })));
  assert.strictEqual(ok.ok, true, ok.error);
});

t('设置：__proto__ / constructor / prototype 之类的键不得被**写入**设置对象', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'proto-'));
  fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({
    minimizeToTray: false, myOwnKey: 'keep-me', constructor: 'INJECTED-CTOR', prototype: 'INJECTED-PROTO',
  }), 'utf8');
  const s = new Settings(dir, () => {});
  assert.strictEqual(s.get('minimizeToTray'), false);
  assert.strictEqual(s.get('myOwnKey'), 'keep-me', '用户手写的普通未知键要保留');
  // 注意：`s.get('constructor')` 走原型链本来就会取到 Object 的构造函数，
  // 所以这里要断言的是"**自有属性**里没有它"，而不是 `get()` 返回 undefined。
  const own = (k) => Object.prototype.hasOwnProperty.call(s.data, k);
  assert.strictEqual(own('constructor'), false, 'constructor 不得被写进自有属性');
  assert.strictEqual(own('prototype'), false, 'prototype 不得被写进自有属性');
  assert.strictEqual(own('__proto__'), false, '__proto__ 不得被写进自有属性');
  assert.strictEqual(({}).polluted, undefined, '不得污染 Object.prototype');
  // 落盘的快照里也不该出现这些注入值
  const dumped = JSON.stringify(s.snapshot());
  assert.ok(!dumped.includes('INJECTED-CTOR') && !dumped.includes('INJECTED-PROTO'), '注入值不得进入快照：' + dumped);
});

/* ==================== 综合：模型清单与引擎写入一致 ==================== */

t('综合：models.collectModelNames 与引擎 --write-dsh 写进 dsh 的模型清单一致', () => {
  const { spawnSync } = require('child_process');
  const dir = fs.mkdtempSync(path.join(tmp, 'parity-'));
  const cfgPath = path.join(dir, 'gateway.config.json');
  const setPath = path.join(dir, 'settings.yaml');
  const cfg = JSON.parse(JSON.stringify(SAMPLE_CFG));
  cfg.providers.forEach((p) => { p.enabled = true; });
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
  const r = spawnSync(process.execPath, [
    path.join(__dirname, '..', 'src', 'gateway', 'model-gateway.mjs'),
    '--write-dsh', '--config', cfgPath, '--settings', setPath,
    '--credentials', path.join(dir, 'c.yaml'), '--port', '3099',
  ], { encoding: 'utf8', windowsHide: true, timeout: 60000 });
  assert.strictEqual(r.status, 0, 'write-dsh 应成功：' + (r.stderr || r.stdout));
  const written = fs.readFileSync(setPath, 'utf8');
  const mine = models.collectModelNames(cfg);
  for (const m of mine) {
    assert.ok(written.includes(`- id: '${m}'`), `引擎写入里应含模型 ${m}`);
  }
  // 反向：引擎写入的模型条数应与我们算的一致（防止我们漏掉或多算）
  const engineIds = (written.match(/^ {8}- id: '(.*)'$/gm) || []).map((l) => l.replace(/^ {8}- id: '(.*)'$/, '$1'));
  assert.deepStrictEqual(engineIds, mine, '两边模型清单必须完全一致');
});

t('模型元数据：数值字段必须**类型严格 + 有上界**（旧实现放行 1e308 → 请求 1ms 被 abort）', () => {
  const meta = require('../src/model-meta');
  // 类型严格：Number(true)=1、Number([5])=5、Number('0x10')=16 都是 JS 的隐式转换陷阱
  assert.strictEqual(meta.enrichModel({ id: 'a/b', context_length: true }).contextWindow, undefined, 'true 不该变成 1');
  assert.strictEqual(meta.enrichModel({ id: 'a/b', context_length: [5] }).contextWindow, undefined, '[5] 不该变成 5');
  assert.strictEqual(meta.enrichModel({ id: 'a/b', context_length: '0x10' }).contextWindow, undefined, '0x10 不该变成 16');
  assert.strictEqual(meta.enrichModel({ id: 'a/b', context_length: -1 }).contextWindow, undefined);
  assert.strictEqual(meta.enrichModel({ id: 'a/b', context_length: Infinity }).contextWindow, undefined);

  // 上界：setTimeout 的上限是 2^31-1，超过会被 Node 悄悄改成 **1ms**
  // （TimeoutOverflowWarning）。实测 timeoutMs=1e308 时该模型每个请求都在 ~5ms 内被 abort，
  // 而 AbortError 不重试 → 反复失败最终把整家供应商熔断。
  assert.strictEqual(meta.enrichModel({ id: 'a/b', timeout_ms: 1e308 }).timeoutMs, 600000);
  assert.strictEqual(meta.enrichModel({ id: 'a/b', timeout_ms: 2147483648 }).timeoutMs, 600000);
  assert.strictEqual(meta.enrichModel({ id: 'a/b', timeout_ms: 30000 }).timeoutMs, 30000);
  assert.strictEqual(meta.enrichModel({ id: 'a/b', context_length: 1e308 }).contextWindow, 10000000);
  assert.strictEqual(meta.enrichModel({ id: 'a/b', context_length: 131072 }).contextWindow, 131072);
});

t('模型元数据：_src / _matchedBy 必须**可枚举**，否则过不了 Electron IPC', () => {
  const meta = require('../src/model-meta');
  const e = meta.enrichModel({ id: 'z-ai/glm-5.3-flash' });
  // 旧实现用 defineProperty(..., {enumerable:false})，而 IPC 走结构化克隆 ——
  // 不可枚举属性直接丢掉，于是界面上的「参数来源」提示在生产里**恒为空**。
  // 测试没抓到是因为原来的渲染层测试在同一进程里直调 enrichAll，从不跨 IPC。
  assert.ok(JSON.stringify(e).includes('"_src"'), '_src 必须能被 JSON 序列化');
  assert.notStrictEqual(structuredClone(e)._src, undefined, '_src 必须能过 structuredClone（≈IPC）');
  assert.deepStrictEqual(structuredClone(e)._src, e._src);
});

t('模型元数据：前缀命中要标成"按同族推测"，与精确命中区分开', () => {
  const meta = require('../src/model-meta');
  assert.strictEqual(meta.enrichModel({ id: 'z-ai/glm-5.3-flash' })._src.contextWindow, '已知表');
  assert.strictEqual(meta.enrichModel({ id: 'gpt-5.5-turbo' })._src.contextWindow, '已知表·按同族推测');
  assert.strictEqual(meta.enrichModel({ id: 'x/glm-5.3-flash', context_length: 999 })._src.contextWindow, '上游');
});

t('模型元数据：autoMapName 不得产出会写进配置的垃圾逻辑名', () => {
  const meta = require('../src/model-meta');
  // 这些结果会被**真的写进客户端配置**当逻辑模型名
  assert.strictEqual(meta.autoMapName('a//b'), 'a//b', '不能产出 /b');
  assert.strictEqual(meta.autoMapName('../../etc/passwd'), '../../etc/passwd', '不能产出 ../etc/passwd');
  assert.strictEqual(meta.autoMapName('.../...'), '.../...', '不能产出 ...');
  assert.strictEqual(meta.autoMapName('a/b/c'), 'a/b/c', '仍含分隔符则原样');
  // 正常情形不受影响
  assert.strictEqual(meta.autoMapName('deepseek-ai/deepseek-v4.1-flash'), 'deepseek-v4.1-flash');
  assert.strictEqual(meta.autoMapName('google/gemma-4-26b-a4b-it:free'), 'gemma-4-26b-a4b-it:free');
  assert.strictEqual(meta.autoMapName('Qwen3.8-Flash-Next'), 'Qwen3.8-Flash-Next');
});

t('配置校验：timeoutMs / contextWindow / maxTokens 必须有上界（下溢成 1ms = 让这家彻底不可用）', () => {
  const { validateConfigText } = require('../src/gateway-manager');
  const mk = (modelExtra, provExtra) => JSON.stringify({
    port: 3091,
    apiKey: 'lgw-' + 'a'.repeat(40),
    providers: [Object.assign({
      id: 'p', baseURL: 'https://a.com/v1', apiKey: 'k',
      models: [Object.assign({ id: 'm1' }, modelExtra)],
    }, provExtra || {})],
  });
  assert.strictEqual(validateConfigText(mk({ timeoutMs: 1e308 })).ok, false, '1e308 必须被拒');
  assert.strictEqual(validateConfigText(mk({ timeoutMs: 2147483648 })).ok, false, '2^31 必须被拒');
  assert.strictEqual(validateConfigText(mk({ timeoutMs: 600000 })).ok, true, '10 分钟应通过');
  assert.strictEqual(validateConfigText(mk({ timeoutMs: 20000 })).ok, true);
  assert.strictEqual(validateConfigText(mk({ timeoutMs: 999 })).ok, false, '太小要拒（会静默回落）');
  assert.strictEqual(validateConfigText(mk({ contextWindow: 1e308 })).ok, false);
  assert.strictEqual(validateConfigText(mk({}, { timeoutMs: 1e308 })).ok, false, '供应商级同样有上界');
  assert.strictEqual(validateConfigText(mk({}, { timeoutMs: 25000 })).ok, true);
});

t('日志着色：中文关键词必须能命中（`\\b` 对 CJK 不成立，旧实现全是死分支）', () => {
  // logs.js 是渲染层脚本，用一个最小沙箱加载它，只取 logLineClass
  const vm = require('vm');
  const logsSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'js', 'logs.js'), 'utf8');
  const sb = {
    console, JSON, String, Number, Math, RegExp, Array, Object, Date,
    document: { querySelector: () => null, querySelectorAll: () => [], createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, addEventListener() {}, appendChild() {} }) },
    LG: { renders: {}, state: null, activeView: 'logs' }, $: () => null, $$: () => [], esc: (s) => String(s), toast: () => {},
  };
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(logsSrc, sb, { filename: 'logs.js' });
  // 这些行都取自引擎真实会写出的内容
  assert.strictEqual(sb.logLineClass('[route] m: 1 个候选｜p=models-declared'), 'ok');
  assert.strictEqual(sb.logLineClass('[call] m all-providers status=ok dur=1330ms'), 'ok');
  assert.strictEqual(sb.logLineClass('breaker OPEN: amd 失败（network），熔断 3 分钟'), 'err', '中文"失败/熔断"必须标红');
  assert.strictEqual(sb.logLineClass('upstream p1 去 thinking 重试失败: x'), 'err');
  assert.strictEqual(sb.logLineClass('ReferenceError: dup is not defined (providers.js:382)'), 'err', 'ReferenceError 里的 Error 也要命中');
  assert.strictEqual(sb.logLineClass('provider p1: 2 个账户全部冷却中 → 交给下一家'), 'warn', '中文"冷却"必须标黄');
  assert.strictEqual(sb.logLineClass('upstream p1 HTTP 429: rate limited'), 'warn');
  assert.strictEqual(sb.logLineClass('[write-dsh] 已写入 settings.yaml'), 'hl');
  assert.strictEqual(sb.logLineClass('一键写入[claude-code]：成功'), 'hl', 'hl 要排在"成功"之前');
  assert.strictEqual(sb.logLineClass('数据目录：D:\\x'), '', '普通行不上色');
});

/* ---- 第五轮审计：日志着色的两类误判 ---- */

function loadLogClass() {
  const vm = require('vm');
  const logsSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'js', 'logs.js'), 'utf8');
  const sb = {
    console, JSON, String, Number, Math, RegExp, Array, Object, Date,
    document: { querySelector: () => null, querySelectorAll: () => [], createElement: () => ({ style: {}, classList: { add() {}, remove() {} }, addEventListener() {}, appendChild() {} }) },
    LG: { renders: {}, state: null, activeView: 'logs' }, $: () => null, $$: () => [], esc: (s) => String(s), toast: () => {},
  };
  sb.globalThis = sb;
  vm.createContext(sb);
  vm.runInContext(logsSrc, sb, { filename: 'logs.js' });
  return sb.logLineClass;
}

t('日志着色 F3：路由失败行不得被标成绿色（"无候选"曾与"路由成功"同色）', () => {
  const cls = loadLogClass();
  // "无候选 provider"是用户最需要立刻看见的路由失败（模型名拼错 / 供应商被停用），
  // 旧实现按 `[route]` 前缀一律标绿 —— 恰好把最该看见的失败显示成"成功"。
  assert.strictEqual(cls('[route] model-x: 无候选 provider（没有一家声明该模型）'), 'warn');
  assert.strictEqual(cls('[route] model-x: 全部候选熔断，归属无法判定（p1）'), 'err');
  assert.strictEqual(cls('[route] model-x: 候选全部熔断（p1 breaker open）'), 'err');
  // 正常路由仍然标绿（别把这条规则误扩成"所有 [route] 都警告"）
  assert.strictEqual(cls('[route] model-x: 2 个候选（p1 priority=1, p2 priority=2）'), 'ok');
  // failover 决策行不能无色（用户扫日志时全靠它们判断"为什么走了那家"）
  assert.strictEqual(cls('failover stopped (model-x via p1 HTTP 400 → 502, anthropic)'), 'warn');
  assert.strictEqual(cls('upstream p1 HTTP 404（未见"模型不存在"特征，按路由不存在处理）→ 继续 failover'), 'warn');
});

t('日志着色 F4：正常自愈行不得被标红（"网络错误→原地重试一次"曾整片飘红）', () => {
  const cls = loadLogClass();
  assert.strictEqual(cls('upstream p1 网络错误（ECONNRESET，1200ms）→ 原地重试一次'), 'warn', '抖动后自动恢复是正常行为');
  assert.strictEqual(cls('upstream p1 重试成功（网络抖动已恢复）'), 'warn');
  assert.strictEqual(cls('upstream p1 内容拦截，已降敏重试一次…'), 'warn');
  // 真失败仍然是 err（不能因为上面这条规则把真错误也降级）
  assert.strictEqual(cls('upstream p1 重试失败: ECONNRESET'), 'err');
});

t('日志着色：客户端最终状态码必须决定颜色（status=502 曾被标绿）', () => {
  const cls = loadLogClass();
  // `[call]` 收尾行没有任何中文错误词，旧实现按 `[call]` 前缀一律标绿 ——
  // 一次彻底失败的请求被显示成绿色"成功"，是最坏的一种误判。
  assert.strictEqual(cls('[call] responses POST /v1/responses status=502 dur=120ms from=p1 proto=responses'), 'err');
  assert.strictEqual(cls('[call] chat POST /v1/chat/completions status=401 stream=false dur=30ms from=p1'), 'err');
  assert.strictEqual(cls('[call] responses POST /v1/responses status=200 dur=120ms from=p1 proto=responses'), 'ok');
  assert.strictEqual(cls('[call] m all-providers status=ok dur=1330ms'), 'ok', '非数字状态不受影响');
  // 上游 4xx/5xx（请求本身可能已经 failover 成功）至少算警告
  assert.strictEqual(cls('upstream p1 HTTP 401: invalid api key'), 'warn');
  assert.strictEqual(cls('catalog p1 HTTP 403: forbidden'), 'warn');
});

/* ==================== TOML 自检（第五轮强化）==================== */

t('tomlValidate：行形状错误必须抓到（旧实现 8 种真实坏写法全放行）', () => {
  const util = require('../src/writers/util');
  const BAD = [
    ['this line has no equals sign\n', '没有等号'],
    ['[unclosed table\n', '表头少右括号'],
    ['{ this is not json \n', 'JSON 混入'],
    ['[t]\nk = 1\nnot_a_kv\n', '表内非键值对'],
    ['[a.b # comment\n', '带注释的未闭合表头'],
    ['model = "unterminated\n', '字符串没闭合'],
    ['model = "a"\nmodel = "b"\n', '顶层键重复'],
  ];
  for (const [text, why] of BAD) {
    assert.ok(util.tomlValidate(text) !== '', '应当抓到（' + why + '）：' + JSON.stringify(text));
  }
});

t('tomlValidate：合法 TOML 一个都不能误伤（跨行数组的续行没有 =，最容易误判）', () => {
  const util = require('../src/writers/util');
  const GOOD = [
    'a = 1\nb = "x"\nc = true\n',
    'args = [\n  "-y",\n  "pkg",\n  "@scope/name",\n]\nnext = 1\n',   // 续行没有 =
    'point = { x = 1, y = 2 }\n',
    'm = [[1, 2], [3, 4]]\n',
    'cmd = ["a#b", "c"]  # 尾注释\n',
    'txt = """\nline1\n[brackets]\nno equals here\n"""\nk = 1\n',        // 多行串里有"像表头/像正文"的行
    "txt = '''\nraw \\n not escape\n'''\n",
    '[a.b] # 行尾注释\nk = 1\n',
    '[[srv]]\nname = "a"\n[[srv]]\nname = "b"\n',
    'a.b.c = 1\n',
    '"quoted key" = 1\n\'literal key\' = 2\n',
    '["a.b"]\nk = 1\n',
    '# 只有注释\n\n# 又一行注释\n',
    'a=1\nb=[1,2]\n',                                                    // 无空格
    'x = [\n  1, # one\n  2, # two\n]\n',
    'x = "]" \ny = "["\n',                                               // 值里的方括号
    'x = { a = "b=c" }\n',
    '["a\\"b"]\nk = 1\n',                                                // 键里的转义引号
    '',
    'a = 1\r\n[t]\r\nk = 2\r\n',                                         // CRLF
  ];
  for (const text of GOOD) {
    assert.strictEqual(util.tomlValidate(text), '', '不该误判：' + JSON.stringify(text));
  }
});

t('tomlHeaderKey：等价写法必须归一化成同一个键（含引号内的反斜杠转义）', () => {
  const util = require('../src/writers/util');
  const strip = (h) => String(h).replace(/^\[+|\]+$/g, '').trim();
  const PAIRS = [
    ['[a.b]', '["a"."b"]'],
    ['[a . b]', '[a.b]'],
    ["['model_providers'.'llmgateway']", '["model_providers"."llmgateway"]'],
    // 关键：TOML 基本字符串里 `\"` 是"一个引号字符"，与字面量写法是**同一张表**。
    // 旧实现不处理转义，两者归一化结果不同 → 同一张表被认成两张 → upsert 追加重复表。
    ['["a"."llm\\"gateway"]', "['a'.'llm\"gateway']"],
    ['["a"."l\\\\m"]', "['a'.'l\\m']"],
  ];
  for (const [x, y] of PAIRS) {
    assert.strictEqual(util.tomlHeaderKey(strip(x)), util.tomlHeaderKey(strip(y)),
      '应当等价：' + x + '  vs  ' + y);
  }
  // 反向：一层 vs 两层**不**等价（别把归一化做过头）
  assert.notStrictEqual(util.tomlHeaderKey(strip('[a.b]')), util.tomlHeaderKey(strip('["a.b"]')));
  // 畸形输入不抛
  for (const h of ['', '   ', '"', "'", '...', 'a..b', '模型.名称']) {
    assert.doesNotThrow(() => util.tomlHeaderKey(strip(h)), '不该抛：' + JSON.stringify(h));
  }
});

/* ==================== 应用图标 ==================== */

t('图标：所有尺寸与状态色都能渲染，且形状正确（圆角方块）', () => {
  const icon = require('../src/icon');
  for (const s of [16, 24, 32, 48, 64, 128, 256]) {
    const { buffer, width, height } = icon.renderIcon(s, icon.COLORS.brand);
    assert.strictEqual(width, s);
    assert.strictEqual(height, s);
    assert.strictEqual(buffer.length, s * s * 4, s + 'px 的 RGBA 长度应为 ' + s * s * 4);
    // 四角必须透明（圆角）—— 若哪天误改成实心方块，这条会立刻失败
    assert.strictEqual(buffer[3], 0, s + 'px 左上角应透明（圆角方块）');
    // 中心必须完全不透明
    const c = (((s >> 1) * s) + (s >> 1)) * 4;
    assert.strictEqual(buffer[c + 3], 255, s + 'px 中心应完全不透明');
  }
});

t('图标：边缘必须有半透明像素（超采样抗锯齿），不是硬阈值', () => {
  const icon = require('../src/icon');
  const s = 64;
  const { buffer } = icon.renderIcon(s, icon.COLORS.brand);
  let partial = 0;
  for (let i = 3; i < buffer.length; i += 4) {
    const a = buffer[i];
    if (a > 0 && a < 255) partial++;
  }
  // 旧实现是逐像素硬阈值 → 这里恒为 0，于是 16/24px 下圆角与字形边缘全是锯齿。
  assert.ok(partial > s, '应有数百个半透明边缘像素（抗锯齿），实际 ' + partial);
});

t('图标：各状态色互不相同，且 brand 与界面 --accent 严格一致', () => {
  const icon = require('../src/icon');
  const seen = new Map();
  for (const [name, rgb] of Object.entries(icon.COLORS)) {
    // ⚠ 不能取 buffer 开头 —— 那是透明角，RGB 恒为 (0,0,0)，会让所有颜色"撞车"；
    // 也不能手算坐标 —— 容易落进白色的字形里。
    // 稳妥做法：扫一遍，取第一个"不透明且不是字形白"的像素，那就是底色。
    const s = 32;
    const buf = icon.renderIcon(s, rgb).buffer;
    let key = null;
    for (let i = 0; i < buf.length; i += 4) {
      if (buf[i + 3] !== 255) continue;                                  // 抗锯齿边缘
      if (buf[i] === 255 && buf[i + 1] === 255 && buf[i + 2] === 255) continue;  // 字形
      key = buf[i] + ',' + buf[i + 1] + ',' + buf[i + 2];
      break;
    }
    assert.ok(key, name + ' 应能找到一个底色像素');
    assert.ok(!seen.has(key), name + ' 与 ' + seen.get(key) + ' 的配色撞了（都是 ' + key + '）');
    seen.set(key, name);
  }
  // 图标主色必须等于 renderer/styles.css 的 --accent，否则会出现"图标深蓝、按钮亮蓝"
  const css = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'styles.css'), 'utf8');
  const m = /--accent:\s*#([0-9a-f]{6})/i.exec(css);
  assert.ok(m, 'styles.css 里应能找到 --accent');
  const hex = m[1];
  const rgb = [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)];
  assert.deepStrictEqual(icon.COLORS.brand, rgb,
    '图标品牌色应与界面 --accent 一致：图标 ' + JSON.stringify(icon.COLORS.brand) + ' vs CSS ' + JSON.stringify(rgb));
});

t('图标：ICO 容器结构正确（PNG-in-ICO，多尺寸条目）', () => {
  const icon = require('../src/icon');
  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const ico = icon.iconIcoBuffer(icon.COLORS.brand, sizes);
  assert.strictEqual(ico.readUInt16LE(0), 0, 'reserved 应为 0');
  assert.strictEqual(ico.readUInt16LE(2), 1, 'type 应为 1（icon）');
  assert.strictEqual(ico.readUInt16LE(4), sizes.length, '条目数应与请求的尺寸数一致');
  const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
  for (let i = 0; i < sizes.length; i++) {
    const e = 6 + i * 16;
    const s = sizes[i];
    assert.strictEqual(ico[e], s >= 256 ? 0 : s, '第 ' + i + ' 条的宽度字节');
    assert.strictEqual(ico[e + 1], s >= 256 ? 0 : s, '第 ' + i + ' 条的高度字节');
    assert.strictEqual(ico.readUInt16LE(e + 6), 32, '第 ' + i + ' 条应为 32bpp');
    const len = ico.readUInt32LE(e + 8);
    const off = ico.readUInt32LE(e + 12);
    assert.ok(off + len <= ico.length, '第 ' + i + ' 条的偏移+长度不能越界');
    assert.ok(ico.subarray(off, off + 4).equals(PNG_SIG), '第 ' + i + ' 条的数据应以 PNG 签名开头');
  }
});

t('界面品牌标记：index.html 的内联 SVG 必须与 src/icon.js 的几何**逐点一致**', () => {
  // 为什么要有这条：界面左上角那个方块曾经是"纯 CSS 渐变"，与应用图标毫无关系 ——
  // 换图标时它纹丝不动（用户实测发现）。现在改成内联 SVG 复刻图标，
  // 但"两处必须同步"光靠注释是守不住的（我写完那句注释之后自己还是漏改过一次）。
  const html = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const icon = require('../src/icon');
  const G = icon.GEOMETRY;

  const svg = /<svg class="logo"[\s\S]*?<\/svg>/.exec(html);
  assert.ok(svg, 'index.html 里应有 <svg class="logo"> 品牌标记');
  const s = svg[0];
  const flat = s.replace(/\s+/g, ' ');

  // 100 单位视图盒 → 归一化坐标 ×100；去掉浮点尾巴便于比对
  const n = (v) => String(Math.round(v * 1000) / 1000);
  const P = G.PAD * 100;
  const side = (1 - 2 * G.PAD) * 100;

  assert.strictEqual(n(0), '0');
  assert.ok(flat.includes(`x="${n(P)}" y="${n(P)}"`), '方块起点应为 PAD（' + n(P) + '）');
  assert.ok(flat.includes(`width="${n(side)}" height="${n(side)}"`), '方块边长应为 ' + n(side));
  assert.ok(flat.includes(`rx="${n(G.TILE_R * 100)}"`), '圆角半径应为 ' + n(G.TILE_R * 100));
  assert.ok(flat.includes(`stroke-width="${n(G.STEM_R * 200)}"`), '笔画宽度应为 ' + n(G.STEM_R * 200));

  // 三条胶囊：M x1 y1 L x2 y2
  const caps = [...flat.matchAll(/<path d="M([\d.]+) ([\d.]+) L([\d.]+) ([\d.]+)"\/>/g)]
    .map((m) => m.slice(1).map(Number));
  assert.strictEqual(caps.length, G.CAPS.length, '胶囊数量应与 icon.js 一致');
  G.CAPS.forEach((c, i) => {
    const want = [c[0] * 100, c[1] * 100, c[2] * 100, c[3] * 100].map((v) => Number(n(v)));
    assert.deepStrictEqual(caps[i], want, '第 ' + (i + 1) + ' 条胶囊坐标不一致');
  });

  // 箭头三角：tip(tipX,tipY)，底边 x = (tipX-w)，上下 y = tipY ± h
  const tri = /<path d="M([\d.]+) ([\d.]+) L([\d.]+) ([\d.]+) L([\d.]+) ([\d.]+) Z" fill="#fff"\/>/.exec(flat);
  assert.ok(tri, '应有箭头三角路径');
  const A = G.ARROW;
  const wantTri = [A.tipX * 100, A.tipY * 100, (A.tipX - A.w) * 100, (A.tipY - A.h) * 100, (A.tipX - A.w) * 100, (A.tipY + A.h) * 100]
    .map((v) => Number(n(v)));
  assert.deepStrictEqual(tri.slice(1).map(Number), wantTri, '箭头三角坐标不一致');

  // 渐变两端：brand 与"压暗 GRADIENT_DARKEN"，与 icon.js 的 darken() 同口径
  const stops = [...flat.matchAll(/stop-color="(#[0-9a-f]{6})"/gi)].map((m) => m[1].toLowerCase());
  assert.strictEqual(stops.length, 2, '应有两个渐变色标');
  const hex = (rgb) => '#' + rgb.map((c) => c.toString(16).padStart(2, '0')).join('');
  assert.strictEqual(stops[0], hex(icon.COLORS.brand), '渐变的亮端应等于 COLORS.brand');
  const dark = icon.COLORS.brand.map((c) => Math.round(c * (1 - G.GRADIENT_DARKEN)));
  assert.strictEqual(stops[1], hex(dark), '渐变的暗端应等于 brand 压暗 ' + G.GRADIENT_DARKEN);
});

t('图标：PNG 编码合法（签名 + IHDR 尺寸 + IEND 结尾）', () => {
  const icon = require('../src/icon');
  const png = icon.iconPngBuffer(48, icon.COLORS.ready);
  assert.ok(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), 'PNG 签名');
  assert.strictEqual(png.readUInt32BE(16), 48, 'IHDR 宽度');
  assert.strictEqual(png.readUInt32BE(20), 48, 'IHDR 高度');
  assert.strictEqual(png[24], 8, '位深 8');
  assert.strictEqual(png[25], 6, '颜色类型 6（RGBA）');
  assert.ok(png.subarray(-8).includes(Buffer.from('IEND')), '应以 IEND 结尾');
  const url = icon.iconDataURL(16, icon.COLORS.stopped);
  assert.ok(url.startsWith('data:image/png;base64,'), 'dataURL 前缀');
});

/* ---- 第六轮审计：clientProfile 的三份清单必须同源 ---- */

t('clientProfile：主进程校验白名单与引擎分支一一对应（曾经漂移导致新功能直接不可用）', () => {
  // 实测事故（审计脚本 audit-preset）：引擎那轮加了 `clientProfile: 'opencode'`，
  // 而 gateway-manager.js 的校验白名单还只有 claude/codex/cline ——
  // 于是「免费通道 → OpenCode Go 套餐」预设写进去的配置**被保存校验直接拒掉**，
  // 用户点「保存并生效」只看到一句"clientProfile 非法"，功能等于没做。
  // 更隐蔽的是编辑抽屉的 <select> 也没有这个选项：打开编辑器时
  // `$('#edProfile').value = p.clientProfile` 匹配不到任何 option → 变成空串 →
  // 点「应用」时被 `delete next.clientProfile` **静默抹掉**。
  //
  // 这条测试直接拿引擎源码来比，三份清单（引擎分支 / 主进程白名单 / 界面选项）从此漂不了。
  const engineSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'gateway', 'model-gateway.mjs'), 'utf8');
  const mgrSrc = fs.readFileSync(path.join(__dirname, '..', 'src', 'gateway-manager.js'), 'utf8');
  const uiSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'js', 'providers.js'), 'utf8');

  // ① 引擎实际认识哪些档：upstreamRequestHeaders() 里的 `clientProfile === 'x'` 分支
  const engineProfiles = new Set();
  for (const m of engineSrc.matchAll(/clientProfile\s*===\s*'([a-z]+)'/g)) engineProfiles.add(m[1]);
  assert.ok(engineProfiles.size >= 3, '应从引擎里解析出至少 3 个档，实际 ' + [...engineProfiles].join(','));

  // ② 主进程白名单
  const wl = /const CLIENT_PROFILES = \[([^\]]+)\]/.exec(mgrSrc);
  assert.ok(wl, 'gateway-manager.js 里应有一份 CLIENT_PROFILES 常量（唯一清单）');
  const mgrProfiles = new Set(wl[1].split(',').map((s) => s.trim().replace(/^'|'$/g, '')).filter(Boolean));

  // ③ 界面下拉的选项
  const sel = /<select class="input" id="edProfile">([\s\S]*?)<\/select>/.exec(uiSrc);
  assert.ok(sel, '应能找到 #edProfile 的 select 块');
  const uiProfiles = new Set([...sel[1].matchAll(/<option value="([a-z]+)"/g)].map((m) => m[1]));

  // ③b 设置页的**第二个**下拉（#stProfile）也要算进来。
  //     实测事故（2026-10-08 审计复现）：这个全局下拉当初漏了 opencode ——
  //     磁盘上是 clientProfile:"opencode" 时，给 <select> 赋一个不存在的值得到空串，
  //     用户随便改一个设置再保存，readSettingsInto() 就走
  //     `else if (c.clientProfile !== undefined) delete c.clientProfile`，
  //     **把合法配置静默删掉**，之后 OpenCode 端点会 400 MissingSessionID。
  //     旧版守卫只解析 providers.js 的 #edProfile，所以这个位置漂了也测不出来。
  const htmlSrc = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'index.html'), 'utf8');
  const sel2 = /<select id="stProfile"[^>]*>([\s\S]*?)<\/select>/.exec(htmlSrc);
  assert.ok(sel2, '应能找到 index.html 里 #stProfile 的 select 块');
  const uiProfiles2 = new Set([...sel2[1].matchAll(/<option value="([a-z]+)"/g)].map((m) => m[1]));

  // 三份清单必须完全一致
  const sortJoin = (s) => [...s].sort().join(',');
  assert.strictEqual(sortJoin(mgrProfiles), sortJoin(engineProfiles),
    '主进程白名单与引擎分支不一致：\n  引擎 = ' + sortJoin(engineProfiles) + '\n  白名单 = ' + sortJoin(mgrProfiles)
      + '\n  → 引擎支持但白名单没有的档，保存时会被拒（功能等于没做）；反之则是放行了引擎不认的值（静默回落）');
  assert.strictEqual(sortJoin(uiProfiles), sortJoin(engineProfiles),
    '界面下拉（#edProfile）选项与引擎分支不一致：\n  引擎 = ' + sortJoin(engineProfiles) + '\n  下拉 = ' + sortJoin(uiProfiles)
      + '\n  → 下拉里没有的档，打开编辑器时会被 value 匹配失败重置成空串，点「应用」时静默删掉该字段');
  assert.strictEqual(sortJoin(uiProfiles2), sortJoin(engineProfiles),
    '设置页下拉（#stProfile）选项与引擎分支不一致：\n  引擎 = ' + sortJoin(engineProfiles) + '\n  下拉 = ' + sortJoin(uiProfiles2)
      + '\n  → 下拉里没有的档，改任一设置再保存就会把 clientProfile 静默删掉（配置合法却被打回默认）');
  assert.strictEqual(sortJoin(uiProfiles2), sortJoin(uiProfiles),
    '两处下拉的档位不一致（#stProfile vs #edProfile）—— 同一个值在两个界面里表现不同，用户会以为配置坏了');
});

/* ---- 第六轮审计：tomlValidate 的复杂度守卫 ---- */

t('tomlValidate：大文件不得出现平方级退化（实测曾让主进程冻住 33 秒）', () => {
  // 实测事故（审计脚本 audit-toml-perf / audit-e2e-freeze）：
  // forEachCodeLine 每次调用都重新词法扫描整份文件，而"同一张表内键重复"检查
  // 对**每张表**都要调一次 → O(表数 × 行数)。而 tomlValidate 在 Electron 主进程里**同步**跑，
  // 于是点一次「写入 Codex」会假死：
  //     1000 表 / 55 KB → 1.6 s
  //     2000 表 / 110 KB → 6.6 s（端到端 preview+apply 合计 33.4 s）
  //     4000 表 / 222 KB → 27 s
  // 修法是 tomlLex 记忆化 + 给 forEachCodeLine 加起始行。
  // 这条守卫用"翻倍后耗时的增长倍数"判定：线性/常数级应远低于 4×（平方级会接近 4×）。
  // 阈值放得很宽（只看数量级），避免在慢机器上误报。
  const util = require(path.join(__dirname, '..', 'src', 'writers', 'util.js'));
  const build = (n) => {
    const L = ['cli_auth_credentials_store = "file"', ''];
    for (let i = 0; i < n; i++) L.push('[projects."D:\\\\w\\\\p' + i + '"]', 'trust_level = "trusted"', '');
    return L.join('\n');
  };
  const timeIt = (n) => {
    const text = build(n);
    const t0 = Date.now();
    util.tomlValidate(text);
    return Date.now() - t0;
  };
  timeIt(200);                      // 预热（首次会建缓存/填 JIT）
  const t1 = Math.max(1, timeIt(1000));
  const t2 = Math.max(1, timeIt(2000));

  // 绝对上界：2000 张表在现代机器上应在百毫秒级（修复前是 6.6 秒）
  assert.ok(t2 < 1500, '2000 张表的 tomlValidate 不应超过 1.5 秒，实际 ' + t2 + 'ms（平方级退化回来了？）');
  // 增长趋势：表数翻倍，耗时不应接近 4 倍（平方级特征）
  const ratio = t2 / t1;
  assert.ok(ratio < 3.2,
    '表数翻倍后耗时增长了 ' + ratio.toFixed(2) + '×（' + t1 + 'ms → ' + t2 + 'ms），'
      + '接近平方级特征 —— 检查 tomlLexMemo 与 forEachCodeLine 的 starting-line 参数是否还在');
});

t('describeExitCode：把退出码翻译成可归因的结论（区分"被强杀"与"真崩溃"）', () => {
  // 这条用例来自一次真实的排查困境：用户报"网关不时自动退出"，
  // 而日志只有一句「网关已退出（退出码 1）」—— 完全无法区分
  // "被 taskkill /F 强杀"、"引擎自己 exit(1)"、"访问冲突崩溃"。
  // 解码错了会把排查引向完全错误的方向，所以逐个钉死。
  const { describeExitCode } = require('../src/gateway-manager');

  // ① 常规退出码
  assert.ok(/正常退出/.test(describeExitCode(0)), 'exit 0 应判为正常');
  assert.ok(/exit 1/.test(describeExitCode(1)), 'exit 1 要提到"自身报错或被强杀"两种可能');
  assert.ok(/配置错误/.test(describeExitCode(2)), 'exit 2 是配置/命令行错误');

  // ② 强制终止（DBG_TERMINATE_PROCESS）—— 实测遇到过的真实值
  assert.ok(/强制终止|DBG_TERMINATE/.test(describeExitCode(1073807364)),
    '0x40010004 应判为外部强制终止');

  // ③ 真崩溃（NTSTATUS，最高位为 1）—— 必须与"被强杀"区分开
  assert.ok(/访问冲突/.test(describeExitCode(3221225477)), '0xC0000005 是访问冲突');
  assert.ok(/栈溢出/.test(describeExitCode(3221225725)), '0xC00000FD 是栈溢出');
  assert.ok(/崩溃|异常终止/.test(describeExitCode(0xC0000374)), '堆损坏应判为崩溃');

  // ④ 未知的 NTSTATUS（>= 0x80000000 且不在表里）也要按崩溃处理，不能当常规码
  assert.ok(/NTSTATUS|崩溃/.test(describeExitCode(0xC0001234)), '未知 NTSTATUS 应按崩溃归类');

  // ⑤ 无退出码（被信号终止）
  assert.ok(/信号/.test(describeExitCode(null)), 'null 应判为被信号终止');

  // ⑥ 有符号负数也要正确（Windows 有些路径会给负值）：-1073741819 = 0xC0000005
  assert.ok(/访问冲突/.test(describeExitCode(-1073741819)),
    '有符号形式的 0xC0000005 也应识别为访问冲突');

  // ⑦ 非常规码不能崩，要给出可读信息
  assert.ok(/999/.test(describeExitCode(999)), '非常规码要原样回显');
});


t('用量聚合（异步切片）：与同步结果一致 / 明细有界且按 ts 取最新 / 确实让出事件循环', async () => {
  // 来自 2026-10-13 审计的遗留项：summarize() 是同步的，跑在主进程 IPC 里，
  // 实测 150 万行最长停顿 1427ms（界面整个冻住）。异步切片版把它降到 ~17ms。
  // 这条用例钉住三件事，缺一不可：
  //   ① 两条路径结果**完全一致**（否则"界面不卡了但数字变了"更糟）；
  //   ② 明细的**有界缓冲**取的是"最新的 N 条"（新实现边喂边压，不再留全量）；
  //   ③ 异步版**确实**让出了事件循环 —— 数 setImmediate 次数，比计时稳定。
  const fs2 = require('node:fs');
  const os2 = require('node:os');
  const path2 = require('node:path');
  const u = require('../src/usage');
  const tmp = fs2.mkdtempSync(path2.join(os2.tmpdir(), 'usage-async-'));
  const dir = path2.join(tmp, 'usage');
  fs2.mkdirSync(dir, { recursive: true });

  const now = Date.now();
  const rows = [];
  for (let d = 0; d < 3; d++) {
    for (let i = 0; i < 80; i++) {
      rows.push({
        ts: now - d * 86400000 - i * 1000,
        model: i % 2 ? 'A' : 'B', provider: 'p' + (i % 3), endpoint: '/messages',
        status: i % 7 === 0 ? 'fail:400' : 'ok', stream: i & 1,
        durMs: 10 + i, ttfbMs: i % 2 ? 5 : 0,
        inTok: i, outTok: i * 2, cacheRead: i * 3, cacheWrite: 0,
      });
    }
  }
  // ⚠ 故意**打乱文件内的落盘顺序**：引擎的 ts 用的是请求 startAt，
  // 长请求会"晚落盘但 ts 更早"，所以明细必须按 ts 排序、不能依赖落盘顺序。
  const byDay = new Map();
  for (const r of rows) { const k = u.dayKey(r.ts); if (!byDay.has(k)) byDay.set(k, []); byDay.get(k).push(r); }
  for (const [k, list] of byDay) {
    const shuffled = list.slice().sort(() => (Math.random() < 0.5 ? -1 : 1));
    fs2.writeFileSync(path2.join(dir, k + '.jsonl'), shuffled.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
  }
  fs2.appendFileSync(path2.join(dir, u.dayKey(now) + '.jsonl'), '{"ts":1,"model":"HALF"', 'utf8');

  const strip = (o) => { const c = JSON.parse(JSON.stringify(o)); delete c.generatedAt; return c; };
  const opts = { days: 30, detailLimit: 25 };

  // ① 等价性
  const sync = u.summarize(tmp, opts);
  const asyn = await u.summarizeAsync(tmp, opts);
  assert.deepStrictEqual(strip(asyn), strip(sync), '异步切片版与同步版结果必须完全一致');
  assert.strictEqual(sync.totalRows, rows.length, '半截行应被跳过；应统计到 ' + rows.length + ' 行');

  // ② 明细：取最新的 detailLimit 条，且按 ts 倒序
  assert.strictEqual(sync.detail.length, 25, '明细条数应等于 detailLimit');
  for (let i = 1; i < sync.detail.length; i++) {
    assert.ok(sync.detail[i - 1].ts >= sync.detail[i].ts, '明细必须按 ts 倒序（与落盘顺序无关）');
  }
  const maxTs = Math.max(...rows.map((r) => r.ts));
  assert.strictEqual(sync.detail[0].ts, maxTs, '明细首条应是 ts 最大的那条');

  // ③ 有界缓冲：把 detailLimit 压到 3（远小于行数），结果仍必须是"最新的 3 条"
  const small = u.summarize(tmp, { days: 30, detailLimit: 3 });
  assert.strictEqual(small.detail.length, 3);
  assert.deepStrictEqual(small.detail.map((d) => d.ts), sync.detail.slice(0, 3).map((d) => d.ts),
    'detailLimit 变化时应始终取"最新的那几条"（有界缓冲的压缩不能丢新数据）');

  // ④ 机制证据：异步版确实多次让出事件循环
  let yields = 0;
  const origImmediate = global.setImmediate;
  global.setImmediate = function patched(fn, ...rest) { yields++; return origImmediate.call(global, fn, ...rest); };
  try {
    await u.summarizeAsync(tmp, { days: 30, detailLimit: 5 }, 200);
  } finally { global.setImmediate = origImmediate; }
  assert.ok(yields >= 2, '异步版应多次让出事件循环（实际 ' + yields + ' 次）—— 没有它界面照样会冻');

  fs2.rmSync(tmp, { recursive: true, force: true });
});

/* ==================== 代理可达性（2026-10-13） ====================
 * 背景（用户实测）：配置里写着 `"proxy": {"enabled": true, "url": "http://127.0.0.1:7890"}`，
 * 把这份配置拿到**没装任何代理**的机器上，每个没标 `"proxy": false` 的供应商请求都被发给一个
 * **不存在的代理** → 全部挂到超时 / ECONNREFUSED，而界面显示"运行中、/health 正常"
 *（自检走恒直连的回环），用户只能从"模型全都调不通"里猜原因。
 * 根因：detectProxy() 的三个分支（环境变量 / 注册表 / 常见 clash 端口）**都做了 TCP 探测**，
 * 唯独"用户显式配置"这条分支是**裸信**的。下面三条用例把这条分支钉死。
 */
async function proxyCase(cfgProxy) {
  const dir = fs.mkdtempSync(path.join(tmp, 'proxy-'));
  const logs = [];
  const gm = new GatewayManager({ dataDir: dir, logger: { info: (m) => logs.push(String(m)) }, settings: null });
  fs.writeFileSync(gm.configPath, JSON.stringify({ port: 3099, apiKey: 'k', proxy: cfgProxy, providers: [] }), 'utf8');
  const resolved = await gm.resolveProxy();
  return { gm, resolved, logs };
}

const freeTcpPort = () => new Promise((res) => {
  const s = require('net').createServer();
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
});

t('代理：配置里写的代理**连不上**时不再裸信 —— 降级 + 明确日志 + 标 warn 给界面', async () => {
  const deadPort = await freeTcpPort();
  const dead = 'http://127.0.0.1:' + deadPort;
  const { gm, resolved, logs } = await proxyCase({ enabled: true, url: dead });
  assert.notStrictEqual(resolved, dead,
    '连不上的代理绝不能被采纳（旧实现直接返回它 → 所有未标直连的供应商请求全部失败）');
  const note = gm.proxyNote();
  assert.strictEqual(note.reason, 'config-unreachable', '应记为"配置的代理不可达"：' + JSON.stringify(note));
  assert.strictEqual(note.configured, dead);
  assert.strictEqual(note.warn, true, '必须标 warn —— 这件事要在界面上显示给用户，不能只写日志');
  assert.ok(logs.some((l) => /连不上/.test(l) && /不再使用它/.test(l)),
    '日志必须写明降级原因：' + logs.join(' | '));
  if (resolved) assert.strictEqual(note.used, resolved, '降级后实际走的是谁要能查到');
});

t('代理：配置里写的代理**能连上**时照常使用（别把好代理误判成不可达）', async () => {
  const srv = require('net').createServer(() => { /* 只接受连接，不做代理协议 */ });
  const port = await new Promise((res) => srv.listen(0, '127.0.0.1', () => res(srv.address().port)));
  const good = 'http://127.0.0.1:' + port;
  try {
    const { gm, resolved, logs } = await proxyCase({ enabled: true, url: good });
    assert.strictEqual(resolved, good, '可达的代理必须原样使用（误判成"不可达"比不探测更糟）');
    assert.strictEqual(gm.proxyNote().reason, 'config');
    assert.strictEqual(gm.proxyNote().warn, false);
    assert.ok(logs.some((l) => /TCP 探测通过/.test(l)), '日志应写明探测通过：' + logs.join(' | '));
  } finally { srv.close(); }
});

t('代理：显式关闭（enabled=false）→ 直连，且不去探测 / 使用任何代理', async () => {
  const { gm, resolved, logs } = await proxyCase({ enabled: false, url: 'http://127.0.0.1:7890' });
  assert.strictEqual(resolved, null, 'enabled=false → 必须直连');
  assert.strictEqual(gm.proxyNote().reason, 'config-disabled');
  assert.ok(logs.some((l) => /显式关闭/.test(l)), '应记一条"显式关闭"：' + logs.join(' | '));
});

t('代理：主进程的代理决策必须真的透出到 /health（界面靠它决定要不要告警）', async () => {
  // 这条钉的是**桩间链路**：resolveProxy 算出的决策 → healthSnapshot 附到 /health 响应上 →
  // 界面读 LG.health.proxyNote。少了任何一段，"配置的代理连不上"就又是只躺在日志里。
  const http = require('http');
  const srv = http.createServer((req, res) => {
    if (req.url !== '/health') return res.writeHead(404).end();
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, accounts: [], proxy: { url: '', noProxy: null, envProxy: false } }));
  });
  const port = await new Promise((res) => srv.listen(0, '127.0.0.1', () => res(srv.address().port)));
  const dir = fs.mkdtempSync(path.join(tmp, 'health-'));
  const gm = new GatewayManager({ dataDir: dir, logger: { info: () => {} }, settings: null });
  gm.port = port;
  try {
    // ① 还没走 resolveProxy（决策为 null）→ 字段要在、值为 null，且不能抛错
    let h = await gm.healthSnapshot(3000);
    assert.strictEqual(h.ok, true, '假 /health 应返回 ok:true');
    assert.ok('proxyNote' in h, 'proxyNote 字段必须存在（界面靠它判断要不要告警）');
    assert.strictEqual(h.proxyNote, null, '尚未决策时应为 null');
    // ② 决策为"配置的代理不可达" → 必须原样透出（界面据此显示告警）
    gm.proxyDecision = { mode: 'fallback', reason: 'config-unreachable', configured: 'http://127.0.0.1:7890', used: '', warn: true };
    h = await gm.healthSnapshot(3000);
    assert.ok(h.proxyNote && h.proxyNote.warn === true, '降级决策必须透出且带 warn：' + JSON.stringify(h.proxyNote));
    assert.strictEqual(h.proxyNote.configured, 'http://127.0.0.1:7890');
    // ③ engine 自己的字段不能被覆盖（proxyNote 是"附加"不是"替换"）
    assert.ok(h.proxy && h.proxy.url === '', '引擎原有的 proxy 字段必须保留：' + JSON.stringify(h.proxy));
  } finally {
    srv.close();
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) { /* 忽略 */ }
  }
});

t('代理：每次决策都从零开始 —— 上一次的降级告警不得被复用（否则界面显示与当前配置无关的旧告警）', async () => {
  const deadPort = await freeTcpPort();
  const dir = fs.mkdtempSync(path.join(tmp, 'proxy2-'));
  const gm = new GatewayManager({ dataDir: dir, logger: { info: () => {} }, settings: null });
  // 第一次：配置里写着一个连不上的代理 → 降级 + warn
  fs.writeFileSync(gm.configPath, JSON.stringify({
    port: 3099, apiKey: 'k', proxy: { enabled: true, url: 'http://127.0.0.1:' + deadPort }, providers: [],
  }), 'utf8');
  await gm.resolveProxy();
  assert.strictEqual(gm.proxyNote().warn, true, '第一次应判定为"配置的代理不可达"');
  // 第二次：把整个 proxy 段删掉 → 决策必须重新算
  fs.writeFileSync(gm.configPath, JSON.stringify({ port: 3099, apiKey: 'k', providers: [] }), 'utf8');
  const second = await gm.resolveProxy();
  assert.strictEqual(gm.proxyNote().warn, false,
    '删掉 proxy 段后不得再报"配置的代理连不上"：' + JSON.stringify(gm.proxyNote()));
  assert.strictEqual(gm.proxyNote().configured, '', '旧地址也必须清掉：' + JSON.stringify(gm.proxyNote()));
  assert.strictEqual(gm.proxyNote().used, second || '', 'used 必须反映本次实际用的代理');
});

t('validateConfigText：breaker.threshold / cooldownMs 的范围要拦（规则3 的两个旋钮）', () => {
  const withBrk = (b) => {
    const c = JSON.parse(JSON.stringify(OK_CFG));
    c.breaker = b;
    return JSON.stringify(c);
  };
  // 合法：显式取值 / 空对象（= 全用引擎内置默认 3 次 / 30 分钟）
  assert.strictEqual(validateConfigText(withBrk({ threshold: 3, cooldownMs: 1800000 })).ok, true);
  assert.strictEqual(validateConfigText(withBrk({})).ok, true, '空对象应放行（等于全用默认）');
  assert.strictEqual(validateConfigText(withBrk({ threshold: 10 })).ok, true, '只写一项应放行');
  // 非法：类型 / 范围。0 次或 0 分钟等于"关掉冷却"，超大值等于永久下架 ——
  // 两者都会让用户以为"网关坏了"，所以在保存前拦掉，而不是等运行期去猜。
  assert.strictEqual(validateConfigText(withBrk({ threshold: 0 })).ok, false, '0 次应拦');
  assert.strictEqual(validateConfigText(withBrk({ threshold: 2.5 })).ok, false, '非整数应拦');
  assert.strictEqual(validateConfigText(withBrk({ threshold: '3' })).ok, false, '字符串应拦');
  assert.strictEqual(validateConfigText(withBrk({ threshold: 101 })).ok, false, '上限 100');
  assert.strictEqual(validateConfigText(withBrk({ cooldownMs: 999 })).ok, false, '低于 1 秒应拦');
  assert.strictEqual(validateConfigText(withBrk({ cooldownMs: 24 * 3600_000 + 1 })).ok, false, '超过 24 小时应拦');
  assert.strictEqual(validateConfigText(withBrk([1])).ok, false, 'breaker 必须是对象');
  assert.strictEqual(validateConfigText(withBrk(null)).ok, false, 'breaker=null 应拦');
  // 不写 breaker → 完全不受影响（向后兼容：老配置必须照常放行）
  const c = JSON.parse(JSON.stringify(OK_CFG));
  delete c.breaker;
  assert.strictEqual(validateConfigText(JSON.stringify(c)).ok, true, '老配置（没有 breaker）必须照常放行');
});

t('computeNoProxy：域名归一化（大小写/通配/端口/IPv6）—— IPv6 绝不能被削成裸冒号', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'noproxy-'));
  const gm = new GatewayManager({ dataDir: dir, logger: { info: () => {} }, settings: null });
  const withNoProxy = (entries) => {
    fs.writeFileSync(gm.configPath, JSON.stringify({
      port: 3099, apiKey: 'k',
      proxy: { enabled: true, url: 'http://127.0.0.1:7890', noProxy: entries, forceProxy: [] },
      providers: [],
    }), 'utf8');
    return gm.computeNoProxy().split(',');
  };
  // ⚠ 这条用例的由来（2026-10-14）：我给 norm() 加端口剥离时写成 `.replace(/:\d+$/,'')`，
  // 它把 **`::1` 的结尾 `:1` 当成端口剥掉**，剩下一个裸冒号 `:` 进了 NO_PROXY ——
  // 本机重启后的日志实测到 `…,workbuddy.cn,:,token.sensenova.cn,…`。
  // 后果方向是"多一条无害条目"，但它说明规则写错了：IPv6 字面量里全是冒号，不能用单冒号规则。
  const bare = (list) => list.filter((h) => h === ':' || /^\:+$/.test(h));
  assert.deepStrictEqual(bare(withNoProxy(['::1', '[::1]', 'fe80::1', '[fe80::1]:8080'])), [],
    'IPv6 回环/链路本地必须原样保留，不能削成裸冒号：' + JSON.stringify(withNoProxy(['::1'])));
  assert.ok(withNoProxy(['::1']).includes('::1'), '`::1` 应保留');
  assert.ok(withNoProxy(['fe80::1']).includes('fe80::1'), '`fe80::1` 应原样保留');
  // URL 形态：Node 的 hostname 对 IPv6 返回**带方括号**的（实测确认）
  const gm2 = new GatewayManager({ dataDir: dir, logger: { info: () => {} }, settings: null });
  fs.writeFileSync(gm2.configPath, JSON.stringify({
    port: 3099, apiKey: 'k',
    proxy: { enabled: true, url: 'http://127.0.0.1:7890', noProxy: ['http://[::1]:8080/v1'] },
    providers: [{ id: 'p', baseURL: 'http://[::1]:8080/v1', enabled: true }],
  }), 'utf8');
  const l2 = gm2.computeNoProxy().split(',');
  assert.ok(l2.includes('::1'), 'URL 形态的 IPv6 应归一为 `::1`：' + JSON.stringify(l2));
  assert.deepStrictEqual(bare(l2), [], 'URL 形态也不能产出裸冒号：' + JSON.stringify(l2));
  // 其余四类归一（审计实测：它们各自让"直连"失效，与用户意图相反）
  assert.ok(withNoProxy(['example.org:8080']).includes('example.org'), '应剥掉端口');
  assert.ok(withNoProxy(['*.example.com']).includes('example.com'), '应剥掉通配前缀');
  assert.ok(withNoProxy(['.example.com']).includes('example.com'), '应剥掉前导点');
  assert.ok(withNoProxy(['API.Example.COM']).includes('api.example.com'), '应小写化（EnvHttpProxyAgent 不做大小写归一）');
});

t('computeNoProxy：forceProxy 按父/子域剔除（只删字面量相同的条目会漏）', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'forceproxy-'));
  const gm = new GatewayManager({ dataDir: dir, logger: { info: () => {} }, settings: null });
  const build = (noProxy, forceProxy) => {
    fs.writeFileSync(gm.configPath, JSON.stringify({
      port: 3099, apiKey: 'k',
      proxy: { enabled: true, url: 'http://127.0.0.1:7890', noProxy, forceProxy },
      providers: [],
    }), 'utf8');
    return gm.computeNoProxy().split(',');
  };
  // 用户写父域、清单里是子域（很常见）→ 旧实现只 delete 字面量相同的那个，父域留着 → 该家照走直连
  assert.ok(!build(['api.example.com'], ['example.com']).includes('api.example.com'),
    'forceProxy 写父域时应把子域条目也剔掉：' + JSON.stringify(build(['api.example.com'], ['example.com'])));
  // 大小写变体（旧实现 delete 一个 Set 里根本不存在的大小写形态 → 空操作）
  assert.ok(!build(['API.Example.com'], ['api.example.com']).includes('api.example.com'),
    '大小写变体也应命中：' + JSON.stringify(build(['API.Example.com'], ['api.example.com'])));
  // 回环恒不可被剔除（否则网关自己的 /health 自检会被塞进代理）
  assert.ok(build([], ['127.0.0.1']).includes('127.0.0.1'), '回环不得被 forceProxy 剔除');
});

/* ==================== presets：供应商预设目录 ==================== */
// 数据来源：mu-zi-lee/magpie-our-free-model（MIT）的渠道清单，归一化后随本项目分发。
// 这里锁三件事：目录本身健康、免费档标记正确、applyPresets 的合并语义。

t('presets：目录可加载，且**不含任何密钥**', () => {
  const presets = require('../src/writers/presets');
  const { presets: list, count } = presets.loadPresets();
  assert.ok(count >= 70, '预设数量应 ≥70，实际 ' + count);
  assert.ok(Array.isArray(list) && list.length === count);
  const txt = fs.readFileSync(presets.PRESET_FILE, 'utf8');
  for (const re of [/"sk-[A-Za-z0-9_-]{16,}"/, /ghp_[A-Za-z0-9]{20,}/, /nvapi-[A-Za-z0-9_-]{20,}/, /AIza[0-9A-Za-z_-]{30,}/]) {
    assert.ok(!re.test(txt), '预设目录里不得出现明文密钥：' + re);
  }
  const ids = list.map((p) => p.id);
  assert.strictEqual(new Set(ids).size, ids.length, '预设 id 不得重复');
  for (const p of list) {
    assert.ok(p.baseURL && /^https?:\/\//.test(p.baseURL), p.id + ' 的 baseURL 必须合法');
    assert.ok(['openai-chat', 'anthropic-messages', 'openai-responses'].includes(p.protocol),
      p.id + ' 的 protocol 必须是我们支持的三种之一，实际 ' + p.protocol);
  }
});

t('presets：免费档清单正确，且**不含本地服务与需手工的渠道**', () => {
  const presets = require('../src/writers/presets');
  const free = presets.listPresets({ onlyFree: true });
  assert.ok(free.length >= 5, '免费档应 ≥5 家，实际 ' + free.length);
  for (const r of free) {
    assert.strictEqual(r.manualOnly, false, r.id + ' 是需手工配置的渠道，不该算免费档');
    // 本地服务（llamacpp/lmstudio/ollama）auth=none 但那是"本机自建"，不是免费档
    assert.ok(!/^http:\/\/(localhost|127\.0\.0\.1)/.test(r.baseURL),
      r.id + ' 是本地服务，不该标成免费档：' + r.baseURL);
  }
  const ids = free.map((r) => r.id);
  for (const must of ['kilo', 'gemini', 'open_router']) {
    assert.ok(ids.includes(must), '免费档应包含 ' + must + '，实际 ' + ids.join(','));
  }
});

t('presets.applyPresets：默认 enabled=false，不改原对象，跳过重复与需手工项', () => {
  const presets = require('../src/writers/presets');
  const base = { port: 3091, apiKey: 'k', providers: [{ id: 'kilo', baseURL: 'https://x', enabled: true }] };
  const snapshot = JSON.stringify(base);
  const r = presets.applyPresets(base, ['kilo', 'gemini', 'bedrock', 'no-such-id'], {});
  assert.strictEqual(JSON.stringify(base), snapshot, 'applyPresets 不得修改传入的 config 对象');
  assert.deepStrictEqual(r.added.map((a) => a.id), ['gemini'],
    '只应新增 gemini（kilo 已存在、bedrock 需手工、no-such-id 不存在）');
  const added = r.cfg.providers.find((p) => p.id === 'gemini');
  assert.strictEqual(added.enabled, false, '新增的家必须默认关闭（没 Key 只会白占候选位）');
  assert.strictEqual(added.apiKey, '', '未提供 Key 时 apiKey 必须为空（绝不伪造）');
  assert.strictEqual(added.models.length, 11, 'gemini 应带 11 个模型，实际 ' + added.models.length);
  assert.strictEqual(r.skipped.length, 3, '三个跳过都应记录原因：' + JSON.stringify(r.skipped));
});

t('presets.applyPresets：--enable 与 Key 显式传入时才写入', () => {
  const presets = require('../src/writers/presets');
  const r = presets.applyPresets({ providers: [] }, ['kilo'], { keys: { kilo: 'sk-test-kilo' }, enabled: true, priority: 3 });
  const p = r.cfg.providers[0];
  assert.strictEqual(p.enabled, true, '显式 enabled 应生效');
  assert.strictEqual(p.apiKey, 'sk-test-kilo', '显式 Key 应写入');
  assert.strictEqual(p.priority, 3, 'priority 应生效');
  assert.strictEqual(p.protocol, 'openai-chat', '协议应来自预设');
});

t('presets.presetToProvider：-free 后缀按引擎同规则归一为 as', () => {
  const presets = require('../src/writers/presets');
  const p = presets.presetToProvider({
    id: 'x', baseURL: 'https://x', protocol: 'openai-chat',
    models: [{ id: 'deepseek-v4.1-flash-free' }, { id: 'space-bunny' }],
  }, {});
  assert.strictEqual(p.models[0].as, 'deepseek-v4.1-flash', '带 -free 的应归一去后缀');
  assert.strictEqual(p.models[1].as, undefined, '不带后缀的不应生成 as');
});

/* ==================== 审计 R9：写入层的并发与串行 ====================
 * 这两条都来自宿主层审计（2026-10-25），共同点是"两个动作同时发起时互相踩"：
 *  · saveConfig 的临时文件名只带 pid → 同进程并发保存共用一个临时路径
 *  · restart 没有在飞标记 → killStaleGatewayProcesses 会杀掉对方刚 spawn 的引擎
 */
t('saveConfig：临时文件名必须带随机后缀（同进程并发保存不得共用一个 tmp）', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'save-tmp-'));
  const gm = new GatewayManager({ dataDir: dir, logger: { info: () => {} }, settings: null });
  const good = { port: 3091, apiKey: 'dsh-gateway-test-0123456789abcdef', providers: [{ id: 'a', baseURL: 'https://a.example/v1', apiKey: 'k' }] };
  const r = await gm.saveConfig(JSON.stringify(good));
  assert.strictEqual(r.ok, true, '保存应成功：' + r.error);
  // 落盘正确
  const onDisk = JSON.parse(fs.readFileSync(gm.configPath, 'utf8'));
  assert.strictEqual(onDisk.providers[0].id, 'a');
  // 目录里不得残留任何临时文件（rename 之后 tmp 必须已经不在了）
  const leftovers = fs.readdirSync(dir).filter((f) => f.indexOf('.tmp-') >= 0);
  assert.deepStrictEqual(leftovers, [], '保存后不应留下临时文件：' + JSON.stringify(leftovers));
  // 并发保存两次：两次都必须 ok，且最终内容必须是其中一次的完整内容（不能是半截/ENOENT）
  const cfgA = Object.assign({}, good, { routing: 'failover' });
  const cfgB = Object.assign({}, good, { routing: 'round-robin' });
  const [ra, rb] = await Promise.all([gm.saveConfig(JSON.stringify(cfgA)), gm.saveConfig(JSON.stringify(cfgB))]);
  assert.strictEqual(ra.ok, true, '第一次并发保存失败：' + ra.error);
  assert.strictEqual(rb.ok, true, '第二次并发保存失败（旧实现固定 tmp 名会 ENOENT）：' + rb.error);
  const final = JSON.parse(fs.readFileSync(gm.configPath, 'utf8'));
  assert.ok(final.routing === 'failover' || final.routing === 'round-robin',
    '最终内容应是两次保存之一的完整结果，实际：' + JSON.stringify(final.routing));
  const leftovers2 = fs.readdirSync(dir).filter((f) => f.indexOf('.tmp-') >= 0);
  assert.deepStrictEqual(leftovers2, [], '并发保存后不应留下临时文件：' + JSON.stringify(leftovers2));
});

t('restart：并发调用必须串行（后一次不得杀掉前一次刚起的引擎）', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'restart-lock-'));
  const gm = new GatewayManager({ dataDir: dir, logger: { info: () => {} }, settings: null });
  // 不打桩真起进程，只数"实际执行了几轮 restart 序列"
  let stopCalls = 0, killCalls = 0, startCalls = 0;
  gm.stop = async () => { stopCalls++; await new Promise((r) => setTimeout(r, 20)); };
  gm.killStaleGatewayProcesses = async () => { killCalls++; };
  gm.waitPortFree = async () => {};
  gm.start = async () => { startCalls++; };

  // ⚠ 必须先拿到 promise 本身再比较：`await Promise.all([...])` 解构出来的是**解析后的值**
  //（restart 返回 undefined），拿 undefined === undefined 比较恒真 —— 那是一条
  // "因错误原因通过"的断言（本项目审计明令禁止的形态）。
  const p1 = gm.restart();
  const p2 = gm.restart();
  const p3 = gm.restart();
  assert.strictEqual(p1, p2, '并发的第二次 restart 必须直接拿到第一次的 promise（旧实现会各起一轮）');
  assert.strictEqual(p2, p3, '并发的第三次 restart 必须直接拿到第一次的 promise');
  await Promise.all([p1, p2, p3]);
  assert.strictEqual(stopCalls, 1, '三次并发 restart 只能真正执行一轮，实际 stop 被调用 ' + stopCalls + ' 次');
  assert.strictEqual(killCalls, 1, 'killStaleGatewayProcesses 只能跑一次，实际 ' + killCalls + ' 次');
  assert.strictEqual(startCalls, 1, 'start 只能跑一次，实际 ' + startCalls + ' 次');
  // 串行结束后必须复位：再调一次要真的再执行一轮
  await gm.restart();
  assert.strictEqual(stopCalls, 2, 'restart 结束后 _restarting 必须复位，第二次调用应重新执行');
});

t('GatewayManager._appQuitting：下一次正常启动必须复位（否则真崩溃会被记成"预期内"）', () => {
  // 背景（2026-11-13 复核）：`_appQuitting` 只被置真、**从来没被复位**（全项目 0 处 `= false`）。
  // 一次**中止的**退出之后 —— 关机被别的程序 preventDefault 拦下、或用户在托盘点「退出」后
  // 又改了主意 —— 这个标记会永久留真，于是此后引擎每一次真崩溃都被归因成
  // 「应用正在退出（预期内）」，既不记「非预期退出的现场」，也不进自愈的现场记录路径。
  // 那正是"闪退查不出"的老问题 (b: 1074 关机之外的第二类来源)。
  const dir = fs.mkdtempSync(path.join(tmp, 'appquit-'));
  const gm = new GatewayManager({ dataDir: dir, logger: { info: () => {} }, settings: null });
  assert.strictEqual(gm._appQuitting, false, '新实例不应带"正在退出"标记');

  // 行为侧：能走到 spawn 说明应用活着、并且是主动要把网关拉起来 → 必须复位。
  // unit 里不真 spawn（会起引擎），所以这里断言**源码位置**：复位语句必须在 _doStart 内、
  // 且位于 spawn 之后（放在 spawn 之前会在"启动失败"时也清掉归因，语义就错了）。
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'gateway-manager.js'), 'utf8');
  const start = src.indexOf('async _doStart() {');
  assert.ok(start > 0, '应能找到 _doStart');
  const body = src.slice(start, src.indexOf('\n  async ', start + 10) > 0
    ? src.indexOf('\n  async ', start + 10)
    : src.length);
  const spawnAt = body.indexOf('this.proc = spawn(');
  const resetAt = body.indexOf('this._appQuitting = false;');
  assert.ok(spawnAt > 0, '_doStart 里应该有 spawn');
  assert.ok(resetAt > spawnAt, '_appQuitting 的复位必须写在 spawn 之后（实际 spawn@' + spawnAt + ', reset@' + resetAt + '）');
});

/* ==================== 源码级守卫：鉴权的恒定时间比较 ==================== */

t('引擎 authorized()：必须用摘要 + timingSafeEqual 比较（变异测试证明黑盒用例抓不到它退回 ===）', () => {
  // ⚠ 这条为什么只能做**源码级**断言：
  //
  // 安全面变异测试（_scratch/audit-mutate-security.cjs）把 authorized() 里的
  //     const a = crypto.createHash('sha256').update(given, 'utf8').digest();
  //     const b = crypto.createHash('sha256').update(expect, 'utf8').digest();
  //     return crypto.timingSafeEqual(a, b);
  // 整段替换成 `return given === expect;`，跑全量 222 条用例**一条都没红**。
  //
  // 这是必然的 —— 两种写法在**功能上完全等价**，差别只在"比较耗时是否随
  // 首个不同字节的位置变化"。黑盒测试无法从外部观测到纳秒级差异（噪声远大于信号），
  // 所以这条防线永远不可能被端到端用例保护。能守住的只有"实现形态"本身。
  //
  // 风险到底有多大（如实记录，不夸大）：
  //   · 网关监听 127.0.0.1，攻击者要打时序侧信道得先能在本机跑代码 —— 那时
  //     它能直接读 gateway.config.json，时序攻击毫无意义；
  //   · 所以这是**纵深防御**，不是主要防线。但既然代码里已经这么写了、
  //     注释里也解释了原因，就不该让它被无声地退回 `===`。
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'gateway', 'model-gateway.mjs'), 'utf8');
  const m = src.match(/function authorized\(req, cfg\) \{([\s\S]*?)\n\}/);
  assert.ok(m, '应能找到 authorized 函数体');
  const body = m[1];

  // ① 必须是恒定时间比较，不能是裸字符串相等
  assert.ok(/crypto\.timingSafeEqual\(/.test(body),
    'authorized 必须用 crypto.timingSafeEqual 比较凭据（现在没有 → 可能被退回裸 ===）');
  assert.ok(!/return\s+given\s*===\s*expect/.test(body),
    'authorized 不得直接用 given === expect 比较（功能等价，但会泄漏比较耗时）');

  // ② 比较前必须先过摘要 —— timingSafeEqual 要求两个 Buffer 等长，
  //    直接拿原文比会因长度不同抛异常（那会变成"正确 key 也进不去"，且极难归因）。
  assert.ok(/createHash\('sha256'\)\.update\(given/.test(body) && /createHash\('sha256'\)\.update\(expect/.test(body),
    '两边都必须先 sha256 摘要再比较（timingSafeEqual 要求等长 Buffer）');

  // ③ 空 key / 短 key 必须 fail-closed。
  //    ⚠ 这里只断言 `< 16` 一条 —— 它已经把空串（length 0）包含在内，
  //    第一版还额外断言了 `expect.length === 0) return false`，实测**失败**：
  //    实现里只有 `< 16` 这一个判断。断言一个并不存在（且冗余）的语句，
  //    属于"照着想象中的实现写测试"，比没有测试更糟。
  assert.ok(/expect\.length < 16\) return false/.test(body),
    '配置 apiKey 不足 16 字符（含空串）必须判伪 —— 短 key 爆破面是线性的。'
    + '注意 gateway-manager.js 的配置校验只管 GUI 那条路径，引擎可被直接启动，必须自己守');
});

/* ==================== 2026-11-12 复核审计的回归守卫 ==================== */

t('GatewayManager.maskProxyUrl：带口令的代理地址必须打码（H4 宿主侧同源泄露）', () => {
  const M = GatewayManager.maskProxyUrl;
  const cases = [
    ['http://user:pass@127.0.0.1:7890', 'user', 'pass', '127.0.0.1:7890'],
    ['socks5://alice:s3cr3t@p.example.com:1080', 'alice', 's3cr3t', 'p.example.com:1080'],
  ];
  for (const [raw, user, pass, hostPort] of cases) {
    const out = String(M(raw));
    assert.ok(!out.includes(user), '用户名必须消失：' + out);
    assert.ok(!out.includes(pass), '口令必须消失：' + out);
    assert.ok(out.includes('***'), '打码后应有 ***：' + out);
    assert.ok(out.includes(hostPort), '主机名与端口必须保留：' + out);
  }
  // 没有 userinfo 的原样返回（不能给普通地址加上多余的 ***）
  assert.strictEqual(M('http://127.0.0.1:7890'), 'http://127.0.0.1:7890');
  assert.strictEqual(M('http://p.example.com:8080'), 'http://p.example.com:8080');
  assert.strictEqual(M(''), '');
});

t('checkOutboundTarget：IPv4-mapped IPv6 不得绕过内网闸门（M10 复核）', async () => {
  // 直接从源码抽函数求值 —— main.js 顶层会 require('electron')，不能整体加载。
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.js'), 'utf8');
  const a = src.indexOf('async function checkOutboundTarget');
  const b = src.indexOf('function registerGatewaySecret');
  assert.ok(a > 0 && b > a, '应能在 main.js 里定位 checkOutboundTarget');
  // eslint-disable-next-line no-new-func
  const fn = new Function('require', src.slice(a, b) + '\nreturn checkOutboundTarget;')(require);

  const blocked = [
    'http://[::ffff:192.168.1.1]:8080/v1',
    'http://[::ffff:169.254.169.254]/v1',
    'http://[::ffff:a9fe:a9fe]/v1',
    'http://[::ffff:10.0.0.5]/v1',
    'http://[0:0:0:0:0:ffff:c0a8:101]/v1',
    'http://[::ffff:172.16.3.4]/v1',
    'http://[::ffff:100.64.0.1]/v1',
    // 2026-11-13 复核：只认 `::ffff:` 一种写法等于只堵了字面量，以下都是
    // "IPv6 地址但语义上指向一个 IPv4"的写法，实测曾全部放行。
    'http://[::ffff:0:192.168.1.1]/v1',
    'http://[::ffff:0:169.254.169.254]/v1',
    'http://[::192.168.1.1]/v1',
    'http://[64:ff9b::192.168.1.1]/v1',
    'http://[2002:c0a8:101::]/v1',
    'http://192.168.1.1/v1',
    'http://[fd00::1]/v1',
    'file:///etc/passwd',
  ];
  for (const u of blocked) {
    // eslint-disable-next-line no-await-in-loop
    assert.ok(await fn(u), '应拒绝：' + u);
  }
  const allowed = [
    'http://[::ffff:127.0.0.1]:11434/v1',
    'http://[::ffff:7f00:1]:11434/v1',
    'http://[::ffff:8.8.8.8]/v1',
    'http://127.0.0.1:11434/v1',
    'http://localhost:8080/v1',
    'http://[::1]:8080/v1',
    'http://172.15.3.4/v1',
  ];
  for (const u of allowed) {
    // eslint-disable-next-line no-await-in-loop
    assert.strictEqual(await fn(u), '', '应放行：' + u);
  }
});

t('WorkBuddy 取密钥：helper 必须兼容 loggerGet 返回 Promise/对象（别机"取不到密钥"的真实成因之一）', async () => {
  // 背景（2026-12-03）：1.0.27 在别人的电脑上报
  //   `…\Programs\WorkBuddy\WorkBuddy.exe(返回的不是 version:1 payload)`
  // 而本机一切正常。根因之一是 helper 把 loggerGet() 的返回值**当成字符串**：
  // 某些构建里它返回 Promise，`JSON.stringify(Promise)` 得到 `"{}"`，
  // 落进"不是 version:1 payload"分支 —— 错误信息指向 payload 形状，实际是少了 await。
  //
  // 这条守卫盯的是**实现形态**：只要有人把 helper 改回同步 `String(v)`，这里就红。
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'gateway', 'model-gateway.mjs'), 'utf8');
  const start = src.indexOf('const WORKBUDDY_AT_REST_HELPER =');
  const tail = "'})()';";
  const end = src.indexOf(tail, start);
  assert.ok(start > 0 && end > start, '应能在引擎里定位 WORKBUDDY_AT_REST_HELPER');

  // ⚠ 切片以换行开头，直接 `return` + 表达式会被 ASI 截成 `return;` → 必须包一层括号。
  const expr = src.slice(start + 'const WORKBUDDY_AT_REST_HELPER ='.length, end + tail.length - 1);
  // eslint-disable-next-line no-new-func
  const helper = new Function('return (' + expr + '\n)')();
  assert.strictEqual(typeof helper, 'string', 'helper 必须是可执行的脚本字符串');

  const payload = { version: 1, atRestSecretKey: Buffer.alloc(32, 7).toString('base64') };
  const runWith = async (ret) => {
    let out = '';
    const fakeProcess = {
      _linkedBinding: () => ({ loggerGet: () => ret }),
      stdout: { write: (s) => { out += s; } },
    };
    // eslint-disable-next-line no-new-func
    const fn = new Function('process', 'JSON', 'return (async (process, JSON) => ' + helper + ')(process, JSON);');
    await fn(fakeProcess, JSON);
    return out;
  };
  const parseOk = (out) => {
    try {
      const p = JSON.parse(out);
      return !!p && p.version === 1 && typeof p.atRestSecretKey === 'string';
    } catch { return false; }
  };

  assert.ok(parseOk(await runWith(JSON.stringify(payload))), 'loggerGet 返回字符串时必须能解析');
  assert.ok(parseOk(await runWith(payload)), 'loggerGet 返回对象时必须能解析（旧实现写出 [object Object]）');
  assert.ok(parseOk(await runWith(Promise.resolve(payload))),
    'loggerGet 返回 Promise 时必须 await —— 旧实现写出 "{}"，报错会误指向 payload 形状');
  assert.ok(parseOk(await runWith(Promise.resolve(JSON.stringify(payload)))), 'Promise<string> 同样必须能解析');
});

t('WorkBuddy 取密钥：失败提示必须能区分"没装/指错程序/版本旧/绑了 Promise"', () => {
  // 直接从源码抽两个纯函数求值（引擎顶层会读配置，不能整体加载）。
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'gateway', 'model-gateway.mjs'), 'utf8');
  const a = src.indexOf('function workbuddyProbeHint');
  const b = src.indexOf('/** 跑一次 WorkBuddy 自己的 exe，取回 payload。 */');
  assert.ok(a > 0 && b > a, '应能在引擎里定位 workbuddyProbeHint / describeWorkbuddyBadPayload');
  // eslint-disable-next-line no-new-func
  const mod = new Function(
    'const WORKBUDDY_ELECTRON_BIN_ENV = "WORKBUDDY_ELECTRON_BIN";\n'
    + src.slice(a, b)
    + '\nreturn { workbuddyProbeHint, describeWorkbuddyBadPayload };',
  )();

  const { workbuddyProbeHint, describeWorkbuddyBadPayload } = mod;

  // ① 三种失败形态必须给出**不同**的处置建议，否则用户只能猜。
  const missing = workbuddyProbeHint(['C:\\a\\WorkBuddy.exe(不存在)', 'C:\\b\\WorkBuddy.exe(不存在)']);
  const badBinding = workbuddyProbeHint(['C:\\a\\WorkBuddy.exe(No such binding was linked)']);
  const badPayload = workbuddyProbeHint(['C:\\a\\WorkBuddy.exe(payload version=2（需要 1），键：version)']);
  assert.ok(/非默认目录|没装|没有 WorkBuddy 主程序/.test(missing), '全"不存在"应提示装在非默认目录：' + missing);
  assert.ok(/绑定|版本过旧/.test(badBinding), '绑定缺失应提示版本/指错程序：' + badBinding);
  assert.ok(/version:1|版本过旧|登录/.test(badPayload), 'payload 形状不对应提示升级/登录：' + badPayload);
  assert.notStrictEqual(badBinding, badPayload, '不同成因不得给出同一句提示');
  // 每种提示都必须给出可行动的出路
  for (const s of [missing, badBinding, badPayload]) {
    assert.ok(/apiKey/.test(s), '提示里必须包含"直接写 apiKey"这条最省事的出路：' + s);
  }

  // ② 空 stdout / 空对象 / 缺 key / version 不对，四种形状文案必须互不相同。
  const empty = describeWorkbuddyBadPayload('', null);
  const emptyObj = describeWorkbuddyBadPayload('{}', {});
  const noKey = describeWorkbuddyBadPayload('{"version":1}', { version: 1 });
  const badVer = describeWorkbuddyBadPayload('{"version":2}', { version: 2 });
  const texts = [empty, emptyObj, noKey, badVer];
  assert.strictEqual(new Set(texts).size, 4, '四种坏 payload 必须给出四句不同的说明：' + JSON.stringify(texts));
  assert.ok(/Promise|await/.test(emptyObj), '空对象必须点名"可能是 Promise 没 await"（本项目真实踩过的坑）：' + emptyObj);
  assert.ok(/ELECTRON_RUN_AS_NODE|不是 Electron/.test(empty), '空 stdout 必须点名 fuse/非 Electron：' + empty);
  // 文案里绝不能带出密钥**值**（字段名 atRestSecretKey 出现在"缺 key"的说明里是正常的，
  // 所以只断言真正的密钥材料不出现：40 字符以上的 base64 串）。
  const fakeSecret = Buffer.alloc(32, 0x2a).toString('base64');   // 44 字符
  const withSecret = describeWorkbuddyBadPayload(
    JSON.stringify({ version: 2, atRestSecretKey: fakeSecret }),
    { version: 2, atRestSecretKey: fakeSecret },
  );
  for (const s of [...texts, withSecret]) {
    assert.ok(!/[A-Za-z0-9+/]{40,}={0,2}/.test(s), '诊断文案不得回显密钥材料（base64 长串）：' + s);
  }
});

t('WorkBuddy 取密钥：5.12+ 的 WorkBuddy.exe 是启动器，必须能认出来并优先挑 Electron 主体', () => {
  // 背景（2026-12-03，真实现场）：另一台电脑上装了 WorkBuddy **5.12.2**，日志是
  //   C:\Users\xue.xu\AppData\Local\Programs\WorkBuddy\WorkBuddy.exe(
  //     输出不是 JSON 对象（长度 100）：
  //     "activation-log launch version=5.12.2 pendingRevision=0
  //      activation-log launch child-started pid=18060")
  // 即那个 exe **确实跑起来了**，但它是新版引入的**启动器**，不认 ELECTRON_RUN_AS_NODE，
  // 只会拉起真身就退出 —— 真正的 Electron 在子目录里（约 150–200 MB）。
  //
  // 三个必须同时成立的性质：
  //   ① 启动器的输出被单独命名（否则用户看到"不是 JSON"无从下手）；
  //   ② hint 必须指向"去子目录找工作 / 指向那个大文件"，**不能**说成"升级并登录"；
  //   ③ 候选排序必须让 Electron 主体（有同级 resources/app.asar 的大文件）排在启动器之前 ——
  //      spawn 启动器的副作用是**在用户机器上真的弹出 WorkBuddy 主界面**。
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'gateway', 'model-gateway.mjs'), 'utf8');
  const a = src.indexOf('function workbuddyProbeHint');
  const b = src.indexOf('/** 跑一次 WorkBuddy 自己的 exe，取回 payload。 */');
  assert.ok(a > 0 && b > a, '应能定位 workbuddyProbeHint / describeWorkbuddyBadPayload');
  // eslint-disable-next-line no-new-func
  const mod = new Function('const WORKBUDDY_ELECTRON_BIN_ENV = "WORKBUDDY_ELECTRON_BIN";\n'
    + src.slice(a, b) + '\nreturn { workbuddyProbeHint, describeWorkbuddyBadPayload };')();
  const { workbuddyProbeHint, describeWorkbuddyBadPayload } = mod;

  const launcherOut = 'activation-log launch version=5.12.2 pendingRevision=0\n'
    + 'activation-log launch child-started pid=18060';
  const desc = describeWorkbuddyBadPayload(launcherOut, null);
  assert.ok(/启动器/.test(desc), '启动器输出必须被单独识别成"启动器"：' + desc);
  assert.ok(!/不是 JSON 对象/.test(desc), '不应再笼统地说"不是 JSON 对象"：' + desc);

  const hint = workbuddyProbeHint(['C:\\x\\WorkBuddy.exe(' + desc + ')']);
  assert.ok(/启动器/.test(hint), 'hint 必须点明这是启动器：' + hint);
  assert.ok(/WORKBUDDY_ELECTRON_BIN/.test(hint), 'hint 必须给出显式指定路径这条出路：' + hint);
  assert.ok(/子目录|150|200/.test(hint), 'hint 必须告诉用户真身在子目录/体积多大：' + hint);
  assert.ok(!/升级到最新版/.test(hint), '启动器问题不是"版本过旧"，不得给出升级建议：' + hint);
  assert.ok(/apiKey/.test(hint), 'hint 仍须保留"直接写 apiKey"这条最省事的出路：' + hint);

  // 排序：Electron 主体（体积够大 + 同级 app.asar）必须严格排在启动器/修复器之前。
  const c = src.indexOf('function workbuddyElectronCandidates');
  const d = src.indexOf('/** 自留副本路径');
  assert.ok(c > 0 && d > c, '应能定位候选构造区');
  // ⚠ 切片起点必须取 `function workbuddyElectronCandidates`，不能取 MIN_BYTES 的注释块：
  // 那个常量定义在候选函数**之后**，从它开始切会把真正要检查的排序语句切掉（曾因此假红）。
  const body = src.slice(c, d);
  assert.ok(/workbuddyElectronScore/.test(body), '候选区必须有体积/asar 判据');
  // 断言排序**本身**：仓库里别处也有 `.sort(`，用 /sort\(/ 兜会永远绿。
  // 这里钉的是「按 rank 降序、同分保持原序」这条具体实现。
  assert.ok(/\.sort\(\(a, b\) => \(b\.r - a\.r\) \|\| \(a\.i - b\.i\)\)/.test(body),
    '候选必须按 Electron 主体优先排序（否则会先 spawn 启动器、真的弹出主界面）');
  // 阈值本身要落在合理区间：不能小到把启动器(0.3 MB)/辅助程序当 Electron，
  // 也不能大到把 150–200 MB 的真身排除掉。
  const th = /WORKBUDDY_ELECTRON_MIN_BYTES = (\d+) \* 1024 \* 1024/.exec(body);
  assert.ok(th, '阈值必须是可读的 N * 1024 * 1024 形式');
  const mb = Number(th[1]);
  assert.ok(mb >= 40 && mb <= 100, '阈值应在 40–100 MB 之间（实测真身 195 MB、启动器 0.3 MB）：' + mb);
  // 2026-12-04：新版 WorkBuddy 把主程序装进 `versions\<版本>\WorkBuddy-app.exe`，比安装根深两层。
  // 只扫一层会把 88 MB 的 share-target 辅助程序当成主程序 spawn，报"取不到静态加密密钥"并冷却整账户。
  // 这条钉的是「必须再展开一层版本目录」，防止以后有人把这段扫描当成多余分支删掉。
  assert.ok(/workbuddyExpandedCandidates/.test(body), '候选区应把二层展开独立成 workbuddyExpandedCandidates');
  assert.ok(/\^\(versions\?\|current\|latest\|app\)\$/.test(body),
    '版本目录名匹配（versions/current/latest/app）必须保留');
  assert.ok(/\^v\?\\d\+\(\\\.\\d\+\)\+/.test(body),
    '形如 5.12.3 / v5.12.3 的版本号目录也必须被识别');
});


t('工具输出压缩：只压工具结果、错误结果不压、失败必放行', () => {
  // 背景（2026-12-03）：客户端每一轮都把**完整历史**重发一遍，而一条 40KB 的 `git diff`
  // 会在后续每一轮里重复计费、把早期噪音永远压在上下文里。这里从源码抽 TOOL_SAVER 求值
  // （引擎顶层会读配置，不能整体加载）。
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'gateway', 'model-gateway.mjs'), 'utf8');
  const a = src.indexOf('const TOOL_SAVER = (() => {');
  const end = src.indexOf('\n})();\n', a);
  assert.ok(a > 0 && end > a, '应能在引擎里定位 TOOL_SAVER');
  // eslint-disable-next-line no-new-func
  const TOOL_SAVER = new Function(src.slice(a, end) + '\n})();\nreturn TOOL_SAVER;')();

  const diffBody = 'diff --git a/x.js b/x.js\n@@ -1,100 +1,100 @@\n'
    + Array.from({ length: 300 }, (_, i) => '+added line ' + i).join('\n');
  const longText = diffBody;

  // ① chat 形态：只压 role === 'tool' 的内容，user/assistant 正文一字不动。
  const chat = {
    messages: [
      { role: 'user', content: longText },
      { role: 'assistant', content: longText },
      { role: 'tool', content: longText },
    ],
  };
  const c1 = TOOL_SAVER.compressRequest(chat, 'chat');
  assert.ok(c1.stats.saved > 0, '工具结果必须被压：' + JSON.stringify(c1.stats));
  assert.ok(c1.stats.bytesAfter < c1.stats.bytesBefore, '压完必须更小');
  assert.strictEqual(chat.messages[0].content, longText, '用户正文绝不能被改写');
  assert.strictEqual(chat.messages[1].content, longText, 'assistant 正文绝不能被改写');

  // ② messages（Anthropic）形态：tool_result 压，但 is_error === true 的不许动 ——
  //    错误文本是用户排查问题的唯一线索。
  const blocks = {
    messages: [
      { role: 'user', content: [
        { type: 'tool_result', tool_use_id: 't1', content: longText },
        { type: 'tool_result', tool_use_id: 't2', content: longText, is_error: true },
      ] },
    ],
  };
  const c2 = TOOL_SAVER.compressRequest(blocks, 'messages');
  assert.ok(c2.stats.saved > 0, 'tool_result 应被压');
  assert.strictEqual(blocks.messages[0].content[1].content, longText, 'is_error 的工具结果必须原样保留');

  // ③ responses 形态：只压 function_call_output.output。
  const resp = { input: [
    { type: 'message', role: 'user', content: [{ type: 'input_text', text: longText }] },
    { type: 'function_call_output', call_id: 'c1', output: longText },
  ] };
  const c3 = TOOL_SAVER.compressRequest(resp, 'responses');
  assert.ok(c3.stats.saved > 0, 'function_call_output 应被压');
  assert.strictEqual(resp.input[0].content[0].text, longText, '用户输入分片绝不能被改写');

  // ④ 小文本不动（500 字节以下碰都不碰），避免把短输出压成噪音。
  const small = { messages: [{ role: 'tool', content: 'ok' }] };
  assert.strictEqual(TOOL_SAVER.compressRequest(small, 'chat').stats.saved, 0, '短输出不应被压');

  // ⑤ 失败必放行：畸形输入绝不能抛（抛了就是整条请求 500）。
  for (const bad of [null, undefined, 42, { messages: 'nope' }, { input: [null, 1] }]) {
    assert.doesNotThrow(() => TOOL_SAVER.compressRequest(bad, 'chat'), '畸形输入必须放行：' + JSON.stringify(bad));
  }

  // ⑥ 可关：配置 tokenSaver:false 或环境变量必须整体回退。
  const old = process.env.DSH_GATEWAY_TOKEN_SAVER;
  try {
    delete process.env.DSH_GATEWAY_TOKEN_SAVER;
    assert.strictEqual(TOOL_SAVER.enabled({}), true, '默认必须开');
    assert.strictEqual(TOOL_SAVER.enabled({ tokenSaver: false }), false, '配置可关');
    process.env.DSH_GATEWAY_TOKEN_SAVER = '0';
    assert.strictEqual(TOOL_SAVER.enabled({}), false, '环境变量可关');
  } finally {
    if (old === undefined) delete process.env.DSH_GATEWAY_TOKEN_SAVER;
    else process.env.DSH_GATEWAY_TOKEN_SAVER = old;
  }
});

t('空 body 的 5xx：文案必须能自证原因，且不得凭空造出账户类关键词', () => {
  // 背景（2026-12-03）：上游回 5xx 但响应体是空的时候，旧实现只能引用空字符串，
  // 用户看到 "HTTP 502: " 后面什么都没有，无从判断是网关问题还是上游挂了。
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'gateway', 'model-gateway.mjs'), 'utf8');
  const a = src.indexOf('function emptyBodyFailure');
  const b = src.indexOf('function stopFailoverMessage', a);
  assert.ok(a > 0 && b > a, '应能在引擎里定位 emptyBodyFailure');
  // eslint-disable-next-line no-new-func
  const emptyBodyFailure = new Function(src.slice(a, b) + '\nreturn emptyBodyFailure;')();

  const plain = emptyBodyFailure(502, false);
  assert.ok(/502/.test(plain), '必须点名状态码：' + plain);
  assert.ok(/empty body/i.test(plain), '必须说清响应体是空的：' + plain);
  assert.ok(/retry|another provider/i.test(plain), '必须给出可行动建议：' + plain);

  const withImage = emptyBodyFailure(500, true);
  assert.ok(/image|vision/i.test(withImage), '带图请求必须提示上游可能不支持视觉输入：' + withImage);
  assert.notStrictEqual(plain, withImage, '带图与不带图不得给同一句话');

  // ⚠ 这段文本会进 classifyAccountFailure / 多个正则判定路径：
  // 凭空出现 "insufficient_quota" "rate limit" "unauthorized" 会把"上游挂了"
  // 误判成"账户欠费/被限流"，进而把账户打入冷却。
  const BANNED = /insufficient_quota|rate\s*limit|unauthorized|quota exceeded|credit/i;
  for (const s of [plain, withImage]) {
    assert.ok(!BANNED.test(s), '空体诊断不得含账户类关键词（会被误分类）：' + s);
  }
});

t('有界恢复：续写消息必须按上游协议成形，判据必须挡掉"已经答完/要调工具/超预算"的流', () => {
  // 背景（2026-12-03）：用户报"任务跑到一半只输出思考就停"。那类上游是**正常收尾**的
  //（finish_reason=stop + [DONE] 齐全），任何"腰斩"判据都不命中，只能靠"只有思考、没有正文、
  // 没有工具调用"这条业务判据识别。本用例钉住两件容易改坏的事：
  //   ① appendRecoveryMessage 三种协议的 body 形状（chat / anthropic messages / responses）；
  //   ② recoveryEligible 的每一道闸门（少一道就会把正常的"思考后直接答完"再打一次上游）。
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'gateway', 'model-gateway.mjs'), 'utf8');
  const a = src.indexOf('const RECOVERY_ENABLED = (() => {');
  const b = src.indexOf('function waitDrainOrClose', a);
  assert.ok(a > 0 && b > a, '应能在引擎里定位有界恢复区段');
  const oldMax = process.env.DSH_GATEWAY_RECOVERY_MAX;
  delete process.env.DSH_GATEWAY_RECOVERY_MAX;
  // eslint-disable-next-line no-new-func
  const fn = new Function(src.slice(a, b) + '\nreturn { appendRecoveryMessage, recoveryEligible, RECOVERY_INSTRUCTION, RECOVERY_MAX, RECOVERY_ENABLED };');
  let M;
  try { M = fn(); } finally {
    if (oldMax === undefined) delete process.env.DSH_GATEWAY_RECOVERY_MAX;
    else process.env.DSH_GATEWAY_RECOVERY_MAX = oldMax;
  }

  // 默认配置必须**真的开着**：历史上 `Number(env || 0)` 把默认 1 吃成 0，
  // 判据全绿却永远不触发（2026-12-03 实测踩到）。
  assert.strictEqual(M.RECOVERY_MAX, 1, '默认必须允许 1 次恢复');
  assert.strictEqual(M.RECOVERY_ENABLED, true, '默认必须开启');
  assert.ok(/checkpoint/i.test(M.RECOVERY_INSTRUCTION), '续写指令要提及 checkpoint');
  assert.ok(/Do not call tools/i.test(M.RECOVERY_INSTRUCTION), '续写指令必须禁止再调工具');

  // ① chat：追加一条 user 消息
  const chatBody = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
  const chatNext = M.appendRecoveryMessage(chatBody, 'chat', '想了一半');
  assert.strictEqual(chatNext.messages.length, 2, 'chat 应追加一条消息');
  assert.strictEqual(chatNext.messages[1].role, 'user');
  assert.ok(chatNext.messages[1].content.includes('想了一半'), 'chat 续写消息要带 checkpoint');
  assert.strictEqual(chatBody.messages.length, 1, '不得就地修改原 body');

  // ② anthropic messages：content 是分片数组
  const anthBody = { model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };
  const anthNext = M.appendRecoveryMessage(anthBody, 'messages', '想了一半');
  assert.strictEqual(anthNext.messages.length, 2);
  assert.ok(Array.isArray(anthNext.messages[1].content), 'anthropic 的 content 必须是分片数组');
  assert.strictEqual(anthNext.messages[1].content[0].type, 'text');
  assert.ok(anthNext.messages[1].content[0].text.includes('想了一半'));

  // ③ responses：input 是 item 数组
  const respBody = { model: 'm', input: [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'hi' }] }] };
  const respNext = M.appendRecoveryMessage(respBody, 'responses', '想了一半');
  assert.strictEqual(respNext.input.length, 2);
  assert.strictEqual(respNext.input[1].role, 'user');
  assert.strictEqual(respNext.input[1].content[0].type, 'input_text');
  assert.ok(respNext.input[1].content[0].text.includes('想了一半'));
  // input 是字符串时也得能补（Codex 的短请求就是这种形状）
  const respStr = M.appendRecoveryMessage({ model: 'm', input: 'hi' }, 'responses', '想了一半');
  assert.strictEqual(respStr.input.length, 2);
  assert.ok(respStr.input[1].content[0].text.includes('想了一半'));
  assert.strictEqual(M.appendRecoveryMessage({ model: 'm' }, 'messages', 'x'), null, '没有 messages 数组时返回 null');

  // ④ 判据闸门：每一项单独关掉都必须不触发
  const base = {
    enabled: true, used: 0, clientGone: false, loopTripped: false,
    thinkChars: 12, textChars: 0, toolCount: 0,
    checkpoint: '想了一半', deadline: Date.now() + 60_000,
  };
  assert.strictEqual(M.recoveryEligible(base), true, '基线必须可恢复');
  const off = (patch) => M.recoveryEligible({ ...base, ...patch });
  assert.strictEqual(off({ enabled: false }), false, '关掉开关不得恢复');
  assert.strictEqual(off({ used: 1 }), false, '超过次数上限不得恢复');
  assert.strictEqual(off({ clientGone: true }), false, '客户端走了不得恢复');
  assert.strictEqual(off({ loopTripped: true }), false, '死循环拦截触发时不得恢复');
  assert.strictEqual(off({ thinkChars: 0 }), false, '没有思考不得恢复');
  assert.strictEqual(off({ textChars: 3 }), false, '已有正文不得恢复');
  assert.strictEqual(off({ toolCount: 1 }), false, '要调工具不得恢复');
  assert.strictEqual(off({ checkpoint: '   ' }), false, '空 checkpoint 不得恢复');
  assert.strictEqual(off({ deadline: Date.now() - 1 }), false, '超预算不得恢复');
});

t('有界恢复：术语帧必须延后到恢复之后才收尾（否则续写正文落在终止帧之后被丢弃）', () => {
  // 这是实现里最容易改回去的一处：原先 `[DONE]` 直接 encoder.finish()，
  // 一旦恢复把新流接在同一条客户端 SSE 上，正文就排在 message_stop/completed 之后，
  // 客户端按状态机直接丢掉（真机表现就是"还是没有正文"）。
  const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'gateway', 'model-gateway.mjs'), 'utf8');
  const a = src.indexOf('async function pumpMatrixStream');
  const b = src.indexOf('function canonicalToChatCompletion', a);
  assert.ok(a > 0 && b > a, '应能定位 pumpMatrixStream');
  const body = src.slice(a, b);
  assert.ok(/payload === '\[DONE\]'/.test(body), '仍要识别 [DONE]');
  assert.ok(/sawEnd = true;\s*continue;/.test(body), '[DONE] 必须只记终止标记、当场 continue（不得立即 finish）');
  assert.ok(!/sawEnd = true;\s*encoder\.finish\(\)/.test(body), '不得在 [DONE] 处立即 encoder.finish()');
  assert.ok(/if \(!clientGone && rec\)/.test(body), '恢复分支必须存在');
  assert.ok(/await startRecovery\(\)/.test(body), '必须真的补发续写请求');
  assert.ok(/if \(!clientGone\) encoder\.finish\(\);/.test(body), '收尾必须无条件交给统一的 finish（只要客户端还在）');
});

run();
