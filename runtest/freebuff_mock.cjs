// freebuff 装饰链的本地假上游：只校验请求形状，不碰真账号。
// 用法: node freebuff_mock.mjs 3299
const http = require('http');
const fs = require('fs');
const port = Number(process.argv[2] || 3299);
const out = [];
function rec(o) {
  out.push(o);
  fs.writeFileSync('runtest/mock-capture.json', JSON.stringify(out, null, 2));
}

const srv = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const raw = Buffer.concat(chunks).toString('utf8');
    let body = null;
    try { body = raw ? JSON.parse(raw) : null; } catch { body = { __raw: raw.slice(0, 500) }; }
    rec({ at: new Date().toISOString(), method: req.method, url: req.url, headers: req.headers, body });

    const send = (code, obj) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(obj));
    };

    if (req.url === '/api/v1/freebuff/models') {
      return send(200, {
        fetchId: 'mock-fetch-1',
        rows: [
          { key: 'mock-key-1', handle: 'fbmock.deepseek-v4.1-flash-efficient', displayName: 'DeepSeek V4.1 Flash Efficient', access: 'free' },
          { key: 'mock-key-2', handle: 'fbmock.deepseek-v4.1-flash-fast', displayName: 'DeepSeek V4.1 Flash Fast', access: 'free' },
        ],
      });
    }
    if (req.url === '/api/v1/freebuff/device-keys') {
      return send(200, { keyId: 'mock-keyid-1' });
    }
    if (req.url === '/api/v1/agent-runs') {
      if (body && body.action === 'START') return send(200, { runId: 'mock-run-1' });
      return send(200, { ok: true });
    }
    if (req.url === '/api/v1/freebuff/session/admission') {
      return send(200, { instanceId: 'cli:mock-attempt-1', expiresAt: Date.now() + 3600_000 });
    }
    if (req.url === '/api/v1/freebuff/session/attempt' || req.url === '/api/v1/freebuff/session') {
      return send(200, { ok: true });
    }
    if (req.url === '/api/v1/chat/completions') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const frames = [
        { id: 'c1', model: body && body.model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] },
        { id: 'c1', model: body && body.model, choices: [{ index: 0, delta: { content: 'MOCK-OK' }, finish_reason: null }] },
        { id: 'c1', model: body && body.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 3, total_tokens: 14 } },
      ];
      for (const f of frames) res.write(`data: ${JSON.stringify(f)}\n\n`);
      res.write('data: [DONE]\n\n');
      return res.end();
    }
    return send(404, { error: { message: `mock: no route ${req.url}` } });
  });
});
srv.listen(port, '127.0.0.1', () => console.log(`mock listening ${port}`));
