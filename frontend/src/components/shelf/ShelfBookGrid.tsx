'use client';

import { useEffect, useRef, type ReactNode } from 'react';
import { Button } from '@mantine/core';
import { AlertCircle, Search, X } from 'lucide-react';
import { LoadingSpinner } from '@/components/AppShell';
import { BookCardSkeletonGrid } from '@/components/BookCardSkeleton';
import { EmptyState } from '@/components/EmptyState';
import { VirtualBookGrid } from '@/components/VirtualBookGrid';
import type { Book } from '@/lib/api';
import { cn } from '@/lib/utils';

export interface ShelfBookGridProps {
  books: Book[];
  filteredBooks: Book[];
  totalBookCount: number;
  selectedCategoryId: string | null;
  searchQuery: string;
  sortBy: string;
  resultsLabel: string;
  isFiltered: boolean;
  hasSearchQuery: boolean;
  isLoadingBooks: boolean;
  isSearching: boolean;
  searchError: string | null;
  hasMoreBooks: boolean;
  isLoadingMoreBooks: boolean;
  selectionMode: boolean;
  viewMode?: 'grid' | 'list';
  onRetrySearch: () => void;
  onClearFilters: () => void;
  onLoadMore: () => void | Promise<void>;
  onEndReached: () => void;
  getBookItemKey: (book: Book) => string;
  renderBookCard: (book: Book, index: number) => ReactNode;
}

export function ShelfBookGrid({
  books,
  filteredBooks,
  totalBookCount,
  selectedCategoryId,
  searchQuery,
  sortBy,
  resultsLabel,
  isFiltered,
  hasSearchQuery,
  isLoadingBooks,
  isSearching,
  searchError,
  hasMoreBooks,
  isLoadingMoreBooks,
  selectionMode,
  viewMode = 'grid',
  onRetrySearch,
  onClearFilters,
  onLoadMore,
  onEndReached,
  getBookItemKey,
  renderBookCard,
}: ShelfBookGridProps) {
  const listSentinelRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (
      viewMode !== 'list' ||
      !hasMoreBooks ||
      isLoadingMoreBooks ||
      isLoadingBooks ||
      isSearching ||
      Boolean(searchError) ||
      typeof IntersectionObserver === 'undefined'
    ) {
      return;
    }
    const sentinel = listSentinelRef.current;
    if (!sentinel) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          onEndReached();
        }
      },
      { root: null, rootMargin: '0px 0px 300px 0px', threshold: 0 },
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [
    filteredBooks.length,
    hasMoreBooks,
    isLoadingBooks,
    isLoadingMoreBooks,
    isSearching,
    onEndReached,
    searchError,
    viewMode,
  ]);

  return (
    <section
      className={cn(
        'relative border-t border-border/65 pt-4 sm:pt-5',
        selectionMode && filteredBooks.length > 0 && 'mb-44 sm:mb-28'
      )}
    >
      {!isLoadingBooks && isFiltered && (
        <div className="shelf-filtered-bar mb-3.5 flex items-center justify-between gap-3 px-3.5 py-2 text-sm">
          <p className="min-w-0 truncate font-medium text-foreground" title={resultsLabel}>
            {resultsLabel}
          </p>
          {!searchError && (
            <div className="flex shrink-0 items-center gap-2">
              <p className="text-xs tabular-nums text-muted-foreground" role="status">
                {isSearching
                  ? '正在搜索…'
                  : `${hasMoreBooks ? '已显示 ' : '共 '}${filteredBooks.length} 本`}
              </p>
              {!isSearching && filteredBooks.length > 0 && (
                <button
                  type="button"
                  onClick={onClearFilters}
                  className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground transition-colors hover:border-input hover:bg-secondary hover:text-foreground focus-visible:outline-2 focus-visible:outline-ring"
                >
                  <X className="size-3" strokeWidth={1.75} aria-hidden="true" />
                  <span>清除筛选</span>
                </button>
              )}
            </div>
          )}
        </div>
      )}

      {isLoadingBooks || isSearching ? (
        <div>
          <BookCardSkeletonGrid count={6} viewMode={viewMode} />
        </div>
      ) : searchError ? (
        <EmptyState
          icon={AlertCircle}
          tone="error"
          title="搜索书籍失败"
          description="请稍后重试，或重置当前筛选。"
          detail={`错误信息：${searchError}`}
          action={
            <>
              <Button
                type="button"
                variant="filled"
                className="min-h-11 cursor-pointer rounded-lg"
                onClick={onRetrySearch}
              >
                重试搜索
              </Button>
              <Button
                type="button"
                variant="default"
                className="min-h-11 cursor-pointer rounded-lg"
                onClick={onClearFilters}
              >
                重置所有筛选
              </Button>
            </>
          }
        />
      ) : filteredBooks.length === 0 ? (
        <EmptyState
          icon={Search}
          title="未找到相关书籍"
          description={hasSearchQuery ? '换个关键词试试，或重置当前筛选。' : '当前筛选条件下没有书籍。'}
          action={
            <Button
              type="button"
              variant="default"
              className="min-h-11 cursor-pointer rounded-lg"
              onClick={onClearFilters}
            >
              重置所有筛选
            </Button>
          }
        />
      ) : viewMode === 'list' ? (
        <>
          <div data-shelf-grid="list" className="shelf-book-ledger relative z-0">
            <div
              aria-hidden="true"
              className="shelf-book-ledger-head hidden select-none items-center gap-3 px-4 py-2 text-[11px] font-medium text-muted-foreground md:flex"
            >
              <div className="shelf-book-ledger-grid min-w-0 flex-1">
                <span>书籍</span>
                <span>
                  <span className="lg:hidden">分类 / 规格</span>
                  <span className="hidden lg:inline">分类</span>
                </span>
                <span className="hidden lg:block">格式 / 大小</span>
                <span>阅读进度</span>
              </div>
              <span className="w-8 shrink-0" />
            </div>
            <div className="shelf-book-ledger-list">
              {filteredBooks.map((book, index) => (
                <div key={getBookItemKey(book)} className="min-w-0">
                  {renderBookCard(book, index)}
                </div>
              ))}
            </div>
          </div>
          {hasMoreBooks && (
            <div
              ref={listSentinelRef}
              aria-hidden="true"
              className="pointer-events-none h-px w-full"
            />
          )}
        </>
      ) : (
        <div className="relative z-0">
          <VirtualBookGrid
            items={filteredBooks}
            resetKey={`${selectedCategoryId ?? 'all'}:${searchQuery}:${sortBy}:${resultsLabel}`}
            canLoadMore={hasMoreBooks}
            isLoadingMore={isLoadingMoreBooks}
            onEndReached={onEndReached}
            getItemKey={getBookItemKey}
            renderItem={renderBookCard}
          />
        </div>
      )}

      {(hasMoreBooks || isLoadingMoreBooks) && (
        <div className="flex flex-col items-center gap-2 py-6 text-center">
          {isLoadingMoreBooks ? (
            <div
              className="flex min-h-11 items-center gap-2 text-sm text-muted-foreground"
              role="status"
              aria-live="polite"
            >
              <LoadingSpinner className="h-4 w-4" />
              加载中…
            </div>
          ) : (
            <Button
              type="button"
              variant="default"
              className="min-h-11 cursor-pointer rounded-full px-6 shadow-[var(--paper-shadow-control)]"
              onClick={() => void onLoadMore()}
            >
              加载更多图书
            </Button>
          )}
          {!isFiltered && (
            <p className="text-xs tabular-nums text-muted-foreground">
              已载入 {books.length}
              {totalBookCount > 0 ? ` / ${totalBookCount}` : ''} 本
            </p>
          )}
        </div>
      )}

      {!hasMoreBooks &&
        !isLoadingMoreBooks &&
        !isLoadingBooks &&
        !isSearching &&
        !searchError &&
        !isFiltered &&
        filteredBooks.length >= 4 && (
          <div
            data-shelf-colophon="true"
            className="flex items-center justify-center gap-3 py-8 text-xs tabular-nums text-muted-foreground"
          >
            <span aria-hidden="true" className="h-px w-8 bg-border" />
            <span>已显示全部 {books.length} 本藏书</span>
            <span aria-hidden="true" className="h-px w-8 bg-border" />
          </div>
        )}
    </section>
  );
}
