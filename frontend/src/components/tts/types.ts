import { t } from '@/locales';
export type TTSStatusTone = 'idle' | 'active' | 'warning' | 'error';

export type { TTSVisibleStatus as TTSStatusInfo, TTSSleepTimer } from '@/lib/tts-helpers';

export const RATE_OPTIONS = [
  { label: t('1倍'), value: 0 },
  { label: t('1.25倍'), value: 25 },
  { label: t('1.5倍'), value: 50 },
  { label: t('1.75倍'), value: 75 },
  { label: t('2倍'), value: 100 },
] as const;

export const HIGHLIGHT_MODE_OPTIONS = [
  ['word', t('词语')],
  ['sentence', t('句子')],
] as const;

export const SLEEP_TIMER_MINUTES = [15, 30, 60] as const;

export function getStatusColor(tone: TTSStatusTone): string {
  switch (tone) {
    case 'error':
      return 'var(--reader-panel-danger)';
    case 'warning':
      return 'var(--reader-panel-warning)';
    case 'active':
      return 'var(--reader-panel-accent)';
    default:
      return 'var(--reader-panel-muted)';
  }
}
