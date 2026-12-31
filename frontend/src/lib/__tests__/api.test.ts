import { describe, it, expect, beforeEach, vi, afterEach } from 'vitest';
import { deferred } from '@/test/deferred';
import {
  api,
  ApiError,
  AUTH_EXPIRED_EVENT,
  handleAuthResponse,
  isConstrainedNetwork,
  prefetchReaderStage,
} from '@/lib/api';
import {
  ACCESS_GENERATION_KEY, getAccessGeneration, getOfflineLibrary, recentSearchesKey, setAccessGeneration,
} from '@/lib/library-access';
import { offlineProgressKey, offlineProgressQueueKey } from '@/lib/offline-progress-storage';
import type { Book, ContentSearchStreamEvent } from '@/lib/api';
import type { BookManifest } from '@/lib/types';

type MockResponse = {
  body?: unknown;
  ok?: boolean;
  status?: number;
  headers?: Record<string, string>;
};

function mockFetch(response: MockResponse) {
  const { body, ok = true, status = 200, headers = {} } = response;
  const responseBody = body ?? {};

  return vi.fn().mockResolvedValue({
    ok,
    status,
    headers: {
      get: (key: string) => (headers as Record<string, string>)[key] ?? null,
      ...headers,
    },
    json: () => Promise.resolve(responseBody),
    text: () => Promise.resolve(JSON.stringify(responseBody)),
    blob: () => Promise.resolve(new Blob(['test'])),
  } as Response);
}

describe('ApiError', () => {
  it('creates error with status', () => {
    const error = new ApiError('Not found', 404);
    expect(error.message).toBe('Not found');
    expect(error.status).toBe(404);
    expect(error.name).toBe('ApiError');
  });
});

describe('library access', () => {
  beforeEach(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  afterEach(() => { vi.restoreAllMocks(); });

  it('clears recent and legacy searches only for the expiring session', () => {
    setAccessGeneration('current');
    sessionStorage.setItem(recentSearchesKey(null), 'legacy');
    sessionStorage.setItem(recentSearchesKey('current'), 'current');
    const expired = new Response(null, { status: 401 });
    handleAuthResponse(expired, 'stale');
    expect(sessionStorage.getItem(recentSearchesKey('current'))).toBe('current');
    handleAuthResponse(expired);
    expect(sessionStorage.getItem(recentSearchesKey(null))).toBeNull();
    expect(sessionStorage.getItem(recentSearchesKey('current'))).toBeNull();
  });

  it('rotates access even if recent search removal fails', () => {
    vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(() => { throw new Error(); });
    handleAuthResponse(new Response(null, { status: 401 }));
    expect(getAccessGeneration()).not.toBeNull();
  });

  it('submits only the password and uses a cookie', async () => {
    globalThis.fetch = mockFetch({ body: { valid: true, password_required: true } });
    await api.login('test access');
    expect(globalThis.fetch).toHaveBeenCalledWith(expect.stringContaining('/api/login'),
      expect.objectContaining({ credentials: 'include', body: JSON.stringify({ password: 'test access' }) }));
  });

  it('isolates an old request from a newly established library session', async () => {
    const listener = vi.fn();
    window.addEventListener(AUTH_EXPIRED_EVENT, listener);
    try {
      let finishOldRequest!: (response: Response) => void;
      globalThis.fetch = vi.fn()
        .mockImplementationOnce(() => new Promise<Response>((resolve) => {
          finishOldRequest = resolve;
        }))
        .mockResolvedValueOnce(Response.json({ valid: true, password_required: true }))
        .mockResolvedValueOnce(Response.json({ books: [] }));
      const oldRequest = api.listBooksPage();
      const rejected = expect(oldRequest).rejects.toMatchObject({ status: 401 });
      const oldLibrary = getOfflineLibrary();
      await api.login('test access');
      const nextGeneration = getAccessGeneration();
      expect(getOfflineLibrary()).not.toBe(oldLibrary);

      finishOldRequest(new Response(null, { status: 401 }));
      await rejected;
      expect(getAccessGeneration()).toBe(nextGeneration);
      expect(listener).not.toHaveBeenCalled();
      await expect(api.listBooksPage()).resolves.toEqual({ books: [] });
      expect(fetch).toHaveBeenLastCalledWith(expect.stringContaining('/api/books'),
        expect.objectContaining({ credentials: 'include', cache: 'no-store' }));
    } finally {
      window.removeEventListener(AUTH_EXPIRED_EVENT, listener);
    }
  });

  it.each(['login', 'logout'] as const)('finishes %s after an earlier request returns 401', async (action) => {
    const started = deferred<void>();
    const oldResponse = deferred<Response>();
    const authResponse = deferred<Response>();
    globalThis.fetch = vi.fn()
      .mockReturnValueOnce(oldResponse.promise)
      .mockImplementationOnce(() => {
        started.resolve();
        return authResponse.promise;
      });
    const previous = getAccessGeneration();
    const request = expect(api.listBooksPage()).rejects.toMatchObject({ status: 401 });
    const change = action === 'login' ? api.login('test access') : api.logout();
    await started.promise;
    oldResponse.resolve(new Response(null, { status: 401 }));
    await request;
    expect(getAccessGeneration()).toBe(previous);

    authResponse.resolve(Response.json({ valid: true, password_required: true }));
    await change;
    expect(getAccessGeneration()).not.toBe(previous);
  });

  it('dispatches the auth expiry event when local storage is blocked', async () => {
    const listener = vi.fn();
    const blocked = () => { throw new DOMException('Blocked', 'SecurityError'); };
    const methods = [
      vi.spyOn(Storage.prototype, 'getItem').mockImplementation(blocked),
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(blocked),
      vi.spyOn(Storage.prototype, 'removeItem').mockImplementation(blocked),
    ];
    window.addEventListener(AUTH_EXPIRED_EVENT, listener);
    try {
      globalThis.fetch = mockFetch({ ok: false, status: 401, body: { error: 'expired' } });
      await expect(api.verify()).rejects.toMatchObject({ status: 401, message: 'expired' });
      expect(listener).toHaveBeenCalledOnce();
      expect(getAccessGeneration()).toBeTruthy();
    } finally {
      window.removeEventListener(AUTH_EXPIRED_EVENT, listener);
      methods.forEach((mock) => mock.mockRestore());
      globalThis.fetch = mockFetch({});
      await api.logout();
    }
  });

  it('moves queued offline progress only after successful reauthentication', async () => {
    const initial = getAccessGeneration();
    const queued = JSON.stringify({ cfi: 'epubcfi(/6/2)', expected_updated_at: 'server-version' });
    localStorage.setItem(offlineProgressQueueKey(initial), JSON.stringify(['book-1']));
    localStorage.setItem(offlineProgressKey('book-1', initial), queued);

    handleAuthResponse(new Response(null, { status: 401 }));
    const expired = getAccessGeneration();
    expect(localStorage.getItem(offlineProgressQueueKey(expired))).toBeNull();
    globalThis.fetch = mockFetch({ ok: false, status: 401 });
    await expect(api.login('incorrect')).rejects.toMatchObject({ status: 401 });
    expect(localStorage.getItem(offlineProgressKey('book-1', expired))).toBeNull();

    globalThis.fetch = mockFetch({ body: { valid: true, password_required: true } });
    await api.login('test access');
    const authenticated = getAccessGeneration();
    expect(localStorage.getItem(offlineProgressQueueKey(authenticated))).toBe('["book-1"]');
    expect(localStorage.getItem(offlineProgressKey('book-1', authenticated))).toBe(queued);

    await api.logout();
    await api.login('test access');
    expect(localStorage.getItem(offlineProgressQueueKey(getAccessGeneration()))).toBeNull();
  });

  it('reports a failed logout so the library is not shown as locked', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));
    await expect(api.logout()).rejects.toThrow('Network error');
  });

  it('removes legacy credentials on logout', async () => {
    localStorage.setItem('token', 'old');
    globalThis.fetch = mockFetch({});
    await api.logout();
    expect(localStorage.getItem('token')).toBeNull();
  });

  it.each([502, 503, 504])('returns HTTP %i from the same-origin API', async (status) => {
    globalThis.fetch = mockFetch({ ok: false, status });
    await expect(api.verify()).rejects.toMatchObject({ status });
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/auth/verify',
      expect.objectContaining({ credentials: 'include' }));
  });

  it('returns a password rejection without changing the session', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(Response.json({ message: '密码错误' }, { status: 401 }));
    const generation = getAccessGeneration();
    await expect(api.login('invalid')).rejects.toMatchObject({ message: '密码错误', status: 401 });
    expect(getAccessGeneration()).toBe(generation);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('handles a protected cover returning an empty unauthorized response', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(null, { status: 401 }));
    await expect(api.fetchCover('book')).resolves.toBeNull();
  });
});

describe('api.listBooksPage', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('requests a cursor page with the requested limit', async () => {
    globalThis.fetch = mockFetch({
      body: {
        books: [
          {
            id: 'book-1',
            user_id: 'u1',
            title: 'Book',
            author: '',
            filename: 'book.epub',
            format: 'epub',
            size: 100,
            created_at: '2024-01-01',
          },
        ],
        next_cursor: 'book-1',
      },
    });

    const page = await api.listBooksPage('book-0', 10);

    expect(page.books).toHaveLength(1);
    expect(page.next_cursor).toBe('book-1');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/books?limit=10&cursor=book-0&sort=recent_read'),
      expect.any(Object),
    );
  });
});

describe('server-render reader APIs', () => {
  const sampleManifest: BookManifest = {
    book_id: 'book-1',
    format: 'epub',
    mode: 'reflow',
    title: 'Sample Book',
    author: 'Author',
    total_weight: 100,
    toc: [{ label: 'Ch 1', href: 'zr:v1:sec=0', section: 0 }],
    sections: [{ index: 0, id: 's0', label: 'Ch 1', weight: 100, linear: true, start_frac: 0, end_frac: 1 }],
  };

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('encodes collection and reading filters together', async () => {
    const fetch = mockFetch({ body: { books: [] } });
    globalThis.fetch = fetch;
    await api.listBooksPage(undefined, 20, 'series', {
      series: '科幻', tag: 'A&B', readingStatus: 'reading', favorite: true,
    });
    const url = new URL(fetch.mock.calls[0][0], 'https://reader.test');
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      series: '科幻', tag: 'A&B', reading_status: 'reading', favorite: 'true',
    });
  });

  it('retries failed reader predictions and invalidates a concurrent save', async () => {
    const id = 'prediction';
    const book: Book = {
      id, user_id: 'u', format: 'epub', content_hash: 'v1', title: 'Book', author: '',
      filename: 'book.epub', created_at: '', size: 42,
    };
    const save = deferred<Response>();
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(sampleManifest))
      .mockRejectedValueOnce(new Error('progress'))
      .mockRejectedValueOnce(new Error('chapter'))
      .mockReturnValueOnce(save.promise)
      .mockImplementation(async () => Response.json({ html: 'new', css: '' }));
    globalThis.fetch = fetch;
    api.prefetchReader(id, book);
    api.prefetchReader(id, book);
    await expect(api.getBookSection(id, 0, undefined, 'v1')).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(3);
    const saving = api.saveProgress(id, 'new', 20);
    api.prefetchReader(id, book);
    save.resolve(Response.json({ cfi: 'new' }));
    await saving;
    await api.getProgress(id, undefined, 'open');
    expect(fetch.mock.calls.filter(([url]) => url.endsWith('/sections/0'))).toHaveLength(2);
    expect(fetch.mock.calls.filter(([url]) => url.startsWith('/api/progress/'))).toHaveLength(4);
    api.prefetchReader(id);
    await api.deleteBook(id);
    await api.getProgress(id, undefined, 'open');
    expect(fetch.mock.calls.filter(([url]) => url.startsWith('/api/progress/'))).toHaveLength(6);
  });

  it('evicts old and oversized sections and keeps a newer pending replacement', async () => {
    const id = 'evict';
    const old = deferred<Response>();
    const fetch = vi.fn().mockReturnValueOnce(old.promise)
      .mockImplementation(async () => Response.json({ html: 'current', css: '' }));
    globalThis.fetch = fetch;
    const read = (index: number) => api.getBookSection(id, index, undefined, 'v1');
    const obsolete = api.getBookSection(id, 0, undefined, 'old');
    await read(0);
    old.reject(new Error('stale'));
    await expect(obsolete).rejects.toThrow();
    expect((await read(0)).html).toBe('current');
    expect(fetch).toHaveBeenCalledTimes(2);
    for (let i = 1; i <= 4; i++) await read(i);
    await read(0);
    expect(fetch).toHaveBeenCalledTimes(7);
    fetch.mockResolvedValueOnce(Response.json({ html: 'x'.repeat(524289), css: '' }));
    await read(5);
    expect((await read(5)).html).toBe('current');
  });

  it('starts reader requests together and isolates an aborted chapter consumer', async () => {
    const id = 'open-now';
    const section = deferred<Response>();
    const progress = { cfi: '', percentage: 0 };
    const chapter = { index: 0, html: 'first', css: '' };
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(sampleManifest))
      .mockResolvedValueOnce(Response.json(progress))
      .mockReturnValueOnce(section.promise)
      .mockResolvedValueOnce(Response.json({ cfi: 'newer' }));
    globalThis.fetch = fetch;
    api.prefetchReader(id, {
      id, user_id: 'u', format: 'epub', content_hash: 'v1', title: 'Book', author: '',
      filename: 'book.epub', created_at: '', size: 42,
    });
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      `/api/books/${id}/manifest`, `/api/progress/${id}`, `/api/books/${id}/sections/0`,
    ]);
    await expect(api.getBookManifest(id)).resolves.toEqual(sampleManifest);
    await expect(api.getProgress(id, undefined, 'open')).resolves.toEqual(progress);
    const controller = new AbortController();
    const cancelled = api.getBookSection(id, 0, controller.signal, 'v1');
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: 'AbortError' });
    section.resolve(Response.json(chapter));
    await expect(api.getBookSection(id, 0, undefined, 'v1')).resolves.toEqual(chapter);
    await expect(api.getBookSection(id, 0, undefined, 'v1')).resolves.toEqual(chapter);
    await expect(api.getProgress(id, undefined, 'open')).resolves.toEqual({ cfi: 'newer' });
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it('drops cached sections on content, access and metadata changes', async () => {
    const id = 'reopen';
    let calls = 0;
    globalThis.fetch = vi.fn(async () => Response.json({ html: String(++calls), css: '' }));
    const read = (hash: string) => api.getBookSection(id, 0, new AbortController().signal, hash);
    expect((await read('old')).html).toBe('1');
    expect((await read('old')).html).toBe('1');
    expect((await read('new')).html).toBe('2');
    const previous = getAccessGeneration();
    try {
      setAccessGeneration('another-session');
      expect((await read('new')).html).toBe('3');
      await api.updateBook(id, { title: 'Edited' });
      expect((await read('new')).html).toBe('5');
    } finally {
      if (previous === null) localStorage.removeItem(ACCESS_GENERATION_KEY);
      else setAccessGeneration(previous);
    }
  });

  it('does not warm network data when opening an offline copy', () => {
    globalThis.fetch = vi.fn();
    const online = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    try {
      api.prefetchReader('offline');
      expect(globalThis.fetch).not.toHaveBeenCalled();
    } finally {
      online.mockRestore();
    }
  });

  it('keeps conflict checks fresh and invalidates opening progress on save', async () => {
    const id = 'progress-save';
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(Response.json(sampleManifest))
      .mockResolvedValueOnce(Response.json({ cfi: 'old' }))
      .mockResolvedValueOnce(Response.json({ cfi: 'remote' }))
      .mockResolvedValueOnce(Response.json({ cfi: 'saved' }))
      .mockResolvedValueOnce(Response.json({ cfi: 'latest' }));
    api.prefetchReader(id);
    await expect(api.getProgress(id)).resolves.toEqual({ cfi: 'remote' });
    await api.saveProgress(id, 'saved', 50);
    await expect(api.getProgress(id, undefined, 'open')).resolves.toEqual({ cfi: 'latest' });
  });

  it('predicts saved chapter from explicit or remembered progress for already-read reflow books', async () => {
    const readBook: Book = {
      id: 'resume-book',
      user_id: 'u',
      format: 'epub',
      content_hash: 'h-resume',
      title: 'Resume Book',
      author: '',
      filename: 'resume.epub',
      created_at: '',
      last_read_at: '2026-06-01T00:00:00Z',
      size: 100,
    };
    const fetch = vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.startsWith('/api/progress?')) {
        return Response.json([
          { book_id: 'resume-book', user_id: 'u', cfi: 'zr:v1:sec=4&blk=2&off=0', percentage: 40, updated_at: '2026-06-01T00:00:00Z' },
        ]);
      }
      if (url.endsWith('/manifest')) return Response.json(sampleManifest);
      if (url.includes('/sections/')) return Response.json({ index: 4, html: '<p>ch4</p>', css: '' });
      return Response.json({ book_id: 'resume-book', cfi: 'zr:v1:sec=4&blk=2&off=0', percentage: 40, updated_at: '2026-06-01T00:00:00Z' });
    });
    globalThis.fetch = fetch;

    // 1. Shelf listProgress remembers the locator and prefetchReader fetches ONLY section 4 (never section 0)
    await api.listProgress({ bookIds: ['resume-book'] });
    api.prefetchReader('resume-book', readBook);
    const urlsAfterList = fetch.mock.calls.map(([url]) => url as string);
    expect(urlsAfterList).toContain('/api/books/resume-book/manifest');
    expect(urlsAfterList).toContain('/api/progress/resume-book');
    expect(urlsAfterList).toContain('/api/books/resume-book/sections/4');
    expect(urlsAfterList).not.toContain('/api/books/resume-book/sections/0');
    expect(urlsAfterList.filter((u) => u.includes('/sections/'))).toHaveLength(1);

    // 2. Explicit progress argument overrides remembered locator (e.g. searchLocator or legacy CFI)
    fetch.mockClear();
    api.prefetchReader('resume-book', readBook, { cfi: 'epubcfi(/6/6!/4/2)' });
    expect(fetch.mock.calls.map(([url]) => url)).toContain('/api/books/resume-book/sections/2');

    // 3. Explicit null progress on an already-read book avoids guessing section 0
    fetch.mockClear();
    api.prefetchReader('resume-book', readBook, null);
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/sections/'))).toBe(false);

    // 4. Missing content_hash, paged format, or unknown format never prefetch sections
    fetch.mockClear();
    api.prefetchReader('no-hash', { ...readBook, id: 'no-hash', content_hash: undefined }, { cfi: 'zr:v1:sec=3' });
    api.prefetchReader('pdf-book', { ...readBook, id: 'pdf-book', format: 'pdf' }, { cfi: 'zr:v1:page=2' });
    api.prefetchReader('cbz-book', { ...readBook, id: 'cbz-book', format: 'cbz' }, { cfi: 'zr:v1:page=1' });
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/sections/'))).toBe(false);

    // 5. Prefetching without a book still infers stage format safely from locator and tolerates unknown formats
    prefetchReaderStage(undefined);
    prefetchReaderStage('txt');
    prefetchReaderStage('pdf');
    prefetchReaderStage('epub');
    api.prefetchReader('locator-only-paged', undefined, { cfi: 'zr:v1:page=3' });
    api.prefetchReader('locator-only-reflow', undefined, { cfi: 'zr:v1:sec=2' });
    expect(fetch.mock.calls.some(([url]) => String(url).includes('/sections/'))).toBe(false);
  });

  it('isolates remembered progress locators across access generation changes and evicts bounded cache', async () => {
    const readBook: Book = {
      id: 'gen-book',
      user_id: 'u',
      format: 'mobi',
      content_hash: 'h-gen',
      title: 'Gen Book',
      author: '',
      filename: 'gen.mobi',
      created_at: '',
      last_read_at: '2026-06-01T00:00:00Z',
      size: 100,
    };
    const pendingList = deferred<Response>();
    const fetch = vi.fn()
      .mockReturnValueOnce(pendingList.promise)
      .mockImplementation(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.startsWith('/api/progress?')) {
          return Response.json(
            Array.from({ length: 260 }, (_, idx) => ({
              book_id: `cap-${idx}`,
              user_id: 'u',
              cfi: `zr:v1:sec=${idx % 5}`,
              percentage: 10,
              updated_at: '2026-06-01T00:00:00Z',
            })),
          );
        }
        return Response.json(sampleManifest);
      });
    globalThis.fetch = fetch;

    const previous = getAccessGeneration();
    try {
      // In-flight listProgress must reject and not populate locators after access generation changes
      const staleList = api.listProgress({ bookIds: ['gen-book'] });
      setAccessGeneration('session-b');
      pendingList.resolve(Response.json([
        { book_id: 'gen-book', user_id: 'u', cfi: 'zr:v1:sec=7', percentage: 70, updated_at: '2026-06-01T00:00:00Z' },
      ]));
      await expect(staleList).rejects.toMatchObject({ status: 401 });

      fetch.mockClear();
      api.prefetchReader('gen-book', readBook);
      expect(fetch.mock.calls.some(([url]) => String(url).includes('/sections/'))).toBe(false);

      // Populate >256 entries so oldest cap-0 is evicted while newest cap-259 stays remembered
      await api.listProgress({ bookIds: ['cap-0'] });
      fetch.mockClear();
      api.prefetchReader('cap-0', { ...readBook, id: 'cap-0' });
      expect(fetch.mock.calls.some(([url]) => String(url).includes('/sections/'))).toBe(false);

      fetch.mockClear();
      api.prefetchReader('cap-259', { ...readBook, id: 'cap-259' });
      expect(fetch.mock.calls.map(([url]) => url)).toContain('/api/books/cap-259/sections/4');

      // Rotating access clears remembered locators completely
      setAccessGeneration('session-c');
      fetch.mockClear();
      api.prefetchReader('cap-259', { ...readBook, id: 'cap-259' });
      expect(fetch.mock.calls.some(([url]) => String(url).includes('/sections/'))).toBe(false);
    } finally {
      if (previous === null) localStorage.removeItem(ACCESS_GENERATION_KEY);
      else setAccessGeneration(previous);
    }
  });

  it('suppresses speculative prefetch on constrained networks while keeping explicit open prefetch and optional PDF text warming', async () => {
    const epubBook: Book = {
      id: 'net-epub',
      user_id: 'u',
      format: 'epub',
      content_hash: 'h-epub-1',
      title: 'Net EPUB',
      author: '',
      filename: 'net.epub',
      created_at: '',
      size: 100,
    };
    const pdfBook: Book = {
      id: 'net-pdf',
      user_id: 'u',
      format: 'pdf',
      content_hash: 'h-pdf-1',
      title: 'Net PDF',
      author: '',
      filename: 'net.pdf',
      created_at: '',
      last_read_at: '2026-06-01T00:00:00Z',
      size: 200,
    };
    const unreadPdfBook: Book = {
      ...pdfBook,
      id: 'net-pdf-unread',
      last_read_at: undefined,
    };
    const cbzBook: Book = {
      ...pdfBook,
      id: 'net-cbz',
      format: 'cbz',
      last_read_at: undefined,
    };
    const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      void _init;
      const url = String(input);
      if (url.endsWith('/manifest')) return Response.json(sampleManifest);
      if (url.includes('/sections/')) return Response.json({ index: 0, html: '<p>ch0</p>', css: '' });
      if (url.includes('/pages/')) return Response.json({ page: 3, width: 612, height: 792, spans: [] });
      return Response.json({ book_id: 'net', cfi: '', percentage: 0, updated_at: '' });
    });
    globalThis.fetch = fetchMock;

    const originalConnDesc = Object.getOwnPropertyDescriptor(navigator, 'connection');
    const setConnection = (value: { saveData?: boolean; effectiveType?: string } | undefined) => {
      Object.defineProperty(navigator, 'connection', {
        configurable: true,
        value,
      });
    };
    try {
      // Unconstrained network
      setConnection({ saveData: false, effectiveType: '4g' });
      expect(isConstrainedNetwork()).toBe(false);

      // Versioned PDF with paged locator warms page text once and deduplicates subsequent read
      api.prefetchReader(pdfBook.id, pdfBook, { cfi: 'zr:v1:page=3' });
      expect(fetchMock.mock.calls.map(([u]) => u)).toContain('/api/books/net-pdf/pages/3/text');
      await expect(api.getBookPDFPageText(pdfBook.id, 3, undefined, 'h-pdf-1')).resolves.toMatchObject({ page: 3 });
      expect(fetchMock.mock.calls.filter(([u]) => u === '/api/books/net-pdf/pages/3/text')).toHaveLength(1);

      // Unread PDF warms page 0 text; already-read PDF without locator does not guess page 0; CBZ never warms page text
      fetchMock.mockClear();
      api.prefetchReader(unreadPdfBook.id, unreadPdfBook);
      api.prefetchReader(pdfBook.id, pdfBook, null);
      api.prefetchReader(cbzBook.id, cbzBook);
      expect(fetchMock.mock.calls.map(([u]) => u)).toContain('/api/books/net-pdf-unread/pages/0/text');
      expect(fetchMock.mock.calls.map(([u]) => u)).not.toContain('/api/books/net-pdf/pages/0/text');
      expect(fetchMock.mock.calls.some(([u]) => String(u).includes('/net-cbz/pages/'))).toBe(false);

      // saveData=true and effectiveType in ['slow-2g', '2g'] suppress speculative prefetch
      for (const conn of [
        { saveData: true, effectiveType: '4g' },
        { saveData: false, effectiveType: 'slow-2g' },
        { saveData: false, effectiveType: '2g' },
      ]) {
        setConnection(conn);
        expect(isConstrainedNetwork()).toBe(true);
        fetchMock.mockClear();

        api.prefetchBookManifest('spec-manifest', { speculative: true });
        api.prefetchReader('spec-reader', { ...epubBook, id: 'spec-reader' }, undefined, { speculative: true });
        expect(fetchMock).not.toHaveBeenCalled();
      }

      // Explicit open (speculative omitted/false) still prefetches manifest + progress + reflow section,
      // skips PDF text warming, and NEVER sends POST to /api/progress
      setConnection({ saveData: true, effectiveType: '2g' });
      fetchMock.mockClear();
      api.prefetchReader(epubBook.id, epubBook);
      api.prefetchReader('pdf-constrained', { ...pdfBook, id: 'pdf-constrained' }, { cfi: 'zr:v1:page=2' });
      const urls = fetchMock.mock.calls.map(([u]) => String(u));
      expect(urls).toContain('/api/books/net-epub/manifest');
      expect(urls).toContain('/api/progress/net-epub');
      expect(urls).toContain('/api/books/net-epub/sections/0');
      expect(urls).not.toContain('/api/books/pdf-constrained/pages/2/text');
      expect(fetchMock.mock.calls.some(([, init]) => (init as RequestInit | undefined)?.method === 'POST')).toBe(false);

      // Offline skips even explicit prefetchBookManifest
      const onlineSpy = vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
      try {
        expect(isConstrainedNetwork()).toBe(true);
        fetchMock.mockClear();
        api.prefetchBookManifest('offline-manifest');
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        onlineSpy.mockRestore();
      }
    } finally {
      if (originalConnDesc) {
        Object.defineProperty(navigator, 'connection', originalConnDesc);
      } else {
        Reflect.deleteProperty(navigator, 'connection');
      }
    }
  });

  it('invalidates manifest, opening progress, sections, PDF text, and remembered locators on content_hash and accessGeneration changes', async () => {
    const id = 'hash-invalidation';
    const bookV1: Book = {
      id,
      user_id: 'u',
      format: 'epub',
      content_hash: 'hash-v1',
      title: 'Hash Book',
      author: '',
      filename: 'hash.epub',
      created_at: '',
      last_read_at: '2026-06-01T00:00:00Z',
      size: 100,
    };
    const bookV2: Book = { ...bookV1, content_hash: 'hash-v2' };

    let manifestCall = 0;
    let progressCall = 0;
    const fetchMock = vi.fn(async (input: string | URL | Request, _init?: RequestInit) => {
      void _init;
      const url = String(input);
      if (url.startsWith('/api/books?')) {
        return Response.json({
          books: [bookV1],
          progress: {
            [id]: {
              book_id: id,
              user_id: 'u',
              cfi: 'zr:v1:sec=3&blk=0&off=0',
              percentage: 50,
              updated_at: '2026-06-01T00:00:00Z',
            },
          },
        });
      }
      if (url.endsWith('/manifest')) {
        manifestCall += 1;
        return Response.json({
          ...sampleManifest,
          book_id: id,
          content_hash: manifestCall === 1 ? 'hash-v1' : 'hash-v2',
          title: `Manifest ${manifestCall}`,
        });
      }
      if (url.startsWith('/api/progress/')) {
        progressCall += 1;
        return Response.json({
          book_id: id,
          user_id: 'u',
          cfi: `zr:v1:sec=${progressCall}`,
          percentage: progressCall * 10,
          updated_at: `2026-06-0${progressCall}T00:00:00Z`,
        });
      }
      if (url.includes('/sections/')) {
        return Response.json({ index: 3, html: '<p>sec</p>', css: '' });
      }
      return Response.json({});
    });
    globalThis.fetch = fetchMock;

    // 1. Shelf loads bookV1 with remembered locator sec=3; prefetchReader warms v1 caches
    await api.listBooksPage();
    api.prefetchReader(id, bookV1);
    expect(fetchMock.mock.calls.map(([u]) => u)).toContain(`/api/books/${id}/sections/3`);

    // 2. Book content_hash updates to hash-v2 -> stale v1 manifest, openingProgress, and locator are invalidated
    fetchMock.mockClear();
    api.prefetchReader(id, bookV2);
    const urlsV2 = fetchMock.mock.calls.map(([u]) => String(u));
    expect(urlsV2).toContain(`/api/books/${id}/manifest`);
    expect(urlsV2).toContain(`/api/progress/${id}`);
    // Remembered locator belonged to hash-v1, so hash-v2 must NOT guess sec=3 or sec=0
    expect(urlsV2.some((u) => u.includes('/sections/'))).toBe(false);
    await expect(api.getBookManifest(id, undefined, 'hash-v2')).resolves.toMatchObject({
      content_hash: 'hash-v2',
      title: 'Manifest 2',
    });
    await expect(api.getProgress(id, undefined, 'open')).resolves.toMatchObject({
      cfi: 'zr:v1:sec=2',
    });

    // 3. Access generation change invalidates manifestPrefetchCache, openingProgress, and PDF page text cache
    const previous = getAccessGeneration();
    try {
      const pdfId = 'pdf-gen';
      const pdfFetch = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/manifest')) return Response.json({ ...sampleManifest, book_id: pdfId });
        if (url.includes('/pages/')) return Response.json({ page: 1, width: 612, height: 792, spans: [] });
        return Response.json({ book_id: pdfId, cfi: 'zr:v1:page=1', percentage: 10, updated_at: '' });
      });
      globalThis.fetch = pdfFetch;
      api.prefetchReader(
        pdfId,
        { ...bookV1, id: pdfId, format: 'pdf', content_hash: 'pdf-h1' },
        { cfi: 'zr:v1:page=1' },
      );
      await api.getBookPDFPageText(pdfId, 1, undefined, 'pdf-h1');
      expect(pdfFetch).toHaveBeenCalledTimes(3);

      setAccessGeneration('rotated-session-gen');
      await api.getBookManifest(pdfId);
      await api.getProgress(pdfId, undefined, 'open');
      await api.getBookPDFPageText(pdfId, 1, undefined, 'pdf-h1');
      // All 3 caches must miss after access generation changed
      expect(pdfFetch).toHaveBeenCalledTimes(6);
    } finally {
      if (previous === null) localStorage.removeItem(ACCESS_GENERATION_KEY);
      else setAccessGeneration(previous);
    }
  });

  it('refetches a prefetched manifest after editing book metadata', async () => {
    const id = 'book-metadata-edit';
    const original = { ...sampleManifest, book_id: id };
    const edited = { ...original, title: 'Renamed Book', author: '' };
    const fetchMock = mockFetch({ body: original });
    fetchMock.mockImplementationOnce(mockFetch({ body: original }));
    fetchMock.mockImplementationOnce(mockFetch({ body: { id, title: edited.title, author: edited.author } }));
    fetchMock.mockImplementationOnce(mockFetch({ body: edited }));
    globalThis.fetch = fetchMock;

    api.prefetchBookManifest(id);
    await api.updateBook(id, { title: edited.title, author: edited.author });

    await expect(api.getBookManifest(id)).resolves.toEqual(edited);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('keeps the prefetched manifest after a category-only edit', async () => {
    const id = 'book-category-edit';
    const manifest = { ...sampleManifest, book_id: id };
    const updatedBook = { id, category: 'Fiction' };
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json(manifest))
      .mockResolvedValueOnce(Response.json(updatedBook));
    globalThis.fetch = fetchMock;

    api.prefetchBookManifest(id);
    await expect(api.updateBook(id, { category: 'Fiction' })).resolves.toEqual(updatedBook);
    await expect(api.getBookManifest(id)).resolves.toEqual(manifest);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('fetches, prefetches, deduplicates, and invalidates book manifests', async () => {
    globalThis.fetch = mockFetch({ body: sampleManifest });

    api.prefetchBookManifest('');
    expect(globalThis.fetch).not.toHaveBeenCalled();

    api.prefetchBookManifest('book-1');
    api.prefetchBookManifest('book-1');
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);

    const prefetched = await api.getBookManifest('book-1');
    expect(prefetched).toEqual(sampleManifest);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);

    // Consumed prefetch cache triggers a fresh fetch next time
    await api.getBookManifest('book-1');
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);

    // Aborted signal rejects immediately even when a prefetched promise exists
    api.prefetchBookManifest('book-2');
    const aborted = new AbortController();
    aborted.abort();
    await expect(api.getBookManifest('book-2', aborted.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });

    // Signal aborted while awaiting prefetched promise also rejects without evicting cache
    const pending = deferred<Response>();
    globalThis.fetch = vi.fn().mockReturnValueOnce(pending.promise);
    api.prefetchBookManifest('book-3');
    const midAbort = new AbortController();
    const waitManifest = api.getBookManifest('book-3', midAbort.signal);
    midAbort.abort();
    pending.resolve(Response.json(sampleManifest));
    await expect(waitManifest).rejects.toMatchObject({ name: 'AbortError' });
    await expect(api.getBookManifest('book-3')).resolves.toEqual(sampleManifest);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);

    // Failed prefetch cleans itself from cache
    globalThis.fetch = vi.fn()
      .mockRejectedValueOnce(new Error('transient'))
      .mockResolvedValueOnce(Response.json(sampleManifest));
    api.prefetchBookManifest('book-fail');
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(api.getBookManifest('book-fail')).resolves.toEqual(sampleManifest);

    // Concurrent waiters with an active AbortSignal share the prefetch and clean up listeners
    const pendingConcurrent = deferred<Response>();
    globalThis.fetch = vi.fn().mockReturnValueOnce(pendingConcurrent.promise);
    api.prefetchBookManifest('book-concurrent');
    const activeController = new AbortController();
    const firstWait = api.getBookManifest('book-concurrent', activeController.signal);
    const secondWait = api.getBookManifest('book-concurrent');
    pendingConcurrent.resolve(Response.json(sampleManifest));
    await expect(Promise.all([firstWait, secondWait])).resolves.toEqual([sampleManifest, sampleManifest]);
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);

    // Failed prefetch awaited with an active AbortSignal removes its listener and rejects
    const pendingReject = deferred<Response>();
    globalThis.fetch = vi.fn().mockReturnValueOnce(pendingReject.promise);
    api.prefetchBookManifest('book-reject-signal');
    const rejectController = new AbortController();
    const waitRejected = api.getBookManifest('book-reject-signal', rejectController.signal);
    pendingReject.reject(new Error('prefetch failed'));
    await expect(waitRejected).rejects.toThrow('prefetch failed');

    // Prefetch cache evicts the oldest entry when exceeding 24 cached manifests
    globalThis.fetch = mockFetch({ body: sampleManifest });
    for (let i = 0; i < 25; i += 1) {
      api.prefetchBookManifest(`book-cap-${i}`);
    }
    expect(globalThis.fetch).toHaveBeenCalledTimes(25);
    await expect(api.getBookManifest('book-cap-24')).resolves.toEqual(sampleManifest);
    expect(globalThis.fetch).toHaveBeenCalledTimes(25);
    await expect(api.getBookManifest('book-cap-0')).resolves.toEqual(sampleManifest);
    expect(globalThis.fetch).toHaveBeenCalledTimes(26);

    // A rejected prefetch does not evict a newer replacement entry for the same book
    const oldPending = deferred<Response>();
    const newPending = deferred<Response>();
    globalThis.fetch = vi.fn()
      .mockReturnValueOnce(oldPending.promise)
      .mockReturnValueOnce(Response.json({ id: 'book-replace', title: 'Updated', author: 'A' }))
      .mockReturnValueOnce(newPending.promise);
    api.prefetchBookManifest('book-replace');
    await api.updateBook('book-replace', { title: 'Updated' });
    api.prefetchBookManifest('book-replace');
    oldPending.reject(new Error('stale'));
    await new Promise((resolve) => setTimeout(resolve, 0));
    newPending.resolve(Response.json(sampleManifest));
    await expect(api.getBookManifest('book-replace')).resolves.toEqual(sampleManifest);
    // Duplicate replacement test + query search route coverage
    globalThis.fetch = mockFetch({ body: { books: [], next_cursor: null, has_more: false } });
    await api.listBooksPage(undefined, 20, 'recent_read', { query: 'dune' });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      '/api/books/search?limit=20&sort=recent_read&q=dune',
      expect.objectContaining({ credentials: 'include' }),
    );
    expect(globalThis.fetch).toHaveBeenCalledTimes(1);
  });

  it('fetches rendered sections, PDF page text, and quantized PDF image URLs', async () => {
    globalThis.fetch = mockFetch({
      body: { index: 2, html: '<p data-zr-block="0">Hi</p>', css: '', base_resource: '' },
    });
    const sec = await api.getBookSection('book/1', 2);
    expect(sec.index).toBe(2);
    expect(globalThis.fetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/api/books/book%2F1/sections/2'),
      expect.objectContaining({ credentials: 'include', cache: 'no-cache' }),
    );

    globalThis.fetch = mockFetch({
      body: { page: 1, width: 612, height: 792, spans: [] },
    });
    const text = await api.getBookPDFPageText('book/1', 1);
    expect(text.page).toBe(1);
    expect(globalThis.fetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/api/books/book%2F1/pages/1/text'),
      expect.any(Object),
    );

    expect(api.getBookPageImageUrl('book/1', 3, 'pdf')).toBe('/api/books/book%2F1/pages/3/image?w=1200');
    expect(api.getBookPageImageUrl('book/1', 3, 'pdf', 1800)).toBe('/api/books/book%2F1/pages/3/image?w=2000');
    expect(api.getBookPageImageUrl('book/1', 3, 'cbz', 1800)).toBe('/api/books/book%2F1/pages/3/image');
    expect(api.getBookDownloadUrl('book/1')).toBe('/api/books/book%2F1/file?download=1');
  });

  it('loads PDF and comic images under the static demo base path', () => {
    vi.stubEnv('MODE', 'demo');
    vi.stubEnv('BASE_URL', '/z-reader/');
    try {
      expect(api.getBookPageImageUrl('book/1', 3, 'pdf', 1800))
        .toBe('/z-reader/samples/book%2F1/3.png');
      expect(api.getBookPageImageUrl('book/1', 0, 'cbz'))
        .toBe('/z-reader/samples/book%2F1/0.jpg');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('streams content search events across split chunks and falls back to text', async () => {
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode('{"type":"progress","progress":0.5}\n{"type":"res'));
        controller.enqueue(encoder.encode('ults","section":0,"items":[]}\nnot-json\n{"type":"done","total":0}'));
        controller.close();
      },
    });
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(stream, { status: 200 }));

    const events: ContentSearchStreamEvent[] = [];
    await api.streamBookContentSearch('book/1', 'hello', {
      onEvent: (ev) => events.push(ev),
    });
    expect(events).toEqual([
      { type: 'progress', progress: 0.5 },
      { type: 'results', section: 0, items: [] },
      { type: 'done', total: 0 },
    ]);

    // Response without streaming body falls back to res.text()
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      body: null,
      text: () => Promise.resolve('{"type":"progress","progress":1}\n\n{"type":"done","total":1}\n'),
    } as Response);
    const textEvents: ContentSearchStreamEvent[] = [];
    await api.streamBookContentSearch('book-1', 'q', { onEvent: (ev) => textEvents.push(ev) });
    expect(textEvents).toHaveLength(2);
  });

  it('stops emitting text-only search events when the caller aborts', async () => {
    const controller = new AbortController();
    const onEvent = vi.fn(() => controller.abort());
    const text = vi.fn().mockResolvedValue('{"type":"progress","progress":0.5}\n{"type":"done","total":1}');
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, body: null, text });

    await api.streamBookContentSearch('book-1', 'q', { onEvent }, controller.signal);

    expect(text).toHaveBeenCalledOnce();
    expect(onEvent.mock.calls).toEqual([[{ type: 'progress', progress: 0.5 }]]);
  });

  it.each(['abort', 'done', 'error'] as const)(
    'stops within a search chunk on %s and cancels the unread stream',
    async (reason) => {
      const controller = new AbortController();
      const onEvent = vi.fn(() => {
        if (reason === 'abort') controller.abort();
        if (reason === 'error') throw new Error('render failed');
      });
      const cancel = vi.fn();
      const stream = new ReadableStream({
        start(source) {
          const first = reason === 'done' ? 'done' : 'progress';
          source.enqueue(new TextEncoder().encode(
            `null\n{"type":"unknown"}\n{"type":"${first}"}\n{"type":"results"}\n`,
          ));
        },
        cancel,
      });
      globalThis.fetch = vi.fn().mockResolvedValue(new Response(stream));
      const search = api.streamBookContentSearch('id', 'q', { onEvent }, controller.signal);
      if (reason === 'error') await expect(search).rejects.toThrow('render failed');
      else await search;
      expect(onEvent).toHaveBeenCalledOnce();
      expect(cancel).toHaveBeenCalledOnce();
      expect(stream.locked).toBe(false);
    },
  );

  it('cancels a pending search read even if the transport ignores abort', async () => {
    const reading = deferred<void>();
    const cancel = vi.fn();
    const stream = new ReadableStream({ pull: () => reading.resolve(), cancel }, {
      highWaterMark: 0,
    });
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(stream));
    const controller = new AbortController();
    const search = api.streamBookContentSearch('id', 'q', { onEvent: vi.fn() }, controller.signal);
    await reading.promise;
    controller.abort();
    await search;
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it('rechecks access before dispatching a second event in the same response', async () => {
    const onEvent = vi.fn(() => handleAuthResponse(new Response(null, { status: 401 })));
    globalThis.fetch = vi.fn().mockResolvedValue(
      new Response('{"type":"progress","progress":0.2}\n{"type":"done"}\n'),
    );
    await expect(api.streamBookContentSearch('id', 'q', { onEvent }))
      .rejects.toMatchObject({ status: 401 });
    expect(onEvent).toHaveBeenCalledOnce();
  });

  it('limits unterminated search events across chunks', async () => {
    const cancel = vi.fn();
    const stream = new ReadableStream({
      start(source) {
        source.enqueue(new Uint8Array(4 * 1024 * 1024));
        source.enqueue(new Uint8Array(1));
      },
      cancel,
    });
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(stream));
    await expect(api.streamBookContentSearch('id', 'q', { onEvent: vi.fn() }))
      .rejects.toThrow('书内搜索响应过大');
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it('enforces the same line limit on newline-terminated text responses', async () => {
    const text = async () => ' '.repeat(4 * 1024 * 1024 + 1) + '\n{"type":"done"}';
    globalThis.fetch = vi.fn().mockResolvedValue({ ok: true, body: null, text });
    const onEvent = vi.fn();
    await expect(api.streamBookContentSearch('id', 'q', { onEvent }))
      .rejects.toThrow('书内搜索响应过大');
    expect(onEvent).not.toHaveBeenCalled();
  });

  it('retains the original search authentication error after session expiry', async () => {
    globalThis.fetch = mockFetch({ ok: false, status: 401, body: { error: 'expired' } });
    await expect(api.streamBookContentSearch('id', 'q', { onEvent: vi.fn() }))
      .rejects.toMatchObject({ status: 401, message: 'expired' });
  });

  it('releases the search reader even when stream cancellation fails', async () => {
    const controller = new AbortController();
    const onEvent = vi.fn(() => controller.abort());
    const cancel = vi.fn().mockRejectedValue(new Error('Connection already closed'));
    const encoder = new TextEncoder();
    const stream = new ReadableStream<Uint8Array>({
      start(source) {
        source.enqueue(encoder.encode('{"type":"progress","progress":0.5}\n'));
        source.enqueue(encoder.encode('{"type":"done","total":1}\n'));
      },
      cancel,
    });
    globalThis.fetch = vi.fn().mockResolvedValue(new Response(stream));

    await expect(
      api.streamBookContentSearch('book-1', 'q', { onEvent }, controller.signal),
    ).resolves.toBeUndefined();
    expect(onEvent.mock.calls).toEqual([[{ type: 'progress', progress: 0.5 }]]);
    expect(cancel).toHaveBeenCalledOnce();
    expect(stream.locked).toBe(false);
  });

  it('reports an unsuccessful content search as an API error', async () => {
    globalThis.fetch = mockFetch({ ok: false, status: 500, body: { error: 'search error' } });
    await expect(
      api.streamBookContentSearch('book-1', 'q', { onEvent: vi.fn() }),
    ).rejects.toMatchObject({ name: 'ApiError', status: 500, message: 'search error' });
  });
});

describe('api.getProgress', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns progress for book', async () => {
    const progress = { book_id: '1', user_id: 'u1', cfi: 'epubcfi(/6/2)', percentage: 50, updated_at: '2024-01-01' };
    globalThis.fetch = mockFetch({ body: progress, ok: true });
    localStorage.setItem('token', 'token');

    const result = await api.getProgress('1');
    expect(result.percentage).toBe(50);
  });
});

describe('api.saveProgress', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('sends progress data', async () => {
    globalThis.fetch = mockFetch({
      body: { book_id: '1', cfi: 'epubcfi(/6/4)', percentage: 75, updated_at: '' },
      ok: true,
    });
    localStorage.setItem('token', 'token');

    await api.saveProgress('1', 'epubcfi(/6/4)', 75, {
      expectedUpdatedAt: '2024-01-01T00:00:00Z',
      deviceId: 'device-1',
    });

    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/progress/1'),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          cfi: 'epubcfi(/6/4)',
          percentage: 75,
          expected_updated_at: '2024-01-01T00:00:00Z',
          device_id: 'device-1',
        }),
      }),
    );
  });

  it('sends the conditional creation flag with keepalive', async () => {
    globalThis.fetch = mockFetch({ body: {}, ok: true });

    await api.saveProgress('1', 'epubcfi(/6/4)', 75, { createOnly: true });

    expect(globalThis.fetch).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('/api/progress/1'),
      expect.objectContaining({
        method: 'POST',
        keepalive: true,
        body: JSON.stringify({ cfi: 'epubcfi(/6/4)', percentage: 75, create_only: true }),
      }),
    );
  });

  it('can save a legacy locator whose encoded payload exceeds the keepalive limit', async () => {
    globalThis.fetch = mockFetch({ body: {}, ok: true });

    await api.saveProgress('1', '𠮷'.repeat(16 * 1024), 75);

    expect(globalThis.fetch).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining('/api/progress/1'),
      expect.objectContaining({ method: 'POST', keepalive: false }),
    );
  });
});

describe('api error handling', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('throws ApiError on 404 response', async () => {
    globalThis.fetch = mockFetch({
      body: { error: 'Not found' },
      ok: false,
      status: 404,
    });
    localStorage.setItem('token', 'token');

    await expect(api.listBooksPage()).rejects.toThrow('Not found');
  });

  it('throws ApiError on 401 response and clears token', async () => {
    globalThis.fetch = mockFetch({
      body: { error: 'Unauthorized' },
      ok: false,
      status: 401,
    });

    await expect(api.listBooksPage()).rejects.toThrow('Unauthorized');
    expect(localStorage.getItem('token')).toBeNull();
  });

  it('throws on network error', async () => {
    localStorage.setItem('token', 'token');
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('Network error'));

    await expect(api.listBooksPage()).rejects.toThrow('Network error');
  });

  it('throws timeout error when request is slow', async () => {
    localStorage.setItem('token', 'token');
    const timeoutError = new Error('请求在 30000ms 后超时');
    timeoutError.name = 'TimeoutError';
    globalThis.fetch = vi.fn().mockRejectedValue(timeoutError);

    await expect(api.listBooksPage()).rejects.toThrow('请求超时');
  });
});

describe('api.listProgress', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('returns empty array when no progress', async () => {
    globalThis.fetch = mockFetch({ body: [], ok: true });
    localStorage.setItem('token', 'token');

    const result = await api.listProgress();
    expect(result).toEqual([]);
  });
});

describe('api.verify', () => {
  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('reports open access without a user record', async () => {
    globalThis.fetch = mockFetch({ body: { valid: true, password_required: false } });
    expect(await api.verify()).toEqual({ valid: true, password_required: false });
  });
});

describe('api response errors and cancellation', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('uses body.message or fallback message when server returns non-JSON error', async () => {
    globalThis.fetch = mockFetch({
      body: { message: 'Custom server message' },
      ok: false,
      status: 422,
    });
    await expect(api.listBooksPage()).rejects.toMatchObject({
      name: 'ApiError',
      message: 'Custom server message',
      status: 422,
    });

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      json: () => Promise.reject(new SyntaxError('Unexpected token')),
    } as Response);
    await expect(api.listBooksPage()).rejects.toMatchObject({
      name: 'ApiError',
      message: '请求失败',
      status: 500,
    });
  });

  it('returns null when an ok response has an empty body', async () => {
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 204,
      text: () => Promise.resolve(''),
    } as Response);

    const result = await api.deleteBookmark('book/1', 'bm/1');
    expect(result).toBeUndefined();
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/books/book%2F1/bookmarks/bm%2F1'),
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('forwards an already-aborted signal to the same-origin request', async () => {
    const controller = new AbortController();
    const reason = new DOMException('Aborted', 'AbortError');
    controller.abort(reason);
    globalThis.fetch = vi.fn().mockRejectedValue(reason);

    await expect(api.getBook('book-1', controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/books/book-1',
      expect.objectContaining({ signal: expect.objectContaining({ aborted: true, reason }) }));
  });

  it('surfaces a network failure without retrying the same-origin request', async () => {
    globalThis.fetch = vi.fn().mockRejectedValue(new TypeError('Failed to fetch'));

    await expect(api.getBookLibrarySummary()).rejects.toThrow('Failed to fetch');
    expect(fetch).toHaveBeenCalledExactlyOnceWith('/api/books/summary', expect.any(Object));
  });

  it('ignores non-401 or stale-generation responses in handleAuthResponse', () => {
    const listener = vi.fn();
    window.addEventListener(AUTH_EXPIRED_EVENT, listener);
    try {
      handleAuthResponse(new Response(null, { status: 200 }));
      handleAuthResponse(new Response(null, { status: 401 }), 'stale-generation');
      expect(listener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener(AUTH_EXPIRED_EVENT, listener);
    }
  });
});

describe('api book queries, categories, and CRUD', () => {
  const sampleBook: Book = {
    id: 'book-1',
    user_id: 'reader',
    title: '三体',
    author: '刘慈欣',
    filename: 'santi.epub',
    format: 'epub',
    size: 2048,
    created_at: '2026-01-01T00:00:00Z',
  };

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes cursor, sort, category, and uncategorized options in listBooksPage', async () => {
    globalThis.fetch = mockFetch({ body: { books: [sampleBook], next_cursor: 'c2' } });

    const page1 = await api.listBooksPage('c1', 30, 'title', { category: '科幻' });
    expect(page1.books).toEqual([sampleBook]);
    expect(globalThis.fetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/api/books?limit=30&cursor=c1&sort=title&category=%E7%A7%91%E5%B9%BB'),
      expect.any(Object),
    );

    await api.listBooksPage(undefined, 20, 'recent_read', { uncategorized: true });
    expect(globalThis.fetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/api/books?limit=20&sort=recent_read&uncategorized=true'),
      expect.any(Object),
    );
  });

  it('chunks getBooksStatus requests into batches of 100 IDs', async () => {
    const ids = Array.from({ length: 105 }, (_, i) => `b-${i}`);
    globalThis.fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ books: [sampleBook] }))
      .mockResolvedValueOnce(Response.json({ books: [{ ...sampleBook, id: 'b-100' }] }));

    const result = await api.getBooksStatus(ids);
    expect(result).toHaveLength(2);
    expect(globalThis.fetch).toHaveBeenCalledTimes(2);
    expect(vi.mocked(globalThis.fetch).mock.calls[0][0]).toContain('/api/books/status?book_ids=');
    expect(vi.mocked(globalThis.fetch).mock.calls[1][0]).toContain('b-100');
  });

  it('calls summary, updateBook, renameBookCategory, updateBooksCategory, deleteBook, and deleteBooks', async () => {
    globalThis.fetch = mockFetch({
      body: { total: 5, uncategorized: 1, categories: { 科幻: 4 } },
    });
    expect(await api.getBookLibrarySummary()).toEqual({
      total: 5,
      uncategorized: 1,
      categories: { 科幻: 4 },
    });

    globalThis.fetch = mockFetch({ body: { ...sampleBook, title: '三体 II' } });
    const updated = await api.updateBook('book/1', { title: '三体 II', author: '刘慈欣' });
    expect(updated.title).toBe('三体 II');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/books/book%2F1'),
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ title: '三体 II', author: '刘慈欣' }),
      }),
    );

    globalThis.fetch = mockFetch({ body: { updated_ids: ['book-1'], category: '文学' } });
    expect(await api.renameBookCategory('科幻', '文学')).toEqual({
      updated_ids: ['book-1'],
      category: '文学',
    });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/books/categories'),
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ from: '科幻', to: '文学' }),
      }),
    );

    globalThis.fetch = mockFetch({ body: { books: [sampleBook] } });
    expect(await api.updateBooksCategory(['book-1'], '科幻')).toEqual({ books: [sampleBook] });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/books/batch/category'),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ ids: ['book-1'], category: '科幻' }),
      }),
    );

    globalThis.fetch = mockFetch({ body: null });
    await api.deleteBook('book/1');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/books/book%2F1'),
      expect.objectContaining({ method: 'DELETE' }),
    );

    globalThis.fetch = mockFetch({ body: { deleted_ids: ['book-1', 'book-2'] } });
    expect(await api.deleteBooks(['book-1', 'book-2'])).toEqual({
      deleted_ids: ['book-1', 'book-2'],
    });

    globalThis.fetch = mockFetch({ body: {} });
    await api.deleteBooks(['book-3']);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/books/batch/delete'),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({ ids: ['book-3'] }),
      }),
    );
  });

  it('reparses a single book and batch reparses books with exact backend contract', async () => {
    const reparsed: Book = {
      ...sampleBook,
      title: '三体（重刷）',
      cover_path: 'covers/book-1-v2.jpg',
      cover_thumb_path: 'covers/book-1-v2-thumb.jpg',
    };
    globalThis.fetch = mockFetch({ body: reparsed });

    const single = await api.reparseBook('book/1');
    expect(single).toEqual(reparsed);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      '/api/books/book%2F1/reparse?mode=missing',
      expect.objectContaining({ method: 'POST' }),
    );

    await api.reparseBook('book-1', 'force');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      '/api/books/book-1/reparse?mode=force', expect.objectContaining({ method: 'POST' }),
    );

    const ids = ['book-1', 'book-2'];
    const queued = {
      id: 'job/1', status: 'queued', mode: 'auto', ids, updated_ids: [], failed_ids: [],
    };
    globalThis.fetch = mockFetch({ status: 202, body: queued });
    expect(await api.batchReparseBooks(ids, 'auto')).toEqual(queued);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      '/api/books/batch/reparse',
      expect.objectContaining({ method: 'POST', body: JSON.stringify({ ids, mode: 'auto' }) }),
    );
    expect(await api.getCurrentReparseJob()).toEqual(queued);
    expect(globalThis.fetch).toHaveBeenLastCalledWith('/api/books/batch/reparse', expect.anything());

    globalThis.fetch = mockFetch({ body: { title: '旧书名' } });
    api.prefetchBookManifest(ids[0]);
    const running = { ...queued, status: 'running', updated_ids: [ids[0]] };
    globalThis.fetch = mockFetch({ body: running });
    expect(await api.getReparseJob(queued.id)).toEqual(running);
    expect(globalThis.fetch).toHaveBeenCalledWith('/api/books/batch/reparse/job%2F1', expect.anything());
    globalThis.fetch = mockFetch({ body: { title: '新书名' } });
    expect(await api.getBookManifest(ids[0])).toEqual({ title: '新书名' });

    const cancelled = { ...running, status: 'cancelled' };
    globalThis.fetch = mockFetch({ body: cancelled });
    expect(await api.cancelReparseJob(queued.id)).toEqual(cancelled);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      '/api/books/batch/reparse/job%2F1/cancel', expect.objectContaining({ method: 'POST' }),
    );
    globalThis.fetch = vi.fn().mockResolvedValue(new Response('null'));
    expect(await api.getCurrentReparseJob()).toBeNull();
  });
});

describe('api.uploadBook, api.uploadCover, and api.fetchCover', () => {
  const sampleBook: Book = {
    id: 'book-up',
    user_id: 'reader',
    title: 'Uploaded',
    author: 'Author',
    filename: 'uploaded.epub',
    format: 'epub',
    size: 512,
    created_at: '2026-01-01T00:00:00Z',
  };

  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  function interceptUploads() {
    const requests: XMLHttpRequest[] = [];
    vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(function (this: XMLHttpRequest) {
      requests.push(this);
    });
    vi.spyOn(XMLHttpRequest.prototype, 'abort').mockImplementation(function (this: XMLHttpRequest) {
      this.dispatchEvent(new Event('abort'));
    });
    return requests;
  }

  function respond(xhr: XMLHttpRequest, status: number, body?: unknown) {
    Object.defineProperties(xhr, {
      status: { value: status }, responseText: { value: JSON.stringify(body) ?? '' },
    });
    xhr.dispatchEvent(new Event('load'));
  }

  async function flushUploadImport() {
    await vi.dynamicImportSettled();
    await Promise.resolve();
  }

  it('reports payload bytes and carries Retry-After seconds or HTTP dates through XHR', async () => {
    vi.useFakeTimers();
    const now = new Date('2026-01-01T00:00:00Z');
    vi.setSystemTime(now);
    const requests = interceptUploads();
    const file = new File(['book'], 'file.epub');
    for (const [header, expected] of [
      ['12', 12000], [new Date(+now + 4000).toUTCString(), 4000],
      [new Date(+now - 1000).toUTCString(), 0], ['-1', undefined], ['invalid', undefined],
    ] as const) {
      const progress = vi.fn();
      const upload = api.uploadBook(file, undefined, progress);
      await flushUploadImport();
      const xhr = requests.at(-1)!;
      vi.spyOn(xhr, 'getResponseHeader').mockImplementation(key => key === 'Retry-After' ? header : null);
      xhr.upload.dispatchEvent(new ProgressEvent('progress', { loaded: 50, total: 100 }));
      xhr.upload.dispatchEvent(new Event('load'));
      respond(xhr, 429, { error: 'slow down' });
      const failure = await upload.catch((error: ApiError) => error);
      expect(failure).toMatchObject({ status: 429, message: 'slow down' });
      expect((failure as ApiError).retryAfterMs).toBe(expected);
      expect(progress.mock.calls).toEqual([[2], [4]]);
    }
  });

  it('detaches progress when waiting for confirmation and releases all handlers on completion', async () => {
    vi.useFakeTimers();
    const requests = interceptUploads();
    const controller = new AbortController();
    const upload = api.uploadBook(new File(['file'], 'book.pdf'), controller.signal);
    await flushUploadImport();
    const [xhr] = requests;
    xhr.upload.dispatchEvent(new Event('load'));
    await vi.advanceTimersByTimeAsync(5_000);
    xhr.upload.dispatchEvent(new ProgressEvent('progress', { loaded: 4 }));
    await vi.advanceTimersByTimeAsync(65_000);
    respond(xhr, 201, sampleBook);
    await expect(upload).resolves.toMatchObject({ book: sampleBook });
    controller.abort();
    expect(xhr.abort).not.toHaveBeenCalled();
    expect([xhr.upload.onprogress, xhr.upload.onload, xhr.onload, xhr.onerror, xhr.onabort, xhr.ontimeout])
      .toEqual(Array(6).fill(null));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('preserves cancellation reasons even if XHR does not dispatch abort', async () => {
    vi.useFakeTimers();
    const requests = interceptUploads();
    vi.mocked(XMLHttpRequest.prototype.abort).mockImplementation(() => {});
    const file = new File(['file'], 'book.pdf');
    const controller = new AbortController();
    const upload = api.uploadBook(file, controller.signal);
    await flushUploadImport();
    const reason = new Error('left the shelf');
    controller.abort(reason);
    respond(requests[0], 201, sampleBook);
    await expect(upload).rejects.toBe(reason);
    expect(vi.getTimerCount()).toBe(0);

    const opening = new AbortController();
    vi.spyOn(XMLHttpRequest.prototype, 'open').mockImplementation(() => opening.abort(reason));
    await expect(api.uploadBook(file, opening.signal)).rejects.toBe(reason);
    expect(requests).toHaveLength(1);
  });

  it('settles native abort, timeout and synchronous send errors without leaving a timer', async () => {
    vi.useFakeTimers();
    const requests = interceptUploads();
    const file = new File(['file'], 'book.pdf');
    const timedOut = api.uploadBook(file);
    await flushUploadImport();
    requests[0].dispatchEvent(new Event('timeout'));
    await expect(timedOut).rejects.toThrow('上传请求超时');
    const aborted = api.uploadBook(file);
    await flushUploadImport();
    requests[1].dispatchEvent(new Event('abort'));
    await expect(aborted).rejects.toMatchObject({ name: 'AbortError' });
    vi.mocked(XMLHttpRequest.prototype.send).mockImplementation(() => { throw new Error('send failed'); });
    await expect(api.uploadBook(file)).rejects.toThrow('send failed');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('handles invalid and bodyless XHR statuses without throwing from the load handler', async () => {
    const requests = interceptUploads();
    for (const status of [0, 600, 204, 205, 304]) {
      const upload = api.uploadBook(new File(['file'], 'book.pdf'));
      await flushUploadImport();
      respond(requests.at(-1)!, status, sampleBook);
      if (status === 0 || status === 600) {
        await expect(upload).rejects.toThrow('上传响应无效');
      } else {
        await expect(upload).rejects.toMatchObject({ status });
      }
    }
  });

  it('validates uploaded books and conflicts before counting either as confirmed', async () => {
    const requests = interceptUploads();
    const file = new File(['file'], 'book.pdf');
    for (const book of [
      null, [], {}, { ...sampleBook, id: ' ' }, { ...sampleBook, filename: ' ' },
      { ...sampleBook, size: -1 }, { id: 'book', filename: 'book.pdf' },
    ]) {
      const upload = api.uploadBook(file);
      await flushUploadImport();
      respond(requests.at(-1)!, 201, book);
      await expect(upload).rejects.toMatchObject({ status: 201, message: expect.stringContaining('缺少书籍') });
      const conflict = api.uploadBook(file);
      await flushUploadImport();
      respond(requests.at(-1)!, 409, { book });
      await expect(conflict).rejects.toMatchObject({ status: 409 });
    }
    const invalid = api.uploadBook(file);
    await flushUploadImport();
    const xhr = requests.at(-1)!;
    Object.defineProperties(xhr, { status: { value: 200 }, responseText: { value: '<html>' } });
    xhr.dispatchEvent(new Event('load'));
    await expect(invalid).rejects.toMatchObject({ status: 200, message: expect.stringContaining('格式错误') });
  });

  it('ignores a success or duplicate cancelled while the response is being consumed', async () => {
    const requests = interceptUploads();
    for (const status of [201, 409]) {
      const controller = new AbortController();
      const upload = api.uploadBook(new File(['file'], 'book.pdf'), controller.signal);
      await flushUploadImport();
      respond(requests.at(-1)!, status, status === 409 ? { book: sampleBook } : sampleBook);
      controller.abort();
      await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
    }
  });

  it('lets a slow upload make progress beyond the normal API timeout', async () => {
    vi.useFakeTimers();
    const requests = interceptUploads();
    const upload = api.uploadBook(new File(['file'], 'large.pdf'));
    await flushUploadImport();
    const [xhr] = requests;
    for (const loaded of [1, 2, 3]) {
      await vi.advanceTimersByTimeAsync(40_000);
      xhr.upload.dispatchEvent(new ProgressEvent('progress', { loaded }));
    }
    xhr.upload.dispatchEvent(new Event('load'));
    await vi.advanceTimersByTimeAsync(90_000);
    respond(xhr, 201, sampleBook);
    await expect(upload).resolves.toEqual({ book: sampleBook, duplicate: false });
    expect(requests).toHaveLength(1);
    expect(xhr.abort).not.toHaveBeenCalled();
  });

  it('aborts stalled uploads, distinguishes late server responses, and never resends', async () => {
    vi.useFakeTimers();
    const requests = interceptUploads();
    const file = new File(['abc'], 'book.epub');
    const stalled = expect(api.uploadBook(file)).rejects.toThrow('上传已停滞');
    await flushUploadImport();
    requests[0].upload.dispatchEvent(new ProgressEvent('progress', { loaded: 1 }));
    await vi.advanceTimersByTimeAsync(50_000);
    requests[0].upload.dispatchEvent(new ProgressEvent('progress', { loaded: 1 }));
    await vi.advanceTimersByTimeAsync(10_000);
    await stalled;
    const noResponse = expect(api.uploadBook(file)).rejects.toThrow('服务器未及时确认');
    await flushUploadImport();
    requests[1].upload.dispatchEvent(new Event('load'));
    await vi.advanceTimersByTimeAsync(120_000);
    await noResponse;
    expect(requests).toHaveLength(2);
    expect(requests[0].abort).toHaveBeenCalledTimes(2);
  });

  it('stops on cancellation or connection loss without retrying a multipart POST', async () => {
    vi.useFakeTimers();
    const requests = interceptUploads();
    const file = new File(['file'], 'book.epub');
    const controller = new AbortController();
    const upload = api.uploadBook(file, controller.signal);
    await flushUploadImport();
    controller.abort();
    await expect(upload).rejects.toMatchObject({ name: 'AbortError' });
    await expect(api.uploadBook(file, controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    const lost = api.uploadBook(file);
    await flushUploadImport();
    requests[1].dispatchEvent(new Event('error'));
    await expect(lost).rejects.toThrow('上传连接中断');
    await vi.runAllTimersAsync();
    expect(requests).toHaveLength(2);
  });

  it('recognizes duplicates and preserves server, empty-response, and authentication errors', async () => {
    const requests = interceptUploads();
    const file = new File(['file'], 'book.epub');
    const duplicate = api.uploadBook(file);
    await flushUploadImport();
    respond(requests[0], 409, { book: sampleBook });
    await expect(duplicate).resolves.toEqual({ book: sampleBook, duplicate: true });
    const conflict = api.uploadBook(file);
    await flushUploadImport();
    respond(requests[1], 409, { error: 'Conflict without book', book: { id: 123 } });
    await expect(conflict).rejects.toMatchObject({ status: 409, message: 'Conflict without book' });
    const empty = api.uploadBook(file);
    await flushUploadImport();
    respond(requests[2], 200);
    await expect(empty).rejects.toThrow('上传成功但响应为空');
    const unauthorized = api.uploadBook(file);
    await flushUploadImport();
    const generation = getAccessGeneration();
    respond(requests[3], 401, { error: 'expired' });
    await expect(unauthorized).rejects.toMatchObject({ status: 401, message: 'expired' });
    expect(getAccessGeneration()).not.toBe(generation);
  });

  it('uploads a cover and handles errors and empty responses', async () => {
    const blob = new Blob(['png-bytes'], { type: 'image/png' });
    globalThis.fetch = mockFetch({ body: { ...sampleBook, cover_path: 'covers/new.png' } });

    const updated = await api.uploadCover('book/1', blob, 'custom.png');
    expect(updated.cover_path).toBe('covers/new.png');
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/books/book%2F1/cover'),
      expect.objectContaining({ method: 'POST', body: expect.any(FormData) }),
    );

    globalThis.fetch = mockFetch({ ok: false, status: 413, body: {} });
    await expect(api.uploadCover('book/1', blob)).rejects.toMatchObject({
      status: 413,
      message: '上传封面失败',
    });

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
    } as Response);
    await expect(api.uploadCover('book/1', blob)).rejects.toMatchObject({
      message: '上传封面成功但响应为空',
    });
  });

  it('deletes a book cover and handles errors and empty responses', async () => {
    globalThis.fetch = mockFetch({
      body: { ...sampleBook, cover_path: '', cover_missing: true },
    });

    const updated = await api.deleteBookCover('book/1');
    expect(updated.cover_missing).toBe(true);
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/books/book%2F1/cover'),
      expect.objectContaining({ method: 'DELETE', credentials: 'include' }),
    );

    globalThis.fetch = mockFetch({ ok: false, status: 404, body: { error: '书籍不存在' } });
    await expect(api.deleteBookCover('book/1')).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      message: '书籍不存在',
    });

    globalThis.fetch = mockFetch({ ok: false, status: 500, body: {} });
    await expect(api.deleteBookCover('book/1')).rejects.toMatchObject({
      name: 'ApiError',
      status: 500,
      message: '移除封面失败',
    });

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      text: () => Promise.resolve(''),
    } as Response);
    await expect(api.deleteBookCover('book/1')).rejects.toMatchObject({
      name: 'ApiError',
      message: '移除封面成功但响应为空',
    });
  });

  it('fetches same-origin covers with thumb query, 404/500, and abort handling', async () => {
    const coverBlob = new Blob(['img']);
    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      blob: () => Promise.resolve(coverBlob),
    } as Response);

    await expect(api.fetchCover('book/1', 'thumb')).resolves.toBe(coverBlob);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      '/api/books/book%2F1/cover?size=thumb',
      expect.objectContaining({ credentials: 'include', cache: 'default' }),
    );

    globalThis.fetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      blob: () => Promise.resolve(coverBlob),
    } as Response);
    await expect(api.fetchCover('book/1', 'thumb', undefined, 'v1/abc')).resolves.toBe(coverBlob);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      '/api/books/book%2F1/cover?size=thumb&v=v1%2Fabc',
      expect.objectContaining({ credentials: 'include', cache: 'default' }),
    );

    // 404 returns null
    globalThis.fetch = mockFetch({ ok: false, status: 404 });
    await expect(api.fetchCover('book-1')).resolves.toBeNull();

    // 500 throws error
    globalThis.fetch = mockFetch({ ok: false, status: 500 });
    await expect(api.fetchCover('book-1')).rejects.toThrow('Cover fetch failed with status 500');

    // Caller abort signal returns null
    const controller = new AbortController();
    controller.abort();
    globalThis.fetch = vi.fn().mockRejectedValue(new DOMException('Aborted', 'AbortError'));
    await expect(api.fetchCover('book-1', 'thumb', controller.signal)).resolves.toBeNull();

    // Non-abort error rethrows
    globalThis.fetch = vi.fn().mockRejectedValue(new Error('offline'));
    await expect(api.fetchCover('book-1')).rejects.toThrow('offline');
  });
});

describe('api progress options and bookmarks CRUD', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('passes query parameters in listProgress and all fields in saveProgress', async () => {
    globalThis.fetch = mockFetch({ body: [] });
    const controller = new AbortController();
    await api.listProgress({
      bookIds: ['b1', 'b2'],
      updatedSince: '2026-01-01T00:00:00Z',
      signal: controller.signal,
    });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/progress?book_ids=b1%2Cb2&updated_since=2026-01-01T00%3A00%3A00Z'),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    globalThis.fetch = mockFetch({ body: {} });
    await api.saveProgress('book/1', 'cfi-1', 55, {
      expectedUpdatedAt: '2026-01-01T00:00:00Z',
      deviceId: 'dev-1',
    });
    expect(globalThis.fetch).toHaveBeenCalledWith(
      expect.stringContaining('/api/progress/book%2F1'),
      expect.objectContaining({
        method: 'POST',
        keepalive: true,
        body: JSON.stringify({
          cfi: 'cfi-1',
          percentage: 55,
          expected_updated_at: '2026-01-01T00:00:00Z',
          device_id: 'dev-1',
        }),
      }),
    );
  });

  it('lists, creates, and deletes bookmarks', async () => {
    const bookmark = {
      id: 'bm-1',
      book_id: 'book-1',
      user_id: 'reader',
      cfi: 'epubcfi(/6/2)',
      percentage: 12.5,
      chapter: '第一章',
      note: '好句',
      created_at: '2026-01-01T00:00:00Z',
    };

    globalThis.fetch = mockFetch({ body: [bookmark] });
    expect(await api.listBookmarks('book/1')).toEqual([bookmark]);
    expect(globalThis.fetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/api/books/book%2F1/bookmarks'),
      expect.any(Object),
    );

    globalThis.fetch = mockFetch({ body: bookmark });
    const created = await api.createBookmark('book/1', {
      cfi: bookmark.cfi,
      percentage: bookmark.percentage,
      chapter: bookmark.chapter,
      note: bookmark.note,
    });
    expect(created).toEqual(bookmark);
    expect(globalThis.fetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/api/books/book%2F1/bookmarks'),
      expect.objectContaining({
        method: 'POST',
        body: JSON.stringify({
          cfi: bookmark.cfi,
          percentage: bookmark.percentage,
          chapter: bookmark.chapter,
          note: bookmark.note,
        }),
      }),
    );

    globalThis.fetch = mockFetch({ body: null });
    await api.deleteBookmark('book/1', 'bm/1');
    expect(globalThis.fetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/api/books/book%2F1/bookmarks/bm%2F1'),
      expect.objectContaining({ method: 'DELETE' }),
    );
  });

  it('updates a bookmark note and propagates API errors', async () => {
    const updatedBookmark = {
      id: 'bm/1',
      book_id: 'book/1',
      user_id: 'reader',
      cfi: 'epubcfi(/6/2)',
      percentage: 12.5,
      chapter: '第一章',
      note: '更新后的笔记',
      created_at: '2026-01-01T00:00:00Z',
    };

    globalThis.fetch = mockFetch({ body: updatedBookmark });
    const result = await api.updateBookmark('book/1', 'bm/1', { note: '更新后的笔记' });
    expect(result).toEqual(updatedBookmark);
    expect(globalThis.fetch).toHaveBeenLastCalledWith(
      expect.stringContaining('/api/books/book%2F1/bookmarks/bm%2F1'),
      expect.objectContaining({
        method: 'PATCH',
        body: JSON.stringify({ note: '更新后的笔记' }),
      }),
    );

    globalThis.fetch = mockFetch({
      ok: false,
      status: 404,
      body: { error: 'bookmark not found' },
    });
    await expect(
      api.updateBookmark('book/1', 'missing', { note: '测试' }),
    ).rejects.toMatchObject({
      name: 'ApiError',
      status: 404,
      message: 'bookmark not found',
    });
  });
});

describe('lazy book mutation session isolation', () => {
  afterEach(() => {
    localStorage.clear();
    sessionStorage.clear();
    vi.doUnmock('@/lib/book-mutations-api');
    vi.doUnmock('@/lib/book-upload');
    vi.restoreAllMocks();
  });

  const lazyMutationCases: ReadonlyArray<
    readonly [string, (client: typeof api) => Promise<unknown>]
  > = [
    ['deleteBook', (client) => client.deleteBook('book-1')],
    ['deleteBooks', (client) => client.deleteBooks(['book-1', 'book-2'])],
    ['updateBook', (client) => client.updateBook('book-1', { title: 'Edited' })],
    ['renameBookCategory', (client) => client.renameBookCategory('Old', 'New')],
    ['updateBooksCategory', (client) => client.updateBooksCategory(['book-1'], 'Fiction')],
    ['reparseBook', (client) => client.reparseBook('book-1', 'auto')],
    ['batchReparseBooks', (client) => client.batchReparseBooks(['book-1'], 'auto')],
    ['getReparseJob', (client) => client.getReparseJob('job-1')],
    ['cancelReparseJob', (client) => client.cancelReparseJob('job-1')],
    ['uploadBook', (client) => client.uploadBook(new File(['epub'], 'book.epub'))],
    ['uploadCover', (client) => client.uploadCover('book-1', new Blob(['png']), 'cover.png')],
    ['deleteBookCover', (client) => client.deleteBookCover('book-1')],
  ];

  it('rejects lazy mutations when access rotates from initial null generation before dynamic import resolves', async () => {
    const fetchSpy = vi.fn();
    const xhrSendSpy = vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
    globalThis.fetch = fetchSpy;
    localStorage.removeItem(ACCESS_GENERATION_KEY);

    const pending = lazyMutationCases.map(([, invoke]) => invoke(api));
    setAccessGeneration('session-after-login');

    const errors = await Promise.all(pending.map((call) => call.catch((err: unknown) => err)));
    for (const err of errors) {
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ name: 'ApiError', status: 401 });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(xhrSendSpy).not.toHaveBeenCalled();
  });

  it('does not invalidate the new session manifest cache when stale reparseBook or getCurrentReparseJob settles after rotation', async () => {
    const manifestB: BookManifest = {
      book_id: 'shared-book',
      format: 'epub',
      mode: 'reflow',
      title: 'Session B Book',
      author: 'Author B',
      total_weight: 100,
      toc: [],
      sections: [],
    };
    const reparseStarted = deferred<void>();
    const currentJobStarted = deferred<void>();
    const staleReparse = deferred<Response>();
    const staleCurrentJob = deferred<Response>();
    let manifestCalls = 0;

    globalThis.fetch = vi.fn((input: string | URL | Request) => {
      const url = String(input);
      if (url.includes('/reparse?mode=')) {
        reparseStarted.resolve();
        return staleReparse.promise;
      }
      if (url === '/api/books/batch/reparse') {
        currentJobStarted.resolve();
        return staleCurrentJob.promise;
      }
      if (url.endsWith('/manifest')) {
        manifestCalls += 1;
        return Promise.resolve(Response.json(manifestB));
      }
      return Promise.resolve(Response.json({}));
    });

    setAccessGeneration('session-a');
    const pendingReparse = api.reparseBook('shared-book', 'auto');
    const pendingCurrentJob = api.getCurrentReparseJob();
    await Promise.all([reparseStarted.promise, currentJobStarted.promise]);

    setAccessGeneration('session-b');
    api.prefetchBookManifest('shared-book');
    expect(manifestCalls).toBe(1);

    const reparseResult = expect(pendingReparse).rejects.toThrow('network error from session-a');
    const currentJobResult = expect(pendingCurrentJob).rejects.toMatchObject({
      name: 'ApiError',
      status: 401,
    });

    staleReparse.reject(new Error('network error from session-a'));
    staleCurrentJob.resolve(Response.json({
      id: 'job-a',
      mode: 'auto',
      status: 'running',
      ids: ['shared-book'],
      updated_ids: ['shared-book'],
      failed_ids: [],
    }));

    await Promise.all([reparseResult, currentJobResult]);

    // Session B's prefetched manifest must remain intact (no second manifest fetch)
    await expect(api.getBookManifest('shared-book')).resolves.toEqual(manifestB);
    expect(manifestCalls).toBe(1);
  });

  it('rejects direct book-mutations-api calls with a stale generation without calling fetch or invalidating cache', async () => {
    const fetchSpy = vi.fn();
    const invalidateSpy = vi.fn();
    globalThis.fetch = fetchSpy;
    const mutations = await import('@/lib/book-mutations-api');

    setAccessGeneration('session-b');
    const staleCalls: Promise<unknown>[] = [
      mutations.renameBookCategory('Old', 'New', null),
      mutations.updateBook('book-1', { title: 'T' }, invalidateSpy, 'session-a'),
      mutations.deleteBook('book-1', invalidateSpy, 'session-a'),
      mutations.deleteBooks(['book-1'], invalidateSpy, 'session-a'),
      mutations.updateBooksCategory(['book-1'], 'Cat', 'session-a'),
      mutations.reparseBook('book-1', 'missing', invalidateSpy, 'session-a'),
      mutations.batchReparseBooks(['book-1'], 'missing', invalidateSpy, 'session-a'),
      mutations.getReparseJob('job-1', undefined, invalidateSpy, 'session-a'),
      mutations.cancelReparseJob('job-1', invalidateSpy, 'session-a'),
      mutations.uploadCover('book-1', new Blob(['png']), 'cover.png', 'session-a'),
      mutations.deleteBookCover('book-1', 'session-a'),
    ];

    const staleErrors = await Promise.all(
      staleCalls.map((call) => call.catch((err: unknown) => err)),
    );
    for (const err of staleErrors) {
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ name: 'ApiError', status: 401 });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(invalidateSpy).not.toHaveBeenCalled();
  });

  describe('with deferred dynamic chunk imports', () => {
    it.each(lazyMutationCases)(
      'rejects %s with 401 ApiError and never issues a request when access generation rotates while book-mutations-api import is pending',
      async (_name, invokeMutation) => {
        const importStarted = deferred<void>();
        const importGate = deferred<void>();
        const postBookFileSpy = vi.fn();
        const fetchSpy = vi.fn();
        const xhrSendSpy = vi.spyOn(XMLHttpRequest.prototype, 'send').mockImplementation(() => {});
        globalThis.fetch = fetchSpy;

        vi.resetModules();
        vi.doMock('@/lib/book-upload', () => ({ postBookFile: postBookFileSpy }));
        vi.doMock('@/lib/book-mutations-api', async (importOriginal) => {
          importStarted.resolve();
          await importGate.promise;
          return importOriginal<typeof import('@/lib/book-mutations-api')>();
        });

        try {
          const [{ api: freshApi, ApiError: FreshApiError }, { setAccessGeneration: setFreshGeneration }] =
            await Promise.all([
              import('@/lib/api'),
              import('@/lib/library-access'),
            ]);

          setFreshGeneration('session-a');
          const pending = invokeMutation(freshApi);
          await importStarted.promise;
          expect(fetchSpy).not.toHaveBeenCalled();
          expect(postBookFileSpy).not.toHaveBeenCalled();
          expect(xhrSendSpy).not.toHaveBeenCalled();

          setFreshGeneration('session-b');
          importGate.resolve();

          const error = await pending.catch((err: unknown) => err);
          expect(error).toBeInstanceOf(FreshApiError);
          expect(error).toMatchObject({ name: 'ApiError', status: 401 });
          expect(fetchSpy).not.toHaveBeenCalled();
          expect(postBookFileSpy).not.toHaveBeenCalled();
          expect(xhrSendSpy).not.toHaveBeenCalled();
        } finally {
          importGate.resolve();
          vi.doUnmock('@/lib/book-mutations-api');
          vi.doUnmock('@/lib/book-upload');
          vi.resetModules();
        }
      },
    );

    it('rejects uploadBook with 401 ApiError when access rotates while book-upload import is pending', async () => {
      const uploadChunkStarted = deferred<void>();
      const uploadChunkGate = deferred<void>();
      const postBookFileSpy = vi.fn();
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy;

      vi.resetModules();
      vi.doMock('@/lib/book-upload', async () => {
        uploadChunkStarted.resolve();
        await uploadChunkGate.promise;
        return { postBookFile: postBookFileSpy };
      });

      try {
        const [{ api: freshApi, ApiError: FreshApiError }, { setAccessGeneration: setFreshGeneration }] =
          await Promise.all([
            import('@/lib/api'),
            import('@/lib/library-access'),
          ]);

        localStorage.removeItem(ACCESS_GENERATION_KEY);
        const pending = freshApi.uploadBook(new File(['epub'], 'book.epub'));
        await uploadChunkStarted.promise;

        setFreshGeneration('session-b');
        uploadChunkGate.resolve();

        const error = await pending.catch((err: unknown) => err);
        expect(error).toBeInstanceOf(FreshApiError);
        expect(error).toMatchObject({ name: 'ApiError', status: 401 });
        expect(postBookFileSpy).not.toHaveBeenCalled();
        expect(fetchSpy).not.toHaveBeenCalled();
      } finally {
        uploadChunkGate.resolve();
        vi.doUnmock('@/lib/book-upload');
        vi.resetModules();
      }
    });

    it('aborts uploadBook and getReparseJob before or while book-mutations-api import is pending', async () => {
      const importStarted = deferred<void>();
      const importGate = deferred<void>();
      const postBookFileSpy = vi.fn();
      const fetchSpy = vi.fn();
      globalThis.fetch = fetchSpy;

      vi.resetModules();
      vi.doMock('@/lib/book-upload', () => ({ postBookFile: postBookFileSpy }));
      vi.doMock('@/lib/book-mutations-api', async (importOriginal) => {
        importStarted.resolve();
        await importGate.promise;
        return importOriginal<typeof import('@/lib/book-mutations-api')>();
      });

      try {
        const { api: freshApi } = await import('@/lib/api');

        const alreadyAborted = new AbortController();
        alreadyAborted.abort(new DOMException('Pre-aborted', 'AbortError'));
        await expect(
          freshApi.getReparseJob('job-pre', alreadyAborted.signal),
        ).rejects.toMatchObject({ name: 'AbortError' });
        await expect(
          freshApi.uploadBook(new File(['epub'], 'pre.epub'), alreadyAborted.signal),
        ).rejects.toMatchObject({ name: 'AbortError' });

        const midAbortJob = new AbortController();
        const midAbortUpload = new AbortController();
        const pendingJob = freshApi.getReparseJob('job-mid', midAbortJob.signal);
        const pendingUpload = freshApi.uploadBook(new File(['epub'], 'mid.epub'), midAbortUpload.signal);
        const jobResult = expect(pendingJob).rejects.toMatchObject({ name: 'AbortError' });
        const uploadResult = expect(pendingUpload).rejects.toMatchObject({ name: 'AbortError' });
        await importStarted.promise;

        midAbortJob.abort(new DOMException('Job aborted', 'AbortError'));
        midAbortUpload.abort(new DOMException('Upload aborted', 'AbortError'));
        importGate.resolve();

        await Promise.all([jobResult, uploadResult]);
        expect(fetchSpy).not.toHaveBeenCalled();
        expect(postBookFileSpy).not.toHaveBeenCalled();
      } finally {
        importGate.resolve();
        vi.doUnmock('@/lib/book-mutations-api');
        vi.doUnmock('@/lib/book-upload');
        vi.resetModules();
      }
    });

    it('evicts old versioned PDF page text prefetches and discards failed entries', async () => {
      const fetchMock = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.includes('/pages/99/text')) {
          return new Response(JSON.stringify({ error: 'failed' }), {
            status: 500,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return Response.json({ page: 1, width: 612, height: 792, spans: [] });
      });
      globalThis.fetch = fetchMock;

      for (let i = 0; i < 10; i += 1) {
        await api.getBookPDFPageText(`pdf-evict-${i}`, i, undefined, `hash-${i}`);
      }
      await expect(
        api.getBookPDFPageText('pdf-fail', 99, undefined, 'hash-fail'),
      ).rejects.toThrow();

      // Re-requesting failed entry triggers a fresh fetch because discard removed it.
      const before = fetchMock.mock.calls.length;
      await expect(
        api.getBookPDFPageText('pdf-fail', 99, undefined, 'hash-fail'),
      ).rejects.toThrow();
      expect(fetchMock.mock.calls.length).toBe(before + 1);
    });

    it('syncs content hashes across book fetches, prefetches, invalidation, and external generation rotation', async () => {
      prefetchReaderStage(undefined);
      prefetchReaderStage(null);

      const baseBook: Book = {
        id: 'hash-book',
        user_id: 'reader',
        title: 'Hash Book',
        author: 'Author',
        filename: 'hash.pdf',
        format: 'pdf',
        size: 1024,
        created_at: '2026-01-01T00:00:00Z',
      };
      let manifestCalls = 0;
      let pdfTextCalls = 0;
      let sectionCalls = 0;
      let progressCalls = 0;
      const manifestV1: BookManifest = {
        book_id: 'hash-book',
        format: 'pdf',
        mode: 'paged',
        title: 'PDF V1',
        author: 'Author',
        content_hash: 'hash-v1',
        total_weight: 10,
        toc: [],
        sections: [],
      };
      const manifestV2: BookManifest = { ...manifestV1, title: 'PDF V2', content_hash: 'hash-v2' };

      globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/api/books/hash-book')) {
          return Response.json({ ...baseBook, id: 'hash-book', format: 'pdf', content_hash: 'hash-v2' });
        }
        if (url.endsWith('/api/books/no-hash-book')) {
          return Response.json({ ...baseBook, id: 'no-hash-book', content_hash: undefined });
        }
        if (url.endsWith('/manifest')) {
          manifestCalls += 1;
          return Response.json(manifestCalls === 1 ? manifestV1 : manifestV2);
        }
        if (url.includes('/pages/0/text')) {
          pdfTextCalls += 1;
          return Response.json({ page: 0, width: 612, height: 792, spans: [] });
        }
        if (url.includes('/sections/0')) {
          sectionCalls += 1;
          return Response.json({ index: 0, html: '<p>hi</p>', css: '', base_href: '' });
        }
        if (url.includes('/api/progress/')) {
          progressCalls += 1;
          return Response.json({ book_id: 'hash-book', user_id: 'u', cfi: '', percentage: 0, updated_at: '' });
        }
        if (url.startsWith('/api/books?')) {
          const books = Array.from({ length: 260 }, (_, idx) => ({
            ...baseBook,
            id: `bulk-hash-${idx}`,
            content_hash: `bulk-h-${idx}`,
          }));
          return Response.json({ books });
        }
        return Response.json({});
      });

      setAccessGeneration('gen-sync-1');
      // Populate manifest, opening progress, section, and PDF text caches under hash-v1.
      api.prefetchBookManifest('hash-book', { contentHash: 'hash-v1' });
      api.prefetchReader('hash-book', { ...baseBook, id: 'hash-book', format: 'pdf', content_hash: 'hash-v1' });
      await api.getBookSection('hash-book', 0, undefined, 'hash-v1');
      await api.getBookPDFPageText('hash-book', 0, undefined, 'hash-v1');

      // Cache hit with an AbortSignal consumes the cached PDF text entry without a new fetch.
      const beforeSignalHit = pdfTextCalls;
      await api.getBookPDFPageText('hash-book', 0, new AbortController().signal, 'hash-v1');
      expect(pdfTextCalls).toBe(beforeSignalHit);

      // Repopulate PDF text cache under hash-v1, then fetch getBook returning hash-v2 -> invalidates all hash-v1 caches.
      await api.getBookPDFPageText('hash-book', 0, undefined, 'hash-v1');
      const fetchedV2 = await api.getBook('hash-book');
      expect(fetchedV2.content_hash).toBe('hash-v2');
      const noHash = await api.getBook('no-hash-book');
      expect(noHash.id).toBe('no-hash-book');

      // Manifest and PDF text caches were invalidated by hash-v1 -> hash-v2 change.
      const manifestAfter = await api.getBookManifest('hash-book');
      expect(manifestAfter.content_hash).toBe('hash-v2');
      expect(manifestCalls).toBe(2);
      expect(sectionCalls).toBe(1);
      expect(progressCalls).toBeGreaterThanOrEqual(1);

      // Exercise invalidateBook clearing recentPDFPageTexts via deleteBook.
      await api.getBookPDFPageText('hash-book', 0, undefined, 'hash-v2');
      const pdfCallsBeforeDelete = pdfTextCalls;
      await api.deleteBook('hash-book');
      await api.getBookPDFPageText('hash-book', 0, undefined, 'hash-v2');
      expect(pdfTextCalls).toBe(pdfCallsBeforeDelete + 1);

      // Exercise knownBookHashes LRU eviction beyond 256 entries, plus missing-field fallbacks.
      await api.listBooksPage();
      globalThis.fetch = vi.fn(async (input: string | URL | Request) => {
        const url = String(input);
        if (url.startsWith('/api/books?')) {
          return Response.json({
            books: undefined,
            progress: { 'no-cfi': { book_id: 'no-cfi', user_id: 'u', cfi: '', percentage: 0, updated_at: '' } },
          });
        }
        if (url.startsWith('/api/books/status')) {
          return Response.json({});
        }
        if (url.endsWith('/api/books/')) {
          return Response.json({ ...baseBook, id: '', content_hash: 'empty-id-hash' });
        }
        if (url.endsWith('/api/books/fallback-id')) {
          return Response.json({ ...baseBook, id: '', content_hash: 'fallback-hash' });
        }
        if (url.includes('/pages/2/text')) {
          return Response.json({ page: 2, width: 612, height: 792, spans: [] });
        }
        return Response.json({});
      });
      await api.listBooksPage(undefined, 20, '' as unknown as 'recent_read');
      await api.getBooksStatus(['b1']);
      await api.getBook('');
      await api.getBook('fallback-id');
      // Exercise predictPDFPage legacy-cfi branch.
      api.prefetchReader(
        'pdf-legacy',
        { ...baseBook, id: 'pdf-legacy', format: 'pdf', content_hash: 'legacy-h' },
        { cfi: 'epubcfi(/6/6!/4/2)' },
      );

      // External localStorage generation change between fetchApi settlement and api.ts continuation.
      const makePostSettlementRotateResponse = (payload: unknown, nextGen: string) => ({
        ok: true,
        status: 200,
        headers: new Headers(),
        text: () => {
          void Promise.resolve().then(() =>
            Promise.resolve().then(() => {
              localStorage.setItem(ACCESS_GENERATION_KEY, nextGen);
            }),
          );
          return Promise.resolve(JSON.stringify(payload));
        },
      }) as Response;
      globalThis.fetch = vi.fn((input: string | URL | Request) => {
        const url = String(input);
        if (url.endsWith('/manifest')) {
          return Promise.resolve(
            makePostSettlementRotateResponse(
              { ...manifestV1, book_id: 'ext-book', content_hash: 'ext-h1' },
              'gen-ext-b',
            ),
          );
        }
        if (url.includes('/pages/2/text')) {
          return Promise.resolve(
            makePostSettlementRotateResponse(
              { page: 2, width: 612, height: 792, spans: [] },
              'gen-ext-c',
            ),
          );
        }
        return Promise.resolve(Response.json({}));
      });
      setAccessGeneration('gen-ext-a');
      api.prefetchBookManifest('ext-book', { contentHash: 'ext-h1' });
      await new Promise((r) => setTimeout(r, 0));

      setAccessGeneration('gen-ext-b');
      await api.getBookPDFPageText('ext-book', 2, undefined, 'ext-h1');

      // Subsequent fetch should not reuse the discarded manifest cache.
      let secondManifest = 0;
      globalThis.fetch = vi.fn(async () => {
        secondManifest += 1;
        return Response.json({ ...manifestV1, book_id: 'ext-book', content_hash: 'ext-h1' });
      });
      await api.getBookManifest('ext-book');
      expect(secondManifest).toBe(1);
    });
  });
});
