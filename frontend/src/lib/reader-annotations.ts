import { t } from '@/locales';
import type { Bookmark, BookmarkMark } from '@/lib/api';

export const annotationStyles = {
  yellow: { label: t('黄色高亮'), color: '#f5c443' },
  green: { label: t('绿色高亮'), color: '#52c896' },
  blue: { label: t('蓝色高亮'), color: '#69adf5' },
  pink: { label: t('粉色高亮'), color: '#f58ca7' },
  underline: { label: t('下划线'), color: '#d17832' },
} satisfies Record<BookmarkMark, { label: string; color: string }>;

export function bookmarkJumpTarget(bookmark: Bookmark): string {
  // Reflow navigation treats ranges as search matches. Jump to the source point
  // instead, leaving the permanent mark in charge of the selected text.
  return bookmark.mark && bookmark.cfi.startsWith('zr:v1:sec=')
    ? bookmark.cfi.split('&eblk=', 1)[0]
    : bookmark.cfi;
}
