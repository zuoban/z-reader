import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { UNCATEGORIZED_FILTER_ID } from '@/components/shelf/constants';
import { api, ApiError } from '@/lib/api';
import type { Book, BookLibrarySummary, BookSort } from '@/lib/api';
import { getAccessGeneration } from '@/lib/library-access';

const BOOK_PAGE_SIZE = 50;
const MAX_CONCURRENT_UPLOADS = 3;
const BOOK_PROCESSING_POLL_MS = 1500;

export interface UploadProgress {
  current: number;
  total: number;
}

interface UploadFailure {
  name: string;
  reason: string;
  retryFile?: File;
}

export interface UploadResult {
  added: number;
  duplicates: number;
  cancelled?: boolean;
  failures: UploadFailure[];
}

function areBooksEqual(a: Book, b: Book): boolean {
  if (a === b) return true;
  const aObj = a as unknown as Record<string, unknown>;
  const bObj = b as unknown as Record<string, unknown>;
  const keys = Object.keys(aObj);
  if (keys.length !== Object.keys(bObj).length) return false;
  for (const key of keys) {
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
  ).sort((a, b) => a.localeCompare(b, 'zh-CN'));
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}K`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)}M`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)}G`;
}

export function useShelfData(
  isAuthenticated: boolean, query: string, sort: BookSort,
  selectedCategoryId: string | null, setSelectedCategoryId: (category: string | null) => void,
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
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [isDeletingMany, setIsDeletingMany] = useState(false);
  const [isUpdatingManyCategories, setIsUpdatingManyCategories] = useState(false);
  const [isReparsingMany, setIsReparsingMany] = useState(false);
  const [queryRevision, setQueryRevision] = useState(0);
  const loadGenerationRef = useRef(0);
  const loadingMoreRef = useRef(false);
  const summaryGenerationRef = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
  const moreAbortRef = useRef<AbortController | null>(null);
  const queryOptions = useMemo(() => ({
    ...(selectedCategoryId === UNCATEGORIZED_FILTER_ID ? { uncategorized: true }
      : selectedCategoryId ? { category: selectedCategoryId } : {}),
    ...(query ? { query } : {}),
  }), [query, selectedCategoryId]);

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

  const hydrateBooksProgress = useCallback(
    (items: Book[] | undefined, signal: AbortSignal, isCurrent: () => boolean) => {
      const ids = (items ?? []).map((book) => book.id);
      if (ids.length === 0) return;
      void api.listProgress({ bookIds: ids, signal }).then((progressData) => {
        if (!isCurrent()) return;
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

  const loadBooks = useCallback(async () => {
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
    // Aggregate data enriches the shelf; it must never hold up the first page.
    void loadLibrarySummary({ signal: controller.signal, clearOnError: false });
    try {
      const firstPage = await api.listBooksPage(undefined, BOOK_PAGE_SIZE, sort, {
        ...queryOptions, signal: controller.signal,
      });
      if (loadGeneration !== loadGenerationRef.current || controller.signal.aborted) return;

      setBooks(firstPage.books || []);
      setNextCursor(firstPage.next_cursor);
      setIsLoadingBooks(false);
      hydrateBooksProgress(
        firstPage.books,
        controller.signal,
        () => loadGeneration === loadGenerationRef.current && !controller.signal.aborted,
      );
    } catch (err) {
      if (loadGeneration !== loadGenerationRef.current || controller.signal.aborted) return;
      setBooks([]);
      setProgressByBookId({});
      setNextCursor(undefined);
      setLoadError(err instanceof Error ? err.message : '书架加载失败');
    } finally {
      if (loadGeneration === loadGenerationRef.current) {
        setIsLoadingBooks(false);
      }
    }
  }, [queryOptions, sort, hydrateBooksProgress, loadLibrarySummary]);

  const refreshBooks = useCallback(() => {
    setQueryRevision((revision) => revision + 1);
  }, []);

  const loadMoreBooks = useCallback(async () => {
    const cursor = nextCursor;
    if (!cursor || loadingMoreRef.current) return;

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
        loadGeneration === loadGenerationRef.current;
      if (!isCurrent()) return;

      setBooks((currentBooks) => {
        const byID = new Map(currentBooks.map((book) => [book.id, book]));
        page.books.forEach((book) => byID.set(book.id, book));
        return Array.from(byID.values());
      });
      setNextCursor(page.next_cursor);
      setFailedCursor(undefined);
      hydrateBooksProgress(page.books, controller.signal, isCurrent);
    } catch (err) {
      if (!controller.signal.aborted && loadGeneration === loadGenerationRef.current) {
        setFailedCursor(cursor);
        toast.error(err instanceof Error ? err.message : '加载更多图书失败');
      }
    } finally {
      if (moreAbortRef.current === controller) {
        loadingMoreRef.current = false;
        setIsLoadingMoreBooks(false);
      }
    }
  }, [queryOptions, sort, hydrateBooksProgress, nextCursor]);

  useEffect(() => () => {
    activeUpload.current?.abort();
    activeUpload.current = null;
  }, []);

  useEffect(() => {
    if (!isAuthenticated) {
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
      setUploadProgress(null);
      setUploadResult(null);
      loadAbortRef.current?.abort();
      moreAbortRef.current?.abort();
      return;
    }

    const timeoutId = window.setTimeout(() => {
      void loadBooks();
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
    return Object.keys(librarySummary.categories).sort((a, b) => a.localeCompare(b, 'zh-CN'));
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

  const filteredBooks = useMemo(() => {
    if (selectedCategoryId === null) return books;
    if (selectedCategoryId === UNCATEGORIZED_FILTER_ID) {
      return books.filter((book) => !book.category?.trim());
    }
    return books.filter((book) => book.category?.trim() === selectedCategoryId);
  }, [books, selectedCategoryId]);

  const bookCounts = useMemo(() => {
    if (librarySummary) return librarySummary;

    const categories: Record<string, number> = Object.create(null);
    let uncategorized = 0;
    for (const book of books) {
      const category = book.category?.trim();
      if (category) categories[category] = (categories[category] ?? 0) + 1;
      else uncategorized++;
    }
    return { total: books.length, uncategorized, categories };
  }, [books, librarySummary]);

  const runUpload = useCallback(async (files: readonly File[], prior?: UploadResult) => {
    if (!isAuthenticated || files.length === 0 || activeUpload.current) return;
    const batch = new AbortController();
    const generation = getAccessGeneration();
    activeUpload.current = batch;
    const isCurrent = () => activeUpload.current === batch && getAccessGeneration() === generation;
    setUploadResult(null);
    setUploadProgress({ current: 0, total: files.length });

    let added = 0;
    let duplicates = 0;
    let unconfirmed = false;
    const failures: UploadFailure[] = [];
    let completed = 0;
    let nextIndex = 0;
    async function uploadWorker() {
      while (nextIndex < files.length && isCurrent() && !batch.signal.aborted) {
        const index = nextIndex++;
        const file = files[index];
        try {
          if (file.size === 0) {
            failures[index] = { name: file.name, reason: '文件为空，请选择有效的电子书文件' };
          } else {
            const result = await api.uploadBook(file, batch.signal);
            if (result.duplicate) duplicates += 1;
            else added += 1;
          }
        } catch (error) {
          if (batch.signal.aborted) return;
          const interrupted = !(error instanceof ApiError) || error.status >= 500 || error.status === 408;
          const canRetry = interrupted || error.status === 429;
          if (interrupted || error.status < 300) unconfirmed = true;
          failures[index] = {
            name: file.name,
            reason: error instanceof Error && error.message.trim() ? error.message.trim() : '上传失败',
            retryFile: canRetry ? file : undefined,
          };
        } finally {
          if (isCurrent()) setUploadProgress({ current: ++completed, total: files.length });
        }
      }
    }

    try {
      await Promise.all(Array.from({ length: Math.min(MAX_CONCURRENT_UPLOADS, files.length) }, uploadWorker));
      if (!isCurrent()) return;
      setUploadResult({
        added: (prior?.added ?? 0) + added,
        duplicates: (prior?.duplicates ?? 0) + duplicates,
        ...(batch.signal.aborted && { cancelled: true }),
        failures: (prior?.failures.filter((item) => !item.retryFile) ?? []).concat(failures.filter(Boolean)),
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
      toast.success('图书已删除');
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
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
      toast.success(`已删除 ${deletedIds.length} 本图书`);
      return { successCount: deletedIds.length, failedCount: 0 };
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '删除失败');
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
      toast.error('分类不能超过 50 个字符');
      return { successCount: 0, failedCount: uniqueIds.length };
    }

    setIsUpdatingManyCategories(true);
    try {
      const result = await api.updateBooksCategory(uniqueIds, nextCategory);
      const updatedBooks = result.books ?? [];
      const updatedById = new Map(updatedBooks.map((book) => [book.id, book]));
      setBooks((prev) => prev.map((book) => updatedById.get(book.id) ?? book));
      void loadLibrarySummary();
      toast.success(nextCategory ? `已设置为「${nextCategory}」` : '已清空所选分类');
      return { successCount: updatedBooks.length, failedCount: 0 };
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '设置分类失败');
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
      toast.success(normalized ? `已设置为「${normalized}」` : '已清空分类');
      return { successCount: result.updated_ids.length, failedCount: 0 };
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '修改分类失败');
      return { successCount: 0, failedCount: 1 };
    } finally {
      setIsUpdatingManyCategories(false);
    }
  }, [refreshBooks, selectedCategoryId, setSelectedCategoryId]);

  const handleReparseMany = useCallback(async (ids: string[]) => {
    const uniqueIds = Array.from(new Set(ids)).filter(Boolean);
    if (uniqueIds.length === 0) {
      return { successCount: 0, failedCount: 0, updatedIds: [] as string[] };
    }

    setIsReparsingMany(true);
    try {
      const result = await api.batchReparseBooks(uniqueIds);
      const updatedBooks = result.books ?? [];
      const updatedIds = result.updated_ids ?? [];
      const failedIds = result.failed_ids ?? [];
      const updatedById = new Map(updatedBooks.map((book) => [book.id, book]));

      if (updatedById.size > 0) {
        setBooks((prev) => prev.map((book) => updatedById.get(book.id) ?? book));
      }

      const successCount = updatedIds.length;
      const failedCount = failedIds.length;

      if (successCount > 0 && failedCount === 0) {
        toast.success(`已重新解析 ${successCount} 本图书元数据`);
      } else if (successCount > 0 && failedCount > 0) {
        toast.error(`已解析 ${successCount} 本，${failedCount} 本失败`);
      } else {
        toast.error('重新解析元数据失败');
      }

      if (successCount > 0) {
        refreshBooks();
      }

      return { successCount, failedCount, updatedIds };
    } catch (err) {
      toast.error(err instanceof Error ? err.message : '重新解析元数据失败');
      return { successCount: 0, failedCount: uniqueIds.length, updatedIds: [] as string[] };
    } finally {
      setIsReparsingMany(false);
    }
  }, [refreshBooks]);

  return {
    books,
    progressByBookId,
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
    isReparsingMany,
    filteredBooks,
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
