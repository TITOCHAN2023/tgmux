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
    const buttons = [...document.querySelectorAll('[data-theme-set]')];
    const mark = () => buttons.forEach((b) => b.setAttribute('aria-pressed', String(b.dataset.themeSet === choice())));
    mark();
    for (const b of buttons) {
      b.addEventListener('click', () => {
        try {
          localStorage.setItem(KEY, b.dataset.themeSet);
        } catch {}
        apply();
        mark();
      });
    }
  });
})();
