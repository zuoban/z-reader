import { useState, type ReactNode } from 'react';
import { MemoryRouter, useLocation } from 'react-router';
import { fireEvent, render, screen, waitFor, within } from '@/test/render';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';
import type { AuthStatus } from '@/hooks/useAuth';
import type { ReparseState } from '@/hooks/useReparseJob';
import type { Book } from '@/lib/api';
import * as apiModule from '@/lib/api';
import { ACCESS_GENERATION_KEY, setAccessGeneration } from '@/lib/library-access';
import * as offlineBooks from '@/lib/offline-books-index';
import Shelf from '@/app/shelf/page';

function ShelfPage({ path = '/shelf' }: { path?: string }) {
  return <MemoryRouter initialEntries={[path]}><Shelf /></MemoryRouter>;
}

const mockPush = vi.fn();
const mockPrefetch = vi.fn();
const mockRouter = { push: mockPush, prefetch: mockPrefetch };
const mockUploadFiles = vi.fn();

const mockAuthState = {
  isLoading: false,
  isAuthenticated: true,
  isOffline: false,
  passwordRequired: true,
  logout: vi.fn().mockResolvedValue(undefined),
  checkAuth: vi.fn().mockResolvedValue('authenticated'),
};

const sampleBook: Book = {
  id: 'book-1',
  user_id: 'reader',
  title: '百年孤独',
  author: '加西亚·马尔克斯',
  filename: '1.epub',
  size: 1024 * 512,
  format: 'epub',
  category: '文学',
  created_at: '2026-11-20T00:00:00Z',
};

const createShelfDataState = () => ({
  books: [sampleBook],
  progressByBookId: {} as Record<string, number>,
  rememberPosition: vi.fn(),
  resumeBook: null as { id: string; title: string; author: string; percentage: number } | null,
  categories: ['文学'],
  isLoadingBooks: false,
  isLoadingMoreBooks: false,
  hasMoreBooks: false,
  canAutoLoadMore: false,
  loadError: null as string | null,
  isUploading: false,
  uploadProgress: null as { current: number; total: number } | null,
  deletingId: null as string | null,
  isDeletingMany: false,
  isUpdatingManyCategories: false,
  isReparsingMany: false,
  filteredBooks: [sampleBook],
  bookCounts: { total: 1, uncategorized: 0, categories: { 文学: 1 } as Record<string, number> },
  refreshBooks: vi.fn(),
  loadMoreBooks: vi.fn(),
  handleUpload: vi.fn(),
  handleDelete: vi.fn(),
  handleDeleteMany: vi.fn().mockResolvedValue({ successCount: 1, failureCount: 0 }),
  handleUpdateCategoryMany: vi.fn().mockResolvedValue({ successCount: 1, failureCount: 0 }),
  handleRenameCategory: vi.fn().mockResolvedValue(undefined),
  handleReparseMany: vi.fn().mockResolvedValue(true),
  reparse: {
    job: null, issue: null, pending: null, running: false,
    check: vi.fn(), cancel: vi.fn(), dismiss: vi.fn(),
  } as ReparseState,
  uploadFiles: mockUploadFiles,
  formatFileSize: (size: number) => `${Math.round(size / 1024)} KB`,
});

let mockShelfData = createShelfDataState();

vi.mock('@/lib/navigation', () => ({
  AppLink: ({ href, children }: { href: string; children: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
  useAppNavigation: () => mockRouter,
}));

vi.mock('@/lib/toast', { spy: true });

vi.mock('@/hooks/useAuth', () => ({
  useAuth: () => mockAuthState,
}));

vi.mock('@/hooks/useShelfData', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/hooks/useShelfData')>();
  return {
    ...actual,
    useShelfData: () => mockShelfData,
  };
});

vi.mock('@/hooks/useShelfTheme', () => ({
  useShelfTheme: () => ({
    toggleTheme: vi.fn(),
    isDark: false,
    preset: 'light',
  }),
}));

const bookCardRenderProps: Array<{
  bookId: string;
  onRead: (bookId: string) => void;
  onPrefetch: (bookId: string) => void;
  onDelete: (bookId: string) => void | Promise<void>;
  onSelectionToggle?: (bookId: string) => void;
}> = [];

vi.mock('@/components/BookCard', () => ({
  BookCard: ({
    book,
    onRead,
    onPrefetch,
    onPrefetchImmediate,
    onDelete,
    selectionMode,
    selected,
    onSelectionToggle,
    layout = 'grid',
  }: {
    book: Book;
    onRead: (bookId: string) => void;
    onPrefetch: (bookId: string) => void;
    onPrefetchImmediate?: (bookId: string) => void;
    onDelete: (bookId: string) => void | Promise<void>;
    selectionMode?: boolean;
    selected?: boolean;
    onSelectionToggle?: (bookId: string) => void;
    layout?: 'grid' | 'list';
  }) => {
    const [dialogOpen, setDialogOpen] = useState(false);
    bookCardRenderProps.push({
      bookId: book.id,
      onRead,
      onPrefetch,
      onDelete,
      onSelectionToggle,
    });
    return (
      <div data-testid={`mock-book-card-${book.id}`} data-layout={layout}>
        <span>{book.title}</span>
        <button
          type="button"
          onPointerDown={() => onPrefetchImmediate?.(book.id)}
          onClick={() => onRead(book.id)}
          onMouseEnter={() => onPrefetch(book.id)}
        >
          {`阅读 ${book.id}`}
        </button>
        <button type="button" onClick={() => setDialogOpen(true)}>
          {`打开弹窗 ${book.id}`}
        </button>
        {dialogOpen && <span role="dialog">{`已打开 ${book.id}`}</span>}
        {selectionMode && (
          <button type="button" onClick={() => onSelectionToggle?.(book.id)}>
            {selected ? `已选 ${book.title}` : `选择 ${book.title}`}
          </button>
        )}
      </div>
    );
  },
}));

describe('ShelfPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.localStorage.removeItem('z-reader-shelf-view-mode');
    bookCardRenderProps.length = 0;
    mockAuthState.isLoading = false;
    mockAuthState.isAuthenticated = true;
    mockAuthState.isOffline = false;
    mockShelfData = createShelfDataState();
  });

  it('uses accurate select-all wording and locks batch bar controls while busy', async () => {
    const { rerender } = render(<ShelfPage />);

    fireEvent.click(screen.getByRole('button', { name: '更多书库操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '批量操作' }));
    expect(screen.getByRole('button', { name: '全选' })).toBeEnabled();

    // When more pages exist, label clarifies only loaded books will be selected
    mockShelfData = { ...mockShelfData, hasMoreBooks: true };
    rerender(<ShelfPage />);
    expect(screen.getByRole('button', { name: '选择已加载' })).toBeEnabled();

    fireEvent.click(screen.getByRole('button', { name: '选择已加载' }));
    expect(screen.getByRole('button', { name: '取消全选' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '批量分类' })).toBeEnabled();
    expect(screen.getByRole('button', { name: '批量删除' })).toBeEnabled();

    // While batch deletion is running, lock all batch controls and block Escape exit
    mockShelfData = { ...mockShelfData, isDeletingMany: true };
    rerender(<ShelfPage />);

    expect(screen.getByRole('button', { name: '取消全选' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '批量分类' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '批量删除' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '更多书库操作' })).toBeDisabled();

    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('region', { name: '书籍批量操作' })).toBeInTheDocument();
  });

  it('shows a busy retry button and reports when the server is still offline', async () => {
    mockAuthState.isAuthenticated = false;
    mockAuthState.isOffline = true;
    const retry = Promise.withResolvers<AuthStatus>();
    mockAuthState.checkAuth.mockReturnValueOnce(retry.promise);
    render(<ShelfPage />);

    fireEvent.click(screen.getByRole('button', { name: '重试连接' }));
    const busyButton = screen.getByRole('button', { name: '连接中…' });
    expect(busyButton).toBeDisabled();
    expect(busyButton).toHaveAttribute('aria-busy', 'true');
    fireEvent.click(busyButton);
    expect(mockAuthState.checkAuth).toHaveBeenCalledTimes(1);

    retry.resolve('offline');
    expect(await screen.findByRole('button', { name: '重试连接' })).toBeEnabled();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith('仍无法连接服务器，请检查网络后再试');
  });

  it('guards file drag-and-drop when offline or uploading and resets stuck overlay on Escape/blur', () => {
    const file = new File(['epub'], 'demo.epub', { type: 'application/epub+zip' });
    const dataTransfer = {
      types: ['Files'],
      files: [file],
      dropEffect: 'none',
    };

    // Offline state should ignore file drops
    mockAuthState.isOffline = true;
    const { rerender } = render(<ShelfPage />);
    const main = screen.getByRole('main', { name: '书库' });
    expect(screen.queryByRole('searchbox', { name: '搜索书库' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '更多书库操作' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '上传书籍' })).not.toBeInTheDocument();

    fireEvent.dragEnter(main, { dataTransfer });
    expect(screen.queryByText('松开即可批量导入')).not.toBeInTheDocument();
    fireEvent.drop(main, { dataTransfer });
    expect(mockUploadFiles).not.toHaveBeenCalled();

    // Online state shows overlay and resets cleanly on window blur
    mockAuthState.isOffline = false;
    rerender(<ShelfPage />);

    fireEvent.dragEnter(main, { dataTransfer });
    expect(screen.getByText('松开即可批量导入')).toBeVisible();
    fireEvent(window, new Event('blur'));
    expect(screen.queryByText('松开即可批量导入')).not.toBeInTheDocument();

    // Uploading state shows busy dropzone hint and ignores drop
    mockShelfData = { ...mockShelfData, isUploading: true };
    rerender(<ShelfPage />);

    fireEvent.dragEnter(main, { dataTransfer });
    expect(screen.getByText('正在上传图书，请稍候')).toBeVisible();
    expect(screen.getByText('请等待当前上传完成后再拖入新文件')).toBeVisible();
    fireEvent.drop(main, { dataTransfer });
    expect(mockUploadFiles).not.toHaveBeenCalled();
  });

  it('keeps batch selection active when Escape dismisses an open shelf menu first', async () => {
    render(<ShelfPage />);

    fireEvent.click(screen.getByRole('button', { name: '更多书库操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '批量操作' }));
    fireEvent.click(screen.getByRole('button', { name: '选择 百年孤独' }));
    expect(screen.getByRole('region', { name: '书籍批量操作' })).toBeInTheDocument();

    // Open the shelf actions menu while in selection mode
    fireEvent.click(screen.getByRole('button', { name: '更多书库操作' }));
    expect(await screen.findByRole('menu')).toBeVisible();

    // First Escape closes the dropdown without exiting selection mode
    fireEvent.keyDown(document.activeElement!, { key: 'Escape' });
    expect(screen.queryByRole('menu')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: '更多书库操作' })).toHaveFocus();
    expect(screen.getByRole('region', { name: '书籍批量操作' })).toBeInTheDocument();

    // Second Escape (when no menu is open) exits selection mode
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByRole('region', { name: '书籍批量操作' })).not.toBeInTheDocument();
  });

  it('reserves category bar space while books are loading to avoid CLS', () => {
    mockShelfData = {
      ...mockShelfData,
      books: [],
      filteredBooks: [],
      isLoadingBooks: true,
    };
    const { rerender } = render(<ShelfPage />);

    expect(screen.getByTestId('shelf-category-skeleton')).toHaveAttribute('aria-hidden', 'true');

    mockShelfData = createShelfDataState();
    rerender(<ShelfPage />);

    expect(screen.queryByTestId('shelf-category-skeleton')).not.toBeInTheDocument();
    expect(screen.getByRole('group', { name: '书籍分类筛选' })).toBeInTheDocument();
    expect(screen.queryByRole('searchbox', { name: '搜索书库' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '书籍排序方式' })).not.toBeInTheDocument();
  });

  it('passes referentially stable callbacks to BookCard across selection toggles', async () => {
    const secondBook: Book = {
      ...sampleBook,
      id: 'book-2',
      title: '红楼梦',
      filename: '2.epub',
    };
    mockShelfData = {
      ...mockShelfData,
      books: [sampleBook, secondBook],
      filteredBooks: [sampleBook, secondBook],
      bookCounts: { total: 2, uncategorized: 0, categories: { 文学: 2 } },
    };
    render(<ShelfPage />);
    const initialBook1 = bookCardRenderProps.find((entry) => entry.bookId === 'book-1');
    expect(initialBook1).toBeDefined();

    bookCardRenderProps.length = 0;
    fireEvent.click(screen.getByRole('button', { name: '更多书库操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '批量操作' }));
    fireEvent.click(screen.getByRole('button', { name: '选择 百年孤独' }));

    const latestBook2 = [...bookCardRenderProps]
      .reverse()
      .find((entry) => entry.bookId === 'book-2');
    expect(latestBook2).toBeDefined();
    expect(latestBook2?.onRead).toBe(initialBook1?.onRead);
    expect(latestBook2?.onDelete).toBe(initialBook1?.onDelete);
    expect(latestBook2?.onSelectionToggle).toBe(initialBook1?.onSelectionToggle);
  });

  it('previews the selection and exits selection mode when the job is accepted', async () => {
    render(<ShelfPage />);

    fireEvent.click(screen.getByRole('button', { name: '更多书库操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '批量操作' }));
    fireEvent.click(screen.getByRole('button', { name: '选择 百年孤独' }));
    fireEvent.click(screen.getByRole('button', { name: '重刷元数据' }));

    expect(await screen.findByRole('radio', { name: '仅补全缺失' })).toBeChecked();
    expect(screen.getByText('《百年孤独》')).toBeInTheDocument();
    expect(mockShelfData.handleReparseMany).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '开始解析' }));
    await waitFor(() => {
      expect(mockShelfData.handleReparseMany).toHaveBeenCalledWith(['book-1'], 'missing');
      expect(screen.queryByRole('region', { name: '书籍批量操作' })).not.toBeInTheDocument();
    });
  });

  it('leaves browsing available and retries only the failures of a cancelled job', async () => {
    const secondBook = { ...sampleBook, id: 'book-2', title: '红楼梦' };
    const job = {
      id: 'task', ids: ['book-1', 'book-2', 'book-3'], mode: 'force' as const,
      updated_ids: ['book-1'], failed_ids: ['book-2'],
    };
    const { reparse } = mockShelfData;
    mockShelfData.books = [sampleBook, secondBook];
    reparse.job = { ...job, status: 'running' };
    reparse.running = true;
    mockShelfData.isReparsingMany = true;
    const { rerender } = render(<ShelfPage />);
    expect(screen.getByRole('progressbar', { name: '解析进度' })).toHaveAttribute('value', '2');
    expect(screen.getByRole('button', { name: '更多书库操作' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: /重试失败/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '取消解析' }));
    expect(reparse.cancel).toHaveBeenCalledOnce();

    reparse.job = { ...job, status: 'cancelled' };
    reparse.running = false;
    mockShelfData.isReparsingMany = false;
    rerender(<ShelfPage />);
    expect(screen.getByText(/已处理 2 \/ 3 本/)).toHaveTextContent('未处理 1 本');
    fireEvent.click(screen.getByRole('button', { name: '重试失败的 1 本' }));
    expect(await screen.findByRole('radio', { name: '强制覆盖' })).toBeChecked();
    expect(screen.getByRole('dialog')).toHaveTextContent('《红楼梦》');
    expect(screen.getByRole('dialog')).not.toHaveTextContent('《百年孤独》');
    expect(screen.getByRole('alert')).toHaveTextContent('无法撤销');
    fireEvent.click(screen.getByRole('button', { name: '确认强制覆盖' }));
    await waitFor(() => expect(mockShelfData.handleReparseMany)
      .toHaveBeenCalledExactlyOnceWith(['book-2'], 'force'));
  });

  it('keeps the selection if submission fails and offers a status check', async () => {
    mockShelfData.handleReparseMany.mockResolvedValue(false);
    mockShelfData.reparse.issue = '无法确认任务是否提交';
    render(<ShelfPage />);
    fireEvent.click(screen.getByRole('button', { name: '查询进度' }));
    expect(mockShelfData.reparse.check).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: '更多书库操作' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: '批量操作' }));
    fireEvent.click(screen.getByRole('button', { name: '选择 百年孤独' }));
    fireEvent.click(screen.getByRole('button', { name: '重刷元数据' }));
    fireEvent.click(await screen.findByRole('radio', { name: '更新自动解析' }));
    fireEvent.click(screen.getByRole('button', { name: '开始解析' }));
    await waitFor(() => expect(mockShelfData.handleReparseMany)
      .toHaveBeenCalledWith(['book-1'], 'auto'));
    expect(screen.getByRole('region', { name: '书籍批量操作' })).toHaveTextContent('1 本');
  });

  it('keeps BookCard mounted and dialog state intact when cover paths arrive', () => {
    const pendingBook: Book = {
      ...sampleBook,
      processing_state: 'pending',
      cover_path: undefined,
      cover_thumb_path: undefined,
    };
    mockShelfData = {
      ...mockShelfData,
      books: [pendingBook],
      filteredBooks: [pendingBook],
    };

    const { rerender } = render(<ShelfPage />);
    expect(screen.getByTestId('mock-book-card-book-1')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '打开弹窗 book-1' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('已打开 book-1');

    const processedBook: Book = {
      ...pendingBook,
      processing_state: 'ready',
      cover_path: 'covers/book-1.jpg',
      cover_thumb_path: 'covers/book-1-thumb.jpg',
    };
    mockShelfData = {
      ...mockShelfData,
      books: [processedBook],
      filteredBooks: [processedBook],
    };

    rerender(<ShelfPage />);

    expect(screen.getByTestId('mock-book-card-book-1')).toBeInTheDocument();
    expect(screen.getByRole('dialog')).toHaveTextContent('已打开 book-1');
  });

  it('resumes the library pick even when it is outside the filtered shelf', () => {
    mockShelfData = {
      ...mockShelfData,
      resumeBook: { id: 'book-2', title: '继续读的书', author: '作者', percentage: 99.6 },
    };

    render(<ShelfPage path="/shelf?category=文学" />);

    const resumeBtn = screen.getByRole('button', { name: '继续阅读：继续读的书（99%）' });
    expect(screen.getByRole('main')).toContainElement(resumeBtn);
    expect(resumeBtn).toHaveTextContent('99%');

    fireEvent.focus(resumeBtn);
    expect(mockPrefetch).toHaveBeenCalledWith('/read/book-2');
    fireEvent.click(resumeBtn);
    expect(mockPush).toHaveBeenCalledWith('/read/book-2', { fromShelf: true });
  });

  it('renders list-mode skeletons while loading in list view mode', () => {
    window.localStorage.setItem('z-reader-shelf-view-mode', 'list');
    mockShelfData = {
      ...mockShelfData,
      books: [],
      filteredBooks: [],
      isLoadingBooks: true,
    };

    const { container } = render(<ShelfPage />);

    const listSkeleton = container.querySelector('[data-skeleton-mode="list"]');
    expect(listSkeleton).toBeInTheDocument();
    expect(listSkeleton?.querySelectorAll('.shelf-book-row')).toHaveLength(6);
  });

  it('shows only populated category shortcuts and preserves their accessible button names', () => {
    mockShelfData = {
      ...mockShelfData,
      categories: ['文学', '科幻', '空分类'],
      bookCounts: { total: 5, uncategorized: 1, categories: { 文学: 3, 科幻: 1, 空分类: 0 } },
    };

    render(<ShelfPage />);

    const group = screen.getByRole('group', { name: '书籍分类筛选' });
    const allBtn = within(group).getByRole('button', { name: /^全部$/ });
    const uncatBtn = within(group).getByRole('button', { name: /^未分类$/ });
    const litBtn = within(group).getByRole('button', { name: /^文学$/ });
    const scifiBtn = within(group).getByRole('button', { name: /^科幻$/ });

    expect(allBtn.querySelector('[data-category-count="5"]')).toHaveTextContent('5');
    expect(uncatBtn.querySelector('[data-category-count="1"]')).toHaveTextContent('1');
    expect(litBtn.querySelector('[data-category-count="3"]')).toHaveTextContent('3');
    expect(scifiBtn.querySelector('[data-category-count="1"]')).toHaveTextContent('1');
    expect(within(group).queryByRole('button', { name: '空分类' })).not.toBeInTheDocument();
  });

  it('restores all collection filters and keeps series order when clearing filters', async () => {
    function LocationSpy() {
      return <output data-testid="filters">{useLocation().search}</output>;
    }
    Object.assign(mockShelfData.bookCounts, {
      total: 99, series: { 远方: 2, 经典: 4 }, tags: { 长篇: 1, '亲子 & 共读': 6 },
    });
    render(
      <MemoryRouter initialEntries={['/shelf?series=经典&tag=长篇&category=文学&q=孤独&sort=series']}>
        <Shelf />
        <LocationSpy />
      </MemoryRouter>
    );
    const params = () => Object.fromEntries(new URLSearchParams(screen.getByTestId('filters').textContent!));
    const series = screen.getByRole('combobox', { name: '系列筛选' });
    const tag = screen.getByRole('combobox', { name: '标签筛选' });
    expect(series).toHaveValue('经典');
    expect(tag).toHaveValue('长篇');
    expect(screen.getByRole('button', { name: '书库排序：系列顺序' })).toBeVisible();
    expect(within(tag).getByRole('option', { name: '亲子 & 共读（6）' })).toBeInTheDocument();
    fireEvent.change(series, { target: { value: '远方' } });
    fireEvent.change(tag, { target: { value: '亲子 & 共读' } });
    await waitFor(() => expect(params()).toEqual({
      sort: 'series', category: '文学', q: '孤独', series: '远方', tag: '亲子 & 共读',
    }));
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    await waitFor(() => expect(params()).toEqual({ sort: 'series' }));
    expect(series).toHaveValue('');
    expect(tag).toHaveValue('');
  });

  it('links status and favorite filters and clears them without changing the sort', async () => {
    function LocationSpy() {
      return <output data-testid="filters">{useLocation().search}</output>;
    }
    render(
      <MemoryRouter initialEntries={['/shelf?sort=recent_added&category=文学&q=孤独&reading_status=reading']}>
        <Shelf />
        <LocationSpy />
      </MemoryRouter>
    );
    const params = () => Object.fromEntries(new URLSearchParams(screen.getByTestId('filters').textContent!));
    const sort = screen.getByRole('button', { name: '书库排序：最近添加' });
    expect(screen.getByText('文学 · 在读 · “孤独”')).toBeVisible();
    fireEvent.click(sort);
    expect(await screen.findByRole('menuitemradio', { name: '在读' })).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(screen.getByRole('menuitemradio', { name: '已读完' }));
    await waitFor(() => expect(params().reading_status).toBe('finished'));
    fireEvent.click(screen.getByRole('button', { name: '书库排序：最近添加' }));
    fireEvent.click(await screen.findByRole('menuitemcheckbox', { name: '只看收藏' }));
    await waitFor(() => expect(params()).toEqual({
      sort: 'recent_added', category: '文学', q: '孤独', reading_status: 'finished', favorite: 'true',
    }));
    expect(screen.getByText('文学 · 已读完 · 已收藏 · “孤独”')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: '清除筛选' }));
    await waitFor(() => expect(params()).toEqual({ sort: 'recent_added' }));
  });

  it('lets an empty favorites view reset even when counts have not loaded', async () => {
    mockShelfData.books = [];
    mockShelfData.filteredBooks = [];
    mockShelfData.bookCounts.total = 0;
    render(<ShelfPage path="/shelf?favorite=true" />);
    fireEvent.click(screen.getByRole('button', { name: '重置所有筛选' }));
    await waitFor(() => expect(screen.queryByText('未找到相关书籍')).not.toBeInTheDocument());
  });

  it('shows the selected category in the filtered bar summary', () => {
    render(<ShelfPage path="/shelf?category=文学" />);

    expect(screen.getByText('文学', { selector: 'p' })).toBeInTheDocument();
  });

  it('switches view via the toolbar toggle and persists it across remounts', () => {
    const { container, unmount } = render(<ShelfPage />);
    expect(screen.getByTestId('mock-book-card-book-1')).toHaveAttribute('data-layout', 'grid');

    fireEvent.click(screen.getByRole('button', { name: '列表视图' }));

    expect(window.localStorage.getItem('z-reader-shelf-view-mode')).toBe('list');
    expect(container.querySelector('[data-shelf-grid="list"]')).toBeInTheDocument();
    expect(screen.getByTestId('mock-book-card-book-1')).toHaveAttribute('data-layout', 'list');

    unmount();
    const remounted = render(<ShelfPage />);
    expect(remounted.container.querySelector('[data-shelf-grid="list"]')).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '网格视图' }));

    expect(window.localStorage.getItem('z-reader-shelf-view-mode')).toBe('grid');
    expect(screen.getByTestId('mock-book-card-book-1')).toHaveAttribute('data-layout', 'grid');
  });

  it('focuses the shelf search box when pressing "/" outside inputs', async () => {
    render(<ShelfPage />);
    const search = screen.getByRole('searchbox', { name: '搜索书名或作者' });
    expect(search).not.toHaveFocus();

    fireEvent.keyDown(window, { key: '/' });
    await waitFor(() => expect(search).toHaveFocus());
  });

  it('puts search, upload and the appearance menu in the header and filters below', () => {
    render(<ShelfPage />);

    const header = screen.getByRole('banner');
    expect(within(header).getByRole('searchbox', { name: '搜索书名或作者' })).toBeInTheDocument();
    expect(within(header).getByRole('button', { name: '上传书籍' })).toBeInTheDocument();
    expect(within(header).getByRole('button', { name: '账户与外观' })).toBeInTheDocument();

    const main = screen.getByRole('main', { name: '书库' });
    expect(within(main).getByRole('group', { name: '书籍分类筛选' })).toBeInTheDocument();
    expect(within(main).getByRole('group', { name: '视图切换' })).toBeInTheDocument();
    expect(within(main).getByRole('button', { name: /^书库排序/ })).toBeInTheDocument();
    expect(within(main).queryByRole('searchbox')).not.toBeInTheDocument();
  });

  it('preserves rapid filter updates made before React Router commits', async () => {
    mockShelfData = {
      ...mockShelfData,
      categories: ['科幻'],
      bookCounts: { total: 2, uncategorized: 0, categories: { 科幻: 2 } },
    };
    function LocationSpy() {
      return <output data-testid="location-search">{useLocation().search}</output>;
    }

    render(
      <MemoryRouter initialEntries={['/shelf']}>
        <Shelf />
        <LocationSpy />
      </MemoryRouter>
    );

    const search = screen.getByRole('searchbox', { name: '搜索书名或作者' });
    fireEvent.click(screen.getByRole('button', { name: /^书库排序/ }));
    const sortItem = await screen.findByRole('menuitem', { name: '按书名' });
    const scifiButton = screen.getByRole('button', { name: /^科幻$/ });

    fireEvent.change(search, { target: { value: '测试图书' } });
    fireEvent.click(sortItem);
    fireEvent.click(scifiButton);

    await waitFor(() => {
      const text = screen.getByTestId('location-search').textContent ?? '';
      expect(Object.fromEntries(new URLSearchParams(text))).toEqual({
        q: '测试图书',
        sort: 'title',
        category: '科幻',
      });
    });
  });

  it('hides header search and upload while offline', () => {
    mockAuthState.isOffline = true;
    render(<ShelfPage />);

    const header = screen.getByRole('banner');
    expect(within(header).queryByRole('searchbox')).not.toBeInTheDocument();
    expect(within(header).queryByRole('button', { name: '上传书籍' })).not.toBeInTheDocument();
    expect(within(header).getByRole('status')).toHaveTextContent('离线模式');
  });

  it('preloads route chunk and reader data in parallel on direct click and debounced hover', () => {
    vi.useFakeTimers();
    const prefetchReaderSpy = vi.spyOn(apiModule.api, 'prefetchReader').mockImplementation(() => {});
    const prefetchManifestSpy = vi.spyOn(apiModule.api, 'prefetchBookManifest').mockImplementation(() => {});
    const prefetchStageSpy = vi.spyOn(apiModule, 'prefetchReaderStage').mockImplementation(() => {});
    try {
      const pdfBook: Book = {
        ...sampleBook,
        id: 'pdf-1',
        title: 'PDF 手册',
        format: 'pdf',
        filename: 'manual.pdf',
      };
      mockShelfData = {
        ...mockShelfData,
        books: [sampleBook, pdfBook],
        filteredBooks: [sampleBook, pdfBook],
        bookCounts: { total: 2, uncategorized: 0, categories: { 文学: 2 } },
      };
      render(<ShelfPage />);

      // Direct click without hover preloads route + reader data immediately
      fireEvent.click(screen.getByRole('button', { name: '阅读 book-1' }));
      expect(mockPrefetch).toHaveBeenCalledWith('/read/book-1');
      expect(prefetchReaderSpy).toHaveBeenCalledWith('book-1', sampleBook);
      expect(mockPush).toHaveBeenCalledWith('/read/book-1', { fromShelf: true });

      // Hover preloads route immediately, then manifest + stage chunk after 120ms debounce
      fireEvent.mouseEnter(screen.getByRole('button', { name: '阅读 pdf-1' }));
      expect(mockPrefetch).toHaveBeenCalledWith('/read/pdf-1');
      expect(prefetchManifestSpy).not.toHaveBeenCalled();
      expect(prefetchStageSpy).not.toHaveBeenCalled();

      vi.advanceTimersByTime(120);
      expect(prefetchManifestSpy).toHaveBeenCalledWith('pdf-1');
      expect(prefetchStageSpy).toHaveBeenCalledWith('pdf');
    } finally {
      prefetchReaderSpy.mockRestore();
      prefetchManifestSpy.mockRestore();
      prefetchStageSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('preloads offline reader stage when opening a downloaded book while offline', async () => {
    mockAuthState.isAuthenticated = false;
    mockAuthState.isOffline = true;
    const prefetchReaderSpy = vi.spyOn(apiModule.api, 'prefetchReader').mockImplementation(() => {});
    const prefetchStageSpy = vi.spyOn(apiModule, 'prefetchReaderStage').mockImplementation(() => {});
    const offlineCopy = {
      id: 'offline-pdf',
      token: '00000000-0000-0000-0000-000000000001',
      title: 'Offline PDF',
      author: 'Author',
      format: 'pdf',
      paged: true,
      first: 0,
      last: 2,
      count: 3,
      bytes: 1024,
      savedAt: Date.now(),
    };
    const listSpy = vi.spyOn(offlineBooks, 'listOfflineBooks').mockReturnValue([offlineCopy]);
    const getSpy = vi.spyOn(offlineBooks, 'getOfflineBook').mockReturnValue(offlineCopy);
    try {
      render(<ShelfPage />);
      const openBtn = await screen.findByRole('button', { name: /^Offline PDF/ });
      fireEvent.click(openBtn);
      expect(mockPrefetch).toHaveBeenCalledWith('/read/offline-pdf');
      expect(prefetchReaderSpy).not.toHaveBeenCalled();
      expect(prefetchStageSpy).toHaveBeenCalledWith('pdf');
      expect(mockPush).toHaveBeenCalledWith('/read/offline-pdf', { fromShelf: true });
    } finally {
      listSpy.mockRestore();
      getSpy.mockRestore();
      prefetchReaderSpy.mockRestore();
      prefetchStageSpy.mockRestore();
    }
  });

  it('deduplicates immediate pointerDown prefetch and click open within the same access generation', () => {
    const prefetchReaderSpy = vi.spyOn(apiModule.api, 'prefetchReader').mockImplementation(() => {});
    try {
      render(<ShelfPage />);
      const button = screen.getByRole('button', { name: '阅读 book-1' });

      fireEvent.pointerDown(button);
      fireEvent.click(button);
      expect(prefetchReaderSpy).toHaveBeenCalledTimes(1);
      expect(prefetchReaderSpy).toHaveBeenCalledWith('book-1', sampleBook);
      expect(mockPush).toHaveBeenCalledWith('/read/book-1', { fromShelf: true });

      // Access generation change between pointerDown and click must re-warm safely.
      fireEvent.pointerDown(button);
      setAccessGeneration('gen-rotated');
      fireEvent.click(button);
      expect(prefetchReaderSpy).toHaveBeenCalledTimes(3);
    } finally {
      window.localStorage.removeItem(ACCESS_GENERATION_KEY);
      prefetchReaderSpy.mockRestore();
    }
  });
});
