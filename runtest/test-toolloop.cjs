// 验证 toolLoop：8 轮完全相同的工具调用 + 相同结果 → 网关应本地作答，一次都不打上游。
const http = require('http');

const PORT = Number(process.argv[2] || 3305);
const KEY = 'lgw-0123456789abcdef0123456789abcdef';

function post(path, body, stream) {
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
          'x-api-key': KEY,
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

function round(i) {
  return [
    { type: 'function_call', call_id: 'c' + i, name: 'search', arguments: JSON.stringify({ q: 'same' }) },
    { type: 'function_call_output', call_id: 'c' + i, output: 'no results' },
  ];
}

(async () => {
  const before = JSON.parse((await get('/health')).body).guards;
  console.log('before:', JSON.stringify(before));

  // 1) Responses 协议，8 轮相同
  const input = [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: 'go' }] }];
  for (let i = 0; i < 8; i++) input.push(...round(i));
  const r1 = await post('/v1/responses', { model: 'normal-alpha', stream: false, input, store: false });
  console.log('responses status=' + r1.status, 'local=' + /死循环/.test(r1.body));
  if (r1.status !== 200 || !/死循环/.test(r1.body)) console.log('  body:', r1.body.slice(0, 300));

  // 2) chat 协议，8 轮相同
  const messages = [{ role: 'user', content: 'go' }];
  for (let i = 0; i < 8; i++) {
    messages.push({
      role: 'assistant',
      tool_calls: [{ id: 'c' + i, type: 'function', function: { name: 'search', arguments: JSON.stringify({ q: 'same' }) } }],
    });
    messages.push({ role: 'tool', tool_call_id: 'c' + i, content: 'no results' });
  }
  const r2 = await post('/v1/chat/completions', { model: 'normal-alpha', stream: false, messages });
  console.log('chat status=' + r2.status, 'local=' + /死循环/.test(r2.body));
  if (r2.status !== 200 || !/死循环/.test(r2.body)) console.log('  body:', r2.body.slice(0, 300));

  // 3) Anthopic 协议，8 轮相同
  const am = [{ role: 'user', content: 'go' }];
  for (let i = 0; i < 8; i++) {
    am.push({ role: 'assistant', content: [{ type: 'tool_use', id: 'c' + i, name: 'search', input: { q: 'same' } }] });
    am.push({ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c' + i, content: 'no results' }] });
  }
  const r3 = await post('/v1/messages', { model: 'normal-alpha', max_tokens: 64, messages: am });
  console.log('messages status=' + r3.status, 'local=' + /死循环/.test(r3.body));
  if (r3.status !== 200 || !/死循环/.test(r3.body)) console.log('  body:', r3.body.slice(0, 300));

  // 4) 反例：结果每轮不同 → 绝不能拦
  const messages2 = [{ role: 'user', content: 'go' }];
  for (let i = 0; i < 8; i++) {
    messages2.push({
      role: 'assistant',
      tool_calls: [{ id: 'c' + i, type: 'function', function: { name: 'search', arguments: JSON.stringify({ q: 'q' + i }) } }],
    });
    messages2.push({ role: 'tool', tool_call_id: 'c' + i, content: 'result ' + i });
  }
  const r4 = await post('/v1/chat/completions', { model: 'normal-alpha', stream: false, messages: messages2 });
  console.log('varying status=' + r4.status, 'blocked=' + /死循环/.test(r4.body), '(应为 false)');

  const after = JSON.parse((await get('/health')).body).guards;
  console.log('after:', JSON.stringify(after));
  console.log('toolLoop delta =', after.toolLoop - before.toolLoop, '(应为 3)');
})();
