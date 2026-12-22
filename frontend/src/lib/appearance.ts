/**
 * App appearance (light / dark / follow system) for shelf, login, landing and dialogs.
 * Reading themes (white / sepia / green / night) live in theme-settings and only drive the
 * reader route. When no appearance was ever chosen, the legacy reader preset still decides.
 */
export type Appearance = 'system' | 'light' | 'dark';

const STORAGE_KEY = 'z-reader-appearance';
const CHANGE_EVENT = 'z-reader-appearance-change';
const DARK_QUERY = '(prefers-color-scheme: dark)';

export type AppearanceSnapshot = Appearance | 'unset';

const listeners = new Set<() => void>();

export function isAppearance(value: unknown): value is Appearance {
  return value === 'system' || value === 'light' || value === 'dark';
}

export function getAppearanceSnapshot(): AppearanceSnapshot {
  if (typeof window === 'undefined') return 'unset';
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    return isAppearance(raw) ? raw : 'unset';
  } catch {
    return 'unset';
  }
}

export function getServerAppearanceSnapshot(): AppearanceSnapshot {
  return 'unset';
}

export function setStoredAppearance(appearance: Appearance) {
  try {
    window.localStorage.setItem(STORAGE_KEY, appearance);
  } catch {
    // Keep the in-memory notification so the current tab still updates.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT));
}

function notify() {
  listeners.forEach((listener) => listener());
}

function onStorage(event: StorageEvent) {
  if (event.key === null || event.key === STORAGE_KEY) notify();
}

export function subscribeAppearance(listener: () => void) {
  if (listeners.size === 0) {
    window.addEventListener('storage', onStorage);
    window.addEventListener(CHANGE_EVENT, notify);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(CHANGE_EVENT, notify);
    }
  };
}

export function getSystemDark(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia(DARK_QUERY).matches;
  } catch {
    return false;
  }
}

export function subscribeSystemDark(listener: () => void) {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') {
    return () => {};
  }
  let query: MediaQueryList;
  try {
    query = window.matchMedia(DARK_QUERY);
  } catch {
    return () => {};
  }
  query.addEventListener?.('change', listener);
  return () => query.removeEventListener?.('change', listener);
}
