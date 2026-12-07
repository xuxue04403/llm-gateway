return (async () => {
  const pv = await window.lgw.writePreview('dsh', {});
  const ap = await window.lgw.writeApply('dsh', {});
  const rs = await window.lgw.writeRestore('dsh');
  return { previewOk: !!pv.ok, guard: pv.guard||[], applyOk: !!ap.ok, backups: ap.backups||[], restoreOk: !!rs.ok, restoreFrom: rs.from||null, restoreErr: rs.error||null };
})();
