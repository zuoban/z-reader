try {
  const stored = JSON.parse(localStorage.getItem('z-reader-theme'))?.preset;
  const appearance = localStorage.getItem('z-reader-appearance');
  const prefersDark = typeof window.matchMedia === 'function'
    && window.matchMedia('(prefers-color-scheme: dark)').matches;
  const theme = ['dark', 'sepia', 'green', 'light'].includes(stored)
    ? stored
    : (prefersDark ? 'dark' : 'light');
  const readerRoute = location.pathname.startsWith('/read/');
  let appDark = theme === 'dark';
  if (!readerRoute && ['system', 'light', 'dark'].includes(appearance)) {
    appDark = appearance === 'dark' || (appearance === 'system' && prefersDark);
  }
  const scheme = appDark ? 'dark' : 'light';
  const root = document.documentElement;
  root.classList.toggle('dark', appDark);
  root.dataset.readerPreset = theme;
  root.setAttribute('data-mantine-color-scheme', scheme);
  root.style.colorScheme = scheme;
} catch { /* Use the default theme if storage is unavailable. */ }
