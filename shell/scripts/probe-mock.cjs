// 探测功能的自检 mock 上游：只为验证 /models、/chat/completions、/messages 三条路径，
// 不打真实供应商（freebuff 账号 strike 3/5，任何真实调用都要省着用）。
const http = require('http')

const PORT = Number(process.argv[2] || 3411)

function json(res, code, body) {
  const s = JSON.stringify(body)
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(s) })
  res.end(s)
}

const server = http.createServer((req, res) => {
  let body = ''
  req.on('data', (c) => (body += c))
  req.on('end', () => {
    const url = (req.url || '').split('?')[0]
    console.log(`${req.method} ${url} auth=${(req.headers.authorization || '').slice(0, 16)} ua=${(req.headers['user-agent'] || '').slice(0, 24)}`)

    if (url === '/v1/models' && req.method === 'GET') {
      return json(res, 200, {
        object: 'list',
        data: [
          { id: 'mock-vendor/mock-alpha', object: 'model', context_length: 64000, top_provider: { max_completion_tokens: 4096 } },
          { id: 'mock-vendor/mock-beta', object: 'model', context_length: 128000 },
          { id: 'mock-gamma' },
          { id: 'mock-vendor/vision-x', object: 'model', architecture: { input_modalities: ['text', 'image'] } },
        ],
      })
    }

    if (url === '/v1/chat/completions' && req.method === 'POST') {
      let parsed = {}
      try {
        parsed = JSON.parse(body || '{}')
      } catch {}
      // 限流模型：用来验证"429 不能被判成凭据错"
      if (String(parsed.model || '').includes('slow')) {
        return json(res, 429, { error: { message: 'rate limit exceeded: tpm 200000' } })
      }
      return json(res, 200, {
        id: 'mock-c1',
        object: 'chat.completion',
        model: parsed.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
      })
    }

    if (url === '/v1/messages' && req.method === 'POST') {
      return json(res, 200, {
        id: 'msg_mock',
        type: 'message',
        role: 'assistant',
        model: 'mock-alpha',
        content: [{ type: 'text', text: 'hi' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 3, output_tokens: 1 },
      })
    }

    if (url === '/v1/fail401') return json(res, 401, { error: { message: 'invalid api key' } })
    json(res, 404, { error: { message: `no route: ${url}` } })
  })
})

server.listen(PORT, '127.0.0.1', () => console.log(`probe-mock listening on http://127.0.0.1:${PORT}`))
