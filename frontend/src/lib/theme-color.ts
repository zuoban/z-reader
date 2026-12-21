/** Browser chrome / PWA status bar colors aligned with app theme tokens. */
export const APP_THEME_COLORS = {
  light: '#f8f9fb',
  dark: '#111317',
} as const;

const META_NAME = 'theme-color';
const DYNAMIC_ATTR = 'data-z-reader-theme-color';

/**
 * Set a dynamic theme-color meta (no media query) so the system status bar
 * follows the current app surface. Prefer this over media-based metas while
 * the session is active.
 */
export function applyThemeColor(color: string) {
  if (typeof document === 'undefined') return;

  let meta = document.querySelector<HTMLMetaElement>(
    `meta[name="${META_NAME}"][${DYNAMIC_ATTR}]`
  );

  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute('name', META_NAME);
    meta.setAttribute(DYNAMIC_ATTR, 'true');
    const firstThemeColor = document.head.querySelector(`meta[name="${META_NAME}"]`);
    document.head.insertBefore(meta, firstThemeColor);
  }

  meta.setAttribute('content', color);
}

export function themeColorForAppMode(isDark: boolean): string {
  return isDark ? APP_THEME_COLORS.dark : APP_THEME_COLORS.light;
}
