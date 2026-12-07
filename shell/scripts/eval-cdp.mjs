// eval-cdp.mjs — 在 WebView2 里跑一段表达式并把结果打印出来
//
// 用途：smoke.mjs 只证明"页面渲染出来了"。要证明**动作真的能用**（预览、
// 写入、恢复、读取使用记录……），只能真的在页面里调一次 window.lgw.*，
// 看返回值与磁盘变化。这个脚本就是那个"调一次"的工具。
//
// 用法：node eval-cdp.mjs <cdpPort> <表达式文件或内联表达式>
//   · 参数以 @ 开头时当文件路径读取（表达式较长时用文件，免得命令行里的
//     引号被 pwsh 吃掉一半）
//   · 表达式在页面的全局作用域里执行，可以 await
import fs from 'node:fs';
import http from 'node:http';

const PORT = Number(process.argv[2] || 9333);
const ARG = process.argv[3] || '1+1';
const EXPR = ARG.startsWith('@') ? fs.readFileSync(ARG.slice(1), 'utf8') : ARG;

function getJson(url) {
  return new Promise((resolve, reject) => {
    http
      .get(url, (res) => {
        let b = '';
        res.on('data', (d) => (b += d));
        res.on('end', () => {
          try {
            resolve(JSON.parse(b));
          } catch (e) {
            reject(e);
          }
        });
      })
      .on('error', reject);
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
  const rpc = (method, params) => {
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
  };
  await rpc('Runtime.enable');
  const r = await rpc('Runtime.evaluate', {
    expression: `(async () => { ${EXPR} })()`,
    awaitPromise: true,
    returnByValue: true,
    allowUnsafeEvalBlockedByCSP: true,
  });
  if (r.exceptionDetails) {
    console.error('EXCEPTION:', JSON.stringify(r.exceptionDetails, null, 2).slice(0, 3000));
    process.exit(2);
  }
  const v = r.result?.value;
  console.log(typeof v === 'string' ? v : JSON.stringify(v, null, 2));
  ws.close();
};

main().catch((e) => {
  console.error('EVAL FAILED:', e.message);
  process.exit(1);
});
