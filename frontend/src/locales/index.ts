const storageKey = 'z-reader-language';

function preferredLanguage() {
  if (typeof window === 'undefined') return 'zh-CN';
  const override = new URLSearchParams(location.search).get('lang');
  if (override === 'en' || override === 'zh-CN') return override;
  try {
    return localStorage.getItem(storageKey) === 'en' ? 'en' : 'zh-CN';
  } catch {
    return 'zh-CN';
  }
}

// Load translations before modules construct menus and localized constants.
const messages: Record<string, string> | undefined = preferredLanguage() === 'en'
  ? await import('./en.json').then(module => module.default).catch(() => undefined)
  : undefined;
export const locale = messages ? 'en' : 'zh-CN';
if (typeof document !== 'undefined') document.documentElement.lang = locale;

export function translateError(message: string) {
  return messages && Object.hasOwn(messages, message) ? messages[message] : message;
}

export function t(source: keyof typeof import('./en.json'), ...values: unknown[]): string {
  const pattern = messages?.[source] ?? source;
  if (!values.length) return pattern;
  return pattern.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)]));
}

export function switchLanguage() {
  const next = locale === 'en' ? 'zh-CN' : 'en';
  const url = new URL(location.href);
  try {
    localStorage.setItem(storageKey, next);
    url.searchParams.delete('lang');
  } catch {
    url.searchParams.set('lang', next);
  }
  if (url.href === location.href) location.reload();
  else location.replace(url.href);
}
