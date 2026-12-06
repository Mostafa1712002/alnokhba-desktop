(async () => {
  const s = await window.settingsApi.load();
  document.getElementById('url').value = s.url;
  for (const t of s.types) {
    const sel = document.getElementById(t);
    sel.add(new Option('— بدون —', ''));
    for (const name of s.list) sel.add(new Option(name, name, false, s.printers[t] === name));
  }
  document.getElementById('f').addEventListener('submit', async (ev) => {
    ev.preventDefault();
    const printers = Object.fromEntries(s.types.map((t) => [t, document.getElementById(t).value]));
    const ok = await window.settingsApi.save({ url: document.getElementById('url').value.trim(), printers });
    if (!ok) document.getElementById('err').textContent = 'الرابط لازم يبدأ بـ http:// أو https://';
  });
})();
