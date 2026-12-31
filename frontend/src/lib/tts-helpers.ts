import { t } from '@/locales';
export const TTS_SESSION_TTL = 7 * 24 * 60 * 60 * 1000;

export interface TTSSessionSnapshot {
  cfi: string;
  timestamp: number;
}

export interface TTSVisibleStatus {
  headline: string;
  detail?: string;
  tone?: 'idle' | 'active' | 'warning' | 'error';
}

export type TTSSleepTimerMode = 'off' | 'minutes' | 'chapter';

export interface TTSSleepTimer {
  mode: TTSSleepTimerMode;
  minutes?: number;
  endsAt?: number;
  label: string;
}

export function getTTSSessionKey(bookId?: string): string | null {
  return bookId ? `z-reader-tts-session:${bookId}` : null;
}

export function formatRemainingTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return t('即将结束');

  const rounded = Math.ceil(seconds);
  if (rounded < 60) return t('剩余 {0} 秒', rounded);

  const minutes = Math.floor(rounded / 60);
  const restSeconds = rounded % 60;
  return restSeconds > 0 ? t('剩余 {0} 分 {1} 秒', minutes, restSeconds) : t('剩余 {0} 分', minutes);
}

export function formatChapterRemainingTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 5) return t('本章即将结束');
  if (seconds < 60) return t('本章约剩不到 1 分钟');
  return t('本章约剩 {0} 分钟', Math.max(1, Math.round(seconds / 60)));
}

export function normalizeMetadataText(value: unknown): string {
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => normalizeMetadataText(item))
      .filter(Boolean)
      .join(' / ');
  }
  if (value && typeof value === 'object') {
    const record = value as Record<string, unknown>;
    return (
      normalizeMetadataText(record.name) ||
      normalizeMetadataText(record.value) ||
      normalizeMetadataText(record.label) ||
      normalizeMetadataText(record.text)
    );
  }
  return '';
}
