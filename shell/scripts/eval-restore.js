return (async () => {
  const out = {};
  for (const id of ['claude-code','codex','opencode','envscript','dsh']) {
    const r = await window.lgw.writeRestore(id);
    out[id] = { ok: !!r.ok, from: r.from || null, error: r.error || null };
  }
  return out;
})();
