import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useSearchParams } from 'react-router';
import { useAppNavigation } from '@/lib/navigation';
import { ArrowRight, BookOpen } from 'lucide-react';
import { toast } from 'sonner';
import '../styles/mantine-shelf.css';
import '../styles/shelf.css';
import { useAuth } from '@/hooks/useAuth';
import { useAuthRetry } from '@/hooks/useAuthRetry';
import { useShelfData } from '@/hooks/useShelfData';
import { useShelfTheme } from '@/hooks/useShelfTheme';
import { AppScreen } from '@/components/AppShell';
import { BookCard } from '@/components/BookCard';
import { FileUploadAction } from '@/components/FileUploadAction';
import { ShelfHeader } from '@/components/ShelfHeader';
import { ShelfBatchBar } from '@/components/shelf/ShelfBatchBar';
import { ShelfBookGrid } from '@/components/shelf/ShelfBookGrid';
import { ShelfCategoryBar } from '@/components/shelf/ShelfCategoryBar';
import { ShelfDialogs } from '@/components/shelf/ShelfDialogs';
import { ShelfDropOverlay } from '@/components/shelf/ShelfDropOverlay';
import { ShelfScrollToTop } from '@/components/shelf/ShelfScrollToTop';
import {
  ShelfAuthLoadingView,
  ShelfEmptyLibraryState,
  ShelfLoadErrorState,
  ShelfOfflineState,
  ShelfUploadFeedback,
} from '@/components/shelf/ShelfStateViews';
import { ShelfFindControls, ShelfToolbar } from '@/components/shelf/ShelfToolbar';
import {
  MAX_BATCH_BOOKS,
  SUPPORTED_FORMATS_ACCEPT,
  UNCATEGORIZED_FILTER_ID,
} from '@/components/shelf/constants';
import { useShelfFileDrop } from '@/components/shelf/useShelfFileDrop';
import { useShelfSelection } from '@/components/shelf/useShelfSelection';
import { api } from '@/lib/api';
import { readShelfPosition, rememberShelfPosition } from '@/lib/shelf-position';
import type { BookSort } from '@/lib/api';

type ShelfViewMode = 'grid' | 'list';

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
  useEffect(() => {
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
  const searchText = Array.from(params.get('q') ?? '').slice(0, 200).join('');
  const selectedCategoryId = params.get('category'); // null = all, empty = uncategorized
  const requestedSort = params.get('sort');
  const sort: BookSort = requestedSort === 'title' || requestedSort === 'author' ||
    requestedSort === 'recent_added' ? requestedSort : 'recent_read';
  const [searchQuery, setSearchQuery] = useState(() => searchText.trim());
  const [anchor, setAnchor] = useState(readShelfPosition);
  const finishRestore = useCallback(() => setAnchor(null), []);
  const changeFilters = useCallback((patch: Partial<Record<'category' | 'sort' | 'q', string | null>>) => {
    finishRestore();
    setParams(previous => {
      const next = new URLSearchParams(previous);
      for (const [key, value] of Object.entries(patch)) {
        if (value === null) next.delete(key);
        else next.set(key, value);
      }
      return next;
    }, { replace: true });
  }, [finishRestore, setParams]);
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
  const { isRetryingAuth, handleRetryConnection } = useAuthRetry(checkAuth);
  const { toggleTheme, isDark } = useShelfTheme();
  const {
    books,
    progressByBookId,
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
    bookCounts,
    refreshBooks,
    loadMoreBooks,
    handleUpload,
    handleDelete,
    handleDeleteMany,
    handleUpdateCategoryMany,
    handleRenameCategory,
    handleReparseMany,
    uploadFiles,
    formatFileSize,
  } = useShelfData(isAuthenticated, searchQuery, sort, selectedCategoryId, setSelectedCategoryId);

  const isFiltered = selectedCategoryId !== null || Boolean(searchQuery);
  const isSearching = trimmedSearch !== searchQuery;
  const isLibraryEmpty = !isFiltered && !trimmedSearch && books.length === 0 && bookCounts.total === 0;
  const categoryLabel = selectedCategoryId === UNCATEGORIZED_FILTER_ID
    ? '未分类书籍'
    : selectedCategoryId ?? '全部书籍';
  const resultsLabel = searchQuery ? `${categoryLabel} · “${searchQuery}”` : categoryLabel;
  const uploadStatusLabel = uploadProgress
    ? `上传 ${uploadProgress.current}/${uploadProgress.total}`
    : isUploading
      ? '上传中'
      : undefined;
  const showEmptyLibrary = !isLoadingBooks && !loadError && isLibraryEmpty;
  const showCategoryFilters = !isOffline && !loadError && !isLoadingBooks && !isLibraryEmpty;
  const showShelfControlsSkeleton = !isOffline && !loadError && isLoadingBooks;
  const isBatchBusy = isDeletingMany || isUpdatingManyCategories || isReparsingMany;
  const resumePercentage = resumeBook?.percentage ?? 0;
  const resumeLabel = resumePercentage < 1 ? '不足 1%' : `${Math.min(99, Math.round(resumePercentage))}%`;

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
    externalDialogOpen: categoryManagerOpen,
    onDeleteMany: handleDeleteMany,
    onUpdateCategoryMany: handleUpdateCategoryMany,
  });
  const selectionAtLimit = selectedCount >= MAX_BATCH_BOOKS;
  const showBatchBar =
    showCategoryFilters && !isSearching && selectionMode && filteredBooks.length > 0;

  const canDropBookFiles =
    !isOffline &&
    !isLoadingBooks &&
    !loadError &&
    !batchDeleteOpen &&
    !batchCategoryOpen &&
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

  const handleReadBook = useCallback(
    (bookId: string) => {
      rememberShelfPosition(bookId, sort === 'recent_read');
      router.push(`/read/${bookId}`, { fromShelf: true });
    },
    [router, sort]
  );

  const handlePrefetchBook = useCallback(
    (bookId: string) => {
      if (prefetchTimerRef.current !== null) {
        clearTimeout(prefetchTimerRef.current);
      }
      prefetchTimerRef.current = setTimeout(() => {
        prefetchTimerRef.current = null;
        api.prefetchBookManifest(bookId);
      }, 120);
      if (prefetchedBookIdsRef.current.has(bookId)) return;
      prefetchedBookIdsRef.current.add(bookId);
      router.prefetch(`/read/${bookId}`);
    },
    [router]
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
        onDelete={handleDelete}
        onUpdate={refreshBooks}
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
      handleDelete,
      refreshBooks,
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
    await handleRenameCategory(category, nextCategory);
  }

  async function handleBatchReparse() {
    const selectedIds = filteredBookIds.filter((id) => selectedBookIds.has(id));
    if (selectedIds.length === 0 || isBatchBusy) return;
    const result = await handleReparseMany(selectedIds);
    if (result.successCount > 0) {
      if (result.failedCount === 0) {
        toggleSelectionMode();
      } else if (result.updatedIds?.length) {
        result.updatedIds.forEach((id) => toggleBookSelection(id));
      } else {
        clearSelectionWhenFiltering();
      }
    }
  }

  function handleLogout() {
    void logout().catch(() => toast.error('退出失败，请重试'));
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
        isDark={isDark}
        onToggleTheme={toggleTheme}
        onLogout={!isOffline && passwordRequired ? handleLogout : undefined}
      />

      <main
        id="main-content"
        tabIndex={-1}
        aria-label="书库"
        className="shelf-main app-container relative z-10 flex-1 pt-4 outline-none sm:pt-6"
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
          uploadAction={!isOffline && !showEmptyLibrary && (
            <FileUploadAction
              accept={SUPPORTED_FORMATS_ACCEPT}
              onChange={handleUpload}
              disabled={isUploading}
              label="上传书籍"
              statusLabel={uploadStatusLabel}
              density="compact"
              emphasis="primary"
              multiple
              wrapperClassName="shrink-0"
            />
          )}
          resumeAction={!isOffline && resumeBook && (
            <button
              type="button"
              onClick={() => handleReadBook(resumeBook.id)}
              onPointerEnter={() => handlePrefetchBook(resumeBook.id)}
              onFocus={() => handlePrefetchBook(resumeBook.id)}
              aria-label={`继续阅读：${resumeBook.title}（${resumeLabel}）`}
              title={resumeBook.title}
              className="shelf-resume flex min-h-12 w-full min-w-0 cursor-pointer items-center gap-3 rounded-xl px-3.5 text-left sm:min-h-13 sm:px-4"
            >
              <span className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-accent text-accent-foreground">
                <BookOpen className="size-4" strokeWidth={1.75} aria-hidden="true" />
              </span>
              <span className="flex min-w-0 flex-1 items-center gap-2">
                <span className="shrink-0 text-xs font-medium text-muted-foreground">继续阅读</span>
                <span className="truncate text-sm font-semibold leading-5 text-foreground">
                  {resumeBook.title}
                </span>
                {resumeBook.author && (
                  <span className="hidden max-w-[30%] shrink-0 truncate text-xs text-muted-foreground md:inline">
                    · {resumeBook.author}
                  </span>
                )}
              </span>
              <span className="flex shrink-0 items-center gap-2.5" aria-hidden="true">
                <span className="hidden h-1.5 w-20 overflow-hidden rounded-full bg-secondary sm:block">
                  <span
                    className="block h-full rounded-full bg-primary"
                    style={{ width: `${resumePercentage}%` }}
                  />
                </span>
                <span className="min-w-9 text-right text-xs font-medium leading-4 tabular-nums text-primary">
                  {resumeLabel}
                </span>
              </span>
              <ArrowRight className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} aria-hidden="true" />
            </button>
          )}
        />

        {!isOffline && (uploadProgress || uploadResult) && (
          <ShelfUploadFeedback
            progress={uploadProgress}
            result={uploadResult}
            onCancel={cancelUpload}
            onRetry={retryFailedUploads}
            onDismiss={dismissUploadResult}
          />
        )}

        {!isOffline && (bookCounts.total > 0 || isFiltered || Boolean(searchText)) && (
          <div className="mb-2 sm:mb-3">
            <ShelfFindControls
              searchText={searchText}
              sort={sort}
              viewMode={viewMode}
              disabled={isBatchBusy}
              onSearchTextChange={(rawValue) => {
                const value = Array.from(rawValue).slice(0, 200).join('');
                changeFilters({
                  q: value || null,
                  ...(value.trim() && !searchText.trim() ? { category: null } : {}),
                });
                if (!value.trim()) setSearchQuery('');
                if (value.trim() !== searchText.trim()) {
                  clearSelectionWhenFiltering();
                }
              }}
              onSortChange={(value) => {
                changeFilters({ sort: value === 'recent_read' ? null : value });
                clearSelectionWhenFiltering();
              }}
              onViewModeChange={persistShelfViewMode}
            />
          </div>
        )}

        {isOffline ? (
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
          <div className="flex min-w-0 flex-col gap-2 sm:gap-3">
            <ShelfCategoryBar
              showCategoryFilters={showCategoryFilters}
              showShelfControlsSkeleton={showShelfControlsSkeleton}
              categories={categories}
              bookCounts={bookCounts}
              selectedCategoryId={selectedCategoryId}
              onSelectCategory={changeSelectedCategory}
              selectionMode={selectionMode}
              isBatchBusy={isBatchBusy}
              onOpenCategoryManager={() => setCategoryManagerOpen(true)}
              onToggleSelectionMode={toggleSelectionMode}
            />

            <ShelfBookGrid
              books={books}
              filteredBooks={filteredBooks}
              totalBookCount={bookCounts.total}
              resetKey={JSON.stringify([selectedCategoryId, searchQuery, sort])}
              anchor={anchor}
              onRestored={finishRestore}
              resultsLabel={resultsLabel}
              isFiltered={isFiltered}
              isLoadingBooks={isLoadingBooks || isSearching}
              hasMoreBooks={hasMoreBooks}
              canAutoLoadMore={canAutoLoadMore}
              isLoadingMoreBooks={isLoadingMoreBooks}
              viewMode={viewMode}
              onClearFilters={() => {
                changeFilters({ q: null, category: null });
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
                onBatchReparse={() => {
                  void handleBatchReparse();
                }}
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
