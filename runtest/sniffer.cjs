// 请求嗅探器：记录完整请求（方法/路径/头/体），并回一个最小成功 JSON。
// 用法：node runtest\sniffer.cjs <port> <logfile>
const http = require('http');
const fs = require('fs');
const path = require('path');

const port = Number(process.argv[2] || 3298);
const logPath = process.argv[3] || path.join(__dirname, 'sniffer.log');
const log = (...a) => fs.appendFileSync(logPath, a.join(' ') + '\n');

http
  .createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      log('=== ' + new Date().toISOString() + ' ' + req.method + ' ' + req.url);
      log('headers=' + JSON.stringify(req.headers, null, 1));
      log('body=' + body.slice(0, 800));
      const payload = {
        id: 'sniff-1',
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: 'sniff',
        choices: [{ index: 0, message: { role: 'assistant', content: 'OK' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      };
      const buf = Buffer.from(JSON.stringify(payload), 'utf8');
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': buf.length });
      res.end(buf);
    });
  })
  .listen(port, '127.0.0.1', () => log('# listening ' + port));
