return (function () {
  const box = document.querySelector('#guardsBox');
  if (!box) return { error: 'no #guardsBox' };
  const cards = [...box.querySelectorAll('.stat-card')].map(c => ({
    label: c.querySelector('.stat-label')?.innerText.trim(),
    value: c.querySelector('.stat-value')?.innerText.trim(),
    sub: c.querySelector('.stat-sub')?.innerText.trim(),
  }));
  return { cards, footer: box.querySelector('.hint')?.innerText.replace(/\s+/g, ' ').trim() };
})();
