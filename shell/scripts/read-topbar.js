return JSON.stringify({
  status: document.querySelector('#statusText')?.textContent,
  endpoint: document.querySelector('#endpointText')?.textContent,
  endpointTitle: document.querySelector('#endpointText')?.title,
  pillTitle: document.querySelector('#statusPill')?.title,
  ver: document.querySelector('#brandVer')?.textContent,
  bridge: typeof window.lgw,
  port: window.LG?.state?.gateway?.port,
  fallback: window.LG?.state?.gateway?.portFallback,
  run: window.LG?.state?.gateway?.running,
})
