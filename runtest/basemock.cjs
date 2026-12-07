// 多 baseURL 故障转移的验证用 mock 上游。
//
// 用法：node basemock.cjs <port> [mode]
//   mode = ok     正常应答（默认）
//   mode = 500    永远回 500
//   mode = 429    永远回 429（带限流文案）
//   mode = hang   收下请求但不回应（直到 8s 后断开）—— 用来验证超时换址
//
// 每个请求都会打印一行，便于核对"到底打到了哪个地址"。
const http = require('http');

const port = Number(process.argv[2] || 3430);
const mode = String(process.argv[3] || 'ok');
const tag = `[basemock:${port}:${mode}]`;

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const url = (req.url || '').split('?')[0];
    console.log(`${tag} ${req.method} ${url}`);

    if (mode === 'hang') {
      // 不回应，让客户端自己超时。
      return;
    }
    if (mode === '500') {
      return json(res, 500, { error: { message: 'mock upstream is down', type: 'server_error' } });
    }
    if (mode === '429') {
      return json(res, 429, {
        error: { message: 'rate limit exceeded: tpm 200000', type: 'rate_limit_error' },
      });
    }

    if (req.method === 'GET' && url.endsWith('/models')) {
      return json(res, 200, {
        data: [
          { id: 'multi-alpha', context_length: 200000 },
          { id: 'multi-beta', context_length: 128000 },
        ],
      });
    }

    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {}
    const model = String(body.model || 'multi-alpha');
    const text = `来自端口 ${port} 的应答`;

    if (body.stream === true) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache',
        connection: 'keep-alive',
      });
      const head = { id: 'chatcmpl-base', object: 'chat.completion.chunk', created: 1, model };
      res.write('data: ' + JSON.stringify({ ...head, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ ...head, choices: [{ index: 0, delta: { content: text }, finish_reason: null }] }) + '\n\n');
      res.write('data: ' + JSON.stringify({ ...head, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 9, completion_tokens: 7, total_tokens: 16 } }) + '\n\n');
      res.write('data: [DONE]\n\n');
      return res.end();
    }

    return json(res, 200, {
      id: 'chatcmpl-base',
      object: 'chat.completion',
      created: 1,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 9, completion_tokens: 7, total_tokens: 16 },
    });
  });
});

server.listen(port, '127.0.0.1', () => console.log(`${tag} listening on ${port}`));
