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
import { t } from '@/locales';
import { parseReaderLocator } from '@/lib/reader-locator';
import type {
  BookManifest,
  RenderedPDFPageText,
  RenderedSection,
} from '@/lib/types';

export { ApiError, AUTH_EXPIRED_EVENT, handleAuthResponse };
export { PERSONAL_LIBRARY } from '@/lib/library-access';

const BOOK_STATUS_BATCH_SIZE = 100;
const MANIFEST_PREFETCH_TTL_MS = 30_000;
const MAX_MANIFEST_PREFETCH_CACHE = 24;

interface NavigatorConnectionLike {
  saveData?: boolean;
  effectiveType?: string;
}

type NavigatorWithConnection = Navigator & {
  connection?: NavigatorConnectionLike;
  mozConnection?: NavigatorConnectionLike;
  webkitConnection?: NavigatorConnectionLike;
};

export interface PrefetchOptions {
  speculative?: boolean;
  contentHash?: string;
}

export function isConstrainedNetwork(): boolean {
  if (typeof navigator === 'undefined') return false;
  if (navigator.onLine === false) return true;
  const nav = navigator as NavigatorWithConnection;
  const connection = nav.connection ?? nav.mozConnection ?? nav.webkitConnection;
  if (!connection) return false;
  if (connection.saveData === true) return true;
  return connection.effectiveType === 'slow-2g' || connection.effectiveType === '2g';
}

interface Prefetch<T> {
  generation: string | null;
  expiresAt: number;
  promise: Promise<T>;
}

interface ManifestPrefetch extends Prefetch<BookManifest> {
  hash?: string;
}

const manifestPrefetchCache = new Map<string, ManifestPrefetch>();
let openingProgress: (Prefetch<Progress> & { id: string; hash?: string }) | undefined;
interface RecentSection extends Prefetch<RenderedSection> {
  id: string;
  hash: string;
  shareable: boolean;
}
const recentSections = new Map<string, RecentSection>();
interface RecentPDFPageText extends Prefetch<RenderedPDFPageText> {
  id: string;
  hash: string;
  shareable: boolean;
}
const recentPDFPageTexts = new Map<string, RecentPDFPageText>();
const MAX_RECENT_SECTIONS = 4;
const MAX_RECENT_PDF_TEXTS = 4;
const MAX_SECTION_CHARS = 512 * 1024;
const MAX_KNOWN_PROGRESS_LOCATORS = 256;
const REFLOW_FORMAT_RE = /^(epub|mobi|azw3)$/i;
const PDF_FORMAT_RE = /^pdf$/i;
const PAGED_FORMAT_RE = /^(pdf|cbz)$/i;
const ignore = () => {};

const knownProgressLocators = new Map<
  string,
  { generation: string | null; cfi: string; hash?: string }
>();
const knownBookHashes = new Map<string, { generation: string | null; hash: string }>();

function rememberProgressLocator(
  id: string,
  cfi: string | undefined,
  generation: string | null,
  hash?: string,
) {
  knownProgressLocators.delete(id);
  if (!cfi) return;
  if (knownProgressLocators.size >= MAX_KNOWN_PROGRESS_LOCATORS) {
    knownProgressLocators.delete(knownProgressLocators.keys().next().value!);
  }
  knownProgressLocators.set(id, { generation, cfi, hash });
}

function syncBookContentHash(
  id: string,
  hash: string | undefined,
  generation: string | null,
  options: { preserveManifest?: ManifestPrefetch } = {},
) {
  if (!id || !hash) return;
  const previous = knownBookHashes.get(id);
  if (previous && previous.generation === generation && previous.hash !== hash) {
    const cachedManifest = manifestPrefetchCache.get(id);
    if (cachedManifest && cachedManifest !== options.preserveManifest) {
      manifestPrefetchCache.delete(id);
    }
    knownProgressLocators.delete(id);
    if (openingProgress?.id === id && (!openingProgress.hash || openingProgress.hash !== hash)) {
      openingProgress = undefined;
    }
    for (const [key, section] of recentSections) {
      if (section.id === id && section.hash !== hash) recentSections.delete(key);
    }
    for (const [key, pageText] of recentPDFPageTexts) {
      if (pageText.id === id && pageText.hash !== hash) recentPDFPageTexts.delete(key);
    }
  }
  knownBookHashes.delete(id);
  if (knownBookHashes.size >= MAX_KNOWN_PROGRESS_LOCATORS) {
    knownBookHashes.delete(knownBookHashes.keys().next().value!);
  }
  knownBookHashes.set(id, { generation, hash });
}

function stageFormatFromLocator(locator: string | undefined): string | undefined {
  const parsed = parseReaderLocator(locator);
  if (!parsed) return undefined;
  return parsed.kind === 'paged' ? 'pdf' : 'epub';
}

function predictReflowSection(
  id: string,
  book: Book | undefined,
  locator: string | undefined,
): number | undefined {
  if (book?.id !== id || !book.content_hash || !REFLOW_FORMAT_RE.test(book.format)) {
    return undefined;
  }
  const parsed = parseReaderLocator(locator);
  if (parsed && (parsed.kind === 'reflow' || parsed.kind === 'legacy-cfi')) {
    return parsed.section;
  }
  return !book.last_read_at ? 0 : undefined;
}

function predictPDFPage(
  id: string,
  book: Book | undefined,
  locator: string | undefined,
): number | undefined {
  if (book?.id !== id || !book.content_hash || !PDF_FORMAT_RE.test(book.format)) {
    return undefined;
  }
  const parsed = parseReaderLocator(locator);
  if (parsed?.kind === 'paged') return parsed.page;
  if (parsed?.kind === 'legacy-cfi') return parsed.section;
  return !book.last_read_at ? 0 : undefined;
}

export function prefetchReaderStage(format?: string | null): void {
  if (!format) return;
  if (PAGED_FORMAT_RE.test(format)) {
    void import('@/hooks/reader/pagedStage').catch(ignore);
  } else if (REFLOW_FORMAT_RE.test(format)) {
    void import('@/hooks/reader/reflowStage').catch(ignore);
  }
}

function invalidateBook(id: string) {
  manifestPrefetchCache.delete(id);
  knownProgressLocators.delete(id);
  knownBookHashes.delete(id);
  if (openingProgress?.id === id) openingProgress = undefined;
  for (const [key, section] of recentSections) {
    if (section.id === id) recentSections.delete(key);
  }
  for (const [key, pageText] of recentPDFPageTexts) {
    if (pageText.id === id) recentPDFPageTexts.delete(key);
  }
}

onAccessRotate(() => {
  manifestPrefetchCache.clear();
  knownProgressLocators.clear();
  knownBookHashes.clear();
  openingProgress = undefined;
  recentSections.clear();
  recentPDFPageTexts.clear();
});

async function waitForPrefetch<T>(entry: Prefetch<T>, signal?: AbortSignal): Promise<T> {
  signal?.throwIfAborted();
  let result = entry.promise;
  if (signal) {
    const { promise, resolve, reject } = Promise.withResolvers<T>();
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    entry.promise.then(resolve, reject);
    result = promise.finally(() => signal.removeEventListener('abort', onAbort));
  }
  const value = await result;
  signal?.throwIfAborted();
  assertCurrentAccess(entry.generation);
  return value;
}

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
  progress?: Record<string, Progress>;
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
  format?: string;
  cover_path?: string;
  cover_thumb_path?: string;
  cover_missing?: boolean;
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

type BookMutationsModule = typeof import('@/lib/book-mutations-api');

const loadBookMutations = () => import('@/lib/book-mutations-api');

async function withBookMutations<T>(
  run: (mutations: BookMutationsModule, generation: string | null) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const generation = getAccessGeneration();
  signal?.throwIfAborted();
  const mutations = await loadBookMutations();
  assertCurrentAccess(generation);
  signal?.throwIfAborted();
  return run(mutations, generation);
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
    const generation = getAccessGeneration();
    const page = await fetchApi<BookPage>(`${path}?${params}`, { signal: options.signal });
    if (generation === getAccessGeneration()) {
      const bookHashes = new Map<string, string>();
      for (const book of page.books ?? []) {
        if (book?.id && book.content_hash) {
          syncBookContentHash(book.id, book.content_hash, generation);
          bookHashes.set(book.id, book.content_hash);
        }
      }
      if (page.progress) {
        for (const [id, item] of Object.entries(page.progress)) {
          if (item?.cfi) rememberProgressLocator(id, item.cfi, generation, bookHashes.get(id));
        }
      }
    }
    return page;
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
  }> => withBookMutations((mutations, generation) =>
    mutations.renameBookCategory(from, to, generation),
  ),

  getBookLibrarySummary: async (signal?: AbortSignal): Promise<BookLibrarySummary> => {
    return fetchApi<BookLibrarySummary>('/api/books/summary', { signal });
  },

  getBook: async (id: string, signal?: AbortSignal): Promise<Book> => {
    const generation = getAccessGeneration();
    const book = await fetchApi<Book>(`/api/books/${encodeURIComponent(id)}`, { signal });
    if (book?.content_hash && generation === getAccessGeneration()) {
      syncBookContentHash(book.id || id, book.content_hash, generation);
    }
    return book;
  },

  updateBook: async (id: string, data: {
    title?: string; author?: string; category?: string | null;
    series?: string | null; series_index?: number | null; tags?: string[] | null;
    reading_status?: ReadingStatus | null; favorite?: boolean;
  }): Promise<Book> => withBookMutations((mutations, generation) =>
    mutations.updateBook(id, data, invalidateBook, generation),
  ),

  uploadBook: async (
    file: File,
    signal?: AbortSignal,
    onProgress?: (bytes: number) => void,
  ): Promise<BookUploadResponse> => withBookMutations(
    (mutations, generation) => mutations.uploadBook(file, signal, onProgress, generation),
    signal,
  ),

  deleteBook: async (id: string): Promise<void> =>
    withBookMutations((mutations, generation) =>
      mutations.deleteBook(id, invalidateBook, generation),
    ),

  deleteBooks: async (ids: string[]): Promise<{ deleted_ids: string[] }> =>
    withBookMutations((mutations, generation) =>
      mutations.deleteBooks(ids, invalidateBook, generation),
    ),

  updateBooksCategory: async (
    ids: string[],
    category: string | null
  ): Promise<{ books: Book[] }> => withBookMutations((mutations, generation) =>
    mutations.updateBooksCategory(ids, category, generation),
  ),

  reparseBook: async (id: string, mode: ReparseMode = 'missing'): Promise<Book> =>
    withBookMutations((mutations, generation) =>
      mutations.reparseBook(id, mode, invalidateBook, generation),
    ),

  batchReparseBooks: async (ids: string[], mode: ReparseMode = 'missing') =>
    withBookMutations((mutations, generation) =>
      mutations.batchReparseBooks(ids, mode, invalidateBook, generation),
    ),

  getCurrentReparseJob: async (signal?: AbortSignal) => {
    const generation = getAccessGeneration();
    const job = await fetchApi<BatchReparseBooksResponse | null>('/api/books/batch/reparse', { signal });
    if (job && getAccessGeneration() === generation) {
      job.updated_ids.forEach(invalidateBook);
    }
    return job;
  },

  getReparseJob: async (id: string, signal?: AbortSignal) =>
    withBookMutations(
      (mutations, generation) => mutations.getReparseJob(id, signal, invalidateBook, generation),
      signal,
    ),

  cancelReparseJob: async (id: string) =>
    withBookMutations((mutations, generation) =>
      mutations.cancelReparseJob(id, invalidateBook, generation),
    ),

  getBookManifest: async (
    id: string,
    signal?: AbortSignal,
    contentHash?: string,
  ): Promise<BookManifest> => {
    if (signal?.aborted) {
      throw new DOMException(t('已取消加载目录'), 'AbortError');
    }
    const generation = getAccessGeneration();
    if (contentHash) {
      syncBookContentHash(id, contentHash, generation);
    }
    const cached = manifestPrefetchCache.get(id);
    if (
      cached &&
      cached.generation === generation &&
      cached.expiresAt > Date.now() &&
      (!contentHash || !cached.hash || cached.hash === contentHash)
    ) {
      const manifest = await waitForPrefetch(cached, signal);
      if (manifestPrefetchCache.get(id) === cached) {
        manifestPrefetchCache.delete(id);
      }
      if (manifest.content_hash) {
        syncBookContentHash(id, manifest.content_hash, generation);
      }
      return manifest;
    }
    const manifest = await fetchApi<BookManifest>(
      `/api/books/${encodeURIComponent(id)}/manifest`,
      { signal, cache: 'no-cache' },
      DEFAULT_TIMEOUT,
      { errorFallback: t('获取书籍结构失败'), emptyError: t('书籍目录响应为空') },
    );
    if (manifest.content_hash) {
      syncBookContentHash(id, manifest.content_hash, generation);
    }
    return manifest;
  },

  prefetchBookManifest: (id: string, options?: PrefetchOptions): void => {
    if (!id || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
    if (options?.speculative && isConstrainedNetwork()) return;
    const generation = getAccessGeneration();
    if (options?.contentHash) {
      syncBookContentHash(id, options.contentHash, generation);
    }
    const existing = manifestPrefetchCache.get(id);
    if (
      existing &&
      existing.generation === generation &&
      existing.expiresAt > Date.now() &&
      (!options?.contentHash || !existing.hash || existing.hash === options.contentHash)
    ) {
      return;
    }
    const promise = fetchApi<BookManifest>(
      `/api/books/${encodeURIComponent(id)}/manifest`,
      { cache: 'no-cache' },
      DEFAULT_TIMEOUT,
      { errorFallback: t('获取书籍结构失败'), emptyError: t('书籍目录响应为空') },
    );
    if (manifestPrefetchCache.size >= MAX_MANIFEST_PREFETCH_CACHE) {
      const oldestKey = manifestPrefetchCache.keys().next().value as string;
      manifestPrefetchCache.delete(oldestKey);
    }
    const entry: ManifestPrefetch = {
      generation,
      hash: options?.contentHash,
      expiresAt: Date.now() + MANIFEST_PREFETCH_TTL_MS,
      promise,
    };
    manifestPrefetchCache.set(id, entry);
    void promise.then((manifest) => {
      if (manifestPrefetchCache.get(id) !== entry) return;
      if (getAccessGeneration() !== generation) {
        manifestPrefetchCache.delete(id);
        return;
      }
      if (manifest.content_hash) {
        entry.hash = manifest.content_hash;
        syncBookContentHash(id, manifest.content_hash, generation, { preserveManifest: entry });
      }
    }, () => {
      if (manifestPrefetchCache.get(id) === entry) {
        manifestPrefetchCache.delete(id);
      }
    });
  },

  prefetchReader: (
    id: string,
    book?: Book,
    progress?: Pick<Progress, 'cfi'> | null,
    options?: PrefetchOptions,
  ): void => {
    if (!id || (typeof navigator !== 'undefined' && navigator.onLine === false)) return;
    const constrained = isConstrainedNetwork();
    if (options?.speculative && constrained) return;
    const generation = getAccessGeneration();
    const bookHash = book?.id === id ? book.content_hash : undefined;
    if (bookHash) {
      syncBookContentHash(id, bookHash, generation);
    }
    const known = knownProgressLocators.get(id);
    const knownValid =
      known?.generation === generation &&
      (!bookHash || !known.hash || known.hash === bookHash);
    const locator = progress !== undefined
      ? progress?.cfi
      : (knownValid ? known.cfi : undefined);
    prefetchReaderStage(book?.format ?? stageFormatFromLocator(locator));
    const manifestOptions =
      options?.speculative !== undefined || bookHash !== undefined
        ? { speculative: options?.speculative, contentHash: bookHash }
        : undefined;
    api.prefetchBookManifest(id, manifestOptions);
    if (
      openingProgress?.id !== id ||
      openingProgress.generation !== generation ||
      openingProgress.expiresAt <= Date.now() ||
      (bookHash && openingProgress.hash && openingProgress.hash !== bookHash)
    ) {
      const promise = api.getProgress(id);
      openingProgress = {
        id,
        generation,
        hash: bookHash,
        promise,
        expiresAt: Date.now() + 5000,
      };
      void promise.catch(() => {
        if (openingProgress?.promise === promise) openingProgress = undefined;
      });
    }
    // Predict only a single target chapter for a versioned reflow book.
    const section = predictReflowSection(id, book, locator);
    if (section !== undefined) {
      void api.getBookSection(id, section, undefined, book!.content_hash).catch(ignore);
      return;
    }
    if (!constrained) {
      const pdfPage = predictPDFPage(id, book, locator);
      if (pdfPage !== undefined) {
        void api.getBookPDFPageText(id, pdfPage, undefined, book!.content_hash).catch(ignore);
      }
    }
  },

  getBookSection: async (
    id: string,
    index: number,
    signal?: AbortSignal,
    hash?: string,
  ): Promise<RenderedSection> => {
    signal?.throwIfAborted();
    const key = `${id}:${index}`;
    const cached = hash && recentSections.get(key);
    const generation = getAccessGeneration();
    if (cached && cached.shareable && cached.hash === hash && cached.generation === generation &&
        cached.expiresAt > Date.now()) {
      recentSections.delete(key);
      recentSections.set(key, cached);
      return waitForPrefetch(cached, signal);
    }
    const promise = fetchApi<RenderedSection>(
      `/api/books/${encodeURIComponent(id)}/sections/${index}`,
      { signal, cache: hash ? 'default' : 'no-cache' },
      DEFAULT_TIMEOUT,
      { errorFallback: t('加载章节失败'), emptyError: t('章节内容为空') },
    );
    if (!hash) return promise;
    // Only the shelf's signal-free request can be shared before it settles.
    const entry = {
      id, hash, generation, promise, shareable: !signal,
      expiresAt: Date.now() + MANIFEST_PREFETCH_TTL_MS,
    };
    const discard = () => {
      if (recentSections.get(key) === entry) recentSections.delete(key);
    };
    recentSections.delete(key);
    if (recentSections.size >= MAX_RECENT_SECTIONS) {
      recentSections.delete(recentSections.keys().next().value!);
    }
    recentSections.set(key, entry);
    try {
      const section = await promise;
      if (
        signal?.aborted ||
        getAccessGeneration() !== generation ||
        section.html.length + section.css.length > MAX_SECTION_CHARS
      ) discard();
      else entry.shareable = true;
      return section;
    } catch (error) {
      discard();
      throw error;
    }
  },

  getBookPDFPageText: async (
    id: string,
    page: number,
    signal?: AbortSignal,
    hash?: string,
  ): Promise<RenderedPDFPageText> => {
    signal?.throwIfAborted();
    const key = `${id}:${page}`;
    const cached = hash && recentPDFPageTexts.get(key);
    const generation = getAccessGeneration();
    if (
      cached &&
      cached.shareable &&
      cached.hash === hash &&
      cached.generation === generation &&
      cached.expiresAt > Date.now()
    ) {
      if (signal) recentPDFPageTexts.delete(key);
      else {
        recentPDFPageTexts.delete(key);
        recentPDFPageTexts.set(key, cached);
      }
      return waitForPrefetch(cached, signal);
    }
    const promise = fetchApi<RenderedPDFPageText>(
      `/api/books/${encodeURIComponent(id)}/pages/${page}/text`,
      { signal, cache: hash ? 'default' : 'no-cache' },
      DEFAULT_TIMEOUT,
      { errorFallback: t('加载页面文本失败'), emptyError: t('页面文本响应为空') },
    );
    // Only cache signal-free shelf prefetches; caller-driven fetches (e.g. offline self-heal) stay fresh.
    if (!hash || signal) return promise;
    const entry: RecentPDFPageText = {
      id,
      hash,
      generation,
      promise,
      shareable: true,
      expiresAt: Date.now() + MANIFEST_PREFETCH_TTL_MS,
    };
    const discard = () => {
      if (recentPDFPageTexts.get(key) === entry) recentPDFPageTexts.delete(key);
    };
    recentPDFPageTexts.delete(key);
    if (recentPDFPageTexts.size >= MAX_RECENT_PDF_TEXTS) {
      recentPDFPageTexts.delete(recentPDFPageTexts.keys().next().value!);
    }
    recentPDFPageTexts.set(key, entry);
    try {
      const text = await promise;
      if (getAccessGeneration() !== generation) discard();
      return text;
    } catch (error) {
      discard();
      throw error;
    }
  },

  getBookPageImageUrl: (id: string, page: number, format: string, width = 1200): string => {
    if (import.meta.env.MODE === 'demo') {
      const ext = format === 'cbz' ? 'jpg' : 'png';
      return `${import.meta.env.BASE_URL}samples/${encodeURIComponent(id)}/${page}.${ext}`;
    }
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
    const streamModule = import('@/lib/book-search-stream');
    void streamModule.catch(ignore);
    const res = await authedFetch(
      `/api/books/${encodeURIComponent(id)}/content-search?${params.toString()}`,
      { credentials: 'include', signal },
      signal ? null : DEFAULT_TIMEOUT,
    );
    if (!res.ok) {
      const error = await parseApiError(res, t('书内搜索失败'));
      if (res.status !== 401) assertCurrentAccess(generation);
      throw error;
    }
    const { consumeContentSearchStream } = await streamModule;
    await consumeContentSearchStream(res, generation, callbacks, signal);
  },

  uploadCover: async (id: string, file: Blob, filename = 'cover.png'): Promise<Book> =>
    withBookMutations((mutations, generation) =>
      mutations.uploadCover(id, file, filename, generation),
    ),

  deleteBookCover: async (id: string): Promise<Book> =>
    withBookMutations((mutations, generation) =>
      mutations.deleteBookCover(id, generation),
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

  getProgress: async (
    bookId: string, signal?: AbortSignal, purpose?: 'open',
  ): Promise<Progress> => {
    const generation = getAccessGeneration();
    let progress: Progress;
    // Conflict resolution and offline downloads always require a fresh read.
    if (purpose === 'open' && openingProgress?.id === bookId &&
        openingProgress.generation === generation && openingProgress.expiresAt > Date.now()) {
      const entry = openingProgress;
      openingProgress = undefined;
      progress = await waitForPrefetch(entry, signal);
    } else {
      progress = await fetchApi<Progress>(`/api/progress/${encodeURIComponent(bookId)}`, { signal });
    }
    rememberProgressLocator(bookId, progress.cfi, generation);
    return progress;
  },

  listProgress: async (
    options: { bookIds?: string[]; updatedSince?: string; signal?: AbortSignal } = {}
  ): Promise<Progress[]> => {
    const generation = getAccessGeneration();
    const params = new URLSearchParams();
    if (options.bookIds?.length) params.set('book_ids', options.bookIds.join(','));
    if (options.updatedSince) params.set('updated_since', options.updatedSince);
    const query = params.toString();
    const items = await fetchApi<Progress[]>(`/api/progress${query ? `?${query}` : ''}`, { signal: options.signal });
    for (const item of items) {
      rememberProgressLocator(item.book_id, item.cfi, generation);
    }
    return items;
  },

  saveProgress: async (
    bookId: string,
    cfi: string,
    percentage: number,
    options: { expectedUpdatedAt?: string; createOnly?: boolean; deviceId?: string } = {},
  ): Promise<Progress> => {
    const generation = getAccessGeneration();
    const body = buildProgressPayload(cfi, percentage, options);
    if (openingProgress?.id === bookId) openingProgress = undefined;
    try {
      const saved = await fetchApi<Progress>(`/api/progress/${encodeURIComponent(bookId)}`, {
        method: 'POST',
        body,
        keepalive: new TextEncoder().encode(body).byteLength <= 64 * 1024,
      });
      rememberProgressLocator(bookId, saved.cfi || cfi, generation);
      return saved;
    } finally {
      if (openingProgress?.id === bookId) openingProgress = undefined;
    }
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
