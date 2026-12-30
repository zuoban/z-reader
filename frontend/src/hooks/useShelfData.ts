import { useCallback, useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { toast } from '@/lib/toast';
import { automaticReadingStatus, UNCATEGORIZED_FILTER_ID } from '@/components/shelf/constants';
import { useReparseJob } from '@/hooks/useReparseJob';
import { api, ApiError } from '@/lib/api';
import { locale, t } from '@/locales';
import type { Book, BookLibrarySummary, BookPage, BookSort, Progress, ReadingStatus } from '@/lib/api';
import { getAccessGeneration } from '@/lib/library-access';
import { joinShelfPages, rememberShelfPosition, takeShelfSnapshot } from '@/lib/shelf-position';
import type { ShelfAnchor } from '@/lib/shelf-position';

const MAX_CONCURRENT_UPLOADS = 3;
const MAX_UPLOAD_ATTEMPTS = 3;

interface ActiveFile {
  index: number;
  name: string;
  size: number;
  bytes: number;
  attempt: number;
}

export interface UploadProgress {
  current: number;
  total: number;
  active: ActiveFile[];
  pause?: { reason: string; seconds: number };
}

interface UploadFailure {
  name: string;
  reason: string;
  status?: number;
  attempts?: number;
  retryFile?: File;
}

export interface UploadResult {
  added: number;
  duplicates: number;
  cancelled?: boolean;
  failures: UploadFailure[];
}

interface UploadCooldown {
  until: number;
  reason: string;
}

async function uploadBatch(
  files: readonly File[], signal: AbortSignal, isCurrent: () => boolean,
  cooldown: UploadCooldown, report: (progress: UploadProgress) => void,
) {
  const active = new Map<number, ActiveFile>();
  const retries: { index: number; attempt: number }[] = [];
  const failures: UploadFailure[] = [];
  let added = 0;
  let duplicates = 0;
  let unconfirmed = false;
  let completed = 0;
  let next = 0;
  let limit = cooldown.until > Date.now() ? 1 : MAX_CONCURRENT_UPLOADS;
  let successes = 0;
  let timer: number | undefined;
  let progressTimer: number | undefined;

  function publish() {
    window.clearTimeout(progressTimer);
    progressTimer = undefined;
    if (!isCurrent() || signal.aborted) return;
    const seconds = Math.ceil((cooldown.until - Date.now()) / 1000);
    report({
      current: completed, total: files.length, active: Array.from(active.values()),
      pause: seconds > 0 ? { reason: cooldown.reason, seconds } : undefined,
    });
  }

  async function send(index: number, attempt: number) {
    const file = files[index];
    const { name, size } = file;
    active.set(index, { index, name, size, bytes: 0, attempt });
    const startedAfter = cooldown.until;
    try {
      const result = await api.uploadBook(file, signal, (bytes) => {
        const item = active.get(index);
        if (!item || item.bytes === bytes) return;
        active.set(index, { ...item, bytes });
        // Coalesce overlapping XHR events before rerendering the shelf.
        if (bytes === size) publish();
        else progressTimer ??= window.setTimeout(publish, 100);
      });
      if (signal.aborted || !isCurrent()) return;
      if (result.duplicate) duplicates++;
      else added++;
      // Recover one slot per clean window. Older in-flight requests cannot end a pause.
      if (limit < MAX_CONCURRENT_UPLOADS && startedAfter === cooldown.until && ++successes >= limit) {
        limit++;
        successes = 0;
      }
    } catch (error) {
      if (signal.aborted || !isCurrent()) return;
      const status = error instanceof ApiError ? error.status : undefined;
      const interrupted = status === undefined || status >= 500 || status === 408;
      const transient = interrupted || status === 429;
      if (interrupted || status < 300) unconfirmed = true;
      const reason = error instanceof Error && error.message.trim() ? error.message.trim() : t('上传失败');
      if (transient && !(error instanceof Error && error.name === 'AbortError')) {
        const retryAfter = error instanceof ApiError ? error.retryAfterMs : undefined;
        const delay = retryAfter ?? 1000 * 2 ** (attempt - 1);
        const until = Date.now() + delay;
        if (until >= cooldown.until) {
          cooldown.until = until;
          cooldown.reason = status === 429 ? t('服务器限流') : reason;
        }
        limit = 1;
        successes = 0;
        if (attempt < MAX_UPLOAD_ATTEMPTS) {
          retries.push({ index, attempt: attempt + 1 });
          return;
        }
      }
      failures[index] = { name, reason, status, attempts: attempt, retryFile: transient ? file : undefined };
    } finally {
      active.delete(index);
    }
    completed++;
  }

  // One dispatch point and one clock for the entire queue, including pending retries.
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  function pump() {
    window.clearTimeout(timer);
    if (signal.aborted || !isCurrent()) return resolve();
    const remaining = cooldown.until - Date.now();
    if (remaining > 0) {
      timer = window.setTimeout(pump, Math.min(remaining, 1000));
    } else {
      while (active.size < limit && (retries.length || next < files.length)) {
        const { index, attempt } = retries.shift() ?? { index: next++, attempt: 1 };
        if (!files[index].size) {
          failures[index] = { name: files[index].name, reason: t('文件为空，请选择有效的电子书文件') };
          completed++;
          continue;
        }
        void send(index, attempt).then(pump, reject);
      }
    }
    if (completed === files.length) resolve();
    else publish();
  }
  signal.addEventListener('abort', pump, { once: true });
  try {
    pump();
    await promise;
  } finally {
    window.clearTimeout(timer);
    window.clearTimeout(progressTimer);
    signal.removeEventListener('abort', pump);
  }
  return { added, duplicates, unconfirmed, failures: failures.filter(Boolean) };
}

async function cleanupOfflineBooks(ids: Iterable<string>): Promise<void> {
  try {
    const { removeOfflineBook } = await import('@/lib/offline-books');
    for (const id of ids) void removeOfflineBook(id);
  } catch {
    // Offline cleanup is best-effort after server deletion.
  }
}

const BOOK_PAGE_SIZE = 50;
const BOOK_PROCESSING_POLL_MS = 1500;

function areBooksEqual(a: Book, b: Book): boolean {
  if (a === b) return true;
  const aObj = a as unknown as Record<string, unknown>;
  const bObj = b as unknown as Record<string, unknown>;
  const keys = Object.keys(aObj);
  if (keys.length !== Object.keys(bObj).length) return false;
  for (const key of keys) {
    if (key === 'tags' && a.tags && b.tags) {
      if (a.tags.length !== b.tags.length || a.tags.some((tag, i) => tag !== b.tags?.[i])) return false;
      continue;
    }
    if (!Object.is(aObj[key], bObj[key])) return false;
  }
  return true;
}

function deriveCategories(items: Book[]): string[] {
  return Array.from(
    new Set(
      items
        .map((book) => book.category?.trim())
        .filter((category): category is string => Boolean(category))
    )
  ).sort((a, b) => a.localeCompare(b, locale));
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}G`;
}

function recordCursor(cursors: Map<string, string>, page: BookPage) {
  const last = page.books?.at(-1);
  if (last && page.next_cursor) cursors.set(last.id, page.next_cursor);
}

interface CachedPage {
  cursor: string;
  ids: string[];
}

interface ShelfIndex {
  query: string;
  generation: string | null;
  cursors: Map<string, string>;
  cached: Map<string, CachedPage>;
  ids: Set<string>;
}

export function useShelfData(
  isAuthenticated: boolean, query: string, sort: BookSort,
  selectedCategoryId: string | null, setSelectedCategoryId: (category: string | null) => void,
  readingStatus?: ReadingStatus, favorite = false,
  series = '', tag = '', anchor: ShelfAnchor | null = null,
) {
  const [books, setBooks] = useState<Book[]>([]);
  const [progressByBookId, setProgressByBookId] = useState<Record<string, number>>({});
  const [librarySummary, setLibrarySummary] = useState<BookLibrarySummary | null>(null);
  const [isLoadingBooks, setIsLoadingBooks] = useState(true);
  const [isLoadingMoreBooks, setIsLoadingMoreBooks] = useState(false);
  const [nextCursor, setNextCursor] = useState<string | undefined>();
  const [failedCursor, setFailedCursor] = useState<string | undefined>();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [uploadResult, setUploadResult] = useState<UploadResult | null>(null);
  const activeUpload = useRef<AbortController | null>(null);
  const uploadCooldown = useRef({ until: 0, reason: '' });
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [isDeletingMany, setIsDeletingMany] = useState(false);
  const [isUpdatingManyCategories, setIsUpdatingManyCategories] = useState(false);
  const [queryRevision, setQueryRevision] = useState(0);
  const loadGenerationRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const summaryGenerationRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const moreAbortRef = useRef<AbortController | null>(null);
  const indexRef = useRef<ShelfIndex | null>(null);
  const queryOptions = useMemo(() => ({
    ...(selectedCategoryId === UNCATEGORIZED_FILTER_ID ? { uncategorized: true }
      : selectedCategoryId ? { category: selectedCategoryId } : {}),
    ...(query ? { query } : {}),
    ...(readingStatus ? { readingStatus } : {}),
    ...(favorite ? { favorite } : {}),
    ...(series ? { series } : {}),
    ...(tag ? { tag } : {}),
  }), [query, selectedCategoryId, readingStatus, favorite, series, tag]);
  const queryKey = useMemo(() => JSON.stringify([sort, queryOptions]), [sort, queryOptions]);

  const loadLibrarySummary = useCallback(async ({
    signal, clearOnError = true,
  }: { signal?: AbortSignal; clearOnError?: boolean } = {}) => {
    const generation = ++summaryGenerationRef.current;
    const isCurrent = () => generation === summaryGenerationRef.current && !signal?.aborted;
    try {
      const summary = await api.getBookLibrarySummary(signal);
      if (isCurrent()) setLibrarySummary({ ...summary, categories: summary.categories ?? {} });
    } catch {
      // Standalone refreshes fall back to the visible books when aggregate data cannot load.
      if (clearOnError && isCurrent()) setLibrarySummary(null);
    }
  }, []);

  const applyEmbeddedProgress = useCallback(
    (embedded: Record<string, Progress> | null | undefined) => {
      if (!embedded || typeof embedded !== 'object' || Array.isArray(embedded)) return false;
      const entries = Object.entries(embedded);
      if (entries.length === 0) return true;
      const map: Record<string, number> = {};
      let hasUpdates = false;
      for (const [id, item] of entries) {
        if (!item) continue;
        map[id] = item.percentage;
        hasUpdates = true;
      }
      if (hasUpdates) {
        setProgressByBookId((current) => ({ ...current, ...map }));
      }
      return true;
    },
    [],
  );

  const hydrateBooksProgress = useCallback(
    (items: Book[] | undefined, signal: AbortSignal, isCurrent: () => boolean) => {
      const ids = (items ?? []).map((book) => book.id);
      if (ids.length === 0) return;
      void api.listProgress({ bookIds: ids, signal }).then((progressData) => {
        if (!isCurrent() || !progressData.length) return;
        setProgressByBookId((current) => ({
          ...current,
          ...Object.fromEntries(progressData.map((item) => [item.book_id, item.percentage])),
        }));
      }).catch(() => {});
    },
    [],
  );

  const omitProgressIds = useCallback((ids: Iterable<string>) => {
    const removedSet = new Set(ids);
    if (removedSet.size === 0) return;
    setProgressByBookId((current) => {
      let changed = false;
      const next = { ...current };
      removedSet.forEach((id) => {
        if (id in next) {
          delete next[id];
          changed = true;
        }
      });
      return changed ? next : current;
    });
  }, []);

  const loadBooks = useCallback(async (position: ShelfAnchor | null) => {
    loadAbortRef.current?.abort();
    moreAbortRef.current?.abort();
    const controller = new AbortController();
    loadAbortRef.current = controller;
    const loadGeneration = ++loadGenerationRef.current;
    loadingMoreRef.current = false;
    setIsLoadingMoreBooks(false);
    setNextCursor(undefined);
    setFailedCursor(undefined);
    setIsLoadingBooks(true);
    setLoadError(null);
    setProgressByBookId({});
    const generation = getAccessGeneration();
    const index: ShelfIndex = {
      query: queryKey, generation, cursors: new Map(), cached: new Map(), ids: new Set(),
    };
    indexRef.current = index;
    const isCurrent = () => loadGeneration === loadGenerationRef.current &&
      !controller.signal.aborted && getAccessGeneration() === generation;
    const saved = takeShelfSnapshot(queryKey, position);
    // Aggregate data enriches the shelf; it must never hold up the first page.
    void loadLibrarySummary({ signal: controller.signal, clearOnError: false });
    try {
      const options = { ...queryOptions, signal: controller.signal };
      const [firstPage, tail] = await Promise.all([
        api.listBooksPage(undefined, BOOK_PAGE_SIZE, sort, options),
        // A bad/expired cursor must not make the first page unavailable.
        saved && saved.start > BOOK_PAGE_SIZE
          ? api.listBooksPage(saved.cursor, 100, sort, options).catch(() => undefined)
          : undefined,
      ]);
      if (!isCurrent()) return;
      const joined = saved && tail && joinShelfPages(saved, firstPage, tail);
      const items = joined?.books ?? firstPage.books ?? [];
      recordCursor(index.cursors, firstPage);
      if (joined && saved && tail) {
        // Intermediate pages are only needed if the reader scrolls back up.
        // Keep their original opaque keyset boundaries for lazy revalidation.
        let block: CachedPage = { cursor: joined.cursor, ids: [] };
        for (let i = firstPage.books.length; i < joined.end; i++) {
          const id = items[i].id;
          block.ids.push(id);
          index.cached.set(id, block);
          const cursor = saved.cursors.get(id);
          if (cursor) {
            index.cursors.set(id, cursor);
            block = { cursor, ids: [] };
          }
        }
        recordCursor(index.cursors, tail);
        if (!applyEmbeddedProgress(tail.progress)) {
          hydrateBooksProgress(tail.books, controller.signal, isCurrent);
        }
      }
      for (const book of items) index.ids.add(book.id);
      setBooks(items);
      setNextCursor(joined ? tail?.next_cursor : firstPage.next_cursor);
      if (!applyEmbeddedProgress(firstPage.progress)) {
        hydrateBooksProgress(firstPage.books, controller.signal, isCurrent);
      }
    } catch (err) {
      if (!isCurrent()) return;
      setBooks([]);
      setProgressByBookId({});
      setNextCursor(undefined);
      setLoadError(err instanceof Error ? err.message : t('书架加载失败'));
    } finally {
      if (loadGeneration === loadGenerationRef.current) {
        setIsLoadingBooks(false);
      }
    }
  }, [queryKey, queryOptions, sort, applyEmbeddedProgress, hydrateBooksProgress, loadLibrarySummary]);

  const startLoad = useEffectEvent(() => loadBooks(anchor));

  const refreshBooks = useCallback(() => {
    setQueryRevision((revision) => revision + 1);
  }, []);

  const loadMoreBooks = useCallback(async () => {
    const cursor = nextCursor;
    const index = indexRef.current;
    if (!cursor || loadingMoreRef.current || index?.query !== queryKey ||
        index.generation !== getAccessGeneration() || loadAbortRef.current?.signal.aborted) return;

    const loadGeneration = loadGenerationRef.current;
    // Progress for earlier pages can still be loading when the next page starts.
    const previousController = moreAbortRef.current;
    const controller = previousController && !previousController.signal.aborted
      ? previousController
      : new AbortController();
    moreAbortRef.current = controller;
    loadingMoreRef.current = true;
    setIsLoadingMoreBooks(true);
    try {
      const page = await api.listBooksPage(cursor, BOOK_PAGE_SIZE, sort, {
        ...queryOptions, signal: controller.signal,
      });
      const isCurrent = () => !controller.signal.aborted &&
        loadGeneration === loadGenerationRef.current && index.generation === getAccessGeneration();
      if (!isCurrent()) return;

      recordCursor(index.cursors, page);
      // Index each ID once. Only overlapping pages need to search for replacements.
      const before = index.ids.size;
      for (const book of page.books) index.ids.add(book.id);
      const overlap = index.ids.size !== before + page.books.length;
      setBooks(current => {
        if (!overlap) return current.concat(page.books);
        const additions = new Map(page.books.map(book => [book.id, book]));
        const next = current.map(book => {
          const replacement = additions.get(book.id);
          additions.delete(book.id);
          return replacement ?? book;
        });
        next.push(...additions.values());
        return next;
      });
      setNextCursor(page.next_cursor);
      setFailedCursor(undefined);
      if (!applyEmbeddedProgress(page.progress)) {
        hydrateBooksProgress(page.books, controller.signal, isCurrent);
      }
    } catch (err) {
      if (!controller.signal.aborted && loadGeneration === loadGenerationRef.current) {
        setFailedCursor(cursor);
        toast.error(err instanceof Error ? err.message : t('加载更多图书失败'));
      }
    } finally {
      if (moreAbortRef.current === controller) {
        loadingMoreRef.current = false;
        setIsLoadingMoreBooks(false);
      }
    }
  }, [queryKey, queryOptions, sort, applyEmbeddedProgress, hydrateBooksProgress, nextCursor]);

  useEffect(() => () => {
    activeUpload.current?.abort();
    activeUpload.current = null;
  }, []);

  useEffect(() => {
    if (!isAuthenticated) {
      indexRef.current = null;
      loadGenerationRef.current += 1;
      summaryGenerationRef.current += 1;
      loadingMoreRef.current = false;
      // eslint-disable-next-line react-hooks/set-state-in-effect -- Clear private data on logout.
      setNextCursor(undefined);
      setFailedCursor(undefined);
      setLibrarySummary(null);
      setBooks([]);
      setProgressByBookId({});
      activeUpload.current?.abort();
      activeUpload.current = null;
      uploadCooldown.current = { until: 0, reason: '' };
      setUploadProgress(null);
      setUploadResult(null);
      loadAbortRef.current?.abort();
      moreAbortRef.current?.abort();
      return;
    }

    const timeoutId = window.setTimeout(() => {
      void startLoad();
    }, 0);

    return () => {
      window.clearTimeout(timeoutId);
      summaryGenerationRef.current += 1;
      loadAbortRef.current?.abort();
      moreAbortRef.current?.abort();
    };
  }, [isAuthenticated, loadBooks, queryRevision]);

  const pendingBookIDs = useMemo(
    () => books
      .filter((book) => book.processing_state === 'pending')
      .map((book) => book.id)
      .join(','),
    [books]
  );

  useEffect(() => {
    if (!isAuthenticated || !pendingBookIDs) return;

    const ids = pendingBookIDs.split(',').filter(Boolean);
    const requestedIDSet = new Set(ids);
    const controller = new AbortController();
    const { signal } = controller;
    let refreshing = false;
    let timeoutId: number | undefined;
    const refreshProcessedBooks = async () => {
      timeoutId = undefined;
      if (signal.aborted || refreshing || document.visibilityState === 'hidden') return;

      refreshing = true;
      let shouldContinuePolling = true;
      try {
        const updatedBooks = await api.getBooksStatus(ids, signal);
        if (signal.aborted) return;
        const updatedByID = new Map(updatedBooks.map((book) => [book.id, book]));
        const missingIDs = ids.filter((id) => !updatedByID.has(id));
        const applyStatusUpdate = (current: Book[]) => {
          let changed = false;
          const next: Book[] = [];
          for (const book of current) {
            if (!requestedIDSet.has(book.id)) {
              next.push(book);
              continue;
            }
            const updated = updatedByID.get(book.id);
            if (!updated) {
              changed = true;
              continue;
            }
            if (areBooksEqual(book, updated)) {
              next.push(book);
              continue;
            }
            changed = true;
            next.push(updated);
          }
          return changed ? next : current;
        };

        setBooks(applyStatusUpdate);
        if (missingIDs.length > 0) {
          omitProgressIds(missingIDs);
          void loadLibrarySummary();
        }
        shouldContinuePolling = updatedBooks.some((book) => book.processing_state === 'pending');
      } catch (error) {
        if (
          typeof error === 'object'
          && error !== null
          && 'status' in error
          && (error as { status?: unknown }).status === 401
        ) {
          shouldContinuePolling = false;
        }
        // Keep the current shelf usable and retry while the jobs are pending.
      } finally {
        refreshing = false;
        if (!signal.aborted && shouldContinuePolling) {
          schedulePoll();
        }
      }
    };

    const schedulePoll = () => {
      if (!signal.aborted && document.visibilityState !== 'hidden') {
        timeoutId = window.setTimeout(refreshProcessedBooks, BOOK_PROCESSING_POLL_MS);
      }
    };
    const cancelScheduledPoll = () => {
      if (timeoutId === undefined) return;
      window.clearTimeout(timeoutId);
      timeoutId = undefined;
    };
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'hidden') {
        cancelScheduledPoll();
      } else if (timeoutId === undefined) {
        void refreshProcessedBooks();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    schedulePoll();
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      cancelScheduledPoll();
      controller.abort();
    };
  }, [isAuthenticated, loadLibrarySummary, omitProgressIds, pendingBookIDs]);

  const categories = useMemo(() => {
    if (!librarySummary) return deriveCategories(books);
    return Object.keys(librarySummary.categories).sort((a, b) => a.localeCompare(b, locale));
  }, [books, librarySummary]);

  useEffect(() => {
    if (!selectedCategoryId) return;
    // Only the full-library summary can prove a category no longer exists.
    if (librarySummary && !categories.includes(selectedCategoryId)) {
      const timeoutId = window.setTimeout(() => {
        setSelectedCategoryId(null);
      }, 0);
      return () => window.clearTimeout(timeoutId);
    }
  }, [categories, librarySummary, selectedCategoryId, setSelectedCategoryId]);

  const handleStatusUpdate = useCallback((updated: Book, readingChanged: boolean) => {
    // Neither field moves a book in the sort index. Keep all loaded pages and
    // their cursor, including when the edited book was the cursor anchor.
    setBooks((current) => current.map((book) => {
      if (book.id !== updated.id) return book;
      return readingChanged
        ? { ...book, reading_status: updated.reading_status }
        : { ...book, favorite: updated.favorite };
    }));
    if (readingChanged) {
      // A book with no saved position returns to unread when its override is cleared.
      if (!updated.reading_status && !updated.last_read_at) {
        setProgressByBookId((current) => ({ ...current, [updated.id]: 0 }));
      }
      void loadLibrarySummary();
    }
  }, [loadLibrarySummary]);

  const filteredBooks = useMemo(() => {
    if (selectedCategoryId === null && !readingStatus && !favorite && !series && !tag) return books;
    return books.filter((book) => {
      if (series && book.series !== series) return false;
      if (tag && !book.tags?.includes(tag)) return false;
      if (selectedCategoryId !== null && (book.category?.trim() ?? '') !== selectedCategoryId) {
        return false;
      }
      if (favorite && !book.favorite) return false;
      if (!readingStatus) return true;
      if (book.reading_status) return book.reading_status === readingStatus;
      // The server already filtered this page. Keep it visible during progress hydration.
      const percentage = progressByBookId[book.id];
      return percentage === undefined || automaticReadingStatus(percentage) === readingStatus;
    });
  }, [books, selectedCategoryId, readingStatus, favorite, series, tag, progressByBookId]);

  const rememberPosition = useCallback((openedId: string) => {
    const index = indexRef.current;
    if (index?.query !== queryKey || index.generation !== getAccessGeneration()) return;
    rememberShelfPosition(openedId, sort === 'recent_read', {
      query: queryKey, books: filteredBooks, cursors: index.cursors,
    });
  }, [filteredBooks, queryKey, sort]);

  const refreshVisibleBooks = useCallback((start: number, end: number) => {
    const signal = loadAbortRef.current?.signal;
    const index = indexRef.current;
    if (!signal || signal.aborted || !index?.cached.size || index.query !== queryKey ||
        index.generation !== getAccessGeneration()) return;
    for (let i = start; i < end; i++) {
      const block = index.cached.get(filteredBooks[i].id);
      if (!block) continue;
      for (const id of block.ids) index.cached.delete(id);
      const isCurrent = () => !signal.aborted && index.generation === getAccessGeneration();
      void api.listBooksPage(block.cursor, block.ids.length, sort, { ...queryOptions, signal })
        .then(page => {
          if (!isCurrent()) return;
          // A changed boundary invalidates the continuation. Restart from the
          // server instead of sewing together two different index orders.
          if (page.books.length !== block.ids.length ||
              page.books.some((book, j) => book.id !== block.ids[j])) {
            refreshBooks();
            return;
          }
          setBooks(current => {
            const offset = current.findIndex(book => book.id === block.ids[0]);
            if (offset < 0 || block.ids.some((id, j) => current[offset + j]?.id !== id)) return current;
            const next = current.slice();
            next.splice(offset, block.ids.length, ...page.books);
            return next;
          });
          if (!applyEmbeddedProgress(page.progress)) {
            hydrateBooksProgress(page.books, signal, isCurrent);
          }
        }).catch(() => {
          if (isCurrent()) for (const id of block.ids) index.cached.set(id, block);
        });
    }
  }, [
    queryKey, filteredBooks, sort, queryOptions, refreshBooks,
    applyEmbeddedProgress, hydrateBooksProgress,
  ]);

  // An empty grid has no virtualized end sentinel to request the next page.
  useEffect(() => {
    if (filteredBooks.length || !nextCursor ||
      nextCursor === failedCursor || isLoadingBooks || isLoadingMoreBooks ||
      loadAbortRef.current?.signal.aborted) return;
    const timer = window.setTimeout(() => void loadMoreBooks(), 0);
    return () => window.clearTimeout(timer);
  }, [filteredBooks.length, nextCursor, failedCursor,
    isLoadingBooks, isLoadingMoreBooks, loadMoreBooks]);

  const bookCounts = useMemo<BookLibrarySummary>(() => {
    if (librarySummary) return librarySummary;

    const categories: Record<string, number> = Object.create(null);
    const series: Record<string, number> = Object.create(null);
    const tags: Record<string, number> = Object.create(null);
    let uncategorized = 0;
    for (const book of books) {
      if (book.series) series[book.series] = (series[book.series] ?? 0) + 1;
      book.tags?.forEach((tag) => { tags[tag] = (tags[tag] ?? 0) + 1; });
      const category = book.category?.trim();
      if (category) categories[category] = (categories[category] ?? 0) + 1;
      else uncategorized++;
    }
    return { total: books.length, uncategorized, categories, series, tags };
  }, [books, librarySummary]);

  const runUpload = useCallback(async (files: readonly File[], prior?: UploadResult) => {
    if (!isAuthenticated || files.length === 0 || activeUpload.current) return;
    const batch = new AbortController();
    const generation = getAccessGeneration();
    activeUpload.current = batch;
    const isCurrent = () => activeUpload.current === batch && getAccessGeneration() === generation;
    setUploadResult(null);
    try {
      const { added, duplicates, unconfirmed, failures } = await uploadBatch(
        files, batch.signal, isCurrent, uploadCooldown.current, setUploadProgress,
      );
      if (!isCurrent()) return;
      setUploadResult({
        added: (prior?.added ?? 0) + added,
        duplicates: (prior?.duplicates ?? 0) + duplicates,
        ...(batch.signal.aborted && { cancelled: true }),
        failures: (prior?.failures.filter((item) => !item.retryFile) ?? []).concat(failures),
      });
      // An interrupted response may belong to a file already committed by the server.
      if (added > 0 || duplicates > 0 || batch.signal.aborted || unconfirmed) refreshBooks();
    } finally {
      if (activeUpload.current === batch) {
        activeUpload.current = null;
        setUploadProgress(null);
      }
    }
  }, [isAuthenticated, refreshBooks]);

  const uploadFiles = useCallback((files: File[] | FileList | null | undefined) => (
    runUpload(Array.from(files ?? []))
  ), [runUpload]);

  function retryFailedUploads() {
    if (!uploadResult) return;
    const files = uploadResult.failures.flatMap((item) => item.retryFile ? [item.retryFile] : []);
    void runUpload(files, uploadResult);
  }

  const handleUpload = useCallback((event: React.ChangeEvent<HTMLInputElement>) => {
    const pending = uploadFiles(event.target.files);
    event.target.value = '';
    return pending;
  }, [uploadFiles]);

  const handleDelete = useCallback(async (id: string) => {
    setDeletingId(id);
    try {
      await api.deleteBook(id);
      setBooks((prev) => prev.filter((book) => book.id !== id));
      omitProgressIds([id]);
      void loadLibrarySummary();
      toast.success(t('图书已删除'));
      await cleanupOfflineBooks([id]);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('删除失败'));
    } finally {
      setDeletingId(null);
    }
  }, [loadLibrarySummary, omitProgressIds]);

  const handleDeleteMany = useCallback(async (ids: string[]) => {
    const uniqueIds = Array.from(new Set(ids)).filter(Boolean);
    if (uniqueIds.length === 0) return { successCount: 0, failedCount: 0 };

    setIsDeletingMany(true);
    try {
      const result = await api.deleteBooks(uniqueIds);
      const deletedIds = result.deleted_ids ?? uniqueIds;
      const deletedSet = new Set(deletedIds);
      setBooks((prev) => prev.filter((book) => !deletedSet.has(book.id)));
      omitProgressIds(deletedSet);
      void loadLibrarySummary();
      toast.success(t('已删除 {0} 本图书', deletedIds.length));
      await cleanupOfflineBooks(deletedSet);
      return { successCount: deletedIds.length, failedCount: 0 };
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('删除失败'));
      return { successCount: 0, failedCount: uniqueIds.length };
    } finally {
      setIsDeletingMany(false);
    }
  }, [loadLibrarySummary, omitProgressIds]);

  const handleUpdateCategoryMany = useCallback(async (ids: string[], category: string | null) => {
    const uniqueIds = Array.from(new Set(ids)).filter(Boolean);
    const nextCategory = category?.trim() || null;
    if (uniqueIds.length === 0) return { successCount: 0, failedCount: 0 };

    if (nextCategory !== null && nextCategory.length > 50) {
      toast.error(t('分类不能超过 50 个字符'));
      return { successCount: 0, failedCount: uniqueIds.length };
    }

    setIsUpdatingManyCategories(true);
    try {
      const result = await api.updateBooksCategory(uniqueIds, nextCategory);
      const updatedBooks = result.books ?? [];
      const updatedById = new Map(updatedBooks.map((book) => [book.id, book]));
      setBooks((prev) => prev.map((book) => updatedById.get(book.id) ?? book));
      void loadLibrarySummary();
      toast.success(nextCategory ? t('已设置为「{0}」', nextCategory) : t('已清空所选分类'));
      return { successCount: updatedBooks.length, failedCount: 0 };
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('设置分类失败'));
      return { successCount: 0, failedCount: uniqueIds.length };
    } finally {
      setIsUpdatingManyCategories(false);
    }
  }, [loadLibrarySummary]);

  const handleRenameCategory = useCallback(async (category: string, nextCategory: string | null) => {
    const currentCategory = category.trim();
    if (!currentCategory) return { successCount: 0, failedCount: 0 };
    const normalized = nextCategory?.trim() || null;
    setIsUpdatingManyCategories(true);
    try {
      const result = await api.renameBookCategory(currentCategory, normalized);
      // Invalidate pages and summaries captured before the mutation committed.
      loadGenerationRef.current += 1;
      summaryGenerationRef.current += 1;
      loadAbortRef.current?.abort();
      moreAbortRef.current?.abort();
      const ids = new Set(result.updated_ids);
      setBooks((items) => items.map((book) => (ids.has(book.id)
        ? { ...book, category: normalized ?? undefined }
        : book)));
      setLibrarySummary(summary => {
        if (!summary) return summary;
        const categories = { ...summary.categories };
        const count = categories[currentCategory] ?? result.updated_ids.length;
        delete categories[currentCategory];
        if (normalized) categories[normalized] = (categories[normalized] ?? 0) + count;
        return { ...summary, categories,
          uncategorized: summary.uncategorized + (normalized ? 0 : count) };
      });
      if (selectedCategoryId === currentCategory) setSelectedCategoryId(normalized);
      refreshBooks();
      toast.success(normalized ? t('已设置为「{0}」', normalized) : t('已清空分类'));
      return { successCount: result.updated_ids.length, failedCount: 0 };
    } catch (err) {
      toast.error(err instanceof Error ? err.message : t('修改分类失败'));
      return { successCount: 0, failedCount: 1 };
    } finally {
      setIsUpdatingManyCategories(false);
    }
  }, [refreshBooks, selectedCategoryId, setSelectedCategoryId]);

  const { reparse, handleReparseMany } = useReparseJob(isAuthenticated, refreshBooks);

  return {
    books,
    progressByBookId,
    rememberPosition,
    refreshVisibleBooks,
    resumeBook: librarySummary?.resume_book ?? null,
    categories,
    isLoadingBooks,
    isLoadingMoreBooks,
    hasMoreBooks: Boolean(nextCursor),
    canAutoLoadMore: Boolean(nextCursor && nextCursor !== failedCursor),
    loadError,
    isUploading: uploadProgress !== null,
    uploadProgress,
    cancelUpload: () => activeUpload.current?.abort(),
    uploadResult,
    retryFailedUploads,
    dismissUploadResult: () => setUploadResult(null),
    deletingId,
    isDeletingMany,
    isUpdatingManyCategories,
    reparse,
    isReparsingMany: reparse.running || reparse.pending === 'start',
    filteredBooks,
    handleStatusUpdate,
    bookCounts,
    refreshBooks,
    loadMoreBooks,
    uploadFiles,
    handleUpload,
    handleDelete,
    handleDeleteMany,
    handleUpdateCategoryMany,
    handleRenameCategory,
    handleReparseMany,
    formatFileSize,
  };
}
