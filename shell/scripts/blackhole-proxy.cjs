// 一个"端口通、链路坏"的假代理：接受连接后既不转发也不回包。
// 用来复现 2026-12-07 那次事故的形态（7890 端口 TCP 探测通过，但经它到上游全失败），
// 验证引擎会不会因此把整批请求判死，而不是切直连。
const net = require('net')
const PORT = Number(process.argv[2] || 7899)
const server = net.createServer((sock) => {
  console.log(`accepted ${sock.remoteAddress}`)
  sock.on('data', () => {
    /* 故意不回应 */
  })
  sock.on('error', () => {})
})
server.listen(PORT, '127.0.0.1', () => console.log(`blackhole proxy on ${PORT}`))
