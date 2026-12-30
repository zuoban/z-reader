import { useState } from 'react';
import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { renderHook, act, waitFor } from '@testing-library/react';
import { toast } from '@/lib/toast';
import { deferred } from '@/test/deferred';
import { UNCATEGORIZED_FILTER_ID } from '@/components/shelf/constants';
import { useShelfData as useLibraryData } from '@/hooks/useShelfData';
import { api, ApiError } from '@/lib/api';
import { setAccessGeneration } from '@/lib/library-access';
import { readShelfPosition, rememberShelfPosition } from '@/lib/shelf-position';
import { removeOfflineBook } from '@/lib/offline-books';
import type {
  BatchReparseBooksResponse, Book, BookLibrarySummary, BookPage, BookSort,
  BookUploadResponse, Progress,
} from '@/lib/api';

// Mock the API
vi.mock('@/lib/api', async (importOriginal) => ({
  ApiError: (await importOriginal<{ ApiError: typeof ApiError }>()).ApiError,
  api: {
    listBooksPage: vi.fn(),
    getBooksStatus: vi.fn(),
    getBookLibrarySummary: vi.fn(),
    listProgress: vi.fn(),
    uploadBook: vi.fn(),
    deleteBook: vi.fn(),
    deleteBooks: vi.fn(),
    updateBook: vi.fn(),
    updateBooksCategory: vi.fn(),
    renameBookCategory: vi.fn(),
    batchReparseBooks: vi.fn(),
    getCurrentReparseJob: vi.fn(),
    getReparseJob: vi.fn(),
    cancelReparseJob: vi.fn(),
    uploadCover: vi.fn(),
  },
}));

vi.mock('@/lib/offline-books', () => ({ removeOfflineBook: vi.fn() }));

// Mock toast
vi.mock('@/lib/toast', () => ({
  toast: {
    error: vi.fn(),
    success: vi.fn(),
  },
}));

const mockBook = (overrides: Partial<Book> = {}): Book => ({
  id: 'book-1',
  user_id: 'user-1',
  title: 'Test Book',
  author: 'Test Author',
  filename: 'test.epub',
  format: 'epub',
  size: 1024,
  created_at: '2024-01-01T00:00:00Z',
  ...overrides,
});

const mockUpload = (overrides: Partial<Book> = {}) => ({
  book: mockBook(overrides), duplicate: false,
});

function useShelfData(authenticated: boolean, query = '', sort: BookSort = 'recent_read') {
  const [selectedCategoryId, setSelectedCategoryId] = useState<string | null>(null);
  const data = useLibraryData(authenticated, query, sort, selectedCategoryId, setSelectedCategoryId);
  return { ...data, selectedCategoryId, setSelectedCategoryId };
}

describe('useShelfData', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    localStorage.clear();
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.mocked(api.getBookLibrarySummary).mockRejectedValue(new Error('summary unavailable'));
    vi.mocked(api.getCurrentReparseJob).mockResolvedValue(null);
    vi.mocked(api.getBooksStatus).mockResolvedValue([]);
  });

  afterEach(() => {
    Object.defineProperty(document, 'visibilityState', { value: 'visible' });
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('retries only transient failures and keeps prior batch totals until dismissed', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [] });
    vi.mocked(api.uploadBook)
      .mockResolvedValueOnce({ ...mockUpload(), duplicate: true })
      .mockRejectedValueOnce(new ApiError('busy', 503))
      .mockRejectedValueOnce(new ApiError('busy', 503))
      .mockRejectedValueOnce(new ApiError('busy', 503))
      .mockResolvedValueOnce(mockUpload());
    const empty = new File([], 'empty.epub');
    const duplicate = new File(['book'], 'existing.epub');
    const retry = new File(['book'], 'retry.epub');
    const { result } = renderHook(() => useShelfData(true));
    await act(async () => {
      const batch = result.current.uploadFiles([empty, duplicate, retry]);
      await vi.advanceTimersByTimeAsync(3000);
      await batch;
    });
    expect(result.current.uploadResult?.failures.map(item => item.name))
      .toEqual([empty.name, retry.name]);
    await act(async () => {
      result.current.retryFailedUploads();
      await vi.advanceTimersByTimeAsync(4000);
    });
    await waitFor(() => expect(result.current.isUploading).toBe(false));
    expect(vi.mocked(api.uploadBook).mock.calls.map(([file]) => file.name))
      .toEqual([duplicate.name, retry.name, retry.name, retry.name, retry.name]);
    expect(result.current.uploadResult).toMatchObject({
      added: 1, duplicates: 1, failures: [{ name: empty.name }],
    });
    act(() => result.current.dismissUploadResult());
    expect(result.current.uploadResult).toBeNull();
  });

  it('pauses all queued files until the longest cooldown and recovers concurrency after success', async () => {
    vi.useFakeTimers();
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [] });
    const calls: PromiseWithResolvers<BookUploadResponse>[] = [];
    vi.mocked(api.uploadBook).mockImplementation(() => {
      const request = Promise.withResolvers<BookUploadResponse>();
      calls.push(request);
      return request.promise;
    });
    const { result } = renderHook(() => useShelfData(true));
    const files = Array.from({ length: 7 }, (_, i) => new File(['book'], `${i}.epub`));
    let batch!: Promise<void>;
    await act(async () => { batch = result.current.uploadFiles(files); });
    await act(async () => {
      vi.mocked(api.uploadBook).mock.calls[1][2]?.(2);
      await vi.advanceTimersByTimeAsync(100);
    });
    expect(result.current.uploadProgress?.active[1]).toMatchObject({ name: '1.epub', bytes: 2 });
    await act(async () => {
      calls[0].reject(Object.assign(new ApiError('busy', 429), { retryAfterMs: 5000 }));
      calls[1].reject(Object.assign(new ApiError('busy', 429), { retryAfterMs: 2000 }));
      calls[2].resolve(mockUpload());
      await vi.advanceTimersByTimeAsync(4000);
    });
    expect(calls).toHaveLength(3);
    expect(result.current.uploadProgress).toMatchObject({ current: 1, pause: { seconds: 1 } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(calls).toHaveLength(4);
    expect(result.current.uploadProgress?.active[0]).toMatchObject({ attempt: 2, bytes: 0 });
    await act(async () => { calls[3].resolve(mockUpload()); });
    expect(calls).toHaveLength(6);
    await act(async () => {
      calls[4].resolve(mockUpload());
      calls[5].resolve(mockUpload());
    });
    expect(calls).toHaveLength(9);
    await act(async () => {
      for (const request of calls.slice(6)) request.resolve(mockUpload());
      await batch;
    });
    expect(result.current.uploadResult).toMatchObject({ added: 7, failures: [] });
  });

  it('cancels the countdown without dispatching a retry or the next file', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [] });
    vi.mocked(api.uploadBook).mockRejectedValue(new ApiError('busy', 429));
    const { result } = renderHook(() => useShelfData(true));
    let batch!: Promise<void>;
    await act(async () => {
      batch = result.current.uploadFiles(['a', 'b', 'c', 'd'].map(name => new File([name], name)));
    });
    expect(result.current.uploadProgress?.pause?.seconds).toBe(1);
    await act(async () => {
      result.current.cancelUpload();
      await batch;
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(api.uploadBook).toHaveBeenCalledTimes(3);
    expect(result.current.uploadResult?.cancelled).toBe(true);
  });

  it('loads books when authenticated', async () => {
    const books = [mockBook()];
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: books });
    vi.mocked(api.listProgress).mockResolvedValue([]);

    const { result } = renderHook(() => useShelfData(true));

    // Wait for async load
    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    expect(result.current.books).toHaveLength(1);
    expect(result.current.books[0].title).toBe('Test Book');
    expect(api.listBooksPage).toHaveBeenCalled();
  });

  it('pauses processing polls in the background and refreshes once on return', async () => {
    const pendingBook = mockBook({ processing_state: 'pending' });
    const firstPoll = deferred<Book[]>();
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [pendingBook] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    const getStatus = vi.mocked(api.getBooksStatus)
      .mockReturnValueOnce(firstPoll.promise)
      .mockResolvedValueOnce([{ ...pendingBook, processing_state: 'ready' }]);
    const setTimeout = vi.spyOn(window, 'setTimeout');
    const setVisibility = (state: DocumentVisibilityState) => {
      Object.defineProperty(document, 'visibilityState', { value: state });
      document.dispatchEvent(new Event('visibilitychange'));
    };

    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.books).toEqual([pendingBook]));

    setTimeout.mockClear();
    act(() => setVisibility('hidden'));
    await act(async () => { await vi.advanceTimersByTimeAsync(4_500); });
    expect(getStatus).not.toHaveBeenCalled();
    expect(setTimeout).not.toHaveBeenCalledWith(expect.any(Function), 1_500);

    act(() => setVisibility('visible'));
    expect(getStatus).toHaveBeenCalledExactlyOnceWith([pendingBook.id], expect.any(AbortSignal));

    act(() => {
      setVisibility('hidden');
      setVisibility('visible');
    });
    expect(getStatus).toHaveBeenCalledTimes(1);

    act(() => setVisibility('hidden'));
    await act(async () => { firstPoll.resolve([pendingBook]); });
    expect(setTimeout).not.toHaveBeenCalledWith(expect.any(Function), 1_500);

    await act(async () => setVisibility('visible'));
    expect(result.current.books[0].processing_state).toBe('ready');
    await act(async () => { await vi.advanceTimersByTimeAsync(4_500); });
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it('cancels processing polls when pending books change or the shelf unmounts', async () => {
    const shelvedBook = mockBook({ processing_state: 'pending' });
    const newPendingBook = mockBook({ id: 'new-pending-book', processing_state: 'pending' });
    const firstPoll = deferred<Book[]>();
    const secondPoll = deferred<Book[]>();
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [shelvedBook] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    const getStatus = vi.mocked(api.getBooksStatus)
      .mockReturnValueOnce(firstPoll.promise)
      .mockReturnValueOnce(secondPoll.promise);

    const { result, unmount } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.books).toEqual([shelvedBook]));
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(getStatus).toHaveBeenCalledTimes(1);
    const firstSignal = getStatus.mock.calls[0][1];
    expect(firstSignal?.aborted).toBe(false);

    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [shelvedBook, newPendingBook] });
    act(() => result.current.refreshBooks());
    await waitFor(() => expect(result.current.books).toEqual([shelvedBook, newPendingBook]));
    expect(firstSignal?.aborted).toBe(true);

    await act(async () => { firstPoll.resolve([{ ...shelvedBook, processing_state: 'ready' }]); });
    expect(result.current.books).toEqual([shelvedBook, newPendingBook]);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(getStatus).toHaveBeenLastCalledWith([shelvedBook.id, newPendingBook.id], expect.any(AbortSignal));

    unmount();
    expect(getStatus.mock.lastCall?.[1]?.aborted).toBe(true);
    secondPoll.resolve([]);
  });

  it('removes remotely deleted pending books from shelf, refreshes counts, and stops polling', async () => {
    const deletedPending = mockBook({ id: 'deleted-pending', title: 'Deleted Book', processing_state: 'pending' });
    const readyBook = mockBook({ id: 'ready-book', title: 'Ready Book', processing_state: 'ready' });
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [deletedPending, readyBook] });
    vi.mocked(api.listProgress).mockResolvedValue([
      { book_id: deletedPending.id, user_id: 'user-1', cfi: 'cfi-1', percentage: 15, updated_at: '' },
      { book_id: readyBook.id, user_id: 'user-1', cfi: 'cfi-2', percentage: 60, updated_at: '' },
    ]);
    const refreshedSummary = deferred<BookLibrarySummary>();
    const getSummary = vi.mocked(api.getBookLibrarySummary)
      .mockResolvedValueOnce({ total: 20, uncategorized: 20, categories: {} })
      .mockReturnValueOnce(refreshedSummary.promise);
    const getStatus = vi.mocked(api.getBooksStatus).mockResolvedValue([]);

    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.books).toHaveLength(2));
    expect(result.current.bookCounts.total).toBe(20);
    expect(result.current.progressByBookId[deletedPending.id]).toBe(15);
    expect(getSummary).toHaveBeenCalledTimes(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(getStatus).toHaveBeenCalledExactlyOnceWith([deletedPending.id], expect.any(AbortSignal));
    expect(getStatus.mock.lastCall?.[1]?.aborted).toBe(true);
    expect(result.current.books).toEqual([readyBook]);
    expect(result.current.filteredBooks).toEqual([readyBook]);
    expect(result.current.progressByBookId).toEqual({ [readyBook.id]: 60 });
    expect(getSummary).toHaveBeenCalledTimes(2);
    expect(api.listBooksPage).toHaveBeenCalledTimes(1);

    await act(async () => refreshedSummary.resolve({ total: 19, uncategorized: 19, categories: {} }));
    expect(result.current.bookCounts.total).toBe(19);

    // Polling must stop cleanly once the remotely deleted pending book is removed.
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(getStatus).toHaveBeenCalledTimes(1);
  });

  it('continues polling remaining pending books when one disappears and stops once all settle', async () => {
    const deletedPending = mockBook({ id: 'pending-deleted', processing_state: 'pending' });
    const stillPending = mockBook({ id: 'pending-alive', processing_state: 'pending' });
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [deletedPending, stillPending] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    const getStatus = vi.mocked(api.getBooksStatus)
      .mockResolvedValueOnce([stillPending])
      .mockResolvedValueOnce([{ ...stillPending, processing_state: 'ready', cover_path: 'cover.jpg' }]);

    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.books).toHaveLength(2));
    expect(result.current.bookCounts.total).toBe(2);

    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(getStatus).toHaveBeenNthCalledWith(1, [deletedPending.id, stillPending.id], expect.any(AbortSignal));
    expect(result.current.books).toEqual([stillPending]);
    expect(result.current.bookCounts.total).toBe(1);

    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(getStatus).toHaveBeenNthCalledWith(2, [stillPending.id], expect.any(AbortSignal));
    expect(result.current.books).toEqual([
      { ...stillPending, processing_state: 'ready', cover_path: 'cover.jpg' },
    ]);

    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it('retries polling on transient errors but stops on 401 auth errors', async () => {
    const pendingBook = mockBook({ id: 'pending-err', processing_state: 'pending' });
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [pendingBook] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    const getStatus = vi.mocked(api.getBooksStatus)
      .mockRejectedValueOnce(new Error('network blip'))
      .mockRejectedValueOnce(Object.assign(new Error('unauthorized'), { status: 401 }));

    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.books).toEqual([pendingBook]));

    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(getStatus).toHaveBeenCalledTimes(1);
    expect(result.current.books).toEqual([pendingBook]);

    await act(async () => { await vi.advanceTimersByTimeAsync(1_500); });
    expect(getStatus).toHaveBeenCalledTimes(2);

    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });
    expect(getStatus).toHaveBeenCalledTimes(2);
  });

  it('starts summary alongside the first page without blocking on summary or progress', async () => {
    const page = deferred<Awaited<ReturnType<typeof api.listBooksPage>>>();
    const progress = deferred<Awaited<ReturnType<typeof api.listProgress>>>();
    const summary = deferred<BookLibrarySummary>();
    const getPage = vi.mocked(api.listBooksPage).mockReturnValue(page.promise);
    const getSummary = vi.mocked(api.getBookLibrarySummary).mockReturnValue(summary.promise);
    vi.mocked(api.listProgress).mockReturnValue(progress.promise);

    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(getPage).toHaveBeenCalledTimes(1));
    expect(getSummary).toHaveBeenCalledExactlyOnceWith(getPage.mock.calls[0][3]?.signal);
    expect(api.listProgress).not.toHaveBeenCalled();

    await act(async () => page.resolve({ books: [mockBook()] }));
    expect(result.current.books).toHaveLength(1);
    expect(result.current.isLoadingBooks).toBe(false);
    expect(result.current.progressByBookId).toEqual({});
    expect(result.current.bookCounts.total).toBe(1);

    await act(async () => {
      progress.resolve([{
        book_id: 'book-1', user_id: 'user-1', cfi: 'cfi', percentage: 42, updated_at: '',
      }]);
      summary.resolve({ total: 90, uncategorized: 0, categories: { 科幻: 90 } });
    });
    expect(result.current.progressByBookId['book-1']).toBe(42);
    expect(result.current.bookCounts.total).toBe(90);
  });

  it('cancels first-page progress and summary when the shelf query changes', async () => {
    const oldBook = mockBook({ id: 'old' });
    const newBook = mockBook({ id: 'new' });
    vi.mocked(api.listBooksPage)
      .mockResolvedValueOnce({ books: [oldBook] })
      .mockResolvedValueOnce({ books: [newBook] });
    const oldProgress = deferred<Awaited<ReturnType<typeof api.listProgress>>>();
    const oldSummary = deferred<Awaited<ReturnType<typeof api.getBookLibrarySummary>>>();
    const progress = { book_id: 'new', user_id: 'user-1', cfi: '', percentage: 42, updated_at: '' };
    const listProgress = vi.mocked(api.listProgress)
      .mockReturnValueOnce(oldProgress.promise)
      .mockResolvedValueOnce([progress]);
    const getSummary = vi.mocked(api.getBookLibrarySummary)
      .mockReturnValueOnce(oldSummary.promise)
      .mockResolvedValueOnce({ total: 2, uncategorized: 0, categories: { 科幻: 2 } });

    const { result, unmount } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.books).toEqual([oldBook]));
    const firstSignal = vi.mocked(api.listBooksPage).mock.calls[0][3]?.signal;
    expect(firstSignal?.aborted).toBe(false);
    expect(listProgress.mock.calls[0][0]?.signal).toBe(firstSignal);
    expect(getSummary.mock.calls[0][0]).toBe(firstSignal);

    act(() => result.current.setSelectedCategoryId('科幻'));
    expect(firstSignal?.aborted).toBe(true);
    await waitFor(() => expect(result.current.progressByBookId).toEqual({ new: 42 }));
    const currentSignal = vi.mocked(api.listBooksPage).mock.calls[1][3]?.signal;
    expect(listProgress.mock.calls[1][0]?.signal).toBe(currentSignal);
    expect(getSummary.mock.calls[1][0]).toBe(currentSignal);
    expect(currentSignal?.aborted).toBe(false);

    await act(async () => {
      oldProgress.resolve([{ ...progress, book_id: 'old', percentage: 99 }]);
      oldSummary.resolve({ total: 99, uncategorized: 99, categories: {} });
    });
    expect(result.current.books).toEqual([newBook]);
    expect(result.current.progressByBookId).toEqual({ new: 42 });
    expect(result.current.bookCounts.total).toBe(2);

    unmount();
    expect(currentSignal?.aborted).toBe(true);
  });

  it('filters changed collections and counts tags while the summary is unavailable', async () => {
    const book = mockBook({ series: '银河', tags: ['星际'], processing_state: 'pending' });
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [
      book, { ...book, id: 'other', series: '太阳' }, { ...book, id: 'third', tags: ['旅行'] },
    ], next_cursor: 'more' }).mockRejectedValueOnce(new Error('temporary'));
    vi.mocked(api.listProgress).mockResolvedValue([]);
    const { result } = renderHook(() => useLibraryData(
      true, '', 'series', null, vi.fn(), undefined, false, '银河', '星际',
    ));
    await waitFor(() => expect(result.current.isLoadingBooks).toBe(false));
    act(() => result.current.refreshBooks());
    await waitFor(() => expect(result.current.filteredBooks).toEqual([book]));
    expect(result.current.bookCounts.series).toEqual({ 银河: 2, 太阳: 1 });
    expect(result.current.bookCounts.tags).toEqual({ 星际: 2, 旅行: 1 });
    vi.mocked(api.listBooksPage).mockRejectedValueOnce(new Error('retry later'));
    await act(() => result.current.loadMoreBooks());
    expect(result.current.canAutoLoadMore).toBe(false);
    expect(toast.error).toHaveBeenCalledWith('retry later');
    vi.mocked(api.getBooksStatus)
      .mockResolvedValueOnce([{ ...book, tags: ['星际'] }])
      .mockResolvedValue([{ ...book, tags: ['旅行'] }]);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(result.current.filteredBooks).toHaveLength(0);
  });

  it('requests every page with collections and keeps unseen filters in the summary', async () => {
    const first = mockBook({ id: 'a', series: '银河', tags: ['太空'], category: '科幻' });
    const next = { ...first, id: 'b' };
    vi.mocked(api.listBooksPage)
      .mockResolvedValueOnce({ books: [first], next_cursor: 'anchor' })
      .mockResolvedValueOnce({ books: [next] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.getBookLibrarySummary).mockResolvedValue({
      total: 200, uncategorized: 0, categories: { 科幻: 200 },
      series: { 银河: 2, 远方: 1 }, tags: { 太空: 3, 未来: 20 },
    });
    const { result } = renderHook(() => useLibraryData(
      true, '星', 'series', '科幻', vi.fn(), undefined, false, '银河', '太空',
    ));
    await waitFor(() => expect(result.current.hasMoreBooks).toBe(true));
    await act(() => result.current.loadMoreBooks());
    expect(result.current.filteredBooks).toEqual([first, next]);
    expect(result.current.bookCounts.tags?.未来).toBe(20);
    expect(result.current.bookCounts.series?.远方).toBe(1);
    expect(api.getBookLibrarySummary).toHaveBeenCalledTimes(1);
    expect(api.listBooksPage).toHaveBeenLastCalledWith('anchor', 50, 'series', {
      category: '科幻', query: '星', series: '银河', tag: '太空', signal: expect.any(AbortSignal),
    });
  });

  it('keeps pages and advances past a removed favorite or manual completion', async () => {
    const finished = (id: string) => mockBook({
      id, category: '科幻', reading_status: 'finished', favorite: true,
    });
    const first = finished('a');
    const second = finished('b');
    const pages = vi.mocked(api.listBooksPage)
      .mockResolvedValueOnce({ books: [first], next_cursor: 'after-a' })
      .mockResolvedValueOnce({ books: [second], next_cursor: 'after-b' })
      .mockResolvedValueOnce({ books: [finished('c')] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.getBookLibrarySummary).mockResolvedValue({
      total: 99, categories: { 科幻: 99 }, uncategorized: 0,
    });
    const { result } = renderHook(() =>
      useLibraryData(true, '三体', 'recent_added', '科幻', vi.fn(), 'finished', true));
    await waitFor(() => expect(result.current.filteredBooks).toEqual([first]));
    await act(() => result.current.loadMoreBooks());
    act(() => result.current.handleStatusUpdate({ ...second, favorite: false }, false));
    expect(result.current.filteredBooks).toEqual([first]);
    expect(result.current.hasMoreBooks).toBe(true);
    act(() => result.current.handleStatusUpdate({ ...first, reading_status: undefined }, true));
    await waitFor(() => expect(result.current.filteredBooks).toEqual([finished('c')]));
    expect(result.current.bookCounts.total).toBe(99);
    expect(result.current.hasMoreBooks).toBe(false);
    expect(pages.mock.calls.map(([cursor]) => cursor)).toEqual([undefined, 'after-a', 'after-b']);
    expect(pages).toHaveBeenLastCalledWith('after-b', 50, 'recent_added', expect.objectContaining({
      readingStatus: 'finished', favorite: true, query: '三体', category: '科幻',
    }));
  });

  it('drops an obsolete page when switching status and favorites during pagination', async () => {
    const oldPage = deferred<{ books: Book[] }>();
    const pages = vi.mocked(api.listBooksPage)
      .mockResolvedValueOnce({ books: [mockBook({ id: 'a', favorite: true })], next_cursor: 'old' })
      .mockReturnValueOnce(oldPage.promise)
      .mockResolvedValueOnce({ books: [mockBook({ id: 'new', reading_status: 'reading' })] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    const { result, rerender } = renderHook(({ favorite }) =>
      useLibraryData(true, '', 'recent_read', null, vi.fn(), favorite ? 'unread' : 'reading', favorite),
    { initialProps: { favorite: true } });
    await waitFor(() => expect(result.current.hasMoreBooks).toBe(true));
    act(() => { void result.current.loadMoreBooks(); });
    rerender({ favorite: false });
    expect(pages.mock.calls[1][3]?.signal?.aborted).toBe(true);
    await waitFor(() => expect(result.current.filteredBooks[0]?.id).toBe('new'));
    await act(async () => oldPage.resolve({ books: [mockBook({ id: 'obsolete' })] }));
    expect(result.current.books.map(({ id }) => id)).toEqual(['new']);
    expect(pages).toHaveBeenLastCalledWith(undefined, 50, 'recent_read', {
      readingStatus: 'reading', signal: expect.any(AbortSignal),
    });
  });

  it('requests an unloaded category from the server with its own cursor', async () => {
    vi.mocked(api.listBooksPage)
      .mockResolvedValueOnce({ books: [mockBook({ id: 'other', category: '其他' })] })
      .mockResolvedValueOnce({
        books: [mockBook({ id: 'remote', category: '科幻' })], next_cursor: 'remote',
      })
      .mockResolvedValueOnce({ books: [mockBook({ id: 'remote-2', category: '科幻' })] });
    vi.mocked(api.getBookLibrarySummary).mockResolvedValue({
      total: 101, uncategorized: 0, categories: { 其他: 99, 科幻: 2 },
    });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.isLoadingBooks).toBe(false));

    act(() => result.current.setSelectedCategoryId('科幻'));
    await waitFor(() => {
      expect(result.current.filteredBooks.map((book) => book.id)).toEqual(['remote']);
    });
    expect(api.listBooksPage).toHaveBeenLastCalledWith(
      undefined, 50, 'recent_read', expect.objectContaining({ category: '科幻' })
    );
    await act(async () => result.current.loadMoreBooks());
    expect(result.current.filteredBooks.map((book) => book.id)).toEqual(['remote', 'remote-2']);
    expect(api.listBooksPage).toHaveBeenLastCalledWith(
      'remote', 50, 'recent_read', expect.objectContaining({ category: '科幻' })
    );
  });

  it('keeps pagination moving and cancels progress for all obsolete pages', async () => {
    const pages = vi.mocked(api.listBooksPage)
      .mockResolvedValueOnce({ books: [mockBook({ id: 'first' })], next_cursor: 'first' })
      .mockResolvedValueOnce({ books: [mockBook({ id: 'second' })], next_cursor: 'second' })
      .mockResolvedValueOnce({ books: [mockBook({ id: 'third' })] })
      .mockResolvedValueOnce({
        books: [mockBook({ id: 'replacement', category: '科幻' })], next_cursor: 'replacement',
      })
      .mockResolvedValueOnce({ books: [mockBook({ id: 'new-page', category: '科幻' })] });
    const secondProgress = deferred<Awaited<ReturnType<typeof api.listProgress>>>();
    const thirdProgress = deferred<Awaited<ReturnType<typeof api.listProgress>>>();
    const progress = { book_id: 'new-page', user_id: 'user-1', cfi: '', percentage: 42, updated_at: '' };
    const listProgress = vi.mocked(api.listProgress)
      .mockResolvedValue([])
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(secondProgress.promise)
      .mockReturnValueOnce(thirdProgress.promise)
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([progress]);

    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.isLoadingBooks).toBe(false));
    await act(() => result.current.loadMoreBooks());
    expect(result.current.isLoadingMoreBooks).toBe(false);
    const secondSignal = listProgress.mock.calls[1][0]?.signal;
    expect(secondSignal).toBe(pages.mock.calls[1][3]?.signal);

    await act(() => result.current.loadMoreBooks());
    expect(result.current.books.map((book) => book.id)).toEqual(['first', 'second', 'third']);
    expect(result.current.isLoadingMoreBooks).toBe(false);
    const thirdSignal = listProgress.mock.calls[2][0]?.signal;
    expect(thirdSignal).toBe(pages.mock.calls[2][3]?.signal);
    expect(secondSignal?.aborted).toBe(false);
    expect(thirdSignal?.aborted).toBe(false);

    act(() => result.current.setSelectedCategoryId('科幻'));
    expect(secondSignal?.aborted).toBe(true);
    expect(thirdSignal?.aborted).toBe(true);
    await waitFor(() => expect(result.current.books.map((book) => book.id)).toEqual(['replacement']));
    await act(() => result.current.loadMoreBooks());
    const newSignal = listProgress.mock.calls[4][0]?.signal;
    expect(newSignal).toBe(pages.mock.calls[4][3]?.signal);
    expect(newSignal?.aborted).toBe(false);

    await act(async () => {
      secondProgress.resolve([{ ...progress, book_id: 'second' }]);
      thirdProgress.resolve([{ ...progress, book_id: 'third' }]);
    });
    expect(result.current.progressByBookId).toEqual({ 'new-page': 42 });
  });

  it.each([500, 2000, 10000])('resumes book %i with fresh order and progress', async depth => {
    const books = Array.from({ length: depth + 100 }, (_, i) => mockBook({ id: String(i + 1) }));
    const cursors = new Map<string, string>();
    for (let i = 50; i <= depth; i += 50) cursors.set(String(i), `after-${i}`);
    const card = document.createElement('div');
    card.dataset.shelfItem = String(depth - 1);
    card.dataset.shelfIndex = String(depth - 2);
    card.getBoundingClientRect = () => new DOMRect(0, 100, 80, 120);
    document.body.append(card);
    vi.stubGlobal('scrollY', 5000);
    const original = history.state;
    try {
      rememberShelfPosition(String(depth), true, {
        query: JSON.stringify(['recent_read', {}]), books, cursors,
      });
      const position = readShelfPosition();
      const updated = { ...books[depth - 1], last_read_at: '2026-01-01' };
      const order = [updated, ...books.filter(book => book.id !== updated.id)];
      order[depth - 1] = { ...order[depth - 1], title: 'Fresh neighbour' };
      order[105] = { ...order[105], title: 'Changed upstream' };
      const pages = vi.mocked(api.listBooksPage).mockImplementation(async (cursor, limit = 50) => {
        const start = cursor ? order.findIndex(book => `after-${book.id}` === cursor) + 1 : 0;
        const items = order.slice(start, start + limit);
        return { books: items, next_cursor: `after-${items.at(-1)?.id}` };
      });
      const progress = vi.mocked(api.listProgress).mockImplementation(async ({ bookIds } = {}) =>
        bookIds?.includes(updated.id) ? [{
          book_id: updated.id, percentage: 78, cfi: '', updated_at: '', user_id: 'u',
        }] : []);
      const { result } = renderHook(() => useLibraryData(
        true, '', 'recent_read', null, vi.fn(), undefined, false, '', '', position,
      ));
      await waitFor(() => expect(result.current.isLoadingBooks).toBe(false));
      expect(pages.mock.calls.map(([cursor]) => cursor)).toEqual([undefined, `after-${depth - 50}`]);
      expect(result.current.books[0]).toEqual(updated);
      expect(result.current.books[depth - 1].title).toBe('Fresh neighbour');
      expect(result.current.progressByBookId[updated.id]).toBe(78);
      expect(progress.mock.calls.every(([options]) => (options?.bookIds?.length ?? 0) <= 100)).toBe(true);
      pages.mockRejectedValueOnce(new Error('temporary'));
      await act(async () => { result.current.refreshVisibleBooks(104, 110); });
      expect(result.current.books[105].title).not.toBe('Changed upstream');
      await act(async () => { result.current.refreshVisibleBooks(104, 110); });
      expect(result.current.books[105].title).toBe('Changed upstream');
      await act(() => result.current.loadMoreBooks());
      expect(result.current.books.map(book => book.id)).toEqual(order.map(book => book.id));
      result.current.rememberPosition(updated.id);
      if (depth === 500) {
        pages.mockResolvedValueOnce({ books: [] });
        await act(async () => { result.current.refreshVisibleBooks(205, 206); });
        await waitFor(() => expect(result.current.books).toHaveLength(50));
      }
    } finally {
      card.remove();
      history.replaceState(original, '');
      vi.unstubAllGlobals();
    }
  });

  it('keeps one up-to-date card when pages overlap and resets the index on refresh', async () => {
    const initial = mockBook();
    const updated = { ...initial, title: 'Revised' };
    const second = mockBook({ id: '2' });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.listBooksPage)
      .mockResolvedValueOnce({ books: [initial], next_cursor: 'first' })
      .mockResolvedValueOnce({ books: [updated, second, second] })
      .mockResolvedValueOnce({ books: [second], next_cursor: 'second' })
      .mockResolvedValueOnce({ books: [updated] });
    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.hasMoreBooks).toBe(true));
    await act(() => result.current.loadMoreBooks());
    expect(result.current.books).toEqual([updated, second]);
    act(() => result.current.refreshBooks());
    await waitFor(() => expect(result.current.books).toEqual([second]));
    await act(() => result.current.loadMoreBooks());
    expect(result.current.books).toEqual([second, updated]);
  });

  it('loads subsequent cursor pages only when requested', async () => {
    vi.mocked(api.listBooksPage)
      .mockResolvedValueOnce({ books: [mockBook({ id: 'first' })], next_cursor: 'first' })
      .mockResolvedValueOnce({ books: [mockBook({ id: 'second' })] });
    vi.mocked(api.listProgress).mockResolvedValue([]);

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });
    expect(result.current.books.map((book) => book.id)).toEqual(['first']);

    await act(async () => {
      await result.current.loadMoreBooks();
    });
    await waitFor(() => {
      expect(result.current.books.map((book) => book.id)).toEqual(['first', 'second']);
    });

    expect(api.listBooksPage).toHaveBeenNthCalledWith(1, undefined, 50, 'recent_read',
      expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(api.listBooksPage).toHaveBeenNthCalledWith(2, 'first', 50, 'recent_read',
      expect.objectContaining({ signal: expect.any(AbortSignal) }));
    expect(api.listProgress).toHaveBeenNthCalledWith(1, {
      bookIds: ['first'], signal: vi.mocked(api.listBooksPage).mock.calls[0][3]?.signal,
    });
    expect(api.listProgress).toHaveBeenNthCalledWith(2, {
      bookIds: ['second'], signal: vi.mocked(api.listBooksPage).mock.calls[1][3]?.signal,
    });
  });

  it('does not load books when not authenticated', async () => {
    const { result } = renderHook(() => useShelfData(false));

    // Give time for potential load
    await vi.advanceTimersByTimeAsync(100);

    expect(result.current.isLoadingBooks).toBe(true);
    expect(api.listBooksPage).not.toHaveBeenCalled();
  });

  it('filters books by category', async () => {
    const books = [
      mockBook({ id: '1', title: 'SciFi Book', category: '科幻' }),
      mockBook({ id: '2', title: 'Fantasy Book', category: '奇幻' }),
      mockBook({ id: '3', title: 'No Category' }),
    ];
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: books });
    vi.mocked(api.listProgress).mockResolvedValue([]);

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    // Select category
    act(() => {
      result.current.setSelectedCategoryId('科幻');
    });

    expect(result.current.filteredBooks).toHaveLength(1);
    expect(result.current.filteredBooks[0].title).toBe('SciFi Book');
  });

  it('filters uncategorized books', async () => {
    const books = [
      mockBook({ id: '1', title: 'Categorized', category: '科幻' }),
      mockBook({ id: '2', title: 'No Category' }),
    ];
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: books });
    vi.mocked(api.listProgress).mockResolvedValue([]);

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    act(() => {
      result.current.setSelectedCategoryId(UNCATEGORIZED_FILTER_ID);
    });

    expect(result.current.filteredBooks).toHaveLength(1);
    expect(result.current.filteredBooks[0].title).toBe('No Category');
  });

  it('derives categories from books', async () => {
    const books = [
      mockBook({ id: '1', category: '科幻' }),
      mockBook({ id: '2', category: '奇幻' }),
      mockBook({ id: '3', category: '科幻' }), // duplicate
    ];
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: books });
    vi.mocked(api.listProgress).mockResolvedValue([]);

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    expect(result.current.categories).toEqual(['科幻', '奇幻']);
  });

  it('computes book counts per category', async () => {
    const books = [
      mockBook({ id: '1', category: '科幻' }),
      mockBook({ id: '2', category: '科幻' }),
      mockBook({ id: '3', category: '奇幻' }),
      mockBook({ id: '4' }), // uncategorized
    ];
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: books });
    vi.mocked(api.listProgress).mockResolvedValue([]);

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    expect(result.current.bookCounts.total).toBe(4);
    expect(result.current.bookCounts.categories['科幻']).toBe(2);
    expect(result.current.bookCounts.categories['奇幻']).toBe(1);
    expect(result.current.bookCounts.uncategorized).toBe(1);
  });

  it('preserves the server-provided recent-read order despite a saved sort preference', async () => {
    localStorage.setItem('z-reader-shelf-sort', JSON.stringify('title'));
    const books = [
      mockBook({ id: '1', title: 'Old', last_read_at: '2023-01-01', created_at: '2023-01-01' }),
      mockBook({ id: '2', title: 'Recent', last_read_at: '2024-01-01', created_at: '2023-01-01' }),
    ];
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: books });
    vi.mocked(api.listProgress).mockResolvedValue([]);

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    expect(api.listBooksPage).toHaveBeenCalledWith(
      undefined, 50, 'recent_read', expect.objectContaining({ signal: expect.any(AbortSignal) })
    );
    expect(result.current.filteredBooks.map((book) => book.title)).toEqual(['Old', 'Recent']);
  });

  it('handles upload success', async () => {
    vi.mocked(api.listBooksPage)
      .mockResolvedValueOnce({ books: [] })
      .mockResolvedValue({ books: [mockBook({ id: 'new-book' })] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.uploadBook).mockResolvedValue(mockUpload({ id: 'new-book' }));

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    const fakeFile = new File(['test'], 'test.epub', { type: 'application/epub+zip' });
    const fakeEvent = { target: { files: [fakeFile], value: '' } } as unknown as React.ChangeEvent<HTMLInputElement>;

    await act(async () => {
      await result.current.handleUpload(fakeEvent);
    });

    await waitFor(() => expect(result.current.books).toHaveLength(1));
    expect(api.uploadBook).toHaveBeenCalledWith(fakeFile, expect.any(AbortSignal), expect.any(Function));
  });

  it('refreshes the current category after a pending upload', async () => {
    const oldBook = mockBook({ id: 'old-book', title: '新书一', category: '科幻' });
    const newBook = mockBook({ id: 'new-book', title: '新书二', category: '科幻' });
    const upload = deferred<BookUploadResponse>();
    let uploaded = false;
    vi.mocked(api.uploadBook).mockReturnValue(upload.promise);
    vi.mocked(api.listBooksPage).mockImplementation(async (_cursor, _limit, sort, options) => ({
      books: sort === 'recent_read' && options?.category === '科幻' && uploaded
        ? [newBook, oldBook]
        : [oldBook],
    }));
    vi.mocked(api.getBookLibrarySummary).mockResolvedValue({
      total: 1, uncategorized: 0, categories: { 科幻: 1 },
    });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.books).toEqual([oldBook]));
    const fakeFile = new File(['test'], 'test.epub', { type: 'application/epub+zip' });
    let uploadPromise!: Promise<void>;
    act(() => { uploadPromise = result.current.uploadFiles([fakeFile]); });

    act(() => result.current.setSelectedCategoryId('科幻'));
    await waitFor(() => expect(result.current.filteredBooks).toEqual([oldBook]));

    await act(async () => {
      uploaded = true;
      upload.resolve({ book: newBook, duplicate: false });
      await uploadPromise;
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(300); });
    expect(api.listBooksPage).toHaveBeenCalledTimes(3);
    expect(api.listBooksPage).toHaveBeenLastCalledWith(
      undefined, 50, 'recent_read', expect.objectContaining({ category: '科幻' }),
    );
    expect(result.current.filteredBooks).toEqual([newBook, oldBook]);
    expect(result.current.hasMoreBooks).toBe(false);
  });

  it('does not reparse uploaded books or upload covers from the client', async () => {
    vi.mocked(api.listBooksPage)
      .mockResolvedValueOnce({ books: [] })
      .mockResolvedValue({ books: [mockBook({ id: 'new-book', cover_path: 'new-book.cover.jpg' })] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.uploadBook).mockResolvedValue(mockUpload({ id: 'new-book' }));

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    const fakeFile = new File(['test'], 'test.epub', { type: 'application/epub+zip' });
    const fakeEvent = { target: { files: [fakeFile], value: '' } } as unknown as React.ChangeEvent<HTMLInputElement>;

    await act(async () => {
      await result.current.handleUpload(fakeEvent);
    });

    expect(api.updateBook).not.toHaveBeenCalled();
    expect(api.uploadCover).not.toHaveBeenCalled();
  });

  it('uploads multiple supported files', async () => {
    vi.mocked(api.listBooksPage)
      .mockResolvedValueOnce({ books: [] })
      .mockResolvedValue({ books: [mockBook({ id: 'book-a' }), mockBook({ id: 'book-b' })] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.uploadBook)
      .mockResolvedValueOnce(mockUpload({ id: 'book-a', title: 'Book A' }))
      .mockResolvedValueOnce(mockUpload({ id: 'book-b', title: 'Book B' }));

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    const firstFile = new File(['a'], 'a.epub', { type: 'application/epub+zip' });
    const secondFile = new File(['b'], 'b.pdf', { type: 'application/pdf' });

    await act(async () => {
      await result.current.uploadFiles([firstFile, secondFile]);
    });

    expect(api.uploadBook).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(result.current.books).toHaveLength(2));
  });

  it('clears the file picker immediately and reconciles unconfirmed uploads once', async () => {
    const held = deferred<BookUploadResponse>();
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.uploadBook).mockReturnValue(held.promise);
    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.isLoadingBooks).toBe(false));
    const file = new File(['book'], 'book.epub');
    const target = { files: [file], value: file.name };
    const event = { target } as unknown as React.ChangeEvent<HTMLInputElement>;
    await act(async () => {
      const upload = result.current.handleUpload(event);
      expect(target.value).toBe('');
      held.reject(new ApiError('invalid confirmation', 201));
      await upload;
    });
    await waitFor(() => expect(api.listBooksPage).toHaveBeenCalledTimes(2));
    expect(result.current.uploadResult?.added).toBe(0);
    expect(result.current.uploadResult?.failures[0].retryFile).toBeUndefined();
    expect(api.uploadBook).toHaveBeenCalledOnce();
  });

  it('handles upload error', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.uploadBook).mockRejectedValue(new Error('Upload failed'));

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    const fakeFile = new File(['test'], 'test.epub', { type: 'application/epub+zip' });
    const fakeEvent = { target: { files: [fakeFile], value: '' } } as unknown as React.ChangeEvent<HTMLInputElement>;

    await act(async () => {
      const batch = result.current.handleUpload(fakeEvent);
      await vi.advanceTimersByTimeAsync(3000);
      await batch;
    });

    expect(api.uploadBook).toHaveBeenCalledTimes(3);
    expect(result.current.uploadResult?.failures).toEqual([
      { name: 'test.epub', reason: 'Upload failed', retryFile: fakeFile, attempts: 3 },
    ]);
    await waitFor(() => expect(api.listBooksPage).toHaveBeenCalledTimes(2));
    expect(result.current.isUploading).toBe(false);
  });

  it('passes unsupported upload formats to the API for backend validation', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.uploadBook).mockRejectedValue(new ApiError('支持的格式：EPUB、MOBI、AZW3、PDF', 400));

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    const fakeFile = new File(['test'], 'notes.txt', { type: 'text/plain' });

    await act(async () => {
      await result.current.uploadFiles([fakeFile]);
    });

    expect(api.uploadBook).toHaveBeenCalledWith(fakeFile, expect.any(AbortSignal), expect.any(Function));
    expect(result.current.uploadResult?.failures).toEqual([
      { name: 'notes.txt', reason: '支持的格式：EPUB、MOBI、AZW3、PDF', status: 400, attempts: 1 },
    ]);
    expect(api.listBooksPage).toHaveBeenCalledOnce();
    expect(result.current.isUploading).toBe(false);
  });

  it('uploads epub files when the filename is unusual', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.uploadBook).mockResolvedValue(mockUpload({ id: 'epub-by-mime' }));

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    const fakeFile = new File(['book'], 'download', { type: 'application/epub+zip' });

    await act(async () => {
      await result.current.uploadFiles([fakeFile]);
    });

    expect(api.uploadBook).toHaveBeenCalledWith(fakeFile, expect.any(AbortSignal), expect.any(Function));
  });

  it('uploads every selected file and lets the backend reject unsupported files', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.uploadBook)
      .mockResolvedValueOnce(mockUpload({ id: 'supported' }))
      .mockRejectedValueOnce(new ApiError('支持的格式：EPUB、MOBI、AZW3、PDF', 400));

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    const supportedFile = new File(['book'], 'book.azw3', { type: 'application/octet-stream' });
    const unsupportedFile = new File(['notes'], 'notes.txt', { type: 'text/plain' });

    await act(async () => {
      await result.current.uploadFiles([supportedFile, unsupportedFile]);
    });

    expect(api.uploadBook).toHaveBeenCalledTimes(2);
    expect(vi.mocked(api.uploadBook).mock.calls.map(([file]) => file)).toEqual([supportedFile, unsupportedFile]);
  });

  it('prevents a second batch while the first is still uploading', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [] });
    const held = deferred<BookUploadResponse>();
    vi.mocked(api.uploadBook).mockReturnValue(held.promise);
    const { result } = renderHook(() => useShelfData(true));
    const first = new File(['first'], 'first.epub');
    const second = new File(['second'], 'second.epub');

    await act(async () => {
      const uploading = result.current.uploadFiles([first]);
      await result.current.uploadFiles([second]);
      held.resolve(mockUpload());
      await uploading;
    });

    expect(api.uploadBook).toHaveBeenCalledExactlyOnceWith(first, expect.any(AbortSignal), expect.any(Function));
    expect(result.current.uploadResult?.added).toBe(1);
  });

  it('clears private results and stops queued files when the session closes', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    const held = deferred<BookUploadResponse>();
    vi.mocked(api.uploadBook).mockReturnValue(held.promise);
    const { result, rerender } = renderHook(({ authenticated }) => useShelfData(authenticated), {
      initialProps: { authenticated: true },
    });
    await waitFor(() => expect(result.current.isLoadingBooks).toBe(false));
    const files = ['a', 'b', 'c', 'd'].map((name) => new File([name], `${name}.epub`));
    let active!: Promise<void>;
    act(() => { active = result.current.uploadFiles(files); });
    expect(api.uploadBook).toHaveBeenCalledTimes(3);

    rerender({ authenticated: false });
    await act(async () => {
      held.resolve(mockUpload());
      await active;
    });
    expect(api.uploadBook).toHaveBeenCalledTimes(3);
    expect(result.current.uploadResult).toBeNull();
    expect(result.current.isUploading).toBe(false);
  });

  it('handles delete success', async () => {
    const book = mockBook();
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [book] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.deleteBooks).mockResolvedValue({ deleted_ids: ['book-1', 'book-2'] });

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    expect(result.current.books).toHaveLength(1);

    await act(async () => {
      await result.current.handleDelete('book-1');
    });

    expect(result.current.books).toHaveLength(0);
    expect(api.deleteBook).toHaveBeenCalledWith('book-1');
    expect(removeOfflineBook).toHaveBeenCalledWith('book-1');
  });

  it('completes delete even if lazy offline book cleanup throws synchronously', async () => {
    const book = mockBook();
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [book] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(removeOfflineBook).mockImplementationOnce(() => {
      throw new Error('storage blocked');
    });

    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    await act(async () => {
      await result.current.handleDelete('book-1');
    });

    expect(result.current.books).toHaveLength(0);
    expect(toast.success).toHaveBeenCalledWith('图书已删除');
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('handles batch delete success', async () => {
    const books = [
      mockBook({ id: 'book-1', title: 'One' }),
      mockBook({ id: 'book-2', title: 'Two' }),
      mockBook({ id: 'book-3', title: 'Three' }),
    ];
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: books });
    vi.mocked(api.listProgress).mockResolvedValue([
      { book_id: 'book-1', user_id: 'u1', cfi: 'cfi-1', percentage: 10, updated_at: '' },
      { book_id: 'book-2', user_id: 'u1', cfi: 'cfi-2', percentage: 20, updated_at: '' },
    ]);
    vi.mocked(api.deleteBooks).mockResolvedValue({ deleted_ids: ['book-1', 'book-2'] });

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    await act(async () => {
      await result.current.handleDeleteMany(['book-1', 'book-2']);
    });

    expect(result.current.books.map((book) => book.id)).toEqual(['book-3']);
    expect(result.current.progressByBookId).toEqual({});
    expect(api.deleteBooks).toHaveBeenCalledWith(['book-1', 'book-2']);
    expect(vi.mocked(removeOfflineBook).mock.calls).toEqual([['book-1'], ['book-2']]);
  });

  it('keeps books after batch delete failure', async () => {
    const books = [
      mockBook({ id: 'book-1', title: 'One' }),
      mockBook({ id: 'book-2', title: 'Two' }),
    ];
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: books });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.deleteBooks).mockRejectedValue(new Error('Delete failed'));

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    const batchResult = await act(async () => {
      return result.current.handleDeleteMany(['book-1', 'book-2']);
    });

    expect(batchResult).toEqual({ successCount: 0, failedCount: 2 });
    expect(result.current.books.map((book) => book.id)).toEqual(['book-1', 'book-2']);
    expect(removeOfflineBook).not.toHaveBeenCalled();
  });

  it('updates categories for multiple books', async () => {
    const books = [
      mockBook({ id: 'book-1', title: 'One' }),
      mockBook({ id: 'book-2', title: 'Two' }),
    ];
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: books });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.updateBooksCategory).mockResolvedValue({
      books: [
        mockBook({ id: 'book-1', title: 'One', category: '科幻' }),
        mockBook({ id: 'book-2', title: 'Two', category: '科幻' }),
      ],
    });

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    const updateResult = await act(async () => {
      return result.current.handleUpdateCategoryMany(['book-1', 'book-2'], '科幻');
    });

    expect(updateResult).toEqual({ successCount: 2, failedCount: 0 });
    expect(result.current.books.every((book) => book.category === '科幻')).toBe(true);
    expect(api.updateBooksCategory).toHaveBeenCalledWith(['book-1', 'book-2'], '科幻');
  });

  it('rejects too long batch category names', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [mockBook()] });
    vi.mocked(api.listProgress).mockResolvedValue([]);

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    const updateResult = await act(async () => {
      return result.current.handleUpdateCategoryMany(['book-1'], 'x'.repeat(51));
    });

    expect(updateResult).toEqual({ successCount: 0, failedCount: 1 });
    expect(api.updateBooksCategory).not.toHaveBeenCalled();
  });

  it('renames a category and keeps selected category in sync', async () => {
    const books = [
      mockBook({ id: 'book-1', title: 'One', category: '旧分类' }),
      mockBook({ id: 'book-2', title: 'Two', category: '旧分类' }),
      mockBook({ id: 'book-3', title: 'Three', category: '其他' }),
    ];
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: books });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.renameBookCategory).mockImplementation(async () => {
      vi.mocked(api.listBooksPage).mockResolvedValue({ books: [
        mockBook({ id: 'book-1', title: 'One', category: '新分类' }),
        mockBook({ id: 'book-2', title: 'Two', category: '新分类' }),
      ] });
      return { updated_ids: ['book-1', 'book-2'] };
    });

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    act(() => {
      result.current.setSelectedCategoryId('旧分类');
    });

    await act(async () => {
      await result.current.handleRenameCategory('旧分类', '新分类');
    });

    expect(api.renameBookCategory).toHaveBeenCalledWith('旧分类', '新分类');
    expect(result.current.selectedCategoryId).toBe('新分类');
    expect(result.current.books.filter((book) => book.category === '新分类')).toHaveLength(2);
  });

  it('clears selected category after clearing it from category manager', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [
      mockBook({ id: 'book-1', category: '旧分类' }),
    ] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.renameBookCategory).mockResolvedValue({ updated_ids: ['book-1'] });

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    act(() => {
      result.current.setSelectedCategoryId('旧分类');
    });

    await act(async () => {
      await result.current.handleRenameCategory('旧分类', null);
    });

    expect(result.current.selectedCategoryId).toBeNull();
  });

  it('handles delete error', async () => {
    const book = mockBook();
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [book] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.deleteBook).mockRejectedValue(new Error('Delete failed'));

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    await act(async () => {
      await result.current.handleDelete('book-1');
    });

    // Book should still be there
    expect(result.current.books).toHaveLength(1);
    expect(result.current.deletingId).toBeNull();
  });

  it('tracks uploading state', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    // Make upload take some "time"
    vi.mocked(api.uploadBook).mockImplementation(async () => {
      return mockUpload({ id: 'new' });
    });

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    const fakeFile = new File(['test'], 'test.epub', { type: 'application/epub+zip' });
    const fakeEvent = { target: { files: [fakeFile], value: '' } } as unknown as React.ChangeEvent<HTMLInputElement>;

    // Start upload
    const uploadPromise = act(async () => {
      await result.current.handleUpload(fakeEvent);
    });

    // isUploading should be true during upload
    expect(result.current.isUploading).toBe(false); // After await it completes

    await uploadPromise;
  });

  it('formats file sizes correctly', async () => {
    const { result } = renderHook(() => useShelfData(true));

    expect(result.current.formatFileSize(0)).toBe('0 B');
    expect(result.current.formatFileSize(Number.NaN)).toBe('0 B');
    expect(result.current.formatFileSize(500)).toBe('500 B');
    expect(result.current.formatFileSize(1500)).toBe('1.5K');
    expect(result.current.formatFileSize(1500000)).toBe('1.4M');
    expect(result.current.formatFileSize(2 * 1024 * 1024 * 1024)).toBe('2.00G');
  });

  it('loads progress data and maps by book ID', async () => {
    const books = [mockBook()];
    const progress = [
      { book_id: 'book-1', user_id: 'u1', cfi: 'epubcfi(/6/2)', percentage: 45, updated_at: '' },
    ];
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: books });
    vi.mocked(api.listProgress).mockResolvedValue(progress);

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    expect(result.current.progressByBookId['book-1']).toBe(45);
  });

  it('handles progress load failure gracefully', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [mockBook()] });
    vi.mocked(api.listProgress).mockRejectedValue(new Error('Progress API down'));

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    // Books should still load
    expect(result.current.books).toHaveLength(1);
    expect(result.current.progressByBookId).toEqual({});
  });

  it('exposes load error when books fail to load', async () => {
    vi.mocked(api.listBooksPage).mockRejectedValue(new Error('Backend unavailable'));
    vi.mocked(api.listProgress).mockResolvedValue([]);

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    expect(result.current.books).toHaveLength(0);
    expect(result.current.loadError).toBe('Backend unavailable');
  });

  it('keeps a selected category when an incomplete page cannot prove its removal', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.isLoadingBooks).toBe(false));
    act(() => result.current.setSelectedCategoryId('远端分类'));
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(result.current.selectedCategoryId).toBe('远端分类');
  });

  it('clears selected category when it no longer exists', async () => {
    const books = [mockBook({ id: '1', category: '科幻' })];
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: books });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.getBookLibrarySummary).mockResolvedValue({
      total: 1, uncategorized: 0, categories: { 科幻: 1 },
    });

    const { result } = renderHook(() => useShelfData(true));

    await waitFor(() => {
      expect(result.current.isLoadingBooks).toBe(false);
    });

    act(() => {
      result.current.setSelectedCategoryId('科幻');
    });
    expect(result.current.selectedCategoryId).toBe('科幻');

    // Change books to different category
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [mockBook({ id: '1', category: '奇幻' })] });
    vi.mocked(api.getBookLibrarySummary).mockResolvedValue({
      total: 1, uncategorized: 0, categories: { 奇幻: 1 },
    });

    act(() => result.current.refreshBooks());

    // Category should be cleared since 科幻 no longer exists
    await waitFor(() => expect(result.current.selectedCategoryId).toBeNull());
  });

  it('renames all category books even when none are in the selected page', async () => {
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [mockBook({ category: 'A' })] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.getBookLibrarySummary).mockResolvedValue({
      total: 71, uncategorized: 0, categories: { A: 1, B: 70 },
    });
    const ids = Array.from({ length: 70 }, (_, i) => `remote-${i}`);
    vi.mocked(api.renameBookCategory).mockResolvedValue({ updated_ids: ids });
    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.isLoadingBooks).toBe(false));
    act(() => result.current.setSelectedCategoryId('A'));
    let renamed;
    await act(async () => { renamed = await result.current.handleRenameCategory('B', 'C'); });
    expect(api.renameBookCategory).toHaveBeenCalledWith('B', 'C');
    expect(renamed).toEqual({ successCount: 70, failedCount: 0 });
    expect(result.current.selectedCategoryId).toBe('A');
  });

  it('requests a fresh summary after deletion without waiting for the pre-delete summary', async () => {
    const oldSummary = deferred<BookLibrarySummary>();
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [mockBook()] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.deleteBook).mockResolvedValue(undefined);
    const getSummary = vi.mocked(api.getBookLibrarySummary)
      .mockReturnValueOnce(oldSummary.promise)
      .mockResolvedValueOnce({ total: 19, uncategorized: 19, categories: {} });
    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.isLoadingBooks).toBe(false));
    expect(getSummary).toHaveBeenCalledTimes(1);
    await act(async () => { await result.current.handleDelete('book-1'); });
    expect(getSummary).toHaveBeenCalledTimes(2);
    expect(api.listBooksPage).toHaveBeenCalledTimes(1);
    expect(result.current.bookCounts.total).toBe(19);
    await act(async () => oldSummary.resolve({ total: 20, uncategorized: 20, categories: {} }));
    expect(result.current.bookCounts.total).toBe(19);
  });

  it('keeps the previous summary on page-load failure but falls back on standalone failure', async () => {
    const book = mockBook({ category: '科幻' });
    const getSummary = vi.mocked(api.getBookLibrarySummary)
      .mockResolvedValueOnce({ total: 80, uncategorized: 0, categories: { 科幻: 1, 历史: 79 } });
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [book] });
    vi.mocked(api.listProgress).mockResolvedValue([]);
    vi.mocked(api.updateBooksCategory).mockResolvedValue({ books: [{ ...book, category: '奇幻' }] });

    const { result } = renderHook(() => useShelfData(true));
    await waitFor(() => expect(result.current.bookCounts.total).toBe(80));
    act(() => result.current.refreshBooks());
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect(getSummary).toHaveBeenCalledTimes(2);
    expect(result.current.bookCounts.total).toBe(80);
    expect(result.current.categories).toHaveLength(2);

    await act(async () => { await result.current.handleUpdateCategoryMany([book.id], '奇幻'); });
    expect(getSummary).toHaveBeenCalledTimes(3);
    expect(api.listBooksPage).toHaveBeenCalledTimes(2);
    expect(result.current.categories).toEqual(['奇幻']);
    expect(result.current.bookCounts).toEqual({
      total: 1, uncategorized: 0, categories: { 奇幻: 1 }, series: {}, tags: {},
    });
    expect(result.current.loadError).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('ignores a stale standalone failure even before the next query starts', async () => {
    vi.useRealTimers();
    vi.useFakeTimers();
    vi.mocked(api.listBooksPage).mockResolvedValue({ books: [] });
    vi.mocked(api.deleteBook).mockResolvedValue(undefined);
    const oldSummary = deferred<BookLibrarySummary>();
    const getSummary = vi.mocked(api.getBookLibrarySummary)
      .mockResolvedValueOnce({ total: 20, uncategorized: 0, categories: { 科幻: 20 } })
      .mockReturnValueOnce(oldSummary.promise)
      .mockResolvedValueOnce({ total: 19, uncategorized: 0, categories: { 科幻: 19 } });

    const { result } = renderHook(() => useShelfData(true));
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(result.current.bookCounts.total).toBe(20);
    await act(async () => { await result.current.handleDelete('book-1'); });

    act(() => result.current.setSelectedCategoryId('科幻'));
    await act(async () => oldSummary.reject(new Error('stale summary unavailable')));
    expect(getSummary).toHaveBeenCalledTimes(2);
    expect(result.current.bookCounts.total).toBe(20);

    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(getSummary).toHaveBeenCalledTimes(3);
    expect(result.current.bookCounts.total).toBe(19);
  });

  describe('batch metadata reparse', () => {
    const queued: BatchReparseBooksResponse = {
      id: 'job-1', mode: 'auto', status: 'queued', ids: ['book-1', 'book-2'],
      updated_ids: [], failed_ids: [],
    };
    const running: BatchReparseBooksResponse = {
      ...queued, status: 'running', updated_ids: ['book-1'],
    };

    beforeEach(() => {
      vi.mocked(api.listBooksPage).mockResolvedValue({ books: [mockBook()] });
      vi.mocked(api.listProgress).mockResolvedValue([]);
    });

    afterEach(() => {
      sessionStorage.clear();
    });

    it('submits once, polls serially, and refreshes the shelf on partial completion', async () => {
      const start = deferred<BatchReparseBooksResponse>();
      const poll = deferred<BatchReparseBooksResponse>();
      vi.mocked(api.batchReparseBooks).mockReturnValueOnce(start.promise);
      vi.mocked(api.getReparseJob).mockReturnValueOnce(poll.promise).mockResolvedValueOnce({
        ...running, status: 'completed', failed_ids: ['book-2'],
      });
      const { result } = renderHook(() => useShelfData(true));
      await waitFor(() => expect(result.current.isLoadingBooks).toBe(false));
      await act(async () => { expect(await result.current.handleReparseMany([''])).toBe(false); });
      act(() => { void result.current.handleReparseMany([...queued.ids, 'book-1', ''], 'auto'); });
      expect(api.batchReparseBooks).toHaveBeenCalledExactlyOnceWith(queued.ids, 'auto');
      expect(result.current.reparse.pending).toBe('start');
      await act(async () => { start.resolve(queued); });
      expect(result.current.reparse.job).toEqual(queued);
      expect(result.current.reparse.pending).toBeNull();
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(api.getReparseJob).toHaveBeenCalledExactlyOnceWith('job-1', expect.any(AbortSignal));
      await act(async () => { poll.resolve(running); });
      expect(result.current.reparse.job).toEqual(running);
      expect(result.current.isReparsingMany).toBe(true);
      vi.mocked(api.listBooksPage).mockResolvedValue({ books: [mockBook({ title: '新书名' })] });
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      await waitFor(() => expect(result.current.books[0].title).toBe('新书名'));
      expect(result.current.reparse.job?.failed_ids).toEqual(['book-2']);
      expect(result.current.isReparsingMany).toBe(false);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(api.getReparseJob).toHaveBeenCalledTimes(2);
    });

    it('restores a running job and discards late poll responses after cancellation', async () => {
      const poll = deferred<BatchReparseBooksResponse>();
      vi.mocked(api.getCurrentReparseJob).mockResolvedValue(running);
      vi.mocked(api.getReparseJob).mockReturnValueOnce(poll.promise);
      vi.mocked(api.cancelReparseJob).mockResolvedValue({ ...running, status: 'cancelled' });
      const { result } = renderHook(() => useShelfData(true));
      await waitFor(() => expect(result.current.reparse.job).toEqual(running));
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      const signal = vi.mocked(api.getReparseJob).mock.calls[0][1];
      await act(async () => { await result.current.reparse.cancel(); });
      expect(api.cancelReparseJob).toHaveBeenCalledExactlyOnceWith('job-1');
      expect(signal?.aborted).toBe(true);
      await act(async () => { poll.resolve(running); });
      expect(result.current.reparse.job?.status).toBe('cancelled');
      expect(result.current.reparse.job?.failed_ids).toEqual([]);
      expect(api.batchReparseBooks).not.toHaveBeenCalled();
    });

    it.each([
      [new ApiError('busy', 409), '已有解析任务'],
      [new Error('请求超时'), '无法确认'],
    ])('queries the latest job after ambiguous or busy submission %s', async (error, message) => {
      vi.mocked(api.batchReparseBooks).mockRejectedValue(error);
      vi.mocked(api.getCurrentReparseJob).mockResolvedValueOnce(null).mockResolvedValue(running);
      const { result } = renderHook(() => useShelfData(true));
      await act(async () => {
        expect(await result.current.handleReparseMany(['book-1'])).toBe(false);
      });
      expect(toast.error).toHaveBeenCalledWith(expect.stringContaining(message));
      expect(result.current.reparse.job).toEqual(running);
      expect(api.batchReparseBooks).toHaveBeenCalledExactlyOnceWith(['book-1'], 'missing');
      expect(result.current.reparse.job?.failed_ids).toEqual([]);
    });

    it('keeps the last known progress after timeouts and checks before declaring cancellation', async () => {
      vi.mocked(api.getCurrentReparseJob).mockResolvedValue(running);
      vi.mocked(api.getReparseJob).mockRejectedValueOnce(new Error('请求超时')).mockResolvedValue({
        ...running, status: 'failed', failed_ids: ['book-2'], error: '读取文件失败',
      });
      vi.mocked(api.cancelReparseJob).mockRejectedValueOnce(new Error('请求超时'));
      const { result } = renderHook(() => useShelfData(true));
      await waitFor(() => expect(result.current.reparse.running).toBe(true));
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      expect(result.current.reparse.issue).toContain('进度查询中断');
      await act(async () => { await result.current.reparse.cancel(); });
      expect(result.current.reparse.issue).toContain('无法确认是否已取消');
      expect(result.current.reparse.job).toEqual(running);
      await act(async () => { await result.current.reparse.check(); });
      expect(result.current.reparse.job?.status).toBe('failed');
      expect(result.current.reparse.issue).toBeNull();
      act(() => result.current.reparse.dismiss());
      expect(result.current.reparse.job).toBeNull();
    });

    it('keeps a dismissed result hidden on return without hiding a new job', async () => {
      vi.mocked(api.getCurrentReparseJob).mockResolvedValue({ ...running, status: 'completed' });
      const { result, rerender } = renderHook((auth: boolean) => useShelfData(auth), {
        initialProps: true,
      });
      await waitFor(() => expect(result.current.reparse.job?.status).toBe('completed'));
      act(() => result.current.reparse.dismiss());
      rerender(false);
      rerender(true);
      await waitFor(() => expect(result.current.isLoadingBooks).toBe(false));
      expect(result.current.reparse.job).toBeNull();
      rerender(false);
      vi.mocked(api.getCurrentReparseJob).mockResolvedValue({ ...queued, id: 'job-2' });
      rerender(true);
      await waitFor(() => expect(result.current.reparse.job?.id).toBe('job-2'));
    });

    it('retains a manual recovery action when submission and lookup are inconclusive', async () => {
      vi.mocked(api.batchReparseBooks).mockRejectedValue(new ApiError('请求超时', 408));
      const { result } = renderHook(() => useShelfData(true));
      await act(async () => { await result.current.handleReparseMany(queued.ids); });
      expect(result.current.reparse.issue).toContain('尚未找到解析任务');
      vi.mocked(api.getCurrentReparseJob).mockResolvedValue(running);
      await act(async () => { await result.current.reparse.check(); });
      expect(result.current.reparse.job).toEqual(running);
      expect(api.batchReparseBooks).toHaveBeenCalledOnce();
    });

    it('keeps refreshing long jobs less often until completion', async () => {
      vi.mocked(api.getCurrentReparseJob).mockResolvedValue(queued);
      vi.mocked(api.getReparseJob).mockResolvedValue(queued);
      const { result } = renderHook(() => useShelfData(true));
      await waitFor(() => expect(result.current.reparse.running).toBe(true));
      await act(async () => { await vi.advanceTimersByTimeAsync(301_500); });
      expect(result.current.reparse.issue).toBeNull();
      const calls = vi.mocked(api.getReparseJob).mock.calls.length;
      vi.mocked(api.getReparseJob).mockResolvedValue({
        ...running, status: 'completed', updated_ids: queued.ids,
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
      expect(api.getReparseJob).toHaveBeenCalledTimes(calls);
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(result.current.reparse.job?.status).toBe('completed');
      expect(result.current.isReparsingMany).toBe(false);
    });

    it('discards late results after access rotation', async () => {
      vi.mocked(api.getCurrentReparseJob).mockResolvedValue(queued);
      const { result } = renderHook(() => useShelfData(true));
      await waitFor(() => expect(result.current.reparse.running).toBe(true));
      const poll = deferred<BatchReparseBooksResponse>();
      vi.mocked(api.getReparseJob).mockReturnValueOnce(poll.promise);
      await act(async () => { await vi.advanceTimersByTimeAsync(1500); });
      const signal = vi.mocked(api.getReparseJob).mock.calls.at(-1)?.[1];
      act(() => setAccessGeneration('different-access'));
      expect(signal?.aborted).toBe(true);
      await act(async () => { poll.resolve(running); });
      expect(result.current.reparse.job).toBeNull();
      expect(result.current.isReparsingMany).toBe(false);
    });
  });

  describe('embedded page progress', () => {
    const progressRecord = (bookId: string, percentage: number): Progress => ({
      book_id: bookId,
      user_id: 'user-1',
      cfi: `zr:v1:sec=1&blk=0&off=${percentage}`,
      percentage,
      updated_at: '2026-01-01T00:00:00Z',
    });

    it('skips listProgress when the server returns an authoritative empty progress map', async () => {
      const first = mockBook({ id: 'unread-1', title: 'Unread One' });
      const second = mockBook({ id: 'unread-2', title: 'Unread Two' });
      vi.mocked(api.listBooksPage)
        .mockResolvedValueOnce({ books: [first], next_cursor: 'after-1', progress: {} })
        .mockResolvedValueOnce({ books: [second], progress: {} });

      const { result } = renderHook(() => useShelfData(true));
      await waitFor(() => expect(result.current.isLoadingBooks).toBe(false));
      expect(result.current.books).toEqual([first]);
      expect(result.current.progressByBookId).toEqual({});
      expect(api.listProgress).not.toHaveBeenCalled();

      await act(() => result.current.loadMoreBooks());
      expect(result.current.books).toEqual([first, second]);
      expect(result.current.progressByBookId).toEqual({});
      expect(api.listProgress).not.toHaveBeenCalled();
    });

    it('falls back to listProgress when progress is omitted or null', async () => {
      const first = mockBook({ id: 'legacy-1' });
      const second = mockBook({ id: 'legacy-2' });
      vi.mocked(api.listBooksPage)
        .mockResolvedValueOnce({ books: [first], next_cursor: 'after-1' })
        .mockResolvedValueOnce({
          books: [second],
          progress: null as unknown as BookPage['progress'],
        });
      vi.mocked(api.listProgress)
        .mockResolvedValueOnce([progressRecord('legacy-1', 25)])
        .mockResolvedValueOnce([progressRecord('legacy-2', 70)]);

      const { result } = renderHook(() => useShelfData(true));
      await waitFor(() => expect(result.current.progressByBookId).toEqual({ 'legacy-1': 25 }));
      expect(api.listProgress).toHaveBeenNthCalledWith(1, {
        bookIds: ['legacy-1'],
        signal: expect.any(AbortSignal),
      });

      await act(() => result.current.loadMoreBooks());
      await waitFor(() => expect(result.current.progressByBookId).toEqual({
        'legacy-1': 25,
        'legacy-2': 70,
      }));
      expect(api.listProgress).toHaveBeenNthCalledWith(2, {
        bookIds: ['legacy-2'],
        signal: expect.any(AbortSignal),
      });
    });

    it('reuses embedded progress in refreshVisibleBooks and preserves fallback when omitted', async () => {
      const depth = 500;
      const books = Array.from({ length: depth + 100 }, (_, i) => mockBook({ id: String(i + 1) }));
      const cursors = new Map<string, string>();
      for (let i = 50; i <= depth; i += 50) cursors.set(String(i), `after-${i}`);
      const card = document.createElement('div');
      card.dataset.shelfItem = String(depth - 1);
      card.dataset.shelfIndex = String(depth - 2);
      card.getBoundingClientRect = () => new DOMRect(0, 100, 80, 120);
      document.body.append(card);
      vi.stubGlobal('scrollY', 5000);
      const original = history.state;
      try {
        rememberShelfPosition(String(depth), true, {
          query: JSON.stringify(['recent_read', {}]),
          books,
          cursors,
        });
        const position = readShelfPosition();
        const updated = { ...books[depth - 1], last_read_at: '2026-01-01' };
        const order = [updated, ...books.filter((book) => book.id !== updated.id)];
        order[105] = { ...order[105], title: 'Refreshed With Embedded Progress' };
        order[155] = { ...order[155], title: 'Refreshed With Empty Progress' };
        order[205] = { ...order[205], title: 'Refreshed Without Embedded Progress' };
        const embeddedId = order[105].id;
        const fallbackId = order[205].id;

        vi.mocked(api.listBooksPage).mockImplementation(async (cursor, limit = 50) => {
          const start = cursor ? order.findIndex((book) => `after-${book.id}` === cursor) + 1 : 0;
          const items = order.slice(start, start + limit);
          const nextCursor = `after-${items.at(-1)?.id}`;
          if (!cursor) {
            return {
              books: items,
              next_cursor: nextCursor,
              progress: { [updated.id]: progressRecord(updated.id, 78) },
            };
          }
          if (items.some((book) => book.id === embeddedId)) {
            return {
              books: items,
              next_cursor: nextCursor,
              progress: { [embeddedId]: progressRecord(embeddedId, 64) },
            };
          }
          if (items.some((book) => book.id === fallbackId)) {
            return { books: items, next_cursor: nextCursor };
          }
          return { books: items, next_cursor: nextCursor, progress: {} };
        });
        vi.mocked(api.listProgress).mockResolvedValue([progressRecord(fallbackId, 33)]);

        const { result } = renderHook(() => useLibraryData(
          true, '', 'recent_read', null, vi.fn(), undefined, false, '', '', position,
        ));
        await waitFor(() => expect(result.current.isLoadingBooks).toBe(false));
        expect(result.current.progressByBookId).toEqual({ [updated.id]: 78 });
        expect(api.listProgress).not.toHaveBeenCalled();

        await act(async () => { result.current.refreshVisibleBooks(104, 110); });
        expect(result.current.books[105].title).toBe('Refreshed With Embedded Progress');
        expect(result.current.progressByBookId[embeddedId]).toBe(64);
        expect(api.listProgress).not.toHaveBeenCalled();

        await act(async () => { result.current.refreshVisibleBooks(154, 160); });
        expect(result.current.books[155].title).toBe('Refreshed With Empty Progress');
        expect(api.listProgress).not.toHaveBeenCalled();

        await act(async () => { result.current.refreshVisibleBooks(204, 210); });
        await waitFor(() => expect(result.current.progressByBookId[fallbackId]).toBe(33));
        expect(result.current.books[205].title).toBe('Refreshed Without Embedded Progress');
        expect(api.listProgress).toHaveBeenCalledTimes(1);
        expect(api.listProgress).toHaveBeenCalledWith({
          bookIds: expect.arrayContaining([fallbackId]),
          signal: expect.any(AbortSignal),
        });
      } finally {
        card.remove();
        history.replaceState(original, '');
        vi.unstubAllGlobals();
      }
    });
  });
});
