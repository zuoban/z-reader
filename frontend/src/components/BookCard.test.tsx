import { act, fireEvent, render, screen, waitFor } from '@/test/render';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { BookCard } from '@/components/BookCard';
import { api, ApiError, type Book } from '@/lib/api';

vi.mock('@/lib/toast', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

const useCoverUrlMock = vi.fn<
  (...args: unknown[]) => { coverUrl: string | null; ref: { current: null } }
>(() => ({ coverUrl: null, ref: { current: null } }));
vi.mock('@/hooks/useCoverUrl', () => ({
  useCoverUrl: (...args: unknown[]) => useCoverUrlMock(...args),
}));

const book: Book = {
  id: 'book-1',
  user_id: 'reader',
  title: '红楼梦',
  author: '曹雪芹',
  filename: 'book.epub',
  format: 'epub',
  size: 100,
  created_at: '2026-10-01T00:00:00Z',
};

function renderCard(
  options: {
    selectionMode?: boolean;
    isDeleting?: boolean;
    onDelete?: () => void | Promise<void>;
  } = {},
) {
  const onRead = vi.fn();
  const onDelete = options.onDelete ?? vi.fn();
  const onSelectionToggle = vi.fn();
  const view = render(
    <BookCard
      book={book}
      index={0}
      categories={[]}
      bookCounts={{}}
      onRead={onRead}
      onDelete={onDelete}
      onUpdate={vi.fn()}
      isDeleting={options.isDeleting ?? false}
      formatSize={() => '100 B'}
      progressPercentage={42}
      selectionMode={options.selectionMode ?? false}
      onSelectionToggle={onSelectionToggle}
    />,
  );
  return { ...view, onRead, onDelete, onSelectionToggle };
}

describe('BookCard', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    useCoverUrlMock.mockImplementation(() => ({ coverUrl: null, ref: { current: null } }));
  });

  it.each(['grid', 'list'] as const)('shows series, order and tags in %s', (layout) => {
    render(<BookCard book={{ ...book, series: '四大名著', series_index: 2, tags: ['古典', '小说'] }}
      index={0} categories={[]} bookCounts={{}} layout={layout} onRead={vi.fn()}
      onDelete={vi.fn()} onUpdate={vi.fn()} isDeleting={false} formatSize={() => '100 B'} />);
    const button = screen.getByRole('button', { name: '阅读《红楼梦》' });
    expect(button).toHaveTextContent('四大名著 第 2 册 · #古典 #小说');
    expect(button).toHaveAccessibleDescription(/四大名著 第 2 册.*#古典 #小说/);
  });

  it('opens a book from the card', () => {
    const { container, onRead } = renderCard();
    expect(container.querySelector('[data-book-progress]')?.parentElement).toHaveTextContent('42%');
    fireEvent.click(screen.getByRole('button', { name: '阅读《红楼梦》' }));
    expect(onRead).toHaveBeenCalledWith('book-1');
  });

  it.each(['grid', 'list'] as const)('shows manual states without changing the saved percentage in %s', (layout) => {
    const props = {
      index: 0, categories: [], bookCounts: {}, onRead: vi.fn(), onDelete: vi.fn(),
      onUpdate: vi.fn(), isDeleting: false, formatSize: () => '100 B', layout,
    };
    const { container, rerender } = render(<BookCard {...props}
      book={{ ...book, reading_status: 'finished', favorite: true }} progressPercentage={42} />);
    const button = screen.getByRole('button', { name: '阅读《红楼梦》' });
    expect(button).toHaveAccessibleDescription('已收藏 · 已读完 · 进度 42%');
    expect(button).toHaveTextContent('已读完');
    expect(button).not.toHaveTextContent('100%');
    expect(container.querySelector('[data-finished-badge]')).toBeInTheDocument();
    rerender(<BookCard {...props} book={{ ...book, reading_status: 'unread' }} progressPercentage={100} />);
    expect(button).toHaveTextContent('未读');
    expect(button).not.toHaveTextContent('100%');
    expect(container.querySelector('[data-finished-badge]')).not.toBeInTheDocument();
    rerender(<BookCard {...props} book={{ ...book, reading_status: 'reading' }} progressPercentage={0} />);
    expect(button).toHaveTextContent('在读');
    rerender(<BookCard {...props} book={book} progressPercentage={99.9} />);
    expect(button).toHaveTextContent('99%');
    expect(container.querySelector('[data-finished-badge]')).not.toBeInTheDocument();
  });

  it.each([
    ['加入收藏', 'menuitem', {}, { favorite: true }],
    ['取消收藏', 'menuitem', { favorite: true }, { favorite: false }],
    ['标为已读完', 'menuitemradio', {}, { reading_status: 'finished' }],
    ['跟随阅读进度', 'menuitemradio', { reading_status: 'finished' }, { reading_status: null }],
  ] as const)('saves only the selected book action %s', async (name, role, initial, change) => {
    const updated = { ...book, favorite: 'favorite' in change && change.favorite };
    const save = vi.spyOn(api, 'updateBook').mockResolvedValue(updated);
    const onRead = vi.fn();
    const onStatusUpdate = vi.fn();
    try {
      render(<BookCard book={{ ...book, ...initial }} index={0} categories={[]} bookCounts={{}}
        onRead={onRead} onDelete={vi.fn()} onUpdate={vi.fn()} onStatusUpdate={onStatusUpdate}
        isDeleting={false} formatSize={() => '100 B'} progressPercentage={42} />);
      fireEvent.click(screen.getByRole('button', { name: '更多操作：《红楼梦》' }));
      fireEvent.click(await screen.findByRole(role, { name }, { timeout: 5000 }));
      await waitFor(() => expect(onStatusUpdate).toHaveBeenCalledWith(updated, 'reading_status' in change));
      expect(save).toHaveBeenCalledWith(book.id, change);
      expect(onRead).not.toHaveBeenCalled();
    } finally {
      save.mockRestore();
    }
  });

  it('shows the author on the fallback cover and in the card metadata', () => {
    const { container } = renderCard();
    const cover = container.querySelector('.book-cover-fallback');
    expect(cover).toHaveTextContent('曹雪芹');
    expect(cover).toHaveAttribute('aria-hidden', 'true');
    expect(['editorial', 'band', 'ruled']).toContain(cover?.getAttribute('data-variant'));
    expect(screen.getByTitle('曹雪芹')).toHaveTextContent('曹雪芹');
    expect(screen.getAllByRole('heading', { name: '红楼梦' })).toHaveLength(1);
  });

  it('selects a book from the card without opening it in selection mode', () => {
    const { onRead, onSelectionToggle } = renderCard({ selectionMode: true });
    fireEvent.click(screen.getByRole('button', { name: '选择《红楼梦》' }));
    expect(onSelectionToggle).toHaveBeenCalledWith('book-1');
    expect(onRead).not.toHaveBeenCalled();
  });

  it('opens the book actions popover with metadata and current category', async () => {
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: '更多操作：《红楼梦》' }));
    expect(await screen.findByRole('menuitem', { name: '编辑信息' })).toBeInTheDocument();
    expect(screen.getByLabelText('书籍信息')).toBeInTheDocument();
    expect(screen.getByText('100 B')).toBeInTheDocument();
    expect(screen.queryByText('上次阅读')).not.toBeInTheDocument();
    expect(screen.getByRole('menuitem', { name: /设置分类/ })).toHaveTextContent('未分类');
    const downloadItem = screen.getByRole('menuitem', { name: '下载原书' });
    expect(downloadItem).toHaveAttribute('href', '/api/books/book-1/file?download=1');
    expect(downloadItem).toHaveAttribute('download', '红楼梦.epub');
    expect(screen.getByRole('menuitem', { name: '删除图书' })).toBeInTheDocument();
  });

  it('opens the metadata edit dialog from the book actions menu', async () => {
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: '更多操作：《红楼梦》' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '编辑信息' }));
    await act(() => vi.dynamicImportSettled());

    const dialog = await screen.findByRole('dialog', { name: '编辑书籍信息' });
    expect(dialog).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '书名' })).toHaveValue('红楼梦');
    expect(screen.getByRole('textbox', { name: '作者' })).toHaveValue('曹雪芹');
  });

  it('keeps the delete confirmation open while async deletion is in flight and disables card actions', async () => {
    let resolveDelete!: () => void;
    const onDelete = vi.fn(
      () => new Promise<void>((resolve) => {
        resolveDelete = resolve;
      }),
    );

    const { rerender, onRead } = renderCard({ onDelete });
    fireEvent.click(screen.getByRole('button', { name: '更多操作：《红楼梦》' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '删除图书' }));
    await act(() => vi.dynamicImportSettled());

    const confirmButton = await screen.findByRole('button', { name: '确认删除' });
    expect(screen.getByText('确定删除《红楼梦》吗？删除后将无法恢复。')).toBeInTheDocument();

    fireEvent.click(confirmButton);
    expect(onDelete).toHaveBeenCalledWith('book-1');

    rerender(
      <BookCard
        book={book}
        index={0}
        categories={[]}
        bookCounts={{}}
        onRead={onRead}
        onDelete={onDelete}
        onUpdate={vi.fn()}
        isDeleting
        formatSize={() => '100 B'}
        progressPercentage={42}
      />,
    );

    expect(screen.getByRole('article')).toHaveAttribute('data-deleting', 'true');
    expect(screen.getByRole('button', { name: '阅读《红楼梦》' })).toBeDisabled();
    const deletingStatus = screen.getByRole('status', { name: '正在删除：红楼梦' });
    expect(deletingStatus).toHaveTextContent('删除中…');
    expect(deletingStatus.querySelector('svg')).toHaveClass('animate-spin');
    expect(screen.getByRole('button', { name: '更多操作：《红楼梦》' })).toBeDisabled();
    expect(screen.getByRole('alertdialog')).toBeInTheDocument();

    resolveDelete();
    await waitFor(() => {
      expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument();
    });
  });

  it('shows a pending cover indicator while processing_state is pending', () => {
    render(
      <BookCard
        book={{ ...book, processing_state: 'pending' }}
        index={0}
        categories={[]}
        bookCounts={{}}
        onRead={vi.fn()}
        onDelete={vi.fn()}
        onUpdate={vi.fn()}
        isDeleting={false}
        formatSize={() => '100 B'}
      />,
    );

    const badgeText = screen.getByText('正在生成封面');
    expect(badgeText).toBeVisible();
    expect(badgeText.parentElement?.querySelector('svg')).toHaveClass('animate-spin');
  });

  it('disables cover fetching for coverless ready/non-epub/missing books and enables it when a cover exists', () => {
    useCoverUrlMock.mockClear();
    const baseProps = {
      index: 0,
      categories: [] as string[],
      bookCounts: {},
      onRead: vi.fn(),
      onDelete: vi.fn(),
      onUpdate: vi.fn(),
      isDeleting: false,
      formatSize: () => '100 B',
    };

    render(<BookCard {...baseProps} book={{ ...book, processing_state: 'ready' }} />);
    expect(useCoverUrlMock).toHaveBeenLastCalledWith('book-1', undefined, 'thumb', false);

    render(<BookCard {...baseProps} book={{ ...book, cover_missing: true }} />);
    expect(useCoverUrlMock).toHaveBeenLastCalledWith('book-1', undefined, 'thumb', false);

    render(<BookCard {...baseProps} book={{ ...book, format: 'pdf' }} />);
    expect(useCoverUrlMock).toHaveBeenLastCalledWith('book-1', undefined, 'thumb', false);

    render(<BookCard {...baseProps} book={{ ...book, format: 'mobi' }} />);
    expect(useCoverUrlMock).toHaveBeenLastCalledWith('book-1', undefined, 'thumb', true);

    render(<BookCard {...baseProps} book={{ ...book, format: 'azw3' }} />);
    expect(useCoverUrlMock).toHaveBeenLastCalledWith('book-1', undefined, 'thumb', true);

    render(<BookCard {...baseProps} book={{ ...book, processing_state: 'ready', cover_path: 'c.jpg' }} />);
    expect(useCoverUrlMock).toHaveBeenLastCalledWith('book-1', 'c.jpg', 'thumb', true);
  });

  it('lazily mounts the action menu on first click or ArrowDown keypress', async () => {
    render(
      <BookCard
        book={book}
        index={0}
        categories={[]}
        bookCounts={{}}
        onRead={vi.fn()}
        onDelete={vi.fn()}
        onUpdate={vi.fn()}
        isDeleting={false}
        formatSize={() => '100 B'}
      />,
    );

    const trigger = screen.getByRole('button', { name: '更多操作：《红楼梦》' });
    expect(trigger).toHaveAttribute('aria-haspopup', 'menu');
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(screen.queryByRole('menuitem', { name: '编辑信息' })).not.toBeInTheDocument();

    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    expect(await screen.findByRole('menuitem', { name: '编辑信息' })).toBeInTheDocument();
  });

  it('reparses book metadata with loading state, success toast, and refresh callback', async () => {
    let resolveReparse!: (value: Book) => void;
    const reparseSpy = vi.spyOn(api, 'reparseBook').mockImplementation(
      () => new Promise<Book>((resolve) => {
        resolveReparse = resolve;
      }),
    );
    const onUpdate = vi.fn();

    const { rerender } = render(
      <BookCard
        book={book}
        index={0}
        categories={[]}
        bookCounts={{}}
        onRead={vi.fn()}
        onDelete={vi.fn()}
        onUpdate={onUpdate}
        isDeleting={false}
        formatSize={() => '100 B'}
      />,
    );

    const trigger = screen.getByRole('button', { name: '更多操作：《红楼梦》' });
    fireEvent.click(trigger);

    const reparseItem = await screen.findByRole('menuitem', { name: '重新解析元数据' });
    fireEvent.click(reparseItem);

    expect(await screen.findByRole('radio', { name: '仅补全缺失' })).toBeChecked();
    expect(screen.getByText('《红楼梦》')).toBeInTheDocument();
    expect(reparseSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '开始解析' }));
    expect(reparseSpy).toHaveBeenCalledWith('book-1', 'missing');
    await waitFor(() => {
      expect(screen.getByRole('article')).toHaveAttribute('aria-busy', 'true');
      expect(screen.getByRole('button', { name: '更多操作：《红楼梦》' })).toBeDisabled();
      expect(
        screen.getByRole('button', { name: '更多操作：《红楼梦》' }).querySelector('svg'),
      ).toHaveClass('animate-spin');
    });

    const updatedBook: Book = {
      ...book,
      title: '红楼梦（重刷）',
      author: '曹雪芹 著',
      cover_path: 'covers/book-1-new.jpg',
      cover_thumb_path: 'covers/book-1-new-thumb.jpg',
    };
    resolveReparse(updatedBook);

    await waitFor(() => {
      expect(toast.success).toHaveBeenCalledWith('已重新解析元数据');
      expect(onUpdate).toHaveBeenCalledTimes(1);
      expect(screen.getByRole('button', { name: '更多操作：《红楼梦》' })).toBeEnabled();
    });

    rerender(
      <BookCard
        book={updatedBook}
        index={0}
        categories={[]}
        bookCounts={{}}
        onRead={vi.fn()}
        onDelete={vi.fn()}
        onUpdate={onUpdate}
        isDeleting={false}
        formatSize={() => '100 B'}
      />,
    );
    expect(useCoverUrlMock).toHaveBeenLastCalledWith(
      'book-1',
      'covers/book-1-new-thumb.jpg',
      'thumb',
      true,
    );
    reparseSpy.mockRestore();
  });

  it('shows an error toast when single-book metadata reparse fails', async () => {
    const reparseSpy = vi
      .spyOn(api, 'reparseBook')
      .mockRejectedValue(new ApiError('解析书籍元数据失败', 422));
    const onUpdate = vi.fn();

    render(
      <BookCard
        book={book}
        index={0}
        categories={[]}
        bookCounts={{}}
        onRead={vi.fn()}
        onDelete={vi.fn()}
        onUpdate={onUpdate}
        isDeleting={false}
        formatSize={() => '100 B'}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: '更多操作：《红楼梦》' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '重新解析元数据' }));
    fireEvent.click(await screen.findByRole('radio', { name: '强制覆盖' }));
    expect(screen.getByRole('alert')).toHaveTextContent('无法撤销');
    expect(reparseSpy).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '确认强制覆盖' }));

    await waitFor(() => {
      expect(reparseSpy).toHaveBeenCalledWith('book-1', 'force');
      expect(toast.error).toHaveBeenCalledWith('解析书籍元数据失败');
      expect(onUpdate).not.toHaveBeenCalled();
      expect(screen.getByRole('button', { name: '更多操作：《红楼梦》' })).toBeEnabled();
    });
    reparseSpy.mockRestore();
  });

  it('warns when a single reparse times out without claiming failure or retrying', async () => {
    const reparseSpy = vi.spyOn(api, 'reparseBook').mockRejectedValue(new Error('请求超时'));
    renderCard();
    fireEvent.click(screen.getByRole('button', { name: '更多操作：《红楼梦》' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '重新解析元数据' }));
    fireEvent.click(await screen.findByRole('radio', { name: '更新自动解析' }));
    fireEvent.click(screen.getByRole('button', { name: '开始解析' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith(expect.stringContaining('无法确认')));
    expect(reparseSpy).toHaveBeenCalledExactlyOnceWith('book-1', 'auto');
    expect(toast.success).not.toHaveBeenCalled();
    reparseSpy.mockRestore();
  });

  it('reactively updates the cover image and recovers from image errors without losing open dialog state', async () => {
    let mockedCoverUrl: string | null = null;
    useCoverUrlMock.mockImplementation(() => ({
      coverUrl: mockedCoverUrl,
      ref: { current: null },
    }));

    const pendingBook: Book = {
      ...book,
      processing_state: 'pending',
      cover_path: undefined,
      cover_thumb_path: undefined,
    };

    const baseProps = {
      index: 0,
      categories: [] as string[],
      bookCounts: {},
      onRead: vi.fn(),
      onDelete: vi.fn(),
      onUpdate: vi.fn(),
      isDeleting: false,
      formatSize: () => '100 B',
    };

    const { rerender } = render(<BookCard {...baseProps} book={pendingBook} />);
    expect(screen.queryByRole('img', { name: '红楼梦' })).not.toBeInTheDocument();

    // Open metadata edit dialog and type an unsaved draft while the book is still pending
    fireEvent.click(screen.getByRole('button', { name: '更多操作：《红楼梦》' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '编辑信息' }));
    const titleInput = await screen.findByRole('textbox', { name: '书名' });
    fireEvent.change(titleInput, { target: { value: '红楼梦（精校版）' } });

    // Cover arrives while BookCard stays mounted
    mockedCoverUrl = 'blob:cover-v1';
    const readyBook: Book = {
      ...pendingBook,
      processing_state: 'ready',
      cover_path: 'covers/v1.jpg',
      cover_thumb_path: 'covers/v1-thumb.jpg',
    };
    rerender(<BookCard {...baseProps} book={readyBook} />);

    expect(screen.getByRole('dialog', { name: '编辑书籍信息' })).toBeInTheDocument();
    expect(screen.getByRole('textbox', { name: '书名' })).toHaveValue('红楼梦（精校版）');
    const coverImgV1 = screen.getByRole('img', { name: '红楼梦' });
    expect(coverImgV1).toHaveAttribute('src', 'blob:cover-v1');

    // Simulate a failed image decode on v1 -> falls back to cloth cover
    fireEvent.error(coverImgV1);
    expect(screen.queryByRole('img', { name: '红楼梦' })).not.toBeInTheDocument();

    // When a new cover URL arrives (e.g. reparse/upload), the image renders cleanly instead of staying stuck in error state
    mockedCoverUrl = 'blob:cover-v2';
    rerender(
      <BookCard
        {...baseProps}
        book={{
          ...readyBook,
          cover_path: 'covers/v2.jpg',
          cover_thumb_path: 'covers/v2-thumb.jpg',
        }}
      />,
    );

    const coverImgV2 = screen.getByRole('img', { name: '红楼梦' });
    expect(coverImgV2).toHaveAttribute('src', 'blob:cover-v2');
    expect(screen.getByRole('textbox', { name: '书名' })).toHaveValue('红楼梦（精校版）');
  });

  it('shows progress once below the cover and a finished badge only at 100% outside selection mode', () => {
    const { container, rerender } = renderCard();
    expect(container.querySelector('[data-reading-badge="true"]')).not.toBeInTheDocument();
    expect(container.querySelector('[data-book-progress]')?.parentElement).toHaveTextContent('42%');
    expect(container.querySelector('[data-finished-badge="true"]')).not.toBeInTheDocument();

    rerender(
      <BookCard
        book={book}
        index={0}
        categories={[]}
        bookCounts={{}}
        onRead={vi.fn()}
        onDelete={vi.fn()}
        onUpdate={vi.fn()}
        isDeleting={false}
        formatSize={() => '100 B'}
        progressPercentage={100}
        selectionMode
      />,
    );
    expect(container.querySelector('[data-finished-badge="true"]')).not.toBeInTheDocument();

    rerender(
      <BookCard
        book={book}
        index={0}
        categories={[]}
        bookCounts={{}}
        onRead={vi.fn()}
        onDelete={vi.fn()}
        onUpdate={vi.fn()}
        isDeleting={false}
        formatSize={() => '100 B'}
        progressPercentage={100}
      />,
    );
    expect(container.querySelector('[data-reading-badge="true"]')).not.toBeInTheDocument();
    expect(container.querySelector('[data-finished-badge="true"]')).toBeInTheDocument();
  });

  it('renders horizontal list layout with compact cover, aligned metadata, read action, and selection toggle', () => {
    const onRead = vi.fn();
    const onSelectionToggle = vi.fn();
    const { container, rerender } = render(
      <BookCard
        book={{ ...book, category: '文学' }}
        index={0}
        categories={['文学']}
        bookCounts={{}}
        onRead={onRead}
        onDelete={vi.fn()}
        onUpdate={vi.fn()}
        isDeleting={false}
        formatSize={() => '2.4 MB'}
        progressPercentage={42}
        layout="list"
      />,
    );

    const row = container.querySelector('.shelf-book-row');
    expect(row).toBeInTheDocument();
    expect(container.querySelector('.shelf-book-card')).not.toBeInTheDocument();
    // Compact cloth fallback cover renders title without repeating format text inside the thumbnail.
    const compactFallback = container.querySelector('.book-cover-fallback[data-compact="true"]');
    expect(compactFallback).toBeInTheDocument();
    expect(compactFallback).toHaveTextContent('红楼梦');
    expect(compactFallback).not.toHaveTextContent('EPUB');
    // Format, size, and category render once each in the aligned ledger row.
    expect(screen.getAllByText('EPUB')).toHaveLength(1);
    expect(screen.getAllByText('2.4 MB')).toHaveLength(1);
    expect(screen.getByText('文学')).toHaveAttribute('data-categorized', 'true');

    // Progress bar and percentage share the same horizontal row.
    expect(row?.querySelector('[data-book-progress]')?.parentElement).toHaveTextContent('42%');
    // List view removes the redundant read button; clicking the row opens the book directly.
    expect(screen.queryByRole('button', { name: '继续阅读：红楼梦' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '更多操作：《红楼梦》' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '阅读《红楼梦》' }));
    expect(onRead).toHaveBeenCalledWith(book.id);

    rerender(
      <BookCard
        book={book}
        index={0}
        categories={['文学']}
        bookCounts={{}}
        onRead={onRead}
        onDelete={vi.fn()}
        onUpdate={vi.fn()}
        isDeleting={false}
        formatSize={() => '2.4 MB'}
        progressPercentage={42}
        layout="list"
        selectionMode
        selected
        onSelectionToggle={onSelectionToggle}
      />,
    );

    expect(row).toHaveAttribute('data-selected', 'true');
    expect(screen.getByText('未分类')).toHaveAttribute('data-categorized', 'false');
    expect(container.querySelector('[data-list-checkbox="true"]')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '更多操作：《红楼梦》' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消选择《红楼梦》' }));
    expect(onSelectionToggle).toHaveBeenCalledWith(book.id);
  });

  it.each(['grid', 'list'] as const)(
    'fires onPrefetchImmediate on primary or touch pointerDown and keeps hover/focus onPrefetch in %s',
    (layout) => {
      const onPrefetch = vi.fn();
      const onPrefetchImmediate = vi.fn();
      const { rerender } = render(
        <BookCard
          book={book}
          index={0}
          categories={[]}
          bookCounts={{}}
          layout={layout}
          onRead={vi.fn()}
          onPrefetch={onPrefetch}
          onPrefetchImmediate={onPrefetchImmediate}
          onDelete={vi.fn()}
          onUpdate={vi.fn()}
          isDeleting={false}
          formatSize={() => '100 B'}
        />,
      );

      const button = screen.getByRole('button', { name: '阅读《红楼梦》' });

      // Existing hover/focus prefetch stays intact
      fireEvent.pointerEnter(button);
      fireEvent.focus(button);
      expect(onPrefetch).toHaveBeenCalledTimes(2);
      expect(onPrefetch).toHaveBeenCalledWith('book-1');

      // Primary mouse button and touch trigger immediate prefetch
      fireEvent.pointerDown(button, { button: 0, pointerType: 'mouse' });
      fireEvent.pointerDown(button, { button: -1, pointerType: 'touch' });
      expect(onPrefetchImmediate).toHaveBeenCalledTimes(2);
      expect(onPrefetchImmediate).toHaveBeenCalledWith('book-1');

      // Right/middle mouse clicks do not trigger immediate prefetch
      fireEvent.pointerDown(button, { button: 2, pointerType: 'mouse' });
      fireEvent.pointerDown(button, { button: 1, pointerType: 'mouse' });
      expect(onPrefetchImmediate).toHaveBeenCalledTimes(2);

      // Suppressed in selectionMode
      rerender(
        <BookCard
          book={book}
          index={0}
          categories={[]}
          bookCounts={{}}
          layout={layout}
          onRead={vi.fn()}
          onPrefetch={onPrefetch}
          onPrefetchImmediate={onPrefetchImmediate}
          onDelete={vi.fn()}
          onUpdate={vi.fn()}
          isDeleting={false}
          selectionMode
          formatSize={() => '100 B'}
        />,
      );
      const selectBtn = screen.getByRole('button', { name: '选择《红楼梦》' });
      fireEvent.pointerDown(selectBtn, { button: 0, pointerType: 'mouse' });
      expect(onPrefetchImmediate).toHaveBeenCalledTimes(2);

      // Suppressed while deleting
      rerender(
        <BookCard
          book={book}
          index={0}
          categories={[]}
          bookCounts={{}}
          layout={layout}
          onRead={vi.fn()}
          onPrefetch={onPrefetch}
          onPrefetchImmediate={onPrefetchImmediate}
          onDelete={vi.fn()}
          onUpdate={vi.fn()}
          isDeleting
          formatSize={() => '100 B'}
        />,
      );
      fireEvent.pointerDown(screen.getByRole('button', { name: '阅读《红楼梦》' }), {
        button: 0,
        pointerType: 'mouse',
      });
      expect(onPrefetchImmediate).toHaveBeenCalledTimes(2);
    },
  );
});
