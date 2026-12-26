import { ApiError, assertCurrentAccess, parseApiError, requestApi } from '@/lib/auth-api';
import { createAbortController } from '@/lib/config';
import { getAccessGeneration } from '@/lib/library-access';
import { parseReaderLocator } from '@/lib/reader-locator';
import { t } from '@/locales';

const PAGE_BOOKS = 8;
const PAGE_BUDGET_MS = 60_000;

interface LibraryMatch {
  cfi: string;
  section_label: string;
  progress: number;
  excerpt: { pre: string; match: string; post: string };
}

interface LibraryBookMatches {
  book_id: string;
  title: string;
  items: LibraryMatch[];
  truncated: boolean;
}

export interface LibrarySearchPage {
  books: LibraryBookMatches[];
  scanned: number;
  failed: number;
  timed_out: number;
  no_text: number;
  skipped_sections: number;
  next_cursor?: string;
}

async function searchBatch(
  params: URLSearchParams,
  generation: string | null,
  signal: AbortSignal,
): Promise<LibrarySearchPage> {
  // Keep the timeout active through response decoding as well as the headers.
  const { controller, timeoutId } = createAbortController();
  const abort = () => controller.abort(signal.reason);
  signal.addEventListener('abort', abort, { once: true });
  try {
    const response = await requestApi(`/api/books/content-search?${params}`, {
      signal: controller.signal,
    }, null);
    if (!response.ok) throw await parseApiError(response, t('全文搜索失败，请重试'));
    const page: LibrarySearchPage = await response.json();
    assertCurrentAccess(generation);
    controller.signal.throwIfAborted();
    const counts = [page.scanned, page.failed, page.timed_out, page.no_text, page.skipped_sections];
    if (!Array.isArray(page.books) || counts.some(n => !Number.isSafeInteger(n) || n < 0) ||
        (page.next_cursor !== undefined && typeof page.next_cursor !== 'string') ||
        page.books.some(book => typeof book.book_id !== 'string' || !book.book_id ||
          typeof book.title !== 'string' || !Array.isArray(book.items) ||
          book.items.some(item => !parseReaderLocator(item.cfi) || !Number.isFinite(item.progress) ||
            typeof item.section_label !== 'string' || typeof item.excerpt?.match !== 'string' ||
            typeof item.excerpt.pre !== 'string' || typeof item.excerpt.post !== 'string'))) {
      throw new Error('Invalid search response');
    }
    return page;
  } catch (error) {
    if (signal.aborted || error instanceof ApiError) throw error;
    if (controller.signal.aborted) throw new Error(t('全文搜索超时，请重试'));
    throw new Error(t('全文搜索中断，请检查网络后重试'));
  } finally {
    signal.removeEventListener('abort', abort);
    clearTimeout(timeoutId);
  }
}

// The server releases its slot between batches. Accumulate at most one visible
// page and surface the cursor when either the book or time budget is reached.
export async function searchLibraryContent(
  query: string,
  cursor: string,
  onProgress: (page: LibrarySearchPage) => void,
  signal: AbortSignal,
) {
  const generation = getAccessGeneration();
  const deadline = Date.now() + PAGE_BUDGET_MS;
  let page: LibrarySearchPage = {
    books: [], scanned: 0, failed: 0, timed_out: 0, no_text: 0, skipped_sections: 0,
  };
  do {
    signal.throwIfAborted();
    assertCurrentAccess(generation);
    const remaining = PAGE_BOOKS - page.books.length;
    const params = new URLSearchParams({ q: query, limit: String(remaining) });
    if (cursor) params.set('cursor', cursor);
    const batch = await searchBatch(params, generation, signal);
    signal.throwIfAborted();
    assertCurrentAccess(generation);
    if (batch.books.length > remaining || (batch.next_cursor && batch.next_cursor === cursor)) {
      throw new Error(t('全文搜索中断，请重试'));
    }
    cursor = batch.next_cursor ?? '';
    page = {
      books: page.books.concat(batch.books),
      scanned: page.scanned + batch.scanned,
      failed: page.failed + batch.failed,
      timed_out: page.timed_out + batch.timed_out,
      no_text: page.no_text + batch.no_text,
      skipped_sections: page.skipped_sections + batch.skipped_sections,
      next_cursor: cursor,
    };
    onProgress(page);
  } while (cursor && page.books.length < PAGE_BOOKS && Date.now() < deadline);
}
