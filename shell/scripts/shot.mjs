// shot.mjs — 用 CDP 的 Page.captureScreenshot 截图（不依赖窗口是否可见）
import fs from 'node:fs';
import http from 'node:http';

const PORT = Number(process.argv[2] || 9361);
const OUT = process.argv[3] || 'shot.png';
const WS_TARGET = process.argv[4] || '';

function getJson(url) {
  return new Promise((res, rej) => {
    http.get(url, (r) => {
      let b = '';
      r.on('data', (d) => (b += d));
      r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } });
    }).on('error', rej);
  });
}

const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
const page = list.find((t) => t.type === 'page' && (t.url.includes('tauri.localhost') || /LLM Gateway/.test(t.title || '')));
if (!page) { console.error('找不到页面：' + JSON.stringify(list.map((t) => t.type))); process.exit(2); }

const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
let seq = 0;
const rpc = (method, params) => new Promise((res, rej) => {
  const id = ++seq;
  const onMsg = (ev) => {
    const m = JSON.parse(ev.data);
    if (m.id !== id) return;
    ws.removeEventListener('message', onMsg);
    if (m.error) rej(new Error(JSON.stringify(m.error)));
    else res(m.result);
  };
  ws.addEventListener('message', onMsg);
  ws.send(JSON.stringify({ id, method, params: params || {} }));
});

const r = await rpc('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
fs.writeFileSync(OUT, Buffer.from(r.data, 'base64'));
console.log('saved: ' + OUT);
ws.close();
