import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useSearchParams } from 'react-router';
import { useAppNavigation } from '@/lib/navigation';
import { toast } from '@/lib/toast';
import '../styles/app-surfaces.css';
import '../styles/shelf.css';
import { useAuth } from '@/hooks/useAuth';
import { useAuthRetry } from '@/hooks/useAuthRetry';
import { useShelfProgressSync } from '@/hooks/useShelfProgressSync';
import { useReadingStatsSync } from '@/hooks/useReadingStats';
import { getOfflineBook, listOfflineBooks } from '@/lib/offline-books-index';
import { useShelfData } from '@/hooks/useShelfData';
import { useAppearance } from '@/hooks/useAppearance';
import { AppScreen } from '@/components/AppShell';
import { BookCard } from '@/components/BookCard';
import { ErrorBoundary } from '@/components/ErrorBoundary';
import { FileUploadAction } from '@/components/FileUploadAction';
import { ShelfHeader } from '@/components/ShelfHeader';
import { ShelfBatchBar } from '@/components/shelf/ShelfBatchBar';
import { ShelfReparseFeedback } from '@/components/shelf/ShelfReparseFeedback';
import { lazyComponent } from '@/lib/lazy-component';
import { t } from '@/locales';
import type { ReparseMode } from '@/lib/api';
import { preloadVirtualBookGrid, ShelfBookGrid } from '@/components/shelf/ShelfBookGrid';
import { ShelfCategoryBar } from '@/components/shelf/ShelfCategoryBar';
import { ShelfSearch } from '@/components/shelf/ShelfSearch';
import { ShelfDialogs } from '@/components/shelf/ShelfDialogs';
import { ShelfDropOverlay } from '@/components/shelf/ShelfDropOverlay';
import { ShelfScrollToTop } from '@/components/shelf/ShelfScrollToTop';
import {
  ShelfAuthLoadingView,
  ShelfEmptyLibraryState,
  ShelfLoadErrorState,
  ShelfOfflineState,
} from '@/components/shelf/ShelfStateViews';
import { ShelfListControls, ShelfResumeButton, ShelfToolbar } from '@/components/shelf/ShelfToolbar';
import {
  MAX_BATCH_BOOKS,
  READING_STATUSES,
  SUPPORTED_FORMATS_ACCEPT,
  UNCATEGORIZED_FILTER_ID,
} from '@/components/shelf/constants';
import { useShelfFileDrop } from '@/components/shelf/useShelfFileDrop';
import { useShelfSelection } from '@/components/shelf/useShelfSelection';
import { api, isConstrainedNetwork, prefetchReaderStage } from '@/lib/api';
import { getAccessGeneration } from '@/lib/library-access';
import { readShelfPosition } from '@/lib/shelf-position';
import type { BookSort } from '@/lib/api';

const OfflineLibrary = lazyComponent(() => import('@/components/shelf/OfflineBooks')
  .then(module => module.OfflineLibrary));
const SaveOfflineDialog = lazyComponent(() => import('@/components/shelf/OfflineBooks')
  .then(module => module.SaveOfflineDialog));
const PrivacyDialog = lazyComponent(() => import('@/components/shelf/PrivacyDialog')
  .then(module => module.PrivacyDialog));
const OpdsDialog = lazyComponent(() => import('@/components/shelf/OpdsDialog')
  .then(module => module.OpdsDialog));
const ReadingStatsDialog = lazyComponent(() => import('@/components/shelf/ReadingStatsDialog')
  .then(module => module.ReadingStatsDialog));
const LibrarySearchDialog = lazyComponent(() => import('@/components/shelf/LibrarySearchDialog')
  .then(module => module.LibrarySearchDialog));

const ReparseDialog = lazyComponent(() => import('@/components/shelf/ReparseDialog')
  .then((module) => module.ReparseDialog));
const ShelfUploadFeedback = lazyComponent(() => import('@/components/shelf/ShelfUploadFeedback')
  .then((module) => module.ShelfUploadFeedback));

type ShelfViewMode = 'grid' | 'list';
type ShelfParam = 'category' | 'sort' | 'q' | 'reading_status' | 'favorite' | 'series' | 'tag';

const SHELF_VIEW_MODE_STORAGE_KEY = 'z-reader-shelf-view-mode';
const SHELF_VIEW_MODE_EVENT = 'z-reader-shelf-view-mode-change';

function getServerShelfViewModeSnapshot(): ShelfViewMode {
  return 'grid';
}

function getShelfViewModeSnapshot(): ShelfViewMode {
  if (typeof window === 'undefined') return 'grid';
  try {
    return window.localStorage.getItem(SHELF_VIEW_MODE_STORAGE_KEY) === 'list' ? 'list' : 'grid';
  } catch {
    return 'grid';
  }
}

function subscribeShelfViewMode(onStoreChange: () => void) {
  if (typeof window === 'undefined') return () => {};
  const handleStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === SHELF_VIEW_MODE_STORAGE_KEY) {
      onStoreChange();
    }
  };
  window.addEventListener(SHELF_VIEW_MODE_EVENT, onStoreChange);
  window.addEventListener('storage', handleStorage);
  return () => {
    window.removeEventListener(SHELF_VIEW_MODE_EVENT, onStoreChange);
    window.removeEventListener('storage', handleStorage);
  };
}

function persistShelfViewMode(mode: ShelfViewMode) {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(SHELF_VIEW_MODE_STORAGE_KEY, mode);
  } catch {
    // Ignore storage quota / privacy mode failures and still notify listeners if needed.
  }
  window.dispatchEvent(new Event(SHELF_VIEW_MODE_EVENT));
}

export default function ShelfPage() {
  const router = useAppNavigation();
  const prefetchedBookIdsRef = useRef<Set<string>>(new Set());
  const prefetchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const openSearchRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (navigator.onLine !== false) {
      void preloadVirtualBookGrid().catch(() => {});
    }
    return () => {
      if (prefetchTimerRef.current !== null) {
        clearTimeout(prefetchTimerRef.current);
      }
    };
  }, []);
  const viewMode = useSyncExternalStore(
    subscribeShelfViewMode,
    getShelfViewModeSnapshot,
    getServerShelfViewModeSnapshot
  );
  const [categoryManagerOpen, setCategoryManagerOpen] = useState(false);
  const [params, setParams] = useSearchParams();
  const paramSearch = params.toString();
  const pendingParamsRef = useRef<{ params: URLSearchParams; seen: Set<string> } | null>(null);
  useEffect(() => {
    const pending = pendingParamsRef.current;
    if (!pending) return;
    if (paramSearch === pending.params.toString() || !pending.seen.has(paramSearch)) {
      pendingParamsRef.current = null;
    }
  }, [paramSearch]);
  const searchText = Array.from(params.get('q') ?? '').slice(0, 200).join('');
  const selectedCategoryId = params.get('category'); // null = all, empty = uncategorized
  const series = params.get('series')?.trim().match(/^[^\p{Cc}]{1,100}$/u)?.[0] ?? '';
  const tag = params.get('tag')?.trim().match(/^[^\p{Cc},，、]{1,50}$/u)?.[0] ?? '';
  const readingFilter = READING_STATUSES.find(({ value }) => value === params.get('reading_status'));
  const favorite = params.get('favorite') === 'true';
  const requestedSort = params.get('sort');
  const sort: BookSort = requestedSort === 'title' || requestedSort === 'author' ||
    requestedSort === 'recent_added' || requestedSort === 'series' ? requestedSort : 'recent_read';
  const [searchQuery, setSearchQuery] = useState(() => searchText.trim());
  const [anchor, setAnchor] = useState(readShelfPosition);
  const finishRestore = useCallback(() => setAnchor(null), []);
  const changeFilters = useCallback((patch: Partial<Record<ShelfParam, string | null>>) => {
    finishRestore();
    const pending = pendingParamsRef.current;
    // React Router's setSearchParams does not queue functional updates before commit,
    // so merge rapid filter patches onto the latest pending snapshot.
    const next = new URLSearchParams(
      pending && pending.seen.has(paramSearch) ? pending.params : params
    );
    for (const [key, value] of Object.entries(patch)) {
      if (value === null) next.delete(key);
      else next.set(key, value);
    }
    const seen = pending && pending.seen.has(paramSearch) ? pending.seen : new Set([paramSearch]);
    seen.add(next.toString());
    pendingParamsRef.current = { params: next, seen };
    setParams(next, { replace: true });
  }, [finishRestore, paramSearch, params, setParams]);
  const setSelectedCategoryId = useCallback((category: string | null) => {
    changeFilters({ category });
  }, [changeFilters]);
  useEffect(() => {
    if (!anchor) return;
    window.addEventListener('wheel', finishRestore, { passive: true });
    window.addEventListener('touchstart', finishRestore, { passive: true });
    window.addEventListener('keydown', finishRestore);
    return () => {
      window.removeEventListener('wheel', finishRestore);
      window.removeEventListener('touchstart', finishRestore);
      window.removeEventListener('keydown', finishRestore);
    };
  }, [anchor, finishRestore]);

  const trimmedSearch = searchText.trim();
  useEffect(() => {
    if (trimmedSearch === searchQuery) return;
    const timer = window.setTimeout(() => setSearchQuery(trimmedSearch), 200);
    return () => window.clearTimeout(timer);
  }, [trimmedSearch, searchQuery]);

  const { isLoading, isAuthenticated, isOffline, passwordRequired, logout, checkAuth } = useAuth();
  const [tool, setTool] = useState<'stats' | 'downloads' | 'opds' | 'privacy' | 'search' | { update: string }>();
  const closeTool = useCallback(() => setTool(undefined), []);
  useReadingStatsSync(isAuthenticated);
  useEffect(() => {
    const reconnect = () => { void checkAuth(); };
    window.addEventListener('online', reconnect);
    window.addEventListener('offline', reconnect);
    return () => {
      window.removeEventListener('online', reconnect);
      window.removeEventListener('offline', reconnect);
    };
  }, [checkAuth]);
  const { isRetryingAuth, handleRetryConnection } = useAuthRetry(checkAuth);
  const { appearance, setAppearance } = useAppearance();
  const {
    books,
    progressByBookId,
    rememberPosition,
    refreshVisibleBooks,
    resumeBook,
    categories,
    isLoadingBooks,
    isLoadingMoreBooks,
    hasMoreBooks,
    canAutoLoadMore,
    loadError,
    isUploading,
    uploadProgress,
    cancelUpload,
    uploadResult,
    retryFailedUploads,
    dismissUploadResult,
    deletingId,
    isDeletingMany,
    isUpdatingManyCategories,
    isReparsingMany,
    filteredBooks,
    handleStatusUpdate,
    bookCounts,
    refreshBooks,
    loadMoreBooks,
    handleUpload,
    handleDelete,
    handleDeleteMany,
    handleUpdateCategoryMany,
    handleRenameCategory,
    handleReparseMany,
    reparse,
    uploadFiles,
    formatFileSize,
  } = useShelfData(
    isAuthenticated, searchQuery, sort, selectedCategoryId, setSelectedCategoryId,
    readingFilter?.value, favorite, series, tag, anchor,
  );

  const isFiltered = selectedCategoryId !== null ||
    Boolean(searchQuery || readingFilter || favorite || series || tag);
  const queue = useShelfProgressSync(isAuthenticated, refreshBooks);
  const isSearching = trimmedSearch !== searchQuery;
  const isLibraryEmpty = !isFiltered && !trimmedSearch && books.length === 0 && bookCounts.total === 0;
  const categoryLabel = selectedCategoryId === UNCATEGORIZED_FILTER_ID
    ? t('未分类书籍')
    : selectedCategoryId ?? t('全部书籍');
  const resultsLabel = [
    categoryLabel, series && t('系列「{0}」', series), tag && t('标签「{0}」', tag),
    readingFilter?.label, favorite && t('已收藏'), searchQuery && `“${searchQuery}”`,
  ].filter(Boolean).join(' · ');
  const uploadStatusLabel = uploadProgress
    ? t('上传 {0}/{1}', uploadProgress.current, uploadProgress.total)
    : isUploading
      ? t('上传中')
      : undefined;
  const showEmptyLibrary = !isLoadingBooks && !loadError && isLibraryEmpty;
  const isInitialBooksLoading = isLoadingBooks && books.length === 0 && !isFiltered && !trimmedSearch;
  const showCategoryFilters = !isOffline && !loadError && !isInitialBooksLoading && !isLibraryEmpty;
  const showShelfControlsSkeleton = !isOffline && !loadError && isInitialBooksLoading;
  const showHeaderSearch = !isOffline && !loadError && !isLibraryEmpty;
  // Keep the sort/view controls mounted while a search or filter reloads so open menus survive.
  const showListControls =
    !isOffline && !loadError && !isLibraryEmpty
    && (bookCounts.total > 0 || (!isLoadingBooks && (isFiltered || Boolean(searchText))));
  const [reparseSelection, setReparseSelection] = useState<{
    ids: string[];
    titles: string[];
    retryMode?: ReparseMode;
  } | null>(null);
  const isBatchBusy = isDeletingMany || isUpdatingManyCategories || reparse.pending === 'start';
  const resumePercentage = resumeBook?.percentage ?? 0;
  const resumeLabel = resumePercentage < 1 ? t('不足 1%') : `${Math.min(99, Math.round(resumePercentage))}%`;
  const resumeMatchedBook = useMemo(
    () => (resumeBook ? books.find((book) => book.id === resumeBook.id) : undefined),
    [books, resumeBook]
  );

  useEffect(() => {
    function handleSearchShortcut(event: KeyboardEvent) {
      if (
        event.key !== '/'
        || event.metaKey
        || event.ctrlKey
        || event.altKey
        || event.isComposing
        || event.defaultPrevented
      ) {
        return;
      }
      const target = event.target;
      if (
        target instanceof HTMLElement
        && (
          target.tagName === 'INPUT'
          || target.tagName === 'TEXTAREA'
          || target.tagName === 'SELECT'
          || target.isContentEditable
          || target.closest('[role="dialog"], [role="alertdialog"], [role="menu"]')
        )
      ) {
        return;
      }
      if (!openSearchRef.current) return;
      event.preventDefault();
      openSearchRef.current();
    }
    window.addEventListener('keydown', handleSearchShortcut);
    return () => window.removeEventListener('keydown', handleSearchShortcut);
  }, []);

  useEffect(() => {
    if (!isLoading && !isAuthenticated && !isOffline) {
      router.push('/login');
    }
  }, [isLoading, isAuthenticated, isOffline, router]);

  const filteredBookIds = useMemo(() => filteredBooks.map((book) => book.id), [filteredBooks]);

  const {
    selectionMode,
    selectedBookIds,
    selectedCount,
    allVisibleSelected,
    batchDeleteOpen,
    setBatchDeleteOpen,
    batchCategoryOpen,
    setBatchCategoryOpen,
    toggleBookSelection,
    clearSelectionWhenFiltering,
    toggleSelectionMode,
    toggleVisibleSelection,
    confirmBatchDelete,
    saveBatchCategory,
  } = useShelfSelection({
    filteredBookIds,
    isBatchBusy,
    externalDialogOpen: categoryManagerOpen || Boolean(reparseSelection || tool),
    onDeleteMany: handleDeleteMany,
    onUpdateCategoryMany: handleUpdateCategoryMany,
  });
  const selectionAtLimit = selectedCount >= MAX_BATCH_BOOKS;
  const showBatchBar =
    showCategoryFilters && !isSearching && selectionMode && filteredBooks.length > 0;

  const demo = import.meta.env.MODE === 'demo';
  const canDropBookFiles =
    !demo &&
    !isOffline &&
    !isLoadingBooks &&
    !loadError &&
    !batchDeleteOpen &&
    !batchCategoryOpen &&
    !reparseSelection && !tool &&
    !categoryManagerOpen;

  const {
    isDraggingBookFile,
    handleShelfDragEnter,
    handleShelfDragOver,
    handleShelfDragLeave,
    handleShelfDrop,
  } = useShelfFileDrop({
    canDropBookFiles,
    isUploading,
    onUploadFiles: uploadFiles,
  });

  const getBookItemKey = useCallback(
    (book: (typeof filteredBooks)[number]) => book.id,
    []
  );

  const booksRef = useRef(books);
  const rememberPositionRef = useRef(rememberPosition);
  const lastImmediateWarmRef = useRef<{
    bookId: string;
    generation: string | null;
    online: boolean;
    at: number;
  } | null>(null);
  useEffect(() => {
    booksRef.current = books;
    rememberPositionRef.current = rememberPosition;
  }, [books, rememberPosition]);

  const warmBookOpen = useCallback(
    (bookId: string) => {
      if (prefetchTimerRef.current !== null) {
        clearTimeout(prefetchTimerRef.current);
        prefetchTimerRef.current = null;
      }
      if (!prefetchedBookIdsRef.current.has(bookId)) {
        prefetchedBookIdsRef.current.add(bookId);
        router.prefetch(`/read/${bookId}`);
      }
      const book = booksRef.current.find((item) => item.id === bookId);
      if (isAuthenticated && !isOffline) {
        api.prefetchReader(bookId, book);
      } else {
        const offlineCopy = getOfflineBook(bookId);
        prefetchReaderStage(
          book?.format ?? (offlineCopy ? (offlineCopy.paged ? 'pdf' : 'epub') : undefined)
        );
      }
    },
    [isAuthenticated, isOffline, router]
  );

  const handlePrefetchBookImmediate = useCallback(
    (bookId: string) => {
      warmBookOpen(bookId);
      lastImmediateWarmRef.current = {
        bookId,
        generation: getAccessGeneration(),
        online: isAuthenticated && !isOffline,
        at: Date.now(),
      };
    },
    [isAuthenticated, isOffline, warmBookOpen]
  );

  const handleReadBook = useCallback(
    (bookId: string) => {
      const recent = lastImmediateWarmRef.current;
      lastImmediateWarmRef.current = null;
      const alreadyWarmed =
        recent !== null &&
        recent.bookId === bookId &&
        recent.generation === getAccessGeneration() &&
        recent.online === (isAuthenticated && !isOffline) &&
        Date.now() - recent.at < 1500;
      if (!alreadyWarmed) {
        warmBookOpen(bookId);
      }
      rememberPositionRef.current(bookId);
      router.push(`/read/${bookId}`, { fromShelf: true });
    },
    [isAuthenticated, isOffline, router, warmBookOpen]
  );

  const handlePrefetchBook = useCallback(
    (bookId: string) => {
      const book = booksRef.current.find((item) => item.id === bookId);
      if (prefetchTimerRef.current !== null) {
        clearTimeout(prefetchTimerRef.current);
      }
      prefetchTimerRef.current = setTimeout(() => {
        prefetchTimerRef.current = null;
        if (isAuthenticated && !isOffline && !isConstrainedNetwork()) {
          api.prefetchBookManifest(bookId);
          prefetchReaderStage(book?.format);
        }
      }, 120);
      if (prefetchedBookIdsRef.current.has(bookId)) return;
      prefetchedBookIdsRef.current.add(bookId);
      router.prefetch(`/read/${bookId}`);
    },
    [isAuthenticated, isOffline, router]
  );

  const renderBookCard = useCallback(
    (book: (typeof filteredBooks)[number], index: number) => (
      <BookCard
        book={book}
        index={index}
        categories={categories}
        bookCounts={bookCounts.categories}
        onRead={handleReadBook}
        onPrefetch={handlePrefetchBook}
        onPrefetchImmediate={handlePrefetchBookImmediate}
        onDelete={handleDelete}
        onUpdate={refreshBooks}
        onStatusUpdate={handleStatusUpdate}
        readingFilter={readingFilter?.value}
        isDeleting={deletingId === book.id}
        formatSize={formatFileSize}
        progressPercentage={progressByBookId[book.id] ?? null}
        selectionMode={selectionMode}
        selected={selectedBookIds.has(book.id)}
        selectionDisabled={selectionAtLimit && !selectedBookIds.has(book.id)}
        onSelectionToggle={toggleBookSelection}
        layout={viewMode}
      />
    ),
    [
      categories,
      bookCounts.categories,
      handleReadBook,
      handlePrefetchBook,
      handlePrefetchBookImmediate,
      handleDelete,
      refreshBooks,
      handleStatusUpdate,
      readingFilter,
      deletingId,
      formatFileSize,
      progressByBookId,
      selectionMode,
      selectedBookIds,
      selectionAtLimit,
      toggleBookSelection,
      viewMode,
    ]
  );

  function changeSelectedCategory(categoryId: string | null) {
    setSelectedCategoryId(categoryId);
    clearSelectionWhenFiltering();
  }

  async function saveManagedCategory(category: string, nextCategory: string | null) {
    return handleRenameCategory(category, nextCategory);
  }

  function handleBatchReparse(retry = false) {
    if (isBatchBusy || isReparsingMany) return;
    const ids = retry ? reparse.job?.failed_ids : filteredBookIds.filter((id) => selectedBookIds.has(id));
    if (!ids?.length) return;
    const titles = new Map(books.map((book) => [book.id, book.title]));
    setReparseSelection({
      ids,
      titles: ids.map((id) => titles.get(id) || id),
      retryMode: retry ? reparse.job?.mode : undefined,
    });
  }

  async function confirmBatchReparse(mode: ReparseMode) {
    if (!reparseSelection) return;
    setReparseSelection(null);
    const accepted = await handleReparseMany(reparseSelection.ids, mode);
    if (accepted && !reparseSelection.retryMode) toggleSelectionMode();
  }

  function handleSearchTextChange(rawValue: string) {
    const value = Array.from(rawValue).slice(0, 200).join('');
    changeFilters({
      q: value || null,
      ...(value.trim() && !searchText.trim() ? { category: null } : {}),
    });
    if (!value.trim()) setSearchQuery('');
    if (value.trim() !== searchText.trim()) {
      clearSelectionWhenFiltering();
    }
  }

  function handleLogout() {
    void logout().catch(() => toast.error(t('退出失败，请重试')));
  }

  if (isLoading || (!isAuthenticated && !isOffline)) {
    return <ShelfAuthLoadingView />;
  }

  return (
    <AppScreen
      className="overflow-clip bg-[var(--shelf-app-bg)] font-sans"
      contentClassName="shelf-screen flex min-h-dvh w-full flex-col"
    >
      <ShelfHeader
        isOffline={isOffline}
        appearance={appearance}
        onAppearanceChange={setAppearance}
        onLogout={!isOffline && passwordRequired ? handleLogout : undefined}
        onStats={isOffline ? undefined : () => setTool('stats')}
        onDownloads={demo || isOffline ? undefined : () => setTool('downloads')}
        onPrivacy={demo || isOffline ? undefined : () => setTool('privacy')}
        onOpds={demo || isOffline ? undefined : () => setTool('opds')}
        search={showHeaderSearch ? (
          <ShelfSearch
            searchText={searchText}
            disabled={isBatchBusy}
            openSearchRef={openSearchRef}
            onSearchTextChange={handleSearchTextChange}
            onSearchContent={() => setTool('search')}
          />
        ) : undefined}
        action={demo ? <span className="text-sm">{t('Demo · 只读书库')}</span> : !isOffline && !showEmptyLibrary ? (
          <FileUploadAction
            accept={SUPPORTED_FORMATS_ACCEPT}
            onChange={handleUpload}
            disabled={isUploading}
            label={t('上传书籍')}
            text={t('上传')}
            statusLabel={uploadStatusLabel}
            density="compact"
            emphasis="primary"
            collapseOnMobile
            multiple
            wrapperClassName="shrink-0"
          />
        ) : undefined}
      />

      <main
        id="main-content"
        tabIndex={-1}
        aria-label={t('书库')}
        className="shelf-main app-container"
        data-batch-active={showBatchBar || undefined}
        data-empty={showEmptyLibrary || undefined}
        onDragEnter={handleShelfDragEnter}
        onDragOver={handleShelfDragOver}
        onDragLeave={handleShelfDragLeave}
        onDrop={handleShelfDrop}
      >
        <ShelfToolbar
          isOffline={isOffline}
          isLoadingBooks={isLoadingBooks}
          loadError={loadError}
          totalBookCount={bookCounts.total}
          resumeAction={!isOffline && resumeBook && (
            <ShelfResumeButton
              resumeBook={resumeBook}
              matchedBook={resumeMatchedBook}
              resumeLabel={resumeLabel}
              resumePercentage={resumePercentage}
              onRead={handleReadBook}
              onPrefetch={handlePrefetchBook}
            />
          )}
        />

        {!isOffline && tool === 'stats' && (
          <ReadingStatsDialog onClose={closeTool} onReadBook={handleReadBook} />
        )}
        {!isOffline && tool === 'privacy' && <PrivacyDialog onClose={closeTool} />}
        {!isOffline && tool === 'opds' && (
          <OpdsDialog passwordRequired={passwordRequired} onClose={closeTool} />
        )}
        {!isOffline && tool === 'search' && (
          <LibrarySearchDialog initialQuery={trimmedSearch} onClose={closeTool}
            onOpenResult={(id, cfi) => {
              if (prefetchTimerRef.current !== null) {
                clearTimeout(prefetchTimerRef.current);
                prefetchTimerRef.current = null;
              }
              const path = `/read/${encodeURIComponent(id)}`;
              if (!prefetchedBookIdsRef.current.has(id)) {
                prefetchedBookIdsRef.current.add(id);
                router.prefetch(path);
              }
              if (isAuthenticated && !isOffline) {
                api.prefetchReader(id, books.find((book) => book.id === id), { cfi });
              }
              rememberPosition(id);
              router.push(path, { fromShelf: true, searchLocator: cfi });
            }} />
        )}
        {!isOffline && tool === 'downloads' && (
          <OfflineLibrary onClose={closeTool} onRead={handleReadBook}
            onUpdate={update => setTool({ update })} />
        )}
        {!isOffline && typeof tool === 'object' && (
          <SaveOfflineDialog bookId={tool.update} onClose={() => setTool('downloads')} />
        )}
        {queue.pending > 0 && (
          <div role="status" className="flex flex-wrap items-center gap-2 py-2 text-sm text-muted-foreground">
            {queue.pending} {t('本书的阅读进度待同步')}
            {!isOffline && queue.conflictId && (
              <button type="button" className="min-h-11 cursor-pointer text-primary underline"
                onClick={() => handleReadBook(queue.conflictId!)}>{t('打开并解决冲突')}</button>
            )}
          </div>
        )}
        {!isOffline && (
          <ShelfReparseFeedback
            reparse={reparse}
            books={books}
            onRetry={() => handleBatchReparse(true)}
          />
        )}
        {!isOffline && reparseSelection && (
          <ReparseDialog
            titles={reparseSelection.titles}
            initialMode={reparseSelection.retryMode}
            onClose={() => setReparseSelection(null)}
            onConfirm={confirmBatchReparse}
          />
        )}

        {!isOffline && (uploadProgress || uploadResult) && (
          <ShelfUploadFeedback
            progress={uploadProgress}
            formatSize={formatFileSize}
            result={uploadResult}
            onCancel={cancelUpload}
            onRetry={retryFailedUploads}
            onDismiss={dismissUploadResult}
          />
        )}

        {isOffline && listOfflineBooks().length ? (
          <ErrorBoundary
            fallback={
              <ShelfOfflineState
                isRetryingAuth={isRetryingAuth}
                onRetryConnection={handleRetryConnection}
              />
            }
          >
            <OfflineLibrary onRead={handleReadBook} onRetry={handleRetryConnection} retrying={isRetryingAuth} />
          </ErrorBoundary>
        ) : isOffline ? (
          <ShelfOfflineState
            isRetryingAuth={isRetryingAuth}
            onRetryConnection={handleRetryConnection}
          />
        ) : !isLoadingBooks && loadError ? (
          <ShelfLoadErrorState loadError={loadError} onRetry={refreshBooks} />
        ) : showEmptyLibrary ? (
          <ShelfEmptyLibraryState
            isUploading={isUploading}
            uploadStatusLabel={uploadStatusLabel}
            onUpload={handleUpload}
          />
        ) : (
          <div className="shelf-browse">
            <ShelfCategoryBar
              showCategoryFilters={showCategoryFilters}
              showShelfControlsSkeleton={showShelfControlsSkeleton}
              categories={categories}
              bookCounts={bookCounts}
              selectedCategoryId={selectedCategoryId}
              onSelectCategory={changeSelectedCategory}
            />

            {showListControls && (
              <ShelfListControls
                sort={sort}
                readingStatus={readingFilter?.value}
                series={series}
                tag={tag}
                seriesCounts={bookCounts.series}
                tagCounts={bookCounts.tags}
                onCollectionChange={(key, value) => {
                  changeFilters({ [key]: value || null });
                  clearSelectionWhenFiltering();
                }}
                favorite={favorite}
                onReadingStatusChange={(value) => {
                  changeFilters({ reading_status: value });
                  clearSelectionWhenFiltering();
                }}
                onFavoriteChange={(value) => {
                  changeFilters({ favorite: value ? 'true' : null });
                  clearSelectionWhenFiltering();
                }}
                viewMode={viewMode}
                disabled={isBatchBusy}
                selectionMode={selectionMode}
                onSortChange={(value) => {
                  changeFilters({ sort: value === 'recent_read' ? null : value });
                  clearSelectionWhenFiltering();
                }}
                onViewModeChange={persistShelfViewMode}
                onOpenCategoryManager={() => setCategoryManagerOpen(true)}
                onToggleSelectionMode={toggleSelectionMode}
              />
            )}

            <ShelfBookGrid
              books={books}
              filteredBooks={filteredBooks}
              totalBookCount={bookCounts.total}
              resetKey={JSON.stringify([
                selectedCategoryId, searchQuery, sort, readingFilter?.value, favorite, series, tag,
              ])}
              anchor={anchor}
              onVisibleItems={refreshVisibleBooks}
              onRestored={finishRestore}
              resultsLabel={resultsLabel}
              isFiltered={isFiltered}
              isLoadingBooks={isInitialBooksLoading || ((isLoadingBooks || isSearching) && books.length === 0)}
              hasMoreBooks={hasMoreBooks}
              canAutoLoadMore={canAutoLoadMore}
              isLoadingMoreBooks={isLoadingMoreBooks}
              viewMode={viewMode}
              onClearFilters={() => {
                changeFilters({
                  q: null, category: null, reading_status: null, favorite: null, series: null, tag: null,
                });
                setSearchQuery('');
                clearSelectionWhenFiltering();
              }}
              onLoadMore={loadMoreBooks}
              getBookItemKey={getBookItemKey}
              renderBookCard={renderBookCard}
            />

            {showBatchBar && (
              <ShelfBatchBar
                selectedCount={selectedCount}
                totalVisibleCount={filteredBooks.length}
                allVisibleSelected={allVisibleSelected}
                hasMoreBooks={hasMoreBooks}
                isBatchBusy={isBatchBusy}
                isDeletingMany={isDeletingMany}
                isUpdatingManyCategories={isUpdatingManyCategories}
                isReparsingMany={isReparsingMany}
                onToggleSelectionMode={toggleSelectionMode}
                onToggleVisibleSelection={toggleVisibleSelection}
                onOpenBatchCategory={() => setBatchCategoryOpen(true)}
                onBatchReparse={() => handleBatchReparse()}
                onOpenBatchDelete={() => setBatchDeleteOpen(true)}
              />
            )}
          </div>
        )}

        {isDraggingBookFile && canDropBookFiles && (
          <ShelfDropOverlay isUploading={isUploading} />
        )}

        <ShelfDialogs
          selectedCount={selectedCount}
          categories={categories}
          bookCounts={bookCounts.categories}
          batchDeleteOpen={batchDeleteOpen}
          onBatchDeleteOpenChange={setBatchDeleteOpen}
          isDeletingMany={isDeletingMany}
          onConfirmBatchDelete={confirmBatchDelete}
          batchCategoryOpen={batchCategoryOpen}
          onBatchCategoryOpenChange={setBatchCategoryOpen}
          isUpdatingManyCategories={isUpdatingManyCategories}
          onSaveBatchCategory={saveBatchCategory}
          categoryManagerOpen={categoryManagerOpen}
          onCategoryManagerOpenChange={setCategoryManagerOpen}
          onRenameCategory={saveManagedCategory}
        />

        <ShelfScrollToTop />
      </main>
    </AppScreen>
  );
}
