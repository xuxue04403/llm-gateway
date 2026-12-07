// smoke.mjs — 逐页截图 + 控制台错误采集
//
// 目的：Tauri 外壳换了实现（Electron → WebView2），渲染层虽然一行没改，
// 但桥接、CSP、文件加载方式都变了。必须真的把每一页**渲染出来看一眼**，
// 而不是只确认进程活着。
//
// 用法：node smoke.mjs <webview2 user data dir 或窗口 pid> …
// 实现：用 CDP（--remote-debugging-port）连 WebView2，逐页切换 + 截图 + 收 console。
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const OUT = process.argv[2] || 'shots';
const PORT = Number(process.argv[3] || 9333);
const VIEWS = ['dashboard', 'providers', 'models', 'clients', 'settings', 'usage', 'logs', 'help'];

fs.mkdirSync(OUT, { recursive: true });

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => {
        try {
          resolve(JSON.parse(b));
        } catch (e) {
          reject(e);
        }
      });
    }).on('error', reject);
  });
}

async function waitTargets(timeoutMs = 30000) {
  const start = Date.now();
  for (;;) {
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      // Tauri 2 在 Windows 上把前端挂在 http://tauri.localhost/（不是文件路径），
      // 所以按 title / type 认页面，不能按 url 里有没有 index.html 认。
      const page = list.find(
        (t) => t.type === 'page' && (t.url.includes('tauri.localhost') || /LLM Gateway/.test(t.title || '')),
      );
      if (page) return page;
    } catch (_) {}
    if (Date.now() - start > timeoutMs) throw new Error('等待 WebView2 调试端口超时');
    await new Promise((r) => setTimeout(r, 500));
  }
}

function wsConnect(url) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.onopen = () => resolve(ws);
    ws.onerror = (e) => reject(new Error('WebSocket 连接失败'));
  });
}

let seq = 0;
function rpc(ws, method, params) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    const onMsg = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id !== id) return;
      ws.removeEventListener('message', onMsg);
      if (m.error) reject(new Error(`${method}: ${JSON.stringify(m.error)}`));
      else resolve(m.result);
    };
    ws.addEventListener('message', onMsg);
    ws.send(JSON.stringify({ id, method, params: params || {} }));
  });
}

const logs = [];
const viewFacts = [];

async function main() {
  const target = await waitTargets();
  const ws = await wsConnect(target.webSocketDebuggerUrl);
  ws.addEventListener('message', (ev) => {
    const m = JSON.parse(ev.data);
    if (m.method === 'Runtime.consoleAPICalled') {
      const args = (m.params.args || []).map((a) => a.value ?? a.description ?? a.type).join(' ');
      logs.push(`[console.${m.params.type}] ${args}`);
    } else if (m.method === 'Runtime.exceptionThrown') {
      const d = m.params.exceptionDetails;
      logs.push(`[exception] ${d.text} ${d.exception?.description || ''}`);
    } else if (m.method === 'Log.entryAdded') {
      logs.push(`[log.${m.params.entry.level}] ${m.params.entry.text}`);
    }
  });
  await rpc(ws, 'Runtime.enable');
  await rpc(ws, 'Log.enable');
  await rpc(ws, 'Page.enable');

  // 等首屏渲染完成
  await new Promise((r) => setTimeout(r, 2500));

  for (const v of VIEWS) {
    await rpc(ws, 'Runtime.evaluate', {
      expression: `(() => { const b = document.querySelector('.nav-item[data-view="${v}"]'); if (b) b.click(); return !!b; })()`,
      awaitPromise: true,
    });
    await new Promise((r) => setTimeout(r, v === 'usage' ? 1800 : 900));
    const shot = await rpc(ws, 'Page.captureScreenshot', { format: 'png' });
    const file = path.join(OUT, `${v}.png`);
    fs.writeFileSync(file, Buffer.from(shot.data, 'base64'));
    const facts = await rpc(ws, 'Runtime.evaluate', {
      expression: `JSON.stringify({
        view: '${v}',
        active: !!document.querySelector('#view-${v}.active'),
        textLen: (document.querySelector('#view-${v}')?.innerText || '').length,
        head: (document.querySelector('#view-${v}')?.innerText || '').slice(0, 160).replace(/\\s+/g, ' '),
        brandVer: document.querySelector('#brandVer')?.textContent || '',
        bridge: window.__lgwShell || 'none',
        hasLgw: !!window.lgw
      })`,
      returnByValue: true,
    });
    viewFacts.push(JSON.parse(facts.result.value));
  }

  const errs = logs.filter((l) => /exception|\[\s*error\s*\]|console\.error/i.test(l));
  const report = { views: viewFacts, errorCount: errs.length, errors: errs.slice(0, 60), logCount: logs.length };
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));

  // 干净的关闭
  await rpc(ws, 'Browser.close').catch(() => {});
  ws.close();
}

main().catch((e) => {
  console.error('SMOKE FAILED:', e.message);
  fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ fatal: e.message, logs }, null, 2));
  process.exit(1);
});
