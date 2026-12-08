// drag-test.mjs — 供应商拖拽排序端到端验证
//
// 背景：Tauri 2 默认注册 wry 的 drag-drop handler（WebView2 里 RegisterDragDrop），
// 会截走页面内的 HTML5 拖拽事件。修复 = WebviewWindowBuilder 上调
// disable_drag_drop_handler()。本脚本验证修复后 dragstart/drop 真的到达 DOM、
// 且数组顺序真的变了。
//
// 用法：node drag-test.mjs <cdpPort> <截图输出路径>
import http from 'node:http';
import fs from 'node:fs';

const PORT = Number(process.argv[2] || 9371);
const SHOT = process.argv[3] || 'drag-after.png';

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let b = '';
      res.on('data', (d) => (b += d));
      res.on('end', () => {
        try { resolve(JSON.parse(b)); } catch (e) { reject(e); }
      });
    }).on('error', reject);
  });
}

async function waitTargets(timeoutMs = 20000) {
  const start = Date.now();
  for (;;) {
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      const page = list.find(
        (t) => t.type === 'page' && (t.url.includes('tauri.localhost') || /LLM Gateway/.test(t.title || '')),
      );
      if (page) return page;
    } catch (_) {}
    if (Date.now() - start > timeoutMs) throw new Error('等待 WebView2 调试端口超时');
    await new Promise((r) => setTimeout(r, 400));
  }
}

const main = async () => {
  const target = await waitTargets();
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((res, rej) => {
    ws.onopen = res;
    ws.onerror = () => rej(new Error('WebSocket 连接失败'));
  });
  let seq = 0;
  const rpc = (method, params) => new Promise((resolve, reject) => {
    const id = ++seq;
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
  const evalJs = async (expression) => {
    const r = await rpc('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error('EXCEPTION: ' + JSON.stringify(r.exceptionDetails).slice(0, 2000));
    return r.result?.value;
  };

  await rpc('Runtime.enable');
  await rpc('Page.enable');

  // 1) 切到供应商页
  await evalJs(`(() => { const b = document.querySelector('.nav-item[data-view="providers"]'); if (b) b.click(); return !!b; })()`);
  await new Promise((r) => setTimeout(r, 900));

  // 2) 注入 4 个假供应商（不碰真实配置，只验证渲染层拖拽行为）
  const injected = await evalJs(`(() => {
    LG.config.providers = [
      { id: 'p-alpha', baseURL: 'https://alpha.test', apiKey: 'k1', priority: 1, models: [] },
      { id: 'p-beta',  baseURL: 'https://beta.test',  apiKey: 'k2', priority: 1, models: [] },
      { id: 'p-gamma', baseURL: 'https://gamma.test', apiKey: 'k3', priority: 1, models: [] },
      { id: 'p-delta', baseURL: 'https://delta.test', apiKey: 'k4', priority: 1, models: [] },
    ];
    LG.renders.providers();
    window.__dragLog = [];
    for (const t of ['dragstart', 'dragend', 'dragover', 'dragleave', 'drop']) {
      document.addEventListener(t, (e) => {
        const idx = e.target.dataset && e.target.dataset.idx;
        window.__dragLog.push(t + (idx === undefined ? '' : '#' + idx));
      }, true);
    }
    return LG.config.providers.map((p) => p.id).join(',');
  })()`);

  // 3) 第 1 行 handle 与第 3 行的坐标
  const from = await evalJs(`(() => {
    const r = document.querySelectorAll('#provList .prov')[0].querySelector('.handle').getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);
  const to = await evalJs(`(() => {
    const r = document.querySelectorAll('#provList .prov')[2].getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`);

  // 4) 真实输入事件序列：按下 → 分步移动（跨过拖拽阈值）→ 释放
  await rpc('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
  const steps = 14;
  for (let i = 1; i <= steps; i++) {
    const x = from.x + (to.x - from.x) * i / steps;
    const y = from.y + (to.y - from.y) * i / steps;
    await rpc('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'left', buttons: 1 });
    await new Promise((r) => setTimeout(r, 40));
  }
  await rpc('Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 });
  await new Promise((r) => setTimeout(r, 600));

  // 5) 结果：数组顺序 / DOM 顺序 / 拖拽事件日志
  const orderAfter = await evalJs(`LG.config.providers.map((p) => p.id).join(',')`);
  const domAfter = await evalJs(`[...document.querySelectorAll('#provList .prov')].map((r) => r.querySelector('.name b').textContent).join(',')`);
  const evLog = JSON.parse(await evalJs(`JSON.stringify(window.__dragLog || [])`));

  const shot = await rpc('Page.captureScreenshot', { format: 'png' });
  fs.writeFileSync(SHOT, Buffer.from(shot.data, 'base64'));

  const report = {
    injected: injected.split(','),
    from, to,
    orderAfter: orderAfter.split(','),
    domAfter: domAfter.split(','),
    dragEvents: evLog,
  };
  const reportFile = SHOT.replace(/\.png$/, '.report.json');
  fs.writeFileSync(reportFile, JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  console.log('report ->', reportFile);
  ws.close();
};

main().catch((e) => {
  console.error('DRAG TEST FAILED:', e.message);
  process.exit(1);
});
