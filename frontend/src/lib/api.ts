import { postBookFile } from '@/lib/book-upload';
import {
  DEFAULT_TIMEOUT,
  isAbortLikeError,
} from '@/lib/config';
import { getAccessGeneration } from '@/lib/library-access';
import {
  ApiError,
  AUTH_EXPIRED_EVENT,
  assertCurrentAccess,
  authApi,
  fetchApi,
  handleAuthResponse,
  onAccessRotate,
  parseApiError,
  requestApi,
} from '@/lib/auth-api';
import type {
  BookManifest,
  RenderedPDFPageText,
  RenderedSection,
} from '@/lib/types';

export { ApiError, AUTH_EXPIRED_EVENT, handleAuthResponse };
export { PERSONAL_LIBRARY } from '@/lib/library-access';

// Keep encoded UUID status paths below 4 KiB, leaving room for HTTP headers.
const BOOK_STATUS_BATCH_SIZE = 100;
const MAX_SEARCH_EVENT_CHARS = 4 * 1024 * 1024;
const MANIFEST_PREFETCH_TTL_MS = 30_000;
const MAX_MANIFEST_PREFETCH_CACHE = 24;

interface CachedManifestEntry {
  generation: string | null;
  expiresAt: number;
  promise: Promise<BookManifest>;
}

const manifestPrefetchCache = new Map<string, CachedManifestEntry>();
onAccessRotate(() => manifestPrefetchCache.clear());

export interface ContentSearchStreamEvent {
  type: 'progress' | 'results' | 'done';
  progress?: number;
  section?: number;
  section_label?: string;
  items?: Array<{
    cfi: string;
    excerpt: { pre: string; match: string; post: string };
  }>;
  total?: number;
  truncated?: boolean;
  skipped_sections?: number;
}

export type ReadingStatus = 'unread' | 'reading' | 'finished';

export interface Book {
  id: string;
  user_id: string;
  title: string;
  author: string;
  filename: string;
  format: string;
  size: number;
  content_hash?: string;
  cover_path?: string;
  cover_thumb_path?: string;
  cover_missing?: boolean;
	processing_state?: 'pending' | 'ready' | 'failed';
  category?: string;
  series?: string;
  series_index?: number;
  tags?: string[];
  created_at: string;
  last_read_at?: string;
  reading_status?: ReadingStatus;
  favorite?: boolean;
}

export interface BookPage {
	books: Book[];
	next_cursor?: string;
}

export interface BookQueryOptions {
  category?: string;
  series?: string;
  tag?: string;
  uncategorized?: boolean;
  readingStatus?: ReadingStatus;
  favorite?: boolean;
  query?: string;
  signal?: AbortSignal;
}

export type BookSort = 'recent_read' | 'recent_added' | 'title' | 'author' | 'series';

export interface ResumeBook {
  id: string;
  title: string;
  author: string;
  percentage: number;
}

export interface BookLibrarySummary {
	total: number;
	uncategorized: number;
	categories: Record<string, number>;
  series?: Record<string, number>;
  tags?: Record<string, number>;
  resume_book?: ResumeBook | null;
}

export type ReparseMode = 'missing' | 'auto' | 'force';

export interface BatchReparseBooksResponse {
  id: string;
  mode: ReparseMode;
  status: 'queued' | 'running' | 'completed' | 'cancelled' | 'failed';
  ids: string[];
  updated_ids: string[];
  failed_ids: string[];
  error?: string;
}

const REPARSE_PATH = '/api/books/batch/reparse';

function receiveReparseJob(job: BatchReparseBooksResponse) {
  // A reader may have prefetched an old manifest while this job was running.
  job.updated_ids.forEach((id) => manifestPrefetchCache.delete(id));
  return job;
}

export interface Progress {
  book_id: string;
  user_id: string;
  cfi: string;
  percentage: number;
  device_id?: string;
  updated_at: string;
}

export type BookmarkMark = 'yellow' | 'green' | 'blue' | 'pink' | 'underline';

export interface Bookmark {
  id: string;
  book_id: string;
  user_id: string;
  cfi: string;
  percentage: number;
  chapter?: string;
  quote?: string;
  mark?: BookmarkMark;
  note?: string;
  created_at: string;
}

export interface BookUploadResponse {
  book: Book;
  duplicate: boolean;
}

/** 统一的带认证请求，供 fetchApi 之外的 blob/form 请求使用 */
async function authedFetch(
  path: string,
  options: RequestInit = {},
  timeout: number | null = DEFAULT_TIMEOUT
): Promise<Response> {
  return requestApi(path, options, timeout, true);
}

function buildProgressPayload(
  cfi: string,
  percentage: number,
  options: { expectedUpdatedAt?: string; createOnly?: boolean; deviceId?: string } = {},
) {
  const body: {
    cfi: string;
    percentage: number;
    expected_updated_at?: string;
    create_only?: boolean;
    device_id?: string;
  } = { cfi, percentage };
  if (options.expectedUpdatedAt) body.expected_updated_at = options.expectedUpdatedAt;
  if (options.createOnly) body.create_only = true;
  if (options.deviceId) body.device_id = options.deviceId;
  return JSON.stringify(body);
}

function isUploadedBook(value: unknown): value is Book {
  if (!value || typeof value !== 'object') return false;
  const book = value as Partial<Book>;
  return typeof book.id === 'string' && book.id.trim() !== '' &&
    typeof book.filename === 'string' && book.filename.trim() !== '' &&
    typeof book.title === 'string' && typeof book.author === 'string' &&
    typeof book.format === 'string' && typeof book.user_id === 'string' &&
    typeof book.created_at === 'string' && typeof book.size === 'number' &&
    Number.isSafeInteger(book.size) && book.size >= 0;
}

export const api = {
  login: authApi.login,

  logout: authApi.logout,

  verify: authApi.verify,

  listBooksPage: async (
    cursor?: string, limit = 20, sort: BookSort = 'recent_read', options: BookQueryOptions = {}
  ): Promise<BookPage> => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (cursor) params.set('cursor', cursor);
    if (sort) params.set('sort', sort);
    if (options.category) params.set('category', options.category);
    else if (options.uncategorized) params.set('uncategorized', 'true');
    if (options.series) params.set('series', options.series);
    if (options.tag) params.set('tag', options.tag);
    if (options.readingStatus) params.set('reading_status', options.readingStatus);
    if (options.favorite) params.set('favorite', 'true');
    const query = options.query?.trim();
    if (query) params.set('q', query);
    const path = query ? '/api/books/search' : '/api/books';
    return fetchApi<BookPage>(`${path}?${params}`, { signal: options.signal });
  },

  getBooksStatus: async (bookIds: string[], signal?: AbortSignal): Promise<Book[]> => {
    const books: Book[] = [];
    for (let offset = 0; offset < bookIds.length; offset += BOOK_STATUS_BATCH_SIZE) {
      const params = new URLSearchParams({
        book_ids: bookIds.slice(offset, offset + BOOK_STATUS_BATCH_SIZE).join(','),
      });
      const result = await fetchApi<{ books: Book[] }>(`/api/books/status?${params}`, { signal });
      books.push(...(result.books ?? []));
    }
    return books;
  },

  renameBookCategory: async (from: string, to: string | null): Promise<{
    updated_ids: string[]; category?: string;
  }> => fetchApi('/api/books/categories', {
    method: 'PATCH', body: JSON.stringify({ from, to }),
  }),

  getBookLibrarySummary: async (signal?: AbortSignal): Promise<BookLibrarySummary> => {
    return fetchApi<BookLibrarySummary>('/api/books/summary', { signal });
  },

  getBook: async (id: string, signal?: AbortSignal): Promise<Book> => {
    return fetchApi<Book>(`/api/books/${encodeURIComponent(id)}`, { signal });
  },

  updateBook: async (id: string, data: {
    title?: string; author?: string; category?: string | null;
    series?: string | null; series_index?: number | null; tags?: string[] | null;
    reading_status?: ReadingStatus | null; favorite?: boolean;
  }): Promise<Book> => {
    const book = await fetchApi<Book>(`/api/books/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
    if (data.title !== undefined || data.author !== undefined) {
      manifestPrefetchCache.delete(id);
    }
    return book;
  },

  uploadBook: async (
    file: File,
    signal?: AbortSignal,
    onProgress?: (bytes: number) => void,
  ): Promise<BookUploadResponse> => {
    const generation = getAccessGeneration();
    const res = await postBookFile(file, signal, onProgress);
    assertCurrentAccess(generation);
    handleAuthResponse(res, generation);
    if (!res.ok) {
      const error = await parseApiError(res, '上传失败');
      const retryAfter = res.headers.get('Retry-After')?.trim();
      if (retryAfter) {
        const delay = /^\d+$/.test(retryAfter) ? Number(retryAfter) * 1000
          : /^[a-z]{3}/i.test(retryAfter) ? Date.parse(retryAfter) - Date.now() : NaN;
        if (Number.isSafeInteger(delay)) error.retryAfterMs = Math.max(0, delay);
      }
      if (res.status === 401) throw error;
      assertCurrentAccess(generation);
      signal?.throwIfAborted();
      const duplicate = (error.details as { book?: unknown } | null)?.book;
      if (res.status === 409 && isUploadedBook(duplicate)) {
        return { book: duplicate, duplicate: true };
      }
      throw error;
    }
    const body = await res.text();
    assertCurrentAccess(generation);
    signal?.throwIfAborted();
    if (!body.trim()) throw new ApiError('上传成功但响应为空，请先检查书架', res.status);
    let book: unknown;
    try {
      book = JSON.parse(body);
    } catch {
      throw new ApiError('上传响应格式错误，请先检查书架', res.status);
    }
    if (!isUploadedBook(book)) throw new ApiError('上传响应缺少书籍信息，请先检查书架', res.status);
    return { book, duplicate: false };
  },

  deleteBook: async (id: string): Promise<void> => {
    await fetchApi(`/api/books/${encodeURIComponent(id)}`, { method: 'DELETE' });
    manifestPrefetchCache.delete(id);
  },

  deleteBooks: async (ids: string[]): Promise<{ deleted_ids: string[] }> => {
    const result = await fetchApi<{ deleted_ids: string[] }>('/api/books/batch/delete', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
    (result.deleted_ids ?? ids).forEach((id) => {
      manifestPrefetchCache.delete(id);
    });
    return result;
  },

  updateBooksCategory: async (
    ids: string[],
    category: string | null
  ): Promise<{ books: Book[] }> => {
    return fetchApi<{ books: Book[] }>('/api/books/batch/category', {
      method: 'POST',
      body: JSON.stringify({ ids, category }),
    });
  },

  reparseBook: async (id: string, mode: ReparseMode = 'missing'): Promise<Book> => {
    const path = `/api/books/${encodeURIComponent(id)}/reparse?mode=${mode}`;
    try {
      return await fetchApi<Book>(path, { method: 'POST' }, undefined, {
        emptyError: '无法确认元数据解析结果，请刷新书架',
      });
    } finally {
      manifestPrefetchCache.delete(id);
    }
  },

  batchReparseBooks: async (ids: string[], mode: ReparseMode = 'missing') => {
    const job = await fetchApi<BatchReparseBooksResponse>(REPARSE_PATH, {
      method: 'POST',
      body: JSON.stringify({ ids, mode }),
    });
    return receiveReparseJob(job);
  },

  getCurrentReparseJob: async (signal?: AbortSignal) => {
    const job = await fetchApi<BatchReparseBooksResponse | null>(REPARSE_PATH, { signal });
    return job && receiveReparseJob(job);
  },

  getReparseJob: async (id: string, signal?: AbortSignal) => {
    const job = await fetchApi<BatchReparseBooksResponse>(
      `${REPARSE_PATH}/${encodeURIComponent(id)}`, { signal },
    );
    return receiveReparseJob(job);
  },

  cancelReparseJob: async (id: string) => {
    const job = await fetchApi<BatchReparseBooksResponse>(
      `${REPARSE_PATH}/${encodeURIComponent(id)}/cancel`, { method: 'POST' },
    );
    return receiveReparseJob(job);
  },

  getBookManifest: async (id: string, signal?: AbortSignal): Promise<BookManifest> => {
    if (signal?.aborted) {
      throw new DOMException('已取消加载目录', 'AbortError');
    }
    const generation = getAccessGeneration();
    const cached = manifestPrefetchCache.get(id);
    if (
      cached &&
      cached.generation === generation &&
      cached.expiresAt > Date.now()
    ) {
      const manifest = await (signal
        ? new Promise<BookManifest>((resolve, reject) => {
            const onAbort = () => reject(new DOMException('已取消加载目录', 'AbortError'));
            signal.addEventListener('abort', onAbort, { once: true });
            cached.promise.then(
              (value) => {
                signal.removeEventListener('abort', onAbort);
                resolve(value);
              },
              (err) => {
                signal.removeEventListener('abort', onAbort);
                reject(err);
              },
            );
          })
        : cached.promise);
      assertCurrentAccess(generation);
      if (manifestPrefetchCache.get(id) === cached) {
        manifestPrefetchCache.delete(id);
      }
      return manifest;
    }
    return fetchApi<BookManifest>(
      `/api/books/${encodeURIComponent(id)}/manifest`,
      { signal, cache: 'no-cache' },
      DEFAULT_TIMEOUT,
      { errorFallback: '获取书籍结构失败', emptyError: '书籍目录响应为空' },
    );
  },

  prefetchBookManifest: (id: string): void => {
    if (!id) return;
    const generation = getAccessGeneration();
    const existing = manifestPrefetchCache.get(id);
    if (
      existing &&
      existing.generation === generation &&
      existing.expiresAt > Date.now()
    ) {
      return;
    }
    const promise = fetchApi<BookManifest>(
      `/api/books/${encodeURIComponent(id)}/manifest`,
      { cache: 'no-cache' },
      DEFAULT_TIMEOUT,
      { errorFallback: '获取书籍结构失败', emptyError: '书籍目录响应为空' },
    );
    if (manifestPrefetchCache.size >= MAX_MANIFEST_PREFETCH_CACHE) {
      const oldestKey = manifestPrefetchCache.keys().next().value as string;
      manifestPrefetchCache.delete(oldestKey);
    }
    manifestPrefetchCache.set(id, {
      generation,
      expiresAt: Date.now() + MANIFEST_PREFETCH_TTL_MS,
      promise,
    });
    void promise.catch(() => {
      const current = manifestPrefetchCache.get(id);
      if (current?.promise === promise) {
        manifestPrefetchCache.delete(id);
      }
    });
  },

  getBookSection: async (
    id: string,
    index: number,
    signal?: AbortSignal,
  ): Promise<RenderedSection> => {
    return fetchApi<RenderedSection>(
      `/api/books/${encodeURIComponent(id)}/sections/${index}`,
      { signal, cache: 'no-cache' },
      DEFAULT_TIMEOUT,
      { errorFallback: '加载章节失败', emptyError: '章节内容为空' },
    );
  },

  getBookPDFPageText: async (
    id: string,
    page: number,
    signal?: AbortSignal,
  ): Promise<RenderedPDFPageText> => {
    return fetchApi<RenderedPDFPageText>(
      `/api/books/${encodeURIComponent(id)}/pages/${page}/text`,
      { signal, cache: 'no-cache' },
      DEFAULT_TIMEOUT,
      { errorFallback: '加载页面文本失败', emptyError: '页面文本响应为空' },
    );
  },

  getBookPageImageUrl: (id: string, page: number, format: string, width = 1200): string => {
    const path = `/api/books/${encodeURIComponent(id)}/pages/${page}/image`;
    return format === 'cbz' ? path : `${path}?w=${width > 1400 ? 2000 : 1200}`;
  },

  getBookDownloadUrl: (id: string): string =>
    `/api/books/${encodeURIComponent(id)}/file?download=1`,

  streamBookContentSearch: async (
    id: string,
    query: string,
    callbacks: { onEvent: (event: ContentSearchStreamEvent) => void },
    signal?: AbortSignal,
  ): Promise<void> => {
    const generation = getAccessGeneration();
    const params = new URLSearchParams({ q: query });
    const res = await authedFetch(
      `/api/books/${encodeURIComponent(id)}/content-search?${params.toString()}`,
      { credentials: 'include', signal },
      signal ? null : DEFAULT_TIMEOUT,
    );
    if (!res.ok) {
      const error = await parseApiError(res, '书内搜索失败');
      if (res.status !== 401) assertCurrentAccess(generation);
      throw error;
    }

    const emitLine = (line: string) => {
      if (line.length > MAX_SEARCH_EVENT_CHARS) throw new Error('书内搜索响应过大');
      const trimmed = line.trim();
      if (!trimmed) return false;
      let event: ContentSearchStreamEvent;
      try {
        event = JSON.parse(trimmed);
      } catch {
        return false;
      }
      if (!event || !['progress', 'results', 'done'].includes(event.type)) return false;
      assertCurrentAccess(generation);
      callbacks.onEvent(event);
      return event.type === 'done' || signal?.aborted;
    };

    let buffer = '';
    const consume = (chunk: string, final = false) => {
      if (signal?.aborted) return true;
      assertCurrentAccess(generation);
      let start = 0;
      let newline = chunk.indexOf('\n');
      while (newline >= 0) {
        if (emitLine(buffer + chunk.slice(start, newline))) return true;
        buffer = '';
        start = newline + 1;
        newline = chunk.indexOf('\n', start);
      }
      buffer += chunk.slice(start);
      if (buffer.length > MAX_SEARCH_EVENT_CHARS) throw new Error('书内搜索响应过大');
      if (final) emitLine(buffer);
      return final;
    };

    if (!res.body) {
      consume(await res.text(), true);
      return;
    }

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let ended = false;
    const cancel = () => {
      if (ended) return;
      ended = true;
      void reader.cancel().catch(() => {});
    };
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      while (!signal?.aborted) {
        const { done, value } = await reader.read();
        if (done) ended = true;
        if (consume(decoder.decode(value, { stream: !done }), done)) return;
      }
    } finally {
      signal?.removeEventListener('abort', cancel);
      cancel();
      reader.releaseLock();
    }
  },

  uploadCover: async (id: string, file: Blob, filename = 'cover.png'): Promise<Book> => {
    const formData = new FormData();
    formData.append('file', file, filename);

    return fetchApi<Book>(
      `/api/books/${encodeURIComponent(id)}/cover`,
      { method: 'POST', body: formData },
      DEFAULT_TIMEOUT,
      { errorFallback: '上传封面失败', emptyError: '上传封面成功但响应为空' },
    );
  },

  deleteBookCover: (id: string): Promise<Book> =>
    fetchApi<Book>(
      `/api/books/${encodeURIComponent(id)}/cover`,
      { method: 'DELETE' },
      DEFAULT_TIMEOUT,
      { errorFallback: '移除封面失败', emptyError: '移除封面成功但响应为空' },
    ),

  fetchCover: async (
    id: string,
    size?: 'thumb',
    signal?: AbortSignal,
    version?: string
  ): Promise<Blob | null> => {
    const params: string[] = [];
    if (size) params.push(`size=${encodeURIComponent(size)}`);
    if (version) params.push(`v=${encodeURIComponent(version)}`);
    const query = params.length > 0 ? `?${params.join('&')}` : '';
    try {
      const generation = getAccessGeneration();
      const res = await authedFetch(
        `/api/books/${encodeURIComponent(id)}/cover${query}`,
        {
          credentials: 'include',
          cache: 'default',
          signal,
        },
        // When the caller supplies a signal (virtual list cancel), skip the
        // default timeout controller so abort ownership stays with the caller.
        signal ? null : DEFAULT_TIMEOUT
      );
      if (!res.ok) {
        if (res.status >= 500) {
          throw new Error(`Cover fetch failed with status ${res.status}`);
        }
        return null;
      }
      const blob = await res.blob();
      assertCurrentAccess(generation);
      return blob;
    } catch (error) {
      if (signal?.aborted || isAbortLikeError(error)) {
        return null;
      }
      throw error;
    }
  },

  getProgress: async (bookId: string, signal?: AbortSignal): Promise<Progress> => {
    return fetchApi<Progress>(`/api/progress/${encodeURIComponent(bookId)}`, { signal });
  },

  listProgress: async (
    options: { bookIds?: string[]; updatedSince?: string; signal?: AbortSignal } = {}
  ): Promise<Progress[]> => {
    const params = new URLSearchParams();
    if (options.bookIds?.length) params.set('book_ids', options.bookIds.join(','));
    if (options.updatedSince) params.set('updated_since', options.updatedSince);
    const query = params.toString();
    return fetchApi<Progress[]>(`/api/progress${query ? `?${query}` : ''}`, { signal: options.signal });
  },

  saveProgress: async (
    bookId: string,
    cfi: string,
    percentage: number,
    options: { expectedUpdatedAt?: string; createOnly?: boolean; deviceId?: string } = {},
  ): Promise<Progress> => {
    const body = buildProgressPayload(cfi, percentage, options);
    return fetchApi<Progress>(`/api/progress/${encodeURIComponent(bookId)}`, {
      method: 'POST',
      body,
      keepalive: new TextEncoder().encode(body).byteLength <= 64 * 1024,
    });
  },

  listBookmarks: async (bookId: string, signal?: AbortSignal): Promise<Bookmark[]> => {
    return fetchApi<Bookmark[]>(`/api/books/${encodeURIComponent(bookId)}/bookmarks`, { signal });
  },

  createBookmark: async (
    bookId: string,
    data: Pick<Bookmark, 'cfi' | 'percentage' | 'chapter' | 'note' | 'quote' | 'mark'>,
  ): Promise<Bookmark> => {
    return fetchApi<Bookmark>(`/api/books/${encodeURIComponent(bookId)}/bookmarks`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  updateBookmark: async (
    bookId: string,
    bookmarkId: string,
    data: { note: string; mark?: BookmarkMark },
  ): Promise<Bookmark> => {
    return fetchApi<Bookmark>(
      `/api/books/${encodeURIComponent(bookId)}/bookmarks/${encodeURIComponent(bookmarkId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify(data),
      },
    );
  },

  deleteBookmark: async (bookId: string, bookmarkId: string): Promise<void> => {
    await fetchApi(`/api/books/${encodeURIComponent(bookId)}/bookmarks/${encodeURIComponent(bookmarkId)}`, { method: 'DELETE' });
  },
};
