import { afterEach, describe, expect, it, vi } from 'vitest';
import { LibrarySearchDialog } from '@/components/shelf/LibrarySearchDialog';
import { DEFAULT_TIMEOUT } from '@/lib/config';
import { setAccessGeneration } from '@/lib/library-access';
import { deferred } from '@/test/deferred';
import { act, fireEvent, render, screen, waitFor } from '@/test/render';

const empty = {
  books: [], scanned: 1, failed: 0, timed_out: 0, no_text: 0, skipped_sections: 0,
};
const item = {
  cfi: 'zr:v1:sec=3&blk=2&off=6&src=1&eblk=2&eoff=8',
  section_label: '第四章', progress: 0.427,
  excerpt: { pre: '城外的', match: '钟声', post: '响起来了。' },
};
const book = { book_id: 'a', title: '旧城', items: [item], truncated: false };

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe('LibrarySearchDialog', () => {
  it('continues past unreadable books and passes the unmodified reader range', async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({
        ...empty, scanned: 3, failed: 1, no_text: 1, timed_out: 1, next_cursor: 'first',
      }))
      .mockResolvedValueOnce(Response.json({
        ...empty, books: [book], skipped_sections: 2,
      }));
    vi.stubGlobal('fetch', request);
    const onOpenResult = vi.fn();
    render(<LibrarySearchDialog initialQuery=" 钟声 " onOpenResult={onOpenResult} onClose={vi.fn()} />);
    expect(await screen.findByText('旧城')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent('本页已检查 4 本');
    expect(screen.getByRole('status')).toHaveTextContent('1 本搜索超时');
    expect(screen.getByRole('status')).toHaveTextContent('1 本没有可搜索的文字');
    expect(screen.getByRole('status')).toHaveTextContent('跳过 2 个章节或页面');
    const [url, options] = request.mock.calls[1];
    const params = new URL(url, location.origin).searchParams;
    expect(params.get('cursor')).toBe('first');
    expect(params.get('q')).toBe('钟声');
    expect(options).toMatchObject({ credentials: 'include', cache: 'no-store' });
    fireEvent.click(screen.getByRole('button', { name: /第四章.*43%.*钟声/ }));
    expect(onOpenResult).toHaveBeenCalledWith('a', item.cfi);
  });

  it('limits visible results and lets the reader search the remaining books', async () => {
    const books = Array.from({ length: 8 }, (_, i) => ({
      ...book, book_id: String(i), title: `旧城 ${i}`, truncated: true,
    }));
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...empty, scanned: 8, books, next_cursor: '7' }))
      .mockResolvedValueOnce(Response.json({ ...empty, books: [{
        ...book, title: '新城', items: [{ ...item, cfi: 'zr:v1:page=1&blk=0&off=2&eoff=4' }],
      }] }));
    vi.stubGlobal('fetch', request);
    render(<LibrarySearchDialog initialQuery="钟声" onOpenResult={vi.fn()} onClose={vi.fn()} />);
    const more = await screen.findByRole('button', { name: /继续搜索其余书籍/ });
    expect(screen.getAllByText(/仅显示前/)).toHaveLength(8);
    expect(request).toHaveBeenCalledTimes(1);
    fireEvent.click(more);
    expect(await screen.findByText('新城')).toBeVisible();
    expect(screen.queryByText('旧城 0')).not.toBeInTheDocument();
    expect(request.mock.calls[1][0]).toContain('cursor=7');
  });

  it('stops an active request and ignores its late response after a new search', async () => {
    const late = deferred<Response>();
    const request = vi.fn().mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(Response.json(empty));
    vi.stubGlobal('fetch', request);
    render(<LibrarySearchDialog initialQuery="钟声" onOpenResult={vi.fn()} onClose={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: '停止' }));
    expect(request.mock.calls[0][1].signal.aborted).toBe(true);
    expect(screen.getByText('搜索已停止')).toBeVisible();
    fireEvent.change(screen.getByRole('searchbox'), { target: { value: '山川' } });
    fireEvent.click(screen.getByRole('button', { name: '搜索' }));
    expect(await screen.findByText(/未找到匹配内容/)).toBeVisible();
    await act(async () => late.resolve(Response.json({ ...empty, books: [book] })));
    expect(screen.queryByText('旧城')).not.toBeInTheDocument();
  });

  it('clears private results and cancels in-flight work when library access rotates', async () => {
    const late = deferred<Response>();
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ ...empty, books: [book], next_cursor: 'a' }))
      .mockReturnValueOnce(late.promise);
    vi.stubGlobal('fetch', request);
    const close = vi.fn();
    render(<LibrarySearchDialog initialQuery="钟声" onOpenResult={vi.fn()} onClose={close} />);
    await screen.findByText('旧城');
    act(() => setAccessGeneration('another-session'));
    await waitFor(() => expect(close).toHaveBeenCalled());
    expect(request.mock.calls[1][1].signal.aborted).toBe(true);
    await act(async () => late.resolve(Response.json({ ...empty, books: [book] })));
    expect(screen.queryByText('旧城')).not.toBeInTheDocument();
  });

  it('aborts stalled response bodies and offers another search after timeout', async () => {
    vi.useFakeTimers();
    const body = deferred<unknown>();
    const request = vi.fn((_url: string, { signal }: RequestInit) => {
      signal?.addEventListener('abort', () => body.reject(signal.reason), { once: true });
      return Promise.resolve({ ok: true, json: () => body.promise });
    });
    vi.stubGlobal('fetch', request);
    render(<LibrarySearchDialog initialQuery="钟声" onOpenResult={vi.fn()} onClose={vi.fn()} />);
    await act(async () => {
      await vi.advanceTimersByTimeAsync(DEFAULT_TIMEOUT + 1);
    });
    expect(request.mock.calls[0][1].signal?.aborted).toBe(true);
    expect(screen.getByText(/全文搜索超时/)).toBeVisible();
    expect(screen.getByRole('button', { name: '搜索' })).toBeEnabled();
  });

  it('reports an interrupted response instead of claiming no matches', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('{"books":[')));
    render(<LibrarySearchDialog initialQuery="钟声" onOpenResult={vi.fn()} onClose={vi.fn()} />);
    expect(await screen.findByText(/全文搜索中断/)).toBeVisible();
    expect(screen.queryByText(/未找到/)).not.toBeInTheDocument();
  });
});
