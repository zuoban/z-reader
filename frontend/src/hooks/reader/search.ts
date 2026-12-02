import { api } from '@/lib/api';
import type {
  BookSearchCallbacks,
  BookSearchExcerpt,
  BookSearchOutcome,
  BookSearchResultItem,
} from './types';

export const MAX_BOOK_SEARCH_RESULTS = 500;

export function normalizeSearchExcerpt(
  excerpt: string | Partial<BookSearchExcerpt> | undefined,
  fallbackQuery: string,
): BookSearchExcerpt {
  if (excerpt && typeof excerpt === 'object') {
    return {
      pre: typeof excerpt.pre === 'string' ? excerpt.pre : '',
      match: typeof excerpt.match === 'string' ? excerpt.match : '',
      post: typeof excerpt.post === 'string' ? excerpt.post : '',
    };
  }

  if (typeof excerpt === 'string') {
    if (fallbackQuery) {
      const idx = excerpt.toLowerCase().indexOf(fallbackQuery.toLowerCase());
      if (idx !== -1) {
        return {
          pre: excerpt.slice(0, idx),
          match: excerpt.slice(idx, idx + fallbackQuery.length),
          post: excerpt.slice(idx + fallbackQuery.length),
        };
      }
    }
    return { pre: excerpt, match: '', post: '' };
  }

  return { pre: '', match: fallbackQuery, post: '' };
}

export async function searchBookContent(
  bookId: string,
  query: string,
  callbacks?: BookSearchCallbacks,
  signal?: AbortSignal,
): Promise<BookSearchOutcome> {
  const trimmedQuery = query.trim();
  if (!trimmedQuery || signal?.aborted) {
    return { total: 0, supported: true, truncated: false };
  }

  let total = 0;
  let truncated = false;
  let completed = false;
  let skippedSections = 0;

  await api.streamBookContentSearch(
    bookId,
    trimmedQuery,
    {
      onEvent: (event) => {
        if (signal?.aborted) return;
        if (event.type === 'progress' && typeof event.progress === 'number') {
          const clamped = Number.isFinite(event.progress)
            ? Math.max(0, Math.min(1, event.progress))
            : 0;
          callbacks?.onProgress?.(clamped);
          return;
        }
        if (event.type === 'results' && Array.isArray(event.items)) {
          const sectionLabel =
            typeof event.section_label === 'string' ? event.section_label : '';
          const batch: BookSearchResultItem[] = [];
          for (const item of event.items) {
            if (!item?.cfi) continue;
            batch.push({
              cfi: item.cfi,
              excerpt: normalizeSearchExcerpt(item.excerpt, trimmedQuery),
              sectionLabel,
            });
          }
          if (batch.length === 0) return;

          const remaining = MAX_BOOK_SEARCH_RESULTS - total;
          if (remaining <= 0) {
            truncated = true;
            return;
          }
          const accepted = batch.length > remaining ? batch.slice(0, remaining) : batch;
          total += accepted.length;
          callbacks?.onResults?.(accepted);
          if (batch.length > remaining) {
            truncated = true;
          }
          return;
        }
        if (event.type === 'done') {
          completed = true;
          skippedSections = event.skipped_sections ?? 0;
          if (event.truncated) {
            truncated = true;
          }
        }
      },
    },
    signal,
  );

  if (!completed && !signal?.aborted) throw new Error('书内搜索中断');
  return {
    total,
    supported: true,
    truncated,
    ...(skippedSections > 0 ? { skippedSections } : {}),
  };
}
