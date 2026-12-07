// dump-dom.mjs —— 用 CDP 抓当前页面的 DOM 结构与静态资源加载错误
// 用法：node dump-dom.mjs <cdpPort>
const port = Number(process.argv[2] || 9362)

async function targets() {
  const r = await fetch(`http://127.0.0.1:${port}/json`)
  return r.json()
}

async function waitTarget(ms = 15000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    try {
      const list = await targets()
      const t = list.find((x) => x.type === 'page' && x.url.includes('tauri.localhost'))
      if (t) return t
    } catch {}
    await new Promise((r) => setTimeout(r, 300))
  }
  throw new Error('等不到 WebView2 页面')
}

const t = await waitTarget()
const ws = new WebSocket(t.webSocketDebuggerUrl)
let id = 0
const pending = new Map()
const events = []
ws.onmessage = (ev) => {
  const m = JSON.parse(ev.data)
  if (m.id && pending.has(m.id)) {
    const { resolve } = pending.get(m.id)
    pending.delete(m.id)
    resolve(m)
  } else if (m.method) events.push(m)
}
await new Promise((res, rej) => {
  ws.onopen = res
  ws.onerror = rej
})

function send(method, params = {}) {
  const myId = ++id
  return new Promise((resolve) => {
    pending.set(myId, { resolve })
    ws.send(JSON.stringify({ id: myId, method, params }))
  })
}

await send('Runtime.enable')
await send('Log.enable')
await send('Page.enable')
await send('Network.enable')
await new Promise((r) => setTimeout(r, 1500))

async function evalJs(expr) {
  const r = await send('Runtime.evaluate', {
    expression: `(async () => { ${expr} })()`,
    awaitPromise: true,
    returnByValue: true,
    allowUnsafeEvalBlockedByCSP: true,
  })
  if (r.result?.exceptionDetails) {
    return { __error: JSON.stringify(r.result.exceptionDetails).slice(0, 800) }
  }
  return r.result?.result?.value
}

const info = await evalJs(`
  const body = document.body;
  return {
    readyState: document.readyState,
    href: location.href,
    title: document.title,
    bodyChildren: body ? [...body.children].map(c => c.tagName + (c.id ? '#' + c.id : '') + (c.className ? '.' + String(c.className).split(' ').join('.') : '')) : null,
    bodyText: body ? body.innerText.slice(0, 300) : null,
    scripts: [...document.querySelectorAll('script')].map(s => s.src || '(inline)'),
    hasLgw: typeof window.lgw,
    hasTauri: typeof window.__TAURI__,
    hasBridge: typeof window.__lgwShell,
  }
`)

const resourceErrs = events
  .filter((e) => e.method === 'Network.loadingFailed')
  .map((e) => ({ id: e.params.requestId, err: e.params.errorText, blocked: e.params.blockedReason }))
const consoleErrs = events
  .filter((e) => e.method === 'Runtime.consoleAPICalled' && e.params.type === 'error')
  .map((e) => e.params.args.map((a) => a.value ?? a.description ?? a.type).join(' ').slice(0, 300))
const exceptions = events
  .filter((e) => e.method === 'Runtime.exceptionThrown')
  .map((e) => (e.params.exceptionDetails.exception?.description || e.params.exceptionDetails.text || '').slice(0, 400))

console.log(JSON.stringify({ info, resourceErrs, consoleErrs, exceptions }, null, 2))
ws.close()
