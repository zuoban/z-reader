import { postBookFile } from '@/lib/book-upload';
import {
  createAbortController,
  DEFAULT_TIMEOUT,
  isAbortLikeError,
  normalizeRequestError,
} from '@/lib/config';
import { clearRecentSearches, getAccessGeneration, setAccessGeneration } from '@/lib/library-access';
import { transitionOfflineProgress } from '@/lib/offline-progress-storage';
import type {
  BookManifest,
  RenderedPDFPageText,
  RenderedSection,
} from '@/lib/types';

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
  created_at: string;
  last_read_at?: string;
}

export interface BookPage {
	books: Book[];
	next_cursor?: string;
}

export interface BookQueryOptions {
  category?: string;
  uncategorized?: boolean;
  query?: string;
  signal?: AbortSignal;
}

export type BookSort = 'recent_read' | 'recent_added' | 'title' | 'author';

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
  resume_book?: ResumeBook | null;
}

export interface BatchReparseBooksResponse {
  updated_ids: string[];
  failed_ids: string[];
  books: Book[];
}

export interface Progress {
  book_id: string;
  user_id: string;
  cfi: string;
  percentage: number;
  device_id?: string;
  updated_at: string;
}

export interface Bookmark {
  id: string;
  book_id: string;
  user_id: string;
  cfi: string;
  percentage: number;
  chapter?: string;
  note?: string;
  created_at: string;
}

export interface BookUploadResponse {
  book: Book;
  duplicate: boolean;
}

interface AccessStatus {
  valid: boolean;
  password_required: boolean;
}

export class ApiError extends Error {
  status: number;
  details?: unknown;

  constructor(message: string, status: number, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.details = details;
  }
}

export const AUTH_EXPIRED_EVENT = 'z-reader-auth-expired';

function rotateAccess(generation: string | null, reason: 'expired' | 'login' | 'logout') {
  if (typeof window === 'undefined' || getAccessGeneration() !== generation) return false;
  const next = globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random()}`;
  transitionOfflineProgress(generation, next, reason);
  setAccessGeneration(next);
  clearRecentSearches(generation);
  try {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
  } catch {
    // The current tab can still invalidate access when storage is blocked.
  }
  manifestPrefetchCache.clear();
  return true;
}

function authChangedError() {
  return new ApiError('登录状态已变更，请重新打开书籍', 401);
}

function assertCurrentAccess(generation: string | null) {
  if (getAccessGeneration() !== generation) throw authChangedError();
}

let authOperation = Promise.resolve();
let authChanging = false;
let deferredExpiry: { generation: string | null } | undefined;

function expireAccess(generation: string | null) {
  if (rotateAccess(generation, 'expired')) window.dispatchEvent(new Event(AUTH_EXPIRED_EVENT));
}

export function handleAuthResponse(res: Response, generation = getAccessGeneration()): void {
  if (res.status !== 401 || generation !== getAccessGeneration()) return;
  if (authChanging) {
    deferredExpiry = { generation };
    return;
  }
  expireAccess(generation);
}

function changeAccess<T>(reason: 'login' | 'logout', request: () => Promise<T>): Promise<T> {
  const operation = authOperation.then(async () => {
    authChanging = true;
    try {
      const result = await request();
      rotateAccess(getAccessGeneration(), reason);
      return result;
    } finally {
      authChanging = false;
      const expiry = deferredExpiry;
      deferredExpiry = undefined;
      if (expiry) expireAccess(expiry.generation);
    }
  });
  authOperation = operation.then(() => {}, () => {});
  return operation;
}

async function parseApiError(res: Response, fallback: string): Promise<ApiError> {
  const body = await res.json().catch(() => null) as { error?: string; message?: string } | null;
  return new ApiError(body?.error || body?.message || fallback, res.status, body);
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

async function requestApi(
  path: string,
  options: RequestInit = {},
  timeout: number | null = DEFAULT_TIMEOUT,
  checkAccess = true,
): Promise<Response> {
  const generation = getAccessGeneration();
  if (checkAccess) assertCurrentAccess(generation);

  const abortRequest = timeout === null ? null : createAbortController(timeout);
  const cancel = () => abortRequest?.controller.abort(options.signal?.reason);
  if (options.signal?.aborted) cancel();
  else if (abortRequest) options.signal?.addEventListener('abort', cancel, { once: true });

  try {
    const res = await fetch(path, {
      ...options,
      credentials: options.credentials ?? 'include',
      cache: options.cache ?? 'no-store',
      signal: abortRequest?.controller.signal ?? options.signal,
    });

    if (checkAccess) {
      assertCurrentAccess(generation);
      handleAuthResponse(res, generation);
    }
    return res;
  } catch (error) {
    throw normalizeRequestError(error);
  } finally {
    if (abortRequest) {
      clearTimeout(abortRequest.timeoutId);
      options.signal?.removeEventListener('abort', cancel);
    }
  }
}

async function fetchApi<T>(
  path: string,
  options: RequestInit = {},
  timeout?: number,
  config: { errorFallback?: string; emptyError?: string } = {},
): Promise<T> {
  const generation = getAccessGeneration();
  const changesAccess = path === '/api/login' || path === '/api/logout';
  const headers = options.body instanceof FormData
    ? options.headers
    : {
        'Content-Type': 'application/json',
        ...options.headers,
      };
  const res = await requestApi(
    path,
    {
      ...options,
      headers,
    },
    timeout,
    !changesAccess,
  );

  if (!res.ok) {
    const error = await parseApiError(res, config.errorFallback ?? '请求失败');
    if (!changesAccess && res.status !== 401) assertCurrentAccess(generation);
    throw error;
  }

  const text = await res.text();
  if (!changesAccess) assertCurrentAccess(generation);
  if (!text) {
    if (config.emptyError) throw new ApiError(config.emptyError, res.status);
    return null as T;
  }
  return JSON.parse(text) as T;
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

export const api = {
  login: (password: string) => changeAccess('login', () => fetchApi<AccessStatus>('/api/login', {
    method: 'POST',
    body: JSON.stringify({ password }),
  })),

  logout: () => changeAccess('logout', async () => {
    await fetchApi('/api/logout', { method: 'POST' });
  }),

  verify: () => fetchApi<AccessStatus>('/api/auth/verify'),

  listBooksPage: async (
    cursor?: string, limit = 20, sort: BookSort = 'recent_read', options: BookQueryOptions = {}
  ): Promise<BookPage> => {
    const params = new URLSearchParams({ limit: String(limit) });
    if (cursor) params.set('cursor', cursor);
    if (sort) params.set('sort', sort);
    if (options.category) params.set('category', options.category);
    else if (options.uncategorized) params.set('uncategorized', 'true');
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

  updateBook: async (id: string, data: { title?: string; author?: string; category?: string | null }): Promise<Book> => {
    const book = await fetchApi<Book>(`/api/books/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    });
    if (data.title !== undefined || data.author !== undefined) {
      manifestPrefetchCache.delete(id);
    }
    return book;
  },

  uploadBook: async (file: File, signal?: AbortSignal): Promise<BookUploadResponse> => {
    const generation = getAccessGeneration();
    const res = await postBookFile(file, signal);
    assertCurrentAccess(generation);
    handleAuthResponse(res, generation);
    if (!res.ok) {
      const error = await parseApiError(res, '上传失败');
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

  reparseBook: async (id: string): Promise<Book> => {
    manifestPrefetchCache.delete(id);
    return fetchApi<Book>(`/api/books/${encodeURIComponent(id)}/reparse`, {
      method: 'POST',
    });
  },

  batchReparseBooks: async (ids: string[]): Promise<BatchReparseBooksResponse> => {
    ids.forEach((id) => manifestPrefetchCache.delete(id));
    return fetchApi<BatchReparseBooksResponse>('/api/books/batch/reparse', {
      method: 'POST',
      body: JSON.stringify({ ids }),
    });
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

  getBookPDFPageImageUrl: (id: string, page: number, width = 1200): string => {
    const quantized = width > 1400 ? 2000 : 1200;
    return `/api/books/${encodeURIComponent(id)}/pages/${page}/image?w=${quantized}`;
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
    signal?: AbortSignal
  ): Promise<Blob | null> => {
    const query = size ? `?size=${size}` : '';
    try {
      const generation = getAccessGeneration();
      const res = await authedFetch(
        `/api/books/${encodeURIComponent(id)}/cover${query}`,
        {
          credentials: 'include',
          cache: 'no-cache',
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
    data: { cfi: string; percentage: number; chapter?: string; note?: string },
  ): Promise<Bookmark> => {
    return fetchApi<Bookmark>(`/api/books/${encodeURIComponent(bookId)}/bookmarks`, {
      method: 'POST',
      body: JSON.stringify(data),
    });
  },

  updateBookmark: async (
    bookId: string,
    bookmarkId: string,
    data: { note: string },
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
