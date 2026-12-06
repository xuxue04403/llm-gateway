// TLS 终结型抓包代理：用本地 CA 签发的证书冒充 developer.amd.com.cn，
// 记录网关真实发出的请求（明文），再原样转发到真实上游。
// 用法：node runtest\mitm.cjs <listenPort> <pfxPath> <pfxPass> <logFile>
const https = require('https');
const fs = require('fs');
const path = require('path');

const port = Number(process.argv[2] || 8443);
const pfx = process.argv[3] || path.join(__dirname, 'mitm', 'leaf.pfx');
const pass = process.argv[4] || 'mitm';
const logPath = process.argv[5] || path.join(__dirname, 'mitm.log');
const log = (...a) => fs.appendFileSync(logPath, a.join(' ') + '\n');

const UPSTREAM_HOST = 'developer.amd.com.cn';

const server = https.createServer({ pfx: fs.readFileSync(pfx), passphrase: pass }, (req, res) => {
  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);
    log(`=== ${new Date().toISOString()} ${req.method} ${req.url}`);
    log('rawHeaders=' + JSON.stringify(req.rawHeaders));
    log('bodyLen=' + body.length + ' body=' + body.toString('utf8'));
    const headers = { ...req.headers, host: UPSTREAM_HOST };
    delete headers['proxy-connection'];
    const up = https.request(
      { hostname: UPSTREAM_HOST, port: 443, path: req.url, method: req.method, headers },
      (r) => {
        const b = [];
        r.on('data', (c) => b.push(c));
        r.on('end', () => {
          log(`<<< ${r.statusCode} ${Buffer.concat(b).toString('utf8').slice(0, 400)}`);
          res.writeHead(r.statusCode, r.headers);
          res.end(Buffer.concat(b));
        });
      }
    );
    up.on('error', (e) => {
      log('!!! ' + e.message);
      res.writeHead(502).end(String(e.message));
    });
    up.end(body);
  });
});

server.listen(port, '127.0.0.1', () => log('# listening ' + port));
