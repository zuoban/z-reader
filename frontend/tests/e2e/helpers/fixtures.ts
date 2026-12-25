import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { Page, Route } from '@playwright/test';
import type { BatchReparseBooksResponse, ReparseMode } from '../../../src/lib/api';

export const MOCK_USER = {
  id: 'user-visual-1',
  username: 'reader',
  created_at: '2026-01-15T08:00:00Z',
  updated_at: '2026-01-15T08:00:00Z',
};

export const MOCK_BOOKS = [
  {
    id: 'book-1',
    user_id: MOCK_USER.id,
    title: '红楼梦',
    author: '曹雪芹',
    filename: 'hongloumeng.epub',
    format: 'epub',
    size: 2_450_000,
    category: '古典',
    created_at: '2026-01-10T10:00:00Z',
    processing_state: 'ready' as const,
  },
  {
    id: 'book-2',
    user_id: MOCK_USER.id,
    title: '三体',
    author: '刘慈欣',
    filename: 'santi.epub',
    format: 'epub',
    size: 1_820_000,
    category: '科幻',
    created_at: '2026-01-12T12:00:00Z',
    processing_state: 'ready' as const,
  },
  {
    id: 'book-3',
    user_id: MOCK_USER.id,
    title: '人类简史',
    author: '尤瓦尔·赫拉利',
    filename: 'sapiens.pdf',
    format: 'pdf',
    size: 8_120_000,
    created_at: '2026-01-14T09:30:00Z',
    processing_state: 'ready' as const,
  },
  {
    id: 'book-4',
    user_id: MOCK_USER.id,
    title: '夜航西飞',
    author: '未知作者',
    filename: 'night.mobi',
    format: 'mobi',
    size: 980_000,
    category: '随笔',
    created_at: '2026-01-16T15:20:00Z',
    processing_state: 'ready' as const,
  },
];

export type ThemePreset = 'light' | 'sepia' | 'green' | 'dark';

function json(route: Route, body: unknown, status = 200) {
  return route.fulfill({
    status,
    contentType: 'application/json',
    body: JSON.stringify(body),
  });
}

/** Stabilize fonts/animations before visual capture. */
export async function prepareVisualPage(page: Page) {
  await page.addStyleTag({
    content: `
      *, *::before, *::after {
        animation-duration: 0s !important;
        animation-delay: 0s !important;
        transition-duration: 0s !important;
        transition-delay: 0s !important;
        caret-color: transparent !important;
      }
      .paper-reveal,
      .paper-reveal-soft {
        opacity: 1 !important;
        transform: none !important;
        filter: none !important;
        animation: none !important;
      }
    `,
  });

  await page.evaluate(async () => {
    if ('fonts' in document) {
      await document.fonts.ready;
    }
  });
}

/**
 * Seed theme/session before page JS. Must run before page.goto.
 * Also blocks service-worker script fetches so SW cannot hijack API traffic.
 */
export async function installBrowserStubs(
  page: Page,
  options: { preset?: ThemePreset; authenticated?: boolean; readerChrome?: 'visible' | 'default' } = {}
) {
  const { preset = 'light', authenticated = false, readerChrome = 'visible' } = options;

  await page.route('**/sw.js', async (route) => {
    await route.fulfill({
      status: 404,
      contentType: 'text/plain',
      body: 'service worker disabled in e2e',
    });
  });

  await page.addInitScript(
    ({ presetValue, user, isAuthed, chromeVisible }) => {
      // The reader starts immersive by default; most specs need the toolbar on screen.
      if (chromeVisible && !localStorage.getItem('z-reader-chrome')) {
        localStorage.setItem('z-reader-chrome', 'visible');
      }
      try {
        const raw = localStorage.getItem('z-reader-theme');
        const current = raw ? JSON.parse(raw) : {};
        localStorage.setItem(
          'z-reader-theme',
          JSON.stringify({ ...current, preset: presetValue })
        );
      } catch {
        localStorage.setItem('z-reader-theme', JSON.stringify({ preset: presetValue }));
      }

      if (isAuthed) {
        localStorage.setItem('user', JSON.stringify(user));
      } else {
        localStorage.removeItem('user');
        localStorage.removeItem('token');
      }

      // Soft-disable registration without removing the ServiceWorker API surface
      // (hard-deleting navigator.serviceWorker can crash app bootstrap).
      try {
        if (navigator.serviceWorker?.register) {
          navigator.serviceWorker.register = async () => {
            throw new Error('service worker disabled in e2e');
          };
        }
      } catch {
        // ignore
      }
    },
    {
      presetValue: preset,
      user: MOCK_USER,
      isAuthed: authenticated,
      chromeVisible: readerChrome === 'visible',
    }
  );
}

export async function mockAuthVerified(page: Page) {
  await page.route('**/api/books/batch/reparse', async (route) => {
    if (route.request().method() === 'GET') await json(route, null);
    else await route.fallback();
  });
  await page.route('**/api/auth/verify**', async (route) => {
    await json(route, { valid: true, password_required: true });
  });
}

export async function mockAuthUnauthorized(page: Page) {
  await page.route('**/api/auth/verify**', async (route) => {
    await json(route, { error: 'Unauthorized' }, 401);
  });
}

async function mockShelfCommon(page: Page) {
  await page.route('**/api/progress**', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback();
      return;
    }
    // Only list endpoint; ignore POST progress saves.
    const url = route.request().url();
    if (/\/api\/progress\/[^/?]+/.test(url)) {
      await json(route, {
        book_id: 'book-1',
        user_id: MOCK_USER.id,
        cfi: 'epubcfi(/6/4!/4/2/2)',
        percentage: 0,
        updated_at: '2026-01-20T08:00:00Z',
      });
      return;
    }
    await json(route, [
      {
        book_id: 'book-1',
        user_id: MOCK_USER.id,
        cfi: 'epubcfi(/6/4!/4/2/2)',
        percentage: 42.5,
        updated_at: '2026-01-20T08:00:00Z',
      },
      {
        book_id: 'book-2',
        user_id: MOCK_USER.id,
        cfi: 'epubcfi(/6/4!/4/2/2)',
        percentage: 8,
        updated_at: '2026-01-18T08:00:00Z',
      },
    ]);
  });

  await page.route('**/api/categories**', async (route) => {
    await json(route, ['古典', '科幻', '随笔']);
  });

  await page.route(/\/api\/books\/[^/]+\/cover/, async (route) => {
    await route.fulfill({ status: 404, body: 'not found' });
  });
}

export async function mockEmptyShelfApis(page: Page) {
  await mockShelfCommon(page);

  await page.route('**/api/books/summary**', async (route) => {
    await json(route, { total: 0, uncategorized: 0, categories: {} });
  });

  await page.route('**/api/books**', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback();
      return;
    }
    const url = new URL(route.request().url());
    const path = url.pathname;

    if (path.endsWith('/summary')) {
      await json(route, { total: 0, uncategorized: 0, categories: {} });
      return;
    }
    if (path.includes('/cover')) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }
    // list / search pages
    if (path.endsWith('/books') || path.endsWith('/search')) {
      await json(route, { books: [] });
      return;
    }
    await route.fallback();
  });
}

function buildCategoryCounts(books: typeof MOCK_BOOKS) {
  return books.reduce<Record<string, number>>((acc, book) => {
    const category = book.category?.trim();
    if (category) {
      acc[category] = (acc[category] ?? 0) + 1;
    }
    return acc;
  }, {});
}

function matchesSearchQuery(
  book: (typeof MOCK_BOOKS)[number],
  query: string
): boolean {
  if (!query) return true;
  const haystack = [book.title, book.author, book.filename, book.category, book.format]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return haystack.includes(query);
}

export async function mockPopulatedShelfApis(page: Page) {
  await mockShelfCommon(page);

  await page.route('**/api/books**', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback();
      return;
    }
    const url = new URL(route.request().url());
    const path = url.pathname;

    if (path.endsWith('/summary')) {
      await json(route, {
        total: MOCK_BOOKS.length,
        uncategorized: MOCK_BOOKS.filter((book) => !book.category).length,
        categories: buildCategoryCounts(MOCK_BOOKS),
        resume_book: { id: 'book-1', title: '红楼梦', author: '曹雪芹', percentage: 42.5 },
      });
      return;
    }
    if (path.includes('/cover')) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }
    if (path.endsWith('/search')) {
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      const matched = MOCK_BOOKS.filter((book) => matchesSearchQuery(book, q));
      await json(route, { books: matched });
      return;
    }
    if (path.endsWith('/books')) {
      await json(route, { books: MOCK_BOOKS });
      return;
    }
    // single book GET /api/books/:id
    const bookMatch = path.match(/\/api\/books\/([^/]+)$/);
    if (bookMatch) {
      const book = MOCK_BOOKS.find((item) => item.id === bookMatch[1]);
      if (book) {
        await json(route, book);
        return;
      }
    }
    await route.fallback();
  });
}

export type MutableMockBook = (typeof MOCK_BOOKS)[number] & {
  cover_path?: string;
  cover_thumb_path?: string;
  cover_missing?: boolean;
};

export type MutableShelfMock = {
  books: MutableMockBook[];
  deleteCalls: string[][];
  categoryCalls: Array<{ ids: string[]; category: string | null }>;
  reparseCalls: Array<{ id: string; mode: string | null }>;
  batchReparseCalls: Array<{ ids: string[]; mode: ReparseMode }>;
  updateCalls: Array<{ id: string; title?: string; author?: string }>;
  coverUploadCalls: string[];
  coverDeleteCalls: string[];
};

// Minimal valid 1x1 PNG bytes for custom cover upload E2E verification.
const TINY_PNG_BYTES = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

/**
 * Mutable catalog for batch delete / category / reparse / metadata / cover e2e.
 */
export async function mockMutableShelfApis(page: Page): Promise<MutableShelfMock> {
  let job: BatchReparseBooksResponse | null = null;
  const uploadedCovers = new Map<string, Buffer>();
  const state: MutableShelfMock = {
    books: MOCK_BOOKS.map((book) => ({ ...book })),
    deleteCalls: [],
    categoryCalls: [],
    reparseCalls: [],
    batchReparseCalls: [],
    updateCalls: [],
    coverUploadCalls: [],
    coverDeleteCalls: [],
  };

  await mockShelfCommon(page);

  await page.route('**/api/books**', async (route) => {
    const method = route.request().method();
    const url = new URL(route.request().url());
    const path = url.pathname;

    if (method === 'POST' && path.includes('/batch/delete')) {
      let ids: string[] = [];
      try {
        const body = route.request().postDataJSON() as { ids?: string[] };
        ids = body.ids ?? [];
      } catch {
        // ignore
      }
      state.deleteCalls.push(ids);
      const idSet = new Set(ids);
      state.books = state.books.filter((book) => !idSet.has(book.id));
      await json(route, { deleted_ids: ids });
      return;
    }

    if (method === 'POST' && path.includes('/batch/category')) {
      let ids: string[] = [];
      let category: string | null = null;
      try {
        const body = route.request().postDataJSON() as {
          ids?: string[];
          category?: string | null;
        };
        ids = body.ids ?? [];
        category = body.category?.trim() || null;
      } catch {
        // ignore
      }
      state.categoryCalls.push({ ids, category });
      const idSet = new Set(ids);
      state.books = state.books.map((book) =>
        idSet.has(book.id) ? { ...book, category: category ?? undefined } : book
      );
      const updated = state.books.filter((book) => idSet.has(book.id));
      await json(route, { books: updated });
      return;
    }

    if (path === '/api/books/batch/reparse') {
      if (method === 'GET') {
        await json(route, job);
        return;
      }
      if (job?.status === 'queued' || job?.status === 'running') {
        await json(route, { error: '已有解析任务在运行' }, 409);
        return;
      }
      const { ids, mode } = route.request().postDataJSON() as { ids: string[]; mode: ReparseMode };
      state.batchReparseCalls.push({ ids, mode });
      job = {
        id: `job-${state.batchReparseCalls.length}`, ids, mode, status: 'queued',
        updated_ids: [], failed_ids: [],
      };
      await json(route, job, 202);
      return;
    }
    if (job && method === 'POST' && path === `/api/books/batch/reparse/${job.id}/cancel`) {
      job.status = 'cancelled';
      await json(route, job);
      return;
    }
    if (job && method === 'GET' && path === `/api/books/batch/reparse/${job.id}`) {
      if (job.status !== 'queued') {
        await json(route, job);
        return;
      }
      const { ids, mode } = job;
      const idSet = new Set(ids);
      state.books = state.books.map((book) =>
        idSet.has(book.id)
          ? {
              ...book,
              title: mode === 'missing' || book.title.endsWith('（已重刷）')
                ? book.title
                : `${book.title}（已重刷）`,
              author: book.author === '未知作者' ? '柏瑞尔·马卡姆' : book.author,
            }
          : book
      );
      const updated = state.books.filter((book) => idSet.has(book.id));
      job.status = 'completed';
      job.updated_ids = updated.map((book) => book.id);
      job.failed_ids = ids.filter((id) => !updated.some((book) => book.id === id));
      await json(route, job);
      return;
    }

    const singleReparseMatch =
      method === 'POST' ? path.match(/\/api\/books\/([^/]+)\/reparse$/) : null;
    if (singleReparseMatch) {
      const targetId = singleReparseMatch[1];
      state.reparseCalls.push({ id: targetId, mode: url.searchParams.get('mode') });
      let updatedBook: (typeof MOCK_BOOKS)[number] | undefined;
      state.books = state.books.map((book) => {
        if (book.id !== targetId) return book;
        updatedBook = {
          ...book,
          author: book.author === '未知作者' ? '柏瑞尔·马卡姆' : `${book.author}（已重刷）`,
        };
        return updatedBook;
      });
      if (updatedBook) {
        await json(route, updatedBook);
        return;
      }
      await json(route, { error: '书籍不存在' }, 404);
      return;
    }

    const coverUploadMatch =
      method === 'POST' ? path.match(/\/api\/books\/([^/]+)\/cover$/) : null;
    if (coverUploadMatch) {
      const targetId = coverUploadMatch[1];
      state.coverUploadCalls.push(targetId);
      const coverPath = `${targetId}.custom-${state.coverUploadCalls.length}.cover.png`;
      uploadedCovers.set(targetId, TINY_PNG_BYTES);
      let updatedBook: MutableMockBook | undefined;
      state.books = state.books.map((book) => {
        if (book.id !== targetId) return book;
        const nextBook: MutableMockBook = {
          ...book,
          cover_path: coverPath,
          cover_missing: false,
        };
        updatedBook = nextBook;
        return nextBook;
      });
      if (updatedBook) {
        await json(route, updatedBook);
        return;
      }
      await json(route, { error: '书籍不存在' }, 404);
      return;
    }

    const coverDeleteMatch =
      method === 'DELETE' ? path.match(/\/api\/books\/([^/]+)\/cover$/) : null;
    if (coverDeleteMatch) {
      const targetId = coverDeleteMatch[1];
      state.coverDeleteCalls.push(targetId);
      uploadedCovers.delete(targetId);
      let updatedBook: MutableMockBook | undefined;
      state.books = state.books.map((book) => {
        if (book.id !== targetId) return book;
        const nextBook: MutableMockBook = {
          ...book,
          cover_path: '',
          cover_thumb_path: '',
          cover_missing: true,
        };
        updatedBook = nextBook;
        return nextBook;
      });
      if (updatedBook) {
        await json(route, updatedBook);
        return;
      }
      await json(route, { error: '书籍不存在' }, 404);
      return;
    }

    const patchBookMatch =
      method === 'PATCH' ? path.match(/\/api\/books\/([^/]+)$/) : null;
    if (patchBookMatch) {
      const targetId = patchBookMatch[1];
      let payload: { title?: string; author?: string } = {};
      try {
        payload = route.request().postDataJSON() as { title?: string; author?: string };
      } catch {
        // ignore
      }
      state.updateCalls.push({ id: targetId, ...payload });
      let updatedBook: MutableMockBook | undefined;
      state.books = state.books.map((book) => {
        if (book.id !== targetId) return book;
        const nextBook: MutableMockBook = {
          ...book,
          ...(payload.title !== undefined ? { title: payload.title } : {}),
          ...(payload.author !== undefined ? { author: payload.author } : {}),
        };
        updatedBook = nextBook;
        return nextBook;
      });
      if (updatedBook) {
        await json(route, updatedBook);
        return;
      }
      await json(route, { error: '书籍不存在' }, 404);
      return;
    }

    if (method !== 'GET') {
      await route.fallback();
      return;
    }

    if (path.endsWith('/summary')) {
      await json(route, {
        total: state.books.length,
        uncategorized: state.books.filter((book) => !book.category).length,
        categories: buildCategoryCounts(state.books),
      });
      return;
    }
    const getCoverMatch = path.match(/\/api\/books\/([^/]+)\/cover$/);
    if (getCoverMatch) {
      const customCover = uploadedCovers.get(getCoverMatch[1]);
      if (customCover) {
        await route.fulfill({
          status: 200,
          contentType: 'image/png',
          body: customCover,
        });
        return;
      }
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }
    const category = url.searchParams.get('category');
    const uncategorized = url.searchParams.get('uncategorized') === 'true';
    const categoryBooks = state.books.filter((book) =>
      (!category || book.category === category) &&
      (!uncategorized || !book.category)
    );
    if (path.endsWith('/search')) {
      const q = (url.searchParams.get('q') ?? '').trim().toLowerCase();
      const matched = categoryBooks.filter((book) => matchesSearchQuery(book, q));
      await json(route, { books: matched });
      return;
    }
    if (path.endsWith('/books')) {
      await json(route, { books: categoryBooks });
      return;
    }
    const bookMatch = path.match(/\/api\/books\/([^/]+)$/);
    if (bookMatch) {
      const book = state.books.find((item) => item.id === bookMatch[1]);
      if (book) {
        await json(route, book);
        return;
      }
      await json(route, { error: 'not found' }, 404);
      return;
    }
    await route.fallback();
  });

  return state;
}

const PAGINATED_CATEGORIES = ['古典', '科幻', '随笔'] as const;

/** Deterministic catalog for pagination / virtual-list e2e. */
export function makeMockBooks(count: number, startIndex = 0) {
  return Array.from({ length: count }, (_, offset) => {
    const n = startIndex + offset + 1;
    const category: string = PAGINATED_CATEGORIES[n % PAGINATED_CATEGORIES.length];
    return {
      id: `book-${n}`,
      user_id: MOCK_USER.id,
      title: `测试图书 ${n}`,
      author: `作者 ${((n - 1) % 12) + 1}`,
      filename: `book-${n}.epub`,
      format: 'epub',
      size: 1_000_000 + n * 1000,
      category,
      created_at: `2026-01-${String((n % 28) + 1).padStart(2, '0')}T10:00:00Z`,
      processing_state: 'ready' as const,
    };
  });
}

export type PaginatedShelfMock = {
  /** Cursor values requested for list/search pages (null = first page). */
  listCursors: Array<string | null>;
  total: number;
  books: ReturnType<typeof makeMockBooks>;
};

/**
 * Cursor-paginated shelf APIs for virtual grid / infinite-load tests.
 * Cursor is a decimal offset string; optional chunkSize caps each page
 * (simulates short pages so fill-viewport load-more can fire without scrolling).
 */
export async function mockPaginatedShelfApis(
  page: Page,
  options: { total?: number; chunkSize?: number } = {}
): Promise<PaginatedShelfMock> {
  const total = options.total ?? 80;
  const chunkSize = options.chunkSize;
  const books = makeMockBooks(total);
  const state: PaginatedShelfMock = {
    listCursors: [],
    total,
    books,
  };

  const categoryCounts = books.reduce<Record<string, number>>((acc, book) => {
    if (book.category) {
      acc[book.category] = (acc[book.category] ?? 0) + 1;
    }
    return acc;
  }, {});

  await mockShelfCommon(page);

  await page.route('**/api/books**', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback();
      return;
    }
    const url = new URL(route.request().url());
    const path = url.pathname;

    if (path.endsWith('/summary')) {
      await json(route, {
        total,
        uncategorized: 0,
        categories: categoryCounts,
      });
      return;
    }
    if (path.includes('/cover')) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }

    if (path.endsWith('/books') || path.endsWith('/search')) {
      const cursorParam = url.searchParams.get('cursor');
      const requestedLimit = Number(url.searchParams.get('limit') || '50');
      const limit = Math.max(
        1,
        chunkSize ? Math.min(chunkSize, requestedLimit) : requestedLimit
      );
      const start = cursorParam ? Number.parseInt(cursorParam, 10) || 0 : 0;
      state.listCursors.push(cursorParam);
      const category = url.searchParams.get('category');
      const uncategorized = url.searchParams.get('uncategorized') === 'true';
      const query = url.searchParams.get('q')?.toLowerCase();
      const matchingBooks = books.filter(book =>
        (!category || book.category === category) &&
        (!uncategorized || !book.category) &&
        (!query || `${book.title} ${book.author}`.toLowerCase().includes(query)));
      const pageBooks = matchingBooks.slice(start, start + limit);
      const nextStart = start + pageBooks.length;
      await json(route, {
        books: pageBooks,
        next_cursor: nextStart < matchingBooks.length ? String(nextStart) : undefined,
      });
      return;
    }

    const bookMatch = path.match(/\/api\/books\/([^/]+)$/);
    if (bookMatch) {
      const book = books.find((item) => item.id === bookMatch[1]);
      if (book) {
        await json(route, book);
        return;
      }
    }
    await route.fallback();
  });

  return state;
}

export async function mockShelfLoadError(page: Page) {
  await page.route('**/api/progress**', async (route) => {
    await json(route, []);
  });
  await page.route('**/api/categories**', async (route) => {
    await json(route, []);
  });
  await page.route('**/api/books**', async (route) => {
    if (route.request().method() !== 'GET') {
      await route.fallback();
      return;
    }
    await json(route, { error: 'database unavailable' }, 500);
  });
}

/**
 * Reader book open fails after auth succeeds.
 * Uses a single catch-all API mock so nothing falls through to a live backend
 * (which can 401 and bounce the app back to /login).
 */
export async function mockReaderBookOpenError(page: Page, bookId = 'book-1') {
  const book = MOCK_BOOKS.find((item) => item.id === bookId) ?? MOCK_BOOKS[0];

  await page.route('**/api/**', async (route) => {
    const method = route.request().method();
    const url = new URL(route.request().url());
    const path = url.pathname;

    if (path.includes('/auth/verify')) {
      await json(route, { valid: true, password_required: true });
      return;
    }

    if (path.includes('/progress')) {
      if (method !== 'GET') {
        await json(route, {
          book_id: book.id,
          user_id: MOCK_USER.id,
          cfi: '',
          percentage: 0,
          updated_at: '2026-01-20T08:00:00Z',
        });
        return;
      }
      // getProgress(/api/progress/:id) or list
      if (/\/api\/progress\/[^/]+$/.test(path)) {
        await json(route, {
          book_id: book.id,
          user_id: MOCK_USER.id,
          cfi: '',
          percentage: 0,
          updated_at: '2026-01-20T08:00:00Z',
        });
        return;
      }
      await json(route, []);
      return;
    }

    if (path.includes('/bookmarks')) {
      await json(route, []);
      return;
    }

    if (path.includes('/manifest') || path.includes('/file')) {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({ error: 'book manifest unavailable' }),
      });
      return;
    }

    if (path.includes('/cover')) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }

    if (path.endsWith(`/books/${book.id}`)) {
      await json(route, book);
      return;
    }

    // Never fall through to a real backend during visual runs.
    await json(route, { error: `unmocked ${method} ${path}` }, 404);
  });
}

/** Keep auth verify pending so reader shows auth loading chrome. */
export async function mockAuthVerifyHanging(page: Page) {
  await page.route('**/api/auth/verify**', async () => {
    // Never resolve — page stays on ReaderAuthLoading.
    await new Promise(() => {});
  });
}

export type ReaderMockBookmark = {
  id: string;
  mark?: string;
  quote?: string;
  book_id: string;
  user_id: string;
  cfi: string;
  percentage: number;
  chapter: string;
  note: string;
  created_at: string;
};

export type ReaderHappyPathMock = {
  book: (typeof MOCK_BOOKS)[number];
  progressSaves: Array<{ cfi: string; percentage: number }>;
  bookmarks: ReaderMockBookmark[];
  bookmarkUpdates: Array<{ id: string; note: string }>;
  fileHits: number;
  manifestHits: number;
  sectionHits: number;
};

export type ReaderFixtureFormat = 'epub' | 'pdf' | 'mobi' | 'azw3';

export type ReaderFixtureOptions = {
  filename: string;
  title: string;
  author?: string;
  format?: ReaderFixtureFormat;
  contentType?: string;
};

const READER_FIXTURE_CONTENT_TYPES: Record<string, string> = {
  epub: 'application/epub+zip',
  pdf: 'application/pdf',
  mobi: 'application/x-mobipocket-ebook',
  azw3: 'application/vnd.amazon.ebook',
};

function buildMockReflowSections(format: ReaderFixtureFormat) {
  if (format === 'mobi') {
    return [
      {
        index: 0,
        label: '第一章 开篇',
        css: '',
        blocks: ['第一章 开篇', 'Hello MOBI Reader. 这是用于端到端测试的 MOBI 正文内容。'],
        html: '<h1 data-zr-block="0">第一章 开篇</h1><p data-zr-block="1">Hello MOBI Reader. 这是用于端到端测试的 MOBI 正文内容。</p>',
      },
      {
        index: 1,
        label: '第二章 续篇',
        css: '',
        blocks: ['第二章 续篇', 'Second MOBI Section. 继续阅读第二章内容。'],
        html: '<h1 data-zr-block="0">第二章 续篇</h1><p data-zr-block="1">Second MOBI Section. 继续阅读第二章内容。</p>',
      },
    ];
  }
  if (format === 'azw3') {
    return [
      {
        index: 0,
        label: '第一章 开篇',
        css: '',
        blocks: ['第一章 开篇', 'Hello AZW3 Reader. 这是用于端到端测试的 AZW3 正文内容。'],
        html: '<h1 data-zr-block="0">第一章 开篇</h1><p data-zr-block="1">Hello AZW3 Reader. 这是用于端到端测试的 AZW3 正文内容。</p>',
      },
      {
        index: 1,
        label: '第二章 续篇',
        css: '',
        blocks: ['第二章 续篇', 'Second AZW3 Section. 继续阅读第二章内容。'],
        html: '<h1 data-zr-block="0">第二章 续篇</h1><p data-zr-block="1">Second AZW3 Section. 继续阅读第二章内容。</p>',
      },
    ];
  }
  return [
    {
      index: 0,
      label: '第一章 开篇',
      css: '.isolated-book-rule { letter-spacing: 0.5px; }',
      blocks: [
        '第一章 开篇',
        'Hello Z Reader. 这是第一章第一段用于端到端测试的中文正文内容，用来确保语音朗读在切分首个片段后仍有足够的后续文本可以连续预加载与播放。',
        '第一章第二段继续补充用于背景朗读与跨句跳转验证的测试句子，确保前后台切换时音频队列持续衔接不断流。',
      ],
      html:
        '<h1 id="ch1" data-zr-block="0">第一章 开篇</h1>' +
        '<p class="isolated-book-rule" data-zr-block="1">Hello Z Reader. 这是第一章第一段用于端到端测试的中文正文内容，用来确保语音朗读在切分首个片段后仍有足够的后续文本可以连续预加载与播放。</p>' +
        '<p data-zr-block="2">第一章第二段继续补充用于背景朗读与跨句跳转验证的测试句子，确保前后台切换时音频队列持续衔接不断流。<a href="#" data-zr-href="zr:v1:sec=1">跳转到第二章</a></p>',
    },
    {
      index: 1,
      label: '第二章 续篇',
      css: '',
      blocks: [
        '第二章 续篇',
        '样例书第二章。继续阅读第二章的内容，用于验证跨章节搜索定位、书签跳转、目录切换以及后台朗读无缝跨章衔接。',
      ],
      html:
        '<h1 id="ch2" data-zr-block="0">第二章 续篇</h1>' +
        '<p data-zr-block="1">样例书第二章。继续阅读第二章的内容，用于验证跨章节搜索定位、书签跳转、目录切换以及后台朗读无缝跨章衔接。</p>',
    },
  ];
}

/**
 * Reader happy-path APIs: mocked server-side manifest, sections, PDF pages,
 * streaming content search, and stateful progress/bookmarks.
 * Keeps /file tracking so tests can assert whole-book download stays at 0.
 */
export async function mockReaderHappyPath(
  page: Page,
  bookId = 'book-1',
  fixture: ReaderFixtureOptions = { filename: 'sample.epub', title: 'E2E Sample Book' }
): Promise<ReaderHappyPathMock> {
  const inferredFormat = (
    fixture.format ??
    (path.extname(fixture.filename).slice(1).toLowerCase() || 'epub')
  ) as ReaderFixtureFormat;
  const contentType =
    fixture.contentType ??
    READER_FIXTURE_CONTENT_TYPES[inferredFormat] ??
    'application/octet-stream';
  const fileBytes = readFileSync(
    path.join(process.cwd(), 'tests/e2e/fixtures', fixture.filename)
  );
  const reflowSections = buildMockReflowSections(inferredFormat);
  const pdfPages = [
    {
      page: 0,
      width: 612,
      height: 792,
      spans: [{ index: 0, left: 0.1, top: 0.12, width: 0.5, height: 0.04, text: 'Hello PDF Page 1' }],
    },
    {
      page: 1,
      width: 612,
      height: 792,
      spans: [{ index: 0, left: 0.1, top: 0.12, width: 0.5, height: 0.04, text: 'Hello PDF Page 2' }],
    },
  ];

  const book = {
    ...(MOCK_BOOKS.find((item) => item.id === bookId) ?? MOCK_BOOKS[0]),
    id: bookId,
    title: fixture.title,
    author: fixture.author ?? 'Fixture Author',
    filename: fixture.filename,
    format: inferredFormat,
    size: fileBytes.byteLength,
    processing_state: 'ready' as const,
  };

  const state: ReaderHappyPathMock = {
    book,
    progressSaves: [],
    bookmarks: [],
    bookmarkUpdates: [],
    fileHits: 0,
    manifestHits: 0,
    sectionHits: 0,
  };

  let bookmarkSeq = 0;

  await page.route('**/api/**', async (route) => {
    const method = route.request().method();
    const url = new URL(route.request().url());
    const pathName = url.pathname;

    if (pathName.includes('/auth/verify')) {
      await json(route, { valid: true, password_required: true });
      return;
    }

    if (pathName.includes('/progress')) {
      if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
        let body: { cfi?: string; percentage?: number } = {};
        try {
          body = route.request().postDataJSON() as typeof body;
        } catch {
          // ignore
        }
        const saved = {
          book_id: book.id,
          user_id: MOCK_USER.id,
          cfi: body.cfi ?? '',
          percentage: body.percentage ?? 0,
          updated_at: new Date().toISOString(),
        };
        state.progressSaves.push({
          cfi: saved.cfi,
          percentage: saved.percentage,
        });
        await json(route, saved);
        return;
      }
      if (/\/api\/progress\/[^/]+$/.test(pathName)) {
        await json(route, {
          book_id: book.id,
          user_id: MOCK_USER.id,
          cfi: '',
          percentage: 0,
          updated_at: '2026-01-20T08:00:00Z',
        });
        return;
      }
      await json(route, []);
      return;
    }

    if (pathName.includes('/bookmarks')) {
      const bookmarkIdMatch = pathName.match(/\/bookmarks\/([^/]+)$/);
      if (method === 'POST') {
        let body: Partial<ReaderMockBookmark> = {};
        try {
          body = route.request().postDataJSON() as typeof body;
        } catch {
          // ignore
        }
        bookmarkSeq += 1;
        const created: ReaderMockBookmark = {
          id: `bm-e2e-${bookmarkSeq}`,
          book_id: book.id,
          user_id: MOCK_USER.id,
          cfi: body.cfi ?? 'epubcfi(/6/2!/4/2/2)',
          percentage: body.percentage ?? 0,
          chapter: body.chapter ?? '',
          note: body.note ?? '',
          mark: body.mark,
          quote: body.quote,
          created_at: new Date().toISOString(),
        };
        state.bookmarks.push(created);
        await json(route, created, 201);
        return;
      }
      if (method === 'PATCH' && bookmarkIdMatch) {
        const bookmarkId = bookmarkIdMatch[1];
        let body: { note?: string; mark?: string } = {};
        try {
          body = route.request().postDataJSON() as typeof body;
        } catch {
          // ignore
        }
        const target = state.bookmarks.find((item) => item.id === bookmarkId);
        if (!target) {
          await json(route, { error: '书签不存在' }, 404);
          return;
        }
        target.note = (body.note ?? '').trim();
        if (body.mark) target.mark = body.mark;
        state.bookmarkUpdates.push({ id: bookmarkId, note: target.note });
        await json(route, target);
        return;
      }
      if (method === 'DELETE' && bookmarkIdMatch) {
        const bookmarkId = bookmarkIdMatch[1];
        state.bookmarks = state.bookmarks.filter((item) => item.id !== bookmarkId);
        await route.fulfill({ status: 204, body: '' });
        return;
      }
      await json(route, state.bookmarks);
      return;
    }

    if (pathName.endsWith(`/books/${book.id}/manifest`)) {
      state.manifestHits += 1;
      if (inferredFormat === 'pdf') {
        await json(route, {
          book_id: book.id,
          format: 'pdf',
          mode: 'paged',
          title: book.title,
          author: book.author,
          total_weight: pdfPages.length,
          toc: pdfPages.map((p) => ({
            label: `Page ${p.page + 1}`,
            href: `zr:v1:page=${p.page}`,
            section: p.page,
          })),
          sections: pdfPages.map((p, idx) => ({
            index: idx,
            id: `page-${idx}`,
            label: `Page ${idx + 1}`,
            weight: 1,
            start_frac: idx / pdfPages.length,
            end_frac: (idx + 1) / pdfPages.length,
            linear: true,
            width: p.width,
            height: p.height,
          })),
        });
        return;
      }

      await json(route, {
        book_id: book.id,
        format: inferredFormat,
        mode: 'reflow',
        title: book.title,
        author: book.author,
        dir: 'ltr',
        language: 'zh-CN',
        total_weight: reflowSections.length * 100,
        toc: reflowSections.map((sec) => ({
          label: sec.label,
          href: `zr:v1:sec=${sec.index}`,
          section: sec.index,
        })),
        sections: reflowSections.map((sec, idx) => ({
          index: idx,
          id: `sec-${idx}`,
          label: sec.label,
          weight: 100,
          start_frac: idx / reflowSections.length,
          end_frac: (idx + 1) / reflowSections.length,
          linear: true,
        })),
      });
      return;
    }

    const sectionMatch = pathName.match(/\/books\/[^/]+\/sections\/(\d+)$/);
    if (sectionMatch) {
      state.sectionHits += 1;
      const idx = Number.parseInt(sectionMatch[1], 10);
      const sec = reflowSections[idx];
      if (!sec) {
        await json(route, { error: 'section not found' }, 404);
        return;
      }
      await json(route, {
        index: sec.index,
        html: sec.html,
        css: sec.css,
        block_count: sec.blocks.length,
        char_count: sec.blocks.join('').length,
      });
      return;
    }

    const pdfImageMatch = pathName.match(/\/books\/[^/]+\/pages\/(\d+)\/image$/);
    if (pdfImageMatch) {
      await route.fulfill({
        status: 200,
        contentType: 'image/png',
        body: TINY_PNG_BYTES,
      });
      return;
    }

    const pdfTextMatch = pathName.match(/\/books\/[^/]+\/pages\/(\d+)\/text$/);
    if (pdfTextMatch) {
      const pageIdx = Number.parseInt(pdfTextMatch[1], 10);
      const pageData = pdfPages[pageIdx];
      if (!pageData) {
        await json(route, { error: 'page not found' }, 404);
        return;
      }
      await json(route, pageData);
      return;
    }

    if (pathName.endsWith(`/books/${book.id}/content-search`)) {
      const q = (url.searchParams.get('q') ?? '').trim();
      const qLower = q.toLowerCase();
      const lines: string[] = [];
      let total = 0;

      if (inferredFormat === 'pdf') {
        pdfPages.forEach((p, idx) => {
          const items: Array<{ cfi: string; excerpt: { pre: string; match: string; post: string } }> = [];
          for (const span of p.spans) {
            const pos = span.text.toLowerCase().indexOf(qLower);
            if (qLower && pos >= 0) {
              items.push({
                cfi: `zr:v1:page=${idx}&blk=${span.index}&off=${pos}&eoff=${pos + q.length}`,
                excerpt: {
                  pre: span.text.slice(0, pos),
                  match: span.text.slice(pos, pos + q.length),
                  post: span.text.slice(pos + q.length),
                },
              });
            }
          }
          if (items.length > 0) {
            total += items.length;
            lines.push(JSON.stringify({
              type: 'results',
              section: idx,
              section_label: `Page ${idx + 1}`,
              items,
            }));
          }
          lines.push(JSON.stringify({ type: 'progress', progress: (idx + 1) / pdfPages.length }));
        });
      } else {
        reflowSections.forEach((sec, idx) => {
          const items: Array<{ cfi: string; excerpt: { pre: string; match: string; post: string } }> = [];
          sec.blocks.forEach((text, blkIdx) => {
            const pos = text.toLowerCase().indexOf(qLower);
            if (qLower && pos >= 0) {
              items.push({
                cfi: `zr:v1:sec=${idx}&blk=${blkIdx}&off=${pos}&src=1&eblk=${blkIdx}&eoff=${pos + q.length}`,
                excerpt: {
                  pre: text.slice(Math.max(0, pos - 20), pos),
                  match: text.slice(pos, pos + q.length),
                  post: text.slice(pos + q.length, pos + q.length + 40),
                },
              });
            }
          });
          if (items.length > 0) {
            total += items.length;
            lines.push(JSON.stringify({
              type: 'results',
              section: idx,
              section_label: sec.label,
              items,
            }));
          }
          lines.push(JSON.stringify({ type: 'progress', progress: (idx + 1) / reflowSections.length }));
        });
      }

      lines.push(JSON.stringify({ type: 'done', total, truncated: false }));
      await route.fulfill({
        status: 200,
        contentType: 'application/x-ndjson',
        body: `${lines.join('\n')}\n`,
      });
      return;
    }

    if (pathName.includes('/file')) {
      state.fileHits += 1;
      await route.fulfill({
        status: 200,
        contentType,
        headers: {
          'Content-Length': String(fileBytes.byteLength),
          'Accept-Ranges': 'bytes',
        },
        body: fileBytes,
      });
      return;
    }

    if (pathName.includes('/cover')) {
      await route.fulfill({ status: 404, body: 'not found' });
      return;
    }

    if (pathName.includes('/voices') || pathName.includes('/tts') || pathName.includes('/ssml')) {
      await json(route, pathName.includes('/voices') ? [] : { error: 'tts disabled in e2e' }, 200);
      return;
    }

    if (pathName.endsWith(`/books/${book.id}`)) {
      await json(route, book);
      return;
    }

    if (pathName.endsWith('/books') || pathName.endsWith('/search')) {
      await json(route, { books: [book] });
      return;
    }

    if (pathName.endsWith('/summary')) {
      await json(route, { total: 1, uncategorized: 0, categories: {} });
      return;
    }

    if (pathName.includes('/categories')) {
      await json(route, []);
      return;
    }

    await json(route, { error: `unmocked ${method} ${pathName}` }, 404);
  });

  return state;
}

export async function gotoStable(page: Page, path: string) {
  // Prefer 'load' over 'networkidle': Next dev + cover probes can keep the
  // network busy indefinitely.
  await page.goto(path, { waitUntil: 'load' });
  await page.waitForLoadState('domcontentloaded');
  await prepareVisualPage(page);
  await page.waitForTimeout(150);
}
