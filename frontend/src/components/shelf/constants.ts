import { t } from '@/locales';
export const SUPPORTED_FORMATS_ACCEPT = [
  '.epub',
  '.mobi',
  '.azw3',
  '.pdf',
  '.cbz',
  'application/vnd.comicbook+zip',
  'application/epub+zip',
  'application/pdf',
  'application/x-mobipocket-ebook',
].join(',');

// Category names are trimmed and nonempty. null means all books; '' means no category.
export const UNCATEGORIZED_FILTER_ID = '';
export const MAX_BATCH_BOOKS = 500;

export const READING_STATUSES = [
  { value: 'unread', label: t('未读') },
  { value: 'reading', label: t('在读') },
  { value: 'finished', label: t('已读完') },
] as const;

export function automaticReadingStatus(percentage: number) {
  if (percentage >= 100) return 'finished';
  return percentage > 0 ? 'reading' : 'unread';
}

export const SUPPORTED_FORMAT_LABELS = ['EPUB', 'MOBI', 'AZW3', 'PDF', 'CBZ'] as const;

// Harmonized stationery tints in light mode and rich muted slates in dark mode.
export const FALLBACK_COVER_PALETTES = [
  { bg: '#eef2ff', fg: '#312e81', darkBg: '#232849', darkFg: '#e0e7ff', bar: '#4f46e5' },
  { bg: '#eef1f5', fg: '#1e293b', darkBg: '#222834', darkFg: '#e2e8f0', bar: '#475569' },
  { bg: '#edf4f0', fg: '#1b4332', darkBg: '#192f28', darkFg: '#d1fae5', bar: '#2d6a4f' },
  { bg: '#f8efef', fg: '#6b2c2c', darkBg: '#362125', darkFg: '#fee2e2', bar: '#b55454' },
  { bg: '#edf4fa', fg: '#1c425e', darkBg: '#182b3b', darkFg: '#e0f2fe', bar: '#2e6f9e' },
  { bg: '#f7f2e8', fg: '#5a3e1b', darkBg: '#33291b', darkFg: '#fef3c7', bar: '#b07d32' },
  { bg: '#f3eff8', fg: '#412b63', darkBg: '#2c223f', darkFg: '#ede9fe', bar: '#6d4ca6' },
  { bg: '#eaf4f4', fg: '#1d4649', darkBg: '#172e31', darkFg: '#ccfbf1', bar: '#2a7b7f' },
] as const;

export const FALLBACK_COVER_VARIANTS = ['editorial', 'band', 'ruled'] as const;
export type FallbackCoverVariant = (typeof FALLBACK_COVER_VARIANTS)[number];

function hashBookId(bookId: string, seed = 0): number {
  let hash = seed;
  for (let i = 0; i < bookId.length; i += 1) {
    hash = Math.imul(31, hash) + bookId.charCodeAt(i);
  }
  return hash >>> 0;
}

export function getFallbackCoverPalette(bookId: string) {
  return FALLBACK_COVER_PALETTES[hashBookId(bookId) % FALLBACK_COVER_PALETTES.length];
}

export function getFallbackCoverVariant(bookId: string): FallbackCoverVariant {
  return FALLBACK_COVER_VARIANTS[hashBookId(bookId, 0x9e3779b1) % FALLBACK_COVER_VARIANTS.length];
}
