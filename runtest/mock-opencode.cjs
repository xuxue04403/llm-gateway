// 模拟 opencode 网关的车道校验：缺 x-opencode-session / x-opencode-request 就 400。
const http = require('http');
const port = Number(process.argv[2] || 3301);
http
  .createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const sid = req.headers['x-opencode-session'];
      const rid = req.headers['x-opencode-request'];
      if (!sid || !rid) {
        const b = JSON.stringify({
          type: 'error',
          error: { type: 'MissingSessionID', message: 'Request is missing x-opencode-session and cannot be routed efficiently' },
        });
        res.writeHead(400, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) });
        return res.end(b);
      }
      const b = JSON.stringify({
        id: 'mock-1', object: 'chat.completion', created: 1, model: 'mock',
        choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) });
      res.end(b);
    });
  })
  .listen(port, '127.0.0.1', () => console.log('mock-opencode on ' + port));
