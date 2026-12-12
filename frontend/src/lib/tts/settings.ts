import { DEFAULT_SETTINGS, FALLBACK_ZH_VOICES, TTS_SETTINGS_KEY } from './types';
import type { TTSSettings, Voice } from './types';

function label(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function normalizeSettings(value: unknown): TTSSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { ...DEFAULT_SETTINGS };
  const { voiceName, rate, style, highlightMode } = value as Partial<TTSSettings>;
  return {
    voiceName: label(voiceName) || DEFAULT_SETTINGS.voiceName,
    rate: typeof rate === 'number' && Number.isFinite(rate) && rate > -100 && rate <= 100
      ? rate : DEFAULT_SETTINGS.rate,
    style: style === null ? undefined : label(style) || DEFAULT_SETTINGS.style,
    highlightMode: highlightMode === 'sentence' ? 'sentence' : DEFAULT_SETTINGS.highlightMode,
  };
}

export function loadTTSSettings(): TTSSettings {
  if (typeof window === 'undefined') return { ...DEFAULT_SETTINGS };
  try {
    return normalizeSettings(JSON.parse(localStorage.getItem(TTS_SETTINGS_KEY) ?? 'null'));
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

export function saveTTSSettings(settings: TTSSettings): void {
  if (typeof window === 'undefined') return;
  try {
    const saved = normalizeSettings(settings);
    const style = settings.style === undefined ? null : saved.style;
    localStorage.setItem(TTS_SETTINGS_KEY, JSON.stringify({ ...saved, style }));
  } catch {
    return;
  }
}

export function voiceLocale(name: string): string {
  return name.match(/^[a-z]{2,3}-(?:[A-Z][a-z]{3}-)?[A-Z]{2}(?=-)/)?.[0] ?? '';
}

export function mergeVoicesWithFallback(voices: Voice[], preferredVoiceName?: string): Voice[] {
  const merged = new Map<string, Voice>();

  function add(voice: Partial<Voice>) {
    const name = label(voice?.ShortName) || label(voice?.Name);
    if (!name) return;
    const previous = merged.get(name);
    const styles = Array.isArray(voice.StyleList)
      ? [...new Set(voice.StyleList.map(label).filter(Boolean))]
      : previous?.StyleList;
    const display = label(voice.DisplayName) || previous?.DisplayName || name;
    merged.set(name, {
      Name: name,
      ShortName: name,
      DisplayName: display,
      LocalName: label(voice.LocalName) || previous?.LocalName || display,
      Locale: label(voice.Locale) || previous?.Locale || voiceLocale(name),
      Gender: label(voice.Gender) || previous?.Gender || '',
      StyleList: styles,
    });
  }

  FALLBACK_ZH_VOICES.forEach(add);
  voices.forEach(add);
  const preferred = label(preferredVoiceName);
  if (preferred && !merged.has(preferred)) {
    add({ Name: preferred, StyleList: ['general'] });
  }

  return Array.from(merged.values());
}
