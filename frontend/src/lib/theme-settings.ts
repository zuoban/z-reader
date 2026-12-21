import { PRESET_STYLES, type ReaderThemePreset } from '@/lib/reader-theme-presets';

const STORAGE_KEY = 'z-reader-theme';
const CHANGE_EVENT = 'z-reader-theme-change';
const LOCAL_CHANGE = Symbol();

type ThemeSettings = Record<string, unknown> & { preset: ReaderThemePreset };

const DEFAULT_SETTINGS: ThemeSettings = { preset: 'light' };
const DEFAULT_DARK_SETTINGS: ThemeSettings = { preset: 'dark' };
const listeners = new Set<() => void>();
let settings = DEFAULT_SETTINGS;
let storedRaw: string | null = null;

function resolveSystemDefaultSettings(): ThemeSettings {
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      if (window.matchMedia('(prefers-color-scheme: dark)').matches) {
        return DEFAULT_DARK_SETTINGS;
      }
    } catch {
      // Ignore matchMedia errors in restricted environments.
    }
  }
  return DEFAULT_SETTINGS;
}

function normalizePreset(preset: unknown, fallback: ReaderThemePreset): ReaderThemePreset {
  return typeof preset === 'string' && Object.prototype.hasOwnProperty.call(PRESET_STYLES, preset)
    ? (preset as ReaderThemePreset)
    : fallback;
}

function refreshSettings(storageArea?: Storage | null) {
  let storage: Storage;
  let raw: string | null;
  try {
    storage = window.localStorage;
    if (storageArea && storageArea !== storage) return;
    raw = storage.getItem(STORAGE_KEY);
  } catch {
    return;
  }

  if (raw !== storedRaw) {
    storedRaw = raw;
    const systemDefaults = resolveSystemDefaultSettings();
    try {
      const saved = raw === null ? null : JSON.parse(raw);
      settings = saved && typeof saved === 'object' && !Array.isArray(saved)
        ? { ...saved, preset: normalizePreset(saved.preset, systemDefaults.preset) }
        : systemDefaults;
    } catch {
      settings = systemDefaults;
    }
  }
  return storage;
}

function onChange(event: Event) {
  if (!(event instanceof CustomEvent && event.detail === LOCAL_CHANGE)) {
    const storageEvent = event instanceof StorageEvent ? event : null;
    if (storageEvent && storageEvent.key !== null && storageEvent.key !== STORAGE_KEY) return;

    const previous = settings;
    refreshSettings(storageEvent?.storageArea);
    if (settings === previous) return;
  }
  listeners.forEach((listener) => listener());
}

export function subscribeThemeSettings(listener: () => void) {
  if (listeners.size === 0) {
    window.addEventListener('storage', onChange);
    window.addEventListener(CHANGE_EVENT, onChange);
    refreshSettings();
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      window.removeEventListener('storage', onChange);
      window.removeEventListener(CHANGE_EVENT, onChange);
    }
  };
}

export function getDefaultThemeSettings() {
  return DEFAULT_SETTINGS;
}

export function getThemeSettings() {
  if (typeof window === 'undefined') return DEFAULT_SETTINGS;
  if (listeners.size === 0) {
    const previousRaw = storedRaw;
    refreshSettings();
    if (previousRaw === null && storedRaw === null) {
      settings = resolveSystemDefaultSettings();
    }
  }
  return settings;
}

export function updateThemeSettings(update: (current: ThemeSettings) => ThemeSettings) {
  const storage = refreshSettings();
  const systemDefaults = resolveSystemDefaultSettings();
  const next = update(settings);
  settings = { ...next, preset: normalizePreset(next.preset, systemDefaults.preset) };
  // If reading failed, avoid overwriting settings we could not load.
  if (storage) {
    try {
      const raw = JSON.stringify(settings);
      storage.setItem(STORAGE_KEY, raw);
      storedRaw = raw;
    } catch {
      // Keep the new settings in memory for all consumers in this tab.
    }
  }
  window.dispatchEvent(new CustomEvent(CHANGE_EVENT, { detail: LOCAL_CHANGE }));
}
