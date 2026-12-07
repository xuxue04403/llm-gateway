return (async () => {
  const out = { detect: null, targets: {} };
  const d = await window.lgw.writeDetect();
  out.detect = (d.targets || []).map(t => ({ id: t.id, installed: t.installed }));

  for (const id of ['claude-code', 'codex', 'opencode', 'envscript', 'dsh']) {
    const pv = await window.lgw.writePreview(id, {});
    const rec = {
      previewOk: !!pv.ok,
      guard: pv.guard || [],
      warnings: (pv.warnings || []).length,
      fileCount: (pv.files || []).length,
    };
    if (pv.ok && rec.guard.length === 0) {
      const ap = await window.lgw.writeApply(id, {});
      rec.applyOk = !!ap.ok;
      rec.applyFiles = ap.files || [];
      rec.backups = ap.backups || [];
      rec.error = ap.error || null;
      rec.nextSteps = (ap.nextSteps || []).length;
    }
    out.targets[id] = rec;
  }
  return out;
})();
