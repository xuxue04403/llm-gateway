// 验证 roomy：请求体能装进 normal-alpha（200k）但装不进 loop-alpha（8192）时，
// loop-alpha 应被排到队尾，且**不能被删除**（前一个失败后仍要轮到它）。
const http = require('http');

const PORT = Number(process.argv[2] || 3305);
const KEY = 'lgw-0123456789abcdef0123456789abcdef';

function get(path) {
  return new Promise((resolve) => {
    http
      .get({ host: '127.0.0.1', port: PORT, path }, (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (buf += c));
        res.on('end', () => resolve({ status: res.statusCode, body: buf }));
      })
      .on('error', (e) => resolve({ status: 0, body: String(e) }));
  });
}

function post(path, body) {
  return new Promise((resolve) => {
    const data = Buffer.from(JSON.stringify(body), 'utf8');
    const req = http.request(
      {
        host: '127.0.0.1',
        port: PORT,
        path,
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'content-length': data.length,
          authorization: 'Bearer ' + KEY,
        },
      },
      (res) => {
        let buf = '';
        res.setEncoding('utf8');
        res.on('data', (c) => (buf += c));
        res.on('end', () => resolve({ status: res.statusCode, body: buf }));
      }
    );
    req.on('error', (e) => resolve({ status: 0, body: String(e) }));
    req.end(data);
  });
}

(async () => {
  const before = JSON.parse((await get('/health')).body).guards;
  console.log('before:', JSON.stringify(before));

  // 约 40k tokens 的请求体（160k 字符）：装得进 200k 的 normal-alpha，
  // 装不进 8192 的 loop-alpha。两个供应商都声明了这两个模型。
  const filler = 'x'.repeat(160000);
  const r = await post('/v1/chat/completions', {
    model: 'loop-alpha',
    stream: false,
    messages: [{ role: 'user', content: filler }],
  });
  console.log('status=' + r.status, 'len=' + r.body.length);

  const after = JSON.parse((await get('/health')).body).guards;
  console.log('after:', JSON.stringify(after));
  console.log('roomy delta =', after.roomy - before.roomy, '(应为 1)');
})();
