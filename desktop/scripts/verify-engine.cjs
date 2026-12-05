// verify-engine.cjs — 不启动 Electron GUI，直接用 GatewayManager 驱动 Rust 引擎，
// 验证「外壳 → 引擎」这条链路：引擎选择、spawn 参数、健康探测、代理/用量环境变量。
//
// 用法：node scripts/verify-engine.cjs
'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');
const { GatewayManager } = require('../src/gateway-manager');
const { Logger } = require('../src/logger');

const ROOT = path.resolve(__dirname, '..');
const DATA = path.join(ROOT, 'testdata');
const REPO = path.resolve(ROOT, '..');

function wait(ms) { return new Promise((r) => setTimeout(r, ms)); }

function call(port, method, p, body, headers) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = http.request({
      host: '127.0.0.1', port, method, path: p,
      headers: Object.assign({ 'content-type': 'application/json' }, headers || {},
        data ? { 'content-length': data.length } : {}),
    }, (res) => {
      const bufs = [];
      res.on('data', (b) => bufs.push(b));
      res.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(bufs).toString('utf8') }));
    });
    req.on('error', (e) => resolve({ status: 0, body: String(e && e.message) }));
    if (data) req.write(data);
    req.end();
  });
}

(async () => {
  fs.rmSync(DATA, { recursive: true, force: true });
  fs.mkdirSync(path.join(DATA, 'logs'), { recursive: true });
  const cfg = JSON.parse(fs.readFileSync(path.join(REPO, 'runtest', 'fb.config.json'), 'utf8'));
  cfg.port = 3201;
  cfg.proxy = { enabled: false };                      // 本地 mock 不需要代理
  cfg.providers[0].baseURL = 'http://127.0.0.1:3299';
  fs.writeFileSync(path.join(DATA, 'gateway.config.json'), JSON.stringify(cfg, null, 2));

  const logger = new Logger(path.join(DATA, 'logs', 'app.log'));
  const gm = new GatewayManager({ dataDir: DATA, logger, settings: {} });
  const engine = gm.resolveEngine();
  console.log('[1] 引擎选择：', engine.kind, engine.exe, JSON.stringify(engine.args));
  if (engine.kind !== 'rust') { console.error('FAIL: 未选中 Rust 引擎'); process.exit(1); }

  const stateLog = [];
  gm.on('state', () => stateLog.push({ running: gm.running, ready: gm.ready, failed: gm.failed }));

  await gm.start();
  await wait(300);
  console.log('[2] 状态：running=', gm.running, 'ready=', gm.ready, 'failed=', gm.failed, 'port=', gm.port);
  if (!gm.ready) { console.error('FAIL: 端口探测未通过'); await gm.stop(); process.exit(1); }

  const health = await call(gm.port, 'GET', '/health');
  console.log('[3] /health', health.status, health.body.slice(0, 320));
  const hj = JSON.parse(health.body);
  if (hj.engine !== 'rust') console.error('WARN: /health.engine =', hj.engine);

  const key = cfg.apiKey;
  const chat = await call(gm.port, 'POST', '/v1/chat/completions',
    { model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }], stream: false },
    { authorization: 'Bearer ' + key });
  console.log('[4] /v1/chat/completions', chat.status, chat.body.slice(0, 320));

  await wait(600);   // 等 MeteredStream 落账
  const usageDir = path.join(DATA, 'logs', 'usage');
  console.log('[5] 用量目录：', fs.existsSync(usageDir) ? fs.readdirSync(usageDir) : '(不存在)');
  for (const f of (fs.existsSync(usageDir) ? fs.readdirSync(usageDir) : [])) {
    const lines = fs.readFileSync(path.join(usageDir, f), 'utf8').trim().split('\n').filter(Boolean);
    console.log('    ' + f + ' → ' + lines.length + ' 条');
    if (lines.length) console.log('    ' + lines[lines.length - 1]);
  }

  await gm.stop();
  await wait(500);
  console.log('[6] 停止后：running=', gm.running, 'proc=', gm.proc);
  console.log('状态序列：', JSON.stringify(stateLog));
  process.exit(0);
})().catch((e) => { console.error('ERROR', e); process.exit(1); });
