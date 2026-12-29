import { act, render, screen } from '@/test/render';
import { describe, expect, it, vi } from 'vitest';
import { preloadVirtualBookGrid, ShelfBookGrid } from '@/components/shelf/ShelfBookGrid';
import type { Book } from '@/lib/api';

vi.mock('@/components/VirtualBookGrid', () => ({
  VirtualBookGrid: ({ items, renderItem }: {
    items: Book[];
    renderItem: (item: Book, index: number) => React.ReactNode;
  }) => (
    <div data-testid="mock-virtual-grid">
      {items.slice(0, 3).map((item, index) => (
        <div key={item.id}>{renderItem(item, index)}</div>
      ))}
    </div>
  ),
}));

function makeBooks(count: number): Book[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `book-${index + 1}`,
    user_id: 'personal',
    title: `测试图书 ${index + 1}`,
    author: '作者',
    filename: `book-${index + 1}.epub`,
    format: 'epub',
    size: 1024,
    created_at: '2026-01-01T00:00:00Z',
  }));
}

describe('ShelfBookGrid', () => {
  it('preloads VirtualBookGrid while books are loading and mounts it without a second skeleton flash', async () => {
    const books = makeBooks(20);
    const baseProps = {
      totalBookCount: 20,
      resetKey: 'all',
      anchor: null,
      onRestored: vi.fn(),
      resultsLabel: '全部书籍',
      isFiltered: false,
      hasMoreBooks: true,
      canAutoLoadMore: true,
      isLoadingMoreBooks: false,
      onClearFilters: vi.fn(),
      onLoadMore: vi.fn(),
      getBookItemKey: (book: Book) => book.id,
      renderBookCard: (book: Book) => <span>{book.title}</span>,
    };

    const { rerender } = render(
      <ShelfBookGrid
        {...baseProps}
        books={[]}
        filteredBooks={[]}
        isLoadingBooks
      />,
    );

    // Preload started during the loading state resolves before books arrive.
    await act(async () => {
      await preloadVirtualBookGrid();
    });

    // Once books arrive, the preloaded VirtualBookGrid renders synchronously with no Suspense skeleton.
    rerender(
      <ShelfBookGrid
        {...baseProps}
        books={books}
        filteredBooks={books}
        isLoadingBooks={false}
      />,
    );

    const grid = screen.getByTestId('mock-virtual-grid');
    expect(screen.getByText('测试图书 1')).toBeInTheDocument();
    expect(screen.queryByRole('status', { name: '正在加载书库' })).not.toBeInTheDocument();

    const refreshed = [{ ...books[0], title: '修订版 1' }, ...books.slice(1)];
    rerender(
      <ShelfBookGrid
        {...baseProps}
        books={refreshed}
        filteredBooks={refreshed}
        isLoadingBooks={false}
      />,
    );
    expect(screen.getByText('修订版 1')).toBeInTheDocument();
    expect(screen.getByTestId('mock-virtual-grid')).toBe(grid);
  });
});
