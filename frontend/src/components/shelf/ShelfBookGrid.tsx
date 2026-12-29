import { Suspense, useEffect, useLayoutEffect, useRef, type ComponentType, type ReactNode } from 'react';
import { BookOpen, X } from 'lucide-react';
import { LoadingSpinner } from '@/components/AppShell';
import { BookCardSkeletonGrid, shelfGridStyle } from '@/components/BookCardSkeleton';
import { EmptyState } from '@/components/EmptyState';
import type { VirtualBookGridProps } from '@/components/VirtualBookGrid';
import { lazyModule } from '@/lib/lazy-module';
import { Button } from '@/components/ui';
import { t } from '@/locales';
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

type BookVirtualGridComponent = ComponentType<VirtualBookGridProps<Book>>;

let virtualBookGridPromise: Promise<{ default: BookVirtualGridComponent }> | null = null;
let loadedVirtualBookGrid: BookVirtualGridComponent | null = null;

export function preloadVirtualBookGrid(): Promise<{ default: BookVirtualGridComponent }> {
  if (!virtualBookGridPromise) {
    virtualBookGridPromise = import('@/components/VirtualBookGrid')
      .then((module) => {
        const component = module.VirtualBookGrid<Book>;
        loadedVirtualBookGrid = component;
        return { default: component };
      })
      .catch((error) => {
        virtualBookGridPromise = null;
        throw error;
      });
  }
  return virtualBookGridPromise;
}

const VirtualBookGrid = lazyModule(preloadVirtualBookGrid);

function PreloadedVirtualBookGrid(props: VirtualBookGridProps<Book>) {
  if (loadedVirtualBookGrid) {
    const Loaded = loadedVirtualBookGrid;
    return <Loaded {...props} />;
  }
  return <VirtualBookGrid {...props} />;
}

// A complete shelf of at most four phone rows needs neither observers nor a virtualizer.
const INLINE_BOOKS = 8;

function SmallShelf({ filteredBooks, getBookItemKey, renderBookCard, viewMode, anchor, onRestored }:
  Pick<ShelfBookGridProps, 'filteredBooks' | 'getBookItemKey' | 'renderBookCard' | 'viewMode' |
    'anchor' | 'onRestored'>) {
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!anchor) return;
    const frame = requestAnimationFrame(() => {
      const found = filteredBooks.findIndex(book => book.id === anchor.id);
      const index = found < 0 ? Math.min(anchor.index, filteredBooks.length - 1) : found;
      const item = root.current?.querySelector<HTMLElement>(`[data-shelf-index="${index}"]`);
      if (item) {
        const rect = item.getBoundingClientRect();
        const top = Math.max(1 - rect.height, Math.min(anchor.top, window.innerHeight - 1));
        window.scrollBy({ top: rect.top - top, behavior: 'instant' });
      }
      onRestored();
    });
    return () => cancelAnimationFrame(frame);
  }, [anchor, filteredBooks, onRestored]);

  const list = viewMode === 'list';
  return (
    <div ref={root} className="shelf-grid-container">
      <div className={list ? 'shelf-book-ledger-list' : 'shelf-grid'}
        style={list ? undefined : shelfGridStyle}>
        {filteredBooks.map((book, index) => {
          const key = getBookItemKey(book);
          return (
            <div key={key} data-shelf-item={key} data-shelf-index={index} className="min-w-0">
              {renderBookCard(book, index)}
            </div>
          );
        })}
      </div>
    </div>
  );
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
  const inline = !hasMoreBooks && Math.max(totalBookCount, filteredBooks.length) <= INLINE_BOOKS;
  useEffect(() => {
    if (isLoadingBooks || !inline) {
      void preloadVirtualBookGrid().catch(() => {});
    }
  }, [inline, isLoadingBooks]);

  const bookGrid = inline ? (
    <SmallShelf filteredBooks={filteredBooks} getBookItemKey={getBookItemKey}
      renderBookCard={renderBookCard} viewMode={viewMode} anchor={anchor} onRestored={onRestored} />
  ) : (
    <Suspense fallback={<BookCardSkeletonGrid viewMode={viewMode} />}>
      <PreloadedVirtualBookGrid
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
    </Suspense>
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
              {hasMoreBooks
                ? t('已显示 {0} 本', filteredBooks.length)
                : t('共 {0} 本', filteredBooks.length)}
            </p>
            {filteredBooks.length > 0 && (
              <Button
                variant="ghost"
                size="sm"
                icon={<X className="size-4" strokeWidth={1.75} aria-hidden="true" />}
                onClick={onClearFilters}
              >
                <span>{t('清除筛选')}</span>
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
          title={t('未找到相关书籍')}
          description={t('当前筛选条件下没有书籍。')}
          action={
            <Button onClick={onClearFilters}>{t('重置所有筛选')}</Button>
          }
        />
      ) : viewMode === 'list' ? (
        <div data-shelf-grid="list" className="shelf-book-ledger relative z-0">
          <div
            aria-hidden="true"
            className="shelf-book-ledger-head hidden select-none items-center gap-3 px-4 py-3 text-xs font-medium text-muted-foreground md:flex"
          >
            <div className="shelf-book-ledger-grid min-w-0 flex-1">
              <span>{t('书籍')}</span>
              <span>
                <span className="lg:hidden">{t('分类 / 规格')}</span>
                <span className="hidden lg:inline">{t('分类')}</span>
              </span>
              <span className="hidden lg:block">{t('格式 / 大小')}</span>
              <span>{t('阅读进度')}</span>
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
              {t('加载中…')}
            </div>
          ) : (
            <Button onClick={() => void onLoadMore()}>{t('加载更多图书')}</Button>
          )}
          {!isFiltered && (
            <p className="text-xs tabular-nums text-muted-foreground">
              {t('已载入')} {books.length}
              {totalBookCount > 0 ? ` / ${totalBookCount}` : ''} {t('本')}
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
            {t('已显示全部')} {books.length} {t('本藏书')}
          </div>
        )}
    </section>
  );
}
