import { api } from '@/lib/api';
import { parseReaderLocator } from '@/lib/reader-locator';
import { t } from '@/locales';
import type {
  BookSearchCallbacks,
  BookSearchExcerpt,
  BookSearchOutcome,
  BookSearchResultItem,
} from './types';

import { MAX_BOOK_SEARCH_RESULTS } from './search-constants';

export { MAX_BOOK_SEARCH_RESULTS };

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
      const literal = fallbackQuery.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const match = new RegExp(literal, 'iu').exec(excerpt);
      if (match) {
        return {
          pre: excerpt.slice(0, match.index),
          match: match[0],
          post: excerpt.slice(match.index + match[0].length),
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
        if (signal?.aborted || completed) return;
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
            if (typeof item?.cfi !== 'string' || !parseReaderLocator(item.cfi)) continue;
            if (total + batch.length >= MAX_BOOK_SEARCH_RESULTS) {
              truncated = true;
              break;
            }
            batch.push({
              cfi: item.cfi,
              excerpt: normalizeSearchExcerpt(item.excerpt, trimmedQuery),
              sectionLabel,
            });
          }
          if (batch.length === 0) return;

          total += batch.length;
          callbacks?.onResults?.(batch);
          return;
        }
        if (event.type === 'done') {
          completed = true;
          const skipped = event.skipped_sections ?? 0;
          if (Number.isSafeInteger(skipped) && skipped > 0) skippedSections = skipped;
          truncated ||= event.truncated === true;
        }
      },
    },
    signal,
  );

  if (!completed && !signal?.aborted) throw new Error(t('书内搜索中断'));
  return {
    total,
    supported: true,
    truncated,
    ...(skippedSections > 0 ? { skippedSections } : {}),
  };
}
