// 记录型 HTTP 正向代理：absolute-form 与 CONNECT 都支持。
// 用途：抓 Node / Rust 网关发往上游的真实请求头，做逐项 diff。
// 用法：node runtest\proxycap.cjs <port> <logfile>
const http = require('http');
const https = require('https');
const net = require('net');
const fs = require('fs');
const { URL } = require('url');

const port = Number(process.argv[2] || 3296);
const logPath = process.argv[3] || require('path').join(__dirname, 'proxycap.log');
const log = (...a) => fs.appendFileSync(logPath, a.join(' ') + '\n');

const server = http.createServer((req, res) => {
  if (!/^https?:\/\//i.test(req.url)) {
    res.writeHead(400).end('absolute-form only');
    return;
  }
  const u = new URL(req.url);
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    log('=== ' + new Date().toISOString() + ' ' + req.method + ' ' + u.href);
    log(JSON.stringify(req.headers, null, 1));
    log('body=' + body.toString('utf8').slice(0, 500));
    const headers = { ...req.headers, host: u.host };
    delete headers['proxy-connection'];
    const up = https.request(
      { hostname: u.hostname, port: u.port || 443, path: u.pathname + u.search, method: req.method, headers },
      (r) => {
        const b = [];
        r.on('data', (c) => b.push(c));
        r.on('end', () => {
          log('<<< ' + r.statusCode + ' ' + Buffer.concat(b).toString('utf8').slice(0, 300));
          res.writeHead(r.statusCode, r.headers);
          res.end(Buffer.concat(b));
        });
      }
    );
    up.on('error', (e) => {
      log('!!! upstream error ' + e.message);
      res.writeHead(502).end(String(e.message));
    });
    up.end(body);
  });
});

server.on('connect', (req, sock, head) => {
  const [host, p] = req.url.split(':');
  log('=== CONNECT ' + req.url + ' ' + new Date().toISOString());
  const up = net.connect(Number(p) || 443, host, () => {
    sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head && head.length) up.write(head);
    up.pipe(sock);
    sock.pipe(up);
  });
  up.on('error', () => sock.destroy());
  sock.on('error', () => up.destroy());
});

server.listen(port, '127.0.0.1', () => log('# listening ' + port));
