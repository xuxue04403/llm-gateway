// 三项防护的验证用 mock 上游。
//
// 用法：node guardmock.cjs <port>
//   POST /v1/chat/completions  body.model 决定行为：
//     loop-*    → 流式吐 300 个完全相同的片段（环守卫必须切断）
//     normal-*  → 流式吐一段正常文本（环守卫不能误判）
//   GET  /v1/models            → 声明几家的窗口，供 roomy 用
//
// 刻意做成"上游越快把循环吐完，越能证明是网关主动切断而不是上游自己结束"。
const http = require('http');

const port = Number(process.argv[2] || 3422);

function sse(res, frames) {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
  for (const f of frames) res.write(f);
  res.end();
}

function frame(obj) {
  return 'data: ' + JSON.stringify(obj) + '\n\n';
}

const server = http.createServer((req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const url = (req.url || '').split('?')[0];

    if (req.method === 'GET' && url.endsWith('/models')) {
      const body = JSON.stringify({
        data: [
          { id: 'loop-alpha', context_length: 8192 },
          { id: 'normal-alpha', context_length: 200000 },
        ],
      });
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      });
      return res.end(body);
    }

    let body = {};
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
    } catch {}
    const model = String(body.model || '');
    const wantStream = body.stream === true;

    const head = {
      id: 'chatcmpl-mock',
      object: 'chat.completion.chunk',
      created: 1,
      model,
    };

    if (model.startsWith('loop-')) {
      // 300 个一模一样的片段：任何"看内容重复"的实现都必须判出来。
      // 顺序严格遵守 SSE：先 role，再正文增量，最后 finish + usage。
      const frames = [
        frame({ ...head, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] }),
      ];
      for (let i = 0; i < 300; i++) {
        frames.push(
          frame({
            ...head,
            choices: [{ index: 0, delta: { content: '正在思考。 ' }, finish_reason: null }],
          })
        );
      }
      frames.push(
        frame({
          ...head,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 10, completion_tokens: 900, total_tokens: 910 },
        })
      );
      frames.push('data: [DONE]\n\n');
      if (wantStream) return sse(res, frames);
      // 非流式：整包回一段同样重复的正文
      const full = '正在思考。 '.repeat(300);
      const b = JSON.stringify({
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        created: 1,
        model,
        choices: [{ index: 0, message: { role: 'assistant', content: full }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 900, total_tokens: 910 },
      });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) });
      return res.end(b);
    }

    const text = '第一段正常内容。 第二段讲另一件事。 第三段收尾。';
    if (wantStream) {
      const frames = [
        frame({ ...head, choices: [{ index: 0, delta: { role: 'assistant' }, finish_reason: null }] }),
      ];
      for (const piece of text.split(/(?<=。)/)) {
        frames.push(
          frame({ ...head, choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] })
        );
      }
      frames.push(
        frame({
          ...head,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
          usage: { prompt_tokens: 12, completion_tokens: 20, total_tokens: 32 },
        })
      );
      frames.push('data: [DONE]\n\n');
      return sse(res, frames);
    }
    const b = JSON.stringify({
      id: 'chatcmpl-mock',
      object: 'chat.completion',
      created: 1,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 12, completion_tokens: 20, total_tokens: 32 },
    });
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(b) });
    res.end(b);
  });
});

server.listen(port, '127.0.0.1', () => console.log('guardmock on ' + port));
