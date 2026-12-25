import type { ReactNode } from 'react';
import { BookOpen, X } from 'lucide-react';
import { LoadingSpinner } from '@/components/AppShell';
import { BookCardSkeletonGrid } from '@/components/BookCardSkeleton';
import { EmptyState } from '@/components/EmptyState';
import { VirtualBookGrid } from '@/components/VirtualBookGrid';
import { Button } from '@/components/ui';
import type { Book } from '@/lib/api';
import type { ShelfAnchor } from '@/lib/shelf-position';

export interface ShelfBookGridProps {
  books: Book[];
  filteredBooks: Book[];
  totalBookCount: number;
  resetKey: string;
  anchor: ShelfAnchor | null;
  onVisibleItems?: (start: number, end: number) => void;
  onRestored: () => void;
  resultsLabel: string;
  isFiltered: boolean;
  isLoadingBooks: boolean;
  hasMoreBooks: boolean;
  canAutoLoadMore: boolean;
  isLoadingMoreBooks: boolean;
  viewMode?: 'grid' | 'list';
  onClearFilters: () => void;
  onLoadMore: () => void | Promise<void>;
  getBookItemKey: (book: Book) => string;
  renderBookCard: (book: Book, index: number) => ReactNode;
}

export function ShelfBookGrid({
  books,
  filteredBooks,
  totalBookCount,
  resetKey,
  anchor,
  onVisibleItems,
  onRestored,
  resultsLabel,
  isFiltered,
  isLoadingBooks,
  hasMoreBooks,
  canAutoLoadMore,
  isLoadingMoreBooks,
  viewMode = 'grid',
  onClearFilters,
  onLoadMore,
  getBookItemKey,
  renderBookCard,
}: ShelfBookGridProps) {
  const bookGrid = (
    <VirtualBookGrid
      items={filteredBooks}
      layout={viewMode}
      resetKey={resetKey}
      anchor={anchor}
      onVisibleItems={onVisibleItems}
      onRestored={onRestored}
      canLoadMore={canAutoLoadMore}
      isLoadingMore={isLoadingMoreBooks}
      onEndReached={onLoadMore}
      getItemKey={getBookItemKey}
      renderItem={renderBookCard}
    />
  );

  return (
    <section className="shelf-results relative">
      {!isLoadingBooks && isFiltered && (
        <div className="shelf-results-bar">
          <p className="min-w-0 truncate font-medium text-subtle-foreground" title={resultsLabel}>
            {resultsLabel}
          </p>
          <div className="flex shrink-0 items-center gap-2">
            <p className="text-xs tabular-nums text-muted-foreground" role="status">
              {`${hasMoreBooks ? '已显示 ' : '共 '}${filteredBooks.length} 本`}
            </p>
            {filteredBooks.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                icon={<X className="size-4" strokeWidth={1.75} aria-hidden="true" />}
                onClick={onClearFilters}
              >
                <span>清除筛选</span>
              </Button>
            )}
          </div>
        </div>
      )}

      {isLoadingBooks ? (
        <div>
          <BookCardSkeletonGrid count={6} viewMode={viewMode} />
        </div>
      ) : filteredBooks.length === 0 ? (
        <EmptyState
          icon={BookOpen}
          title="未找到相关书籍"
          description="当前筛选条件下没有书籍。"
          action={
            <Button onClick={onClearFilters}>重置所有筛选</Button>
          }
        />
      ) : viewMode === 'list' ? (
        <div data-shelf-grid="list" className="shelf-book-ledger relative z-0">
          <div
            aria-hidden="true"
            className="shelf-book-ledger-head hidden select-none items-center gap-3 px-4 py-3 text-xs font-medium text-muted-foreground md:flex"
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
          {bookGrid}
        </div>
      ) : (
        <div className="relative z-0">{bookGrid}</div>
      )}

      {!isLoadingBooks && (hasMoreBooks || isLoadingMoreBooks) && (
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
            <Button onClick={() => void onLoadMore()}>加载更多图书</Button>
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
        !isFiltered &&
        filteredBooks.length >= 4 && (
          <div
            data-shelf-colophon="true"
            className="py-6 text-center text-xs tabular-nums text-muted-foreground"
          >
            已显示全部 {books.length} 本藏书
          </div>
        )}
    </section>
  );
}
