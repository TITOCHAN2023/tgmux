// Light, dark, or as the system says. Loaded before the first paint (a classic script in <head>), so a
// dark page does not flash white. The web terminal has its own switch (term.js).
(() => {
  const KEY = 'tgmux-theme';
  const system = window.matchMedia('(prefers-color-scheme: dark)');
  const read = () => {
    try {
      return localStorage.getItem(KEY);
    } catch {
      return null;
    }
  };
  const choice = () => (['light', 'dark'].includes(read()) ? read() : 'auto');
  const apply = () => {
    document.documentElement.dataset.theme = choice() === 'auto' ? (system.matches ? 'dark' : 'light') : choice();
  };
  system.addEventListener('change', apply);
  apply();
  document.addEventListener('DOMContentLoaded', () => {
    const sel = document.getElementById('theme');
    if (!sel) return;
    sel.value = choice();
    sel.addEventListener('change', () => {
      try {
        localStorage.setItem(KEY, sel.value);
      } catch {}
      apply();
    });
  });
})();
